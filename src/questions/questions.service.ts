import { randomUUID } from 'crypto';
import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { Inject } from '@nestjs/common';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { CreateQuestionDto } from './dto/create-question.dto';
import {
  GenerateQuestionsDto,
  GenerateTopicBatchJobPayload,
} from './dto/generate-questions.dto';
import {
  questionIndexOutbox,
  zuvyQuestions,
} from './schema/zuvy-questions.schema';
import { topic } from 'src/topic/db/topic.schema';
import { normalizeTopicName, topicNameEquals } from 'src/topic/topic-name.util';
import { Caller } from 'src/adaptive-assessment/adaptive-access.service';
import { AdaptiveError, fail } from 'src/adaptive-assessment/errors';
import {
  belowMinimum,
  requestProblems,
  requestedCountsOf,
  tidied,
  totalOf,
} from './generation-request.util';
import { GenerationRequestsService } from './generation-requests.service';

const BATCH_SIZE = 10;
const JOB_NAME = 'generate-topic-batch';
type DifficultyCounts = { easy: number; medium: number; hard: number };

const JOB_OPTS = {
  attempts: 5,
  backoff: {
    type: 'exponential' as const,
    delay: 10_000, // 10s 20s, 40s, 80s
  },
};

@Injectable()
export class QuestionsService {
  constructor(
    @InjectQueue('llm-generation') private readonly queue: Queue,
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly requests: GenerationRequestsService,
  ) {}

  expandPayloadToJobs(
    payload: GenerateQuestionsDto,
    orgId: number,
  ): GenerateTopicBatchJobPayload[] {
    const jobs: GenerateTopicBatchJobPayload[] = [];
    const {
      topicConfigurations,
      levelId,
      learningObjectives,
      targetAudience,
      focusAreas,
      bloomsLevel,
      questionStyle,
      difficultyDistribution,
      questionCounts,
      subtopics,
      context,
    } = payload;

    if (
      !topicConfigurations ||
      !Array.isArray(topicConfigurations) ||
      topicConfigurations.length === 0
    ) {
      throw new BadRequestException(
        'topicConfigurations must be a non-empty array',
      );
    }

    const baseContext: Omit<GenerateTopicBatchJobPayload, 'topic' | 'count'> = {
      orgId,
      levelId: levelId ?? null,
      learningObjectives,
      targetAudience,
      focusAreas,
      bloomsLevel,
      questionStyle,
      difficultyDistribution,
      questionCounts,
      subtopics,
      context,
    };

    for (const cfg of topicConfigurations) {
      const topic = cfg.topicName;
      const count = cfg.totalQuestions;
      if (!topic || !Number.isInteger(count) || count <= 0) continue;

      const perTopicCtx: Omit<GenerateTopicBatchJobPayload, 'topic' | 'count'> =
        {
          ...baseContext,
          topicName: cfg.topicName,
          topicDescription: cfg.topicDescription,
          subtopics: cfg.subtopics ?? subtopics,
          difficultyDistribution:
            cfg.difficultyDistribution ?? difficultyDistribution,
          questionCounts: cfg.questionCounts ?? questionCounts,
        };

      const numBatches = Math.ceil(count / BATCH_SIZE);
      const batchSizes: number[] = [];
      for (let i = 0; i < numBatches; i++) {
        batchSizes.push(
          i < numBatches - 1
            ? BATCH_SIZE
            : count - (numBatches - 1) * BATCH_SIZE,
        );
      }
      const topicCounts = this.toDifficultyCounts(
        perTopicCtx.questionCounts ?? perTopicCtx.difficultyDistribution,
      );
      const perBatchCounts = topicCounts
        ? this.splitDifficultyCountsAcrossBatches(
            topicCounts,
            batchSizes,
            count,
          )
        : null;

      // One per topic in this request, so every batch of the topic slices the
      // same coverage plan. Without it each batch drafted its own plan, and
      // slices of different drafts overlapped.
      const planId = randomUUID();

      for (let i = 0; i < numBatches; i++) {
        const countForThisJob = batchSizes[i];
        jobs.push({
          topic,
          count: countForThisJob,
          batchQuestionCounts: perBatchCounts?.[i],
          // So each job can plan the whole request and take its own slice,
          // rather than planning its ten questions as if no other job existed.
          batchIndex: i,
          batchCount: numBatches,
          totalCount: count,
          ...perTopicCtx,
          // After the spread, so nothing in the topic context can replace it.
          planId,
        });
      }
    }

    if (jobs.length === 0) {
      throw new BadRequestException(
        'No valid topic counts (each topic must have a positive integer count)',
      );
    }

    return jobs;
  }

  private toDifficultyCounts(source?: {
    easy?: number;
    medium?: number;
    hard?: number;
  }): DifficultyCounts | null {
    if (!source) return null;
    const easy = source.easy ?? 0;
    const medium = source.medium ?? 0;
    const hard = source.hard ?? 0;
    const sum = easy + medium + hard;
    if (sum <= 0) return null;
    return { easy, medium, hard };
  }

  private splitDifficultyCountsAcrossBatches(
    totalCounts: DifficultyCounts,
    batchSizes: number[],
    totalQuestions: number,
  ): DifficultyCounts[] {
    const totalByDifficulty =
      totalCounts.easy + totalCounts.medium + totalCounts.hard;
    if (totalByDifficulty !== totalQuestions) {
      throw new BadRequestException(
        `questionCounts sum (${totalByDifficulty}) must equal totalQuestions (${totalQuestions}) per topic`,
      );
    }

    const levels: (keyof DifficultyCounts)[] = ['easy', 'medium', 'hard'];
    const remaining: DifficultyCounts = { ...totalCounts };
    const perBatch: DifficultyCounts[] = [];

    for (let batchIndex = 0; batchIndex < batchSizes.length; batchIndex++) {
      const batchSize = batchSizes[batchIndex];
      const isLastBatch = batchIndex === batchSizes.length - 1;

      if (isLastBatch) {
        perBatch.push({ ...remaining });
        continue;
      }

      const rawShares = levels.map((level) => ({
        level,
        raw: (remaining[level] * batchSize) / this.sumCounts(remaining),
      }));

      const allocated: DifficultyCounts = { easy: 0, medium: 0, hard: 0 };
      let assigned = 0;

      for (const share of rawShares) {
        const base = Math.min(Math.floor(share.raw), remaining[share.level]);
        allocated[share.level] = base;
        assigned += base;
      }

      const sortedRemainders = rawShares
        .map((share) => ({
          level: share.level,
          remainder: share.raw - Math.floor(share.raw),
        }))
        .sort((a, b) => b.remainder - a.remainder);

      let pointer = 0;
      while (assigned < batchSize) {
        const current = sortedRemainders[pointer % sortedRemainders.length];
        if (allocated[current.level] < remaining[current.level]) {
          allocated[current.level] += 1;
          assigned += 1;
        }
        pointer += 1;
      }

      levels.forEach((level) => {
        remaining[level] -= allocated[level];
      });

      perBatch.push(allocated);
    }

    return perBatch;
  }

  private sumCounts(counts: DifficultyCounts): number {
    return counts.easy + counts.medium + counts.hard;
  }

  /**
   * Map a requested topic string onto the org's existing topic/question spelling.
   * Generation always appends; this keeps new rows in the same pool as old ones.
   */
  async resolveCanonicalTopic(
    orgId: number | undefined,
    topicName: string,
  ): Promise<{ topicName: string; topicDescription: string | null }> {
    const trimmed = normalizeTopicName(topicName);
    if (!trimmed) {
      return { topicName: '', topicDescription: null };
    }

    const scopedOrgId = orgId;
    if (!scopedOrgId) {
      return { topicName: trimmed, topicDescription: null };
    }

    const [ownedTopic] = await this.db
      .select({ name: topic.name, description: topic.description })
      .from(topic)
      .where(
        and(eq(topic.orgId, scopedOrgId), topicNameEquals(topic.name, trimmed)),
      )
      .limit(1);
    if (ownedTopic?.name) {
      return {
        topicName: ownedTopic.name,
        topicDescription: ownedTopic.description ?? null,
      };
    }

    const [existingQuestion] = await this.db
      .select({
        topicName: zuvyQuestions.topicName,
        topicDescription: zuvyQuestions.topicDescription,
      })
      .from(zuvyQuestions)
      .where(
        and(
          eq(zuvyQuestions.orgId, scopedOrgId),
          topicNameEquals(zuvyQuestions.topicName, trimmed),
        ),
      )
      .orderBy(zuvyQuestions.createdAt)
      .limit(1);
    if (existingQuestion?.topicName) {
      return {
        topicName: existingQuestion.topicName,
        topicDescription: existingQuestion.topicDescription ?? null,
      };
    }

    return { topicName: trimmed, topicDescription: null };
  }

  /**
   * Starts a generation: records the request, then queues its jobs.
   *
   * The request is recorded first and every job carries its id, so each
   * question stored can be traced to it and the request can say, when the
   * last job ends, how much of what was asked for arrived.
   *
   * `followUp` is set when the server itself builds the request, to retry
   * one or to generate what one left missing. Those ask for what the earlier
   * request did, so they are not held to the assessment's minimum again.
   */
  async enqueueGeneration(
    payload: GenerateQuestionsDto,
    orgId: number,
    requestedByUserId?: string,
    followUp = false,
  ): Promise<{
    message: string;
    totalJobs: number;
    jobIds: string[];
    generationRequestId: number;
    status: 'generating';
    totalRequested: number;
  }> {
    const problems = requestProblems(payload);
    if (problems.length > 0) {
      throw fail(400, 'VALIDATION_FAILED', problems[0], { fields: problems });
    }
    const request = tidied(payload);
    const jobs = this.expandPayloadToJobs(request, orgId);

    for (const job of jobs) {
      const resolved = await this.resolveCanonicalTopic(
        orgId,
        job.topicName ?? job.topic,
      );
      if (resolved.topicName) {
        job.topic = resolved.topicName;
        job.topicName = resolved.topicName;
      }
      if (!job.topicDescription?.trim() && resolved.topicDescription) {
        job.topicDescription = resolved.topicDescription;
      }
    }

    const requested = requestedCountsOf(jobs);
    const userId = Number(requestedByUserId);
    const requestedBy = Number.isInteger(userId) && userId > 0 ? userId : null;
    const caller: Caller = { userId: requestedBy ?? 0, orgId };

    let sourceAssessmentId = request.sourceAssessmentId ?? null;
    if (sourceAssessmentId !== null) {
      try {
        // Also refuses an assessment that is gone or is another org's.
        const { shortages } = await this.requests.assessmentShortage(
          sourceAssessmentId,
          caller,
        );
        const below = followUp ? [] : belowMinimum(requested, shortages);
        if (below.length > 0) {
          throw fail(
            400,
            'BELOW_ASSESSMENT_MINIMUM',
            'You can raise any number, but not go below what the assessment needs.',
            { below },
          );
        }
      } catch (error) {
        // A retry outlives the assessment it began from: the questions are
        // still wanted in the bank, so it goes ahead without the link.
        const assessmentGone =
          followUp &&
          error instanceof AdaptiveError &&
          error.code === 'ASSESSMENT_NOT_FOUND';
        if (!assessmentGone) throw error;
        sourceAssessmentId = null;
      }
    }
    const retryOfId = request.retryOfRequestId ?? null;
    if (retryOfId !== null) await this.requests.mine(retryOfId, caller);

    const totalRequested = totalOf(requested);
    const record = await this.requests.open({
      orgId,
      requestedBy,
      requested,
      totalRequested,
      totalJobs: jobs.length,
      payload: {
        ...request,
        sourceAssessmentId: sourceAssessmentId ?? undefined,
        retryOfRequestId: undefined,
      },
      sourceAssessmentId,
      retryOfId,
    });

    const jobIds: string[] = [];
    try {
      for (let i = 0; i < jobs.length; i++) {
        const jobPayload = {
          ...jobs[i],
          requestedByUserId,
          generationRequestId: record.id,
        };
        const job = await this.queue.add(JOB_NAME, jobPayload, {
          // No topic name in it: the queue refuses an id with a colon, so
          // a topic such as "Module 3: Arrays" could never be generated.
          jobId: `gen-${record.id}-${i}`,
          ...JOB_OPTS,
        });
        jobIds.push(job.id ?? String(i));
      }
    } catch (error) {
      await this.requests.queueingStopped(record.id, jobIds.length, error);
      throw error;
    }

    return {
      message: 'Question generation jobs enqueued. You are not blocked.',
      totalJobs: jobs.length,
      jobIds,
      generationRequestId: record.id,
      status: 'generating',
      totalRequested,
    };
  }

  /** Runs a failed request again: the same counts and options. */
  async retry(requestId: number, caller: Caller) {
    const payload = await this.requests.payloadForRetry(requestId, caller);
    return this.enqueueGeneration(
      { ...payload, retryOfRequestId: requestId },
      caller.orgId,
      String(caller.userId),
      true,
    );
  }

  /** Asks for exactly what a request left missing, and nothing else. */
  async generateRemaining(requestId: number, caller: Caller) {
    const payload = await this.requests.payloadForRemaining(requestId, caller);
    return this.enqueueGeneration(
      { ...payload, retryOfRequestId: requestId },
      caller.orgId,
      String(caller.userId),
      true,
    );
  }

  async create(orgId: number, dto: CreateQuestionDto) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }

    const [row] = await this.db
      .insert(zuvyQuestions)
      .values({
        orgId,
        domainName: null,
        topicName: normalizeTopicName(dto.topicName),
        topicDescription: dto.topicDescription,
        subtopics: dto.subtopics ?? null,
        learningObjectives: dto.learningObjectives ?? null,
        targetAudience: dto.targetAudience ?? null,
        focusAreas: dto.focusAreas ?? null,
        bloomsLevel: dto.bloomsLevel ?? null,
        questionStyle: dto.questionStyle ?? null,
        question: dto.question,
        difficulty: dto.difficulty ?? null,
        language: dto.language ?? null,
        options: dto.options,
        correctOption: dto.correctOption,
        difficultyDistribution: dto.difficultyDistribution ?? null,
        questionCounts: dto.questionCounts ?? null,
        levelId: dto.levelId ?? null,
      })
      .returning();

    return row;
  }

  async createMany(rows: CreateQuestionDto[]) {
    if (!rows || rows.length === 0) return [];
    if (rows.some((r) => !r.orgId)) {
      throw new BadRequestException('orgId is required for each row');
    }
    return this.db
      .insert(zuvyQuestions)
      .values(
        rows.map((r) => ({
          orgId: r.orgId as number,
          domainName: null,
          topicName: normalizeTopicName(r.topicName),
          topicDescription: r.topicDescription,
          subtopics: r.subtopics ?? null,
          learningObjectives: r.learningObjectives ?? null,
          targetAudience: r.targetAudience ?? null,
          focusAreas: r.focusAreas ?? null,
          bloomsLevel: r.bloomsLevel ?? null,
          questionStyle: r.questionStyle ?? null,
          question: r.question,
          difficulty: r.difficulty ?? null,
          language: r.language ?? null,
          options: r.options,
          correctOption: r.correctOption,
          difficultyDistribution: r.difficultyDistribution ?? null,
          questionCounts: r.questionCounts ?? null,
          levelId: r.levelId ?? null,
        })),
      )
      .returning();
  }

  /**
   * Create many questions and enqueue outbox events for indexing,
   * all in a single transaction so we never index a question that wasn't saved.
   * @param requestedByUserId Optional user id (e.g. JWT sub) for per-user WS notification when indexing completes.
   * @param generationRequestId The "Generate with AI" request the questions answer, stamped on each.
   */
  async createManyWithOutbox(
    rows: CreateQuestionDto[],
    requestedByUserId?: string,
    generationRequestId?: number,
  ) {
    if (!rows || rows.length === 0) return [];
    if (rows.some((r) => !r.orgId)) {
      throw new BadRequestException('orgId is required for each row');
    }

    return this.db.transaction(async (tx) => {
      const inserted = await tx
        .insert(zuvyQuestions)
        .values(
          rows.map((r) => ({
            orgId: r.orgId as number,
            domainName: null,
            topicName: normalizeTopicName(r.topicName),
            topicDescription: r.topicDescription,
            subtopics: r.subtopics ?? null,
            learningObjectives: r.learningObjectives ?? null,
            targetAudience: r.targetAudience ?? null,
            focusAreas: r.focusAreas ?? null,
            bloomsLevel: r.bloomsLevel ?? null,
            questionStyle: r.questionStyle ?? null,
            question: r.question,
            difficulty: r.difficulty ?? null,
            language: r.language ?? null,
            options: r.options,
            correctOption: r.correctOption,
            difficultyDistribution: r.difficultyDistribution ?? null,
            questionCounts: r.questionCounts ?? null,
            levelId: r.levelId ?? null,
            generationRequestId: generationRequestId ?? null,
          })),
        )
        .returning();

      if (inserted.length > 0) {
        await tx.insert(questionIndexOutbox).values(
          inserted.map((q) => ({
            questionId: q.id,
            requestedByUserId: requestedByUserId ?? null,
            status: 'pending',
          })),
        );
      }

      return inserted;
    });
  }

  /**
   * Fetch question texts for a given topic so we can include them in the LLM prompt
   * and avoid generating exact duplicates. Scoped by org and case-insensitive topic.
   */
  /**
   * Question texts for the given ids, returned in the order the ids were
   * given, so a caller passing similarity-ranked ids keeps that ranking.
   * Scoped by org when one is supplied: the vector store carries no orgId,
   * so tenant scoping has to happen here.
   */
  async getQuestionTextsByIds(
    ids: number[],
    orgId?: number,
  ): Promise<string[]> {
    if (!ids.length) return [];

    const conditions = [inArray(zuvyQuestions.id, ids)];
    if (orgId) {
      conditions.push(eq(zuvyQuestions.orgId, orgId));
    }

    const rows = await this.db
      .select({ id: zuvyQuestions.id, question: zuvyQuestions.question })
      .from(zuvyQuestions)
      .where(and(...conditions));

    const byId = new Map(rows.map((r) => [r.id, r.question]));
    return ids
      .map((id) => byId.get(id))
      .filter((q): q is string => typeof q === 'string' && q.length > 0);
  }

  async getQuestionTextsByTopic(
    topicName: string,
    orgId?: number,
    limit = 200,
  ): Promise<string[]> {
    const normalizedTopic = normalizeTopicName(topicName);
    if (!normalizedTopic) return [];

    const conditions = [
      topicNameEquals(zuvyQuestions.topicName, normalizedTopic),
    ];
    const scopedOrgId = orgId;
    if (scopedOrgId) {
      conditions.push(eq(zuvyQuestions.orgId, scopedOrgId));
    }

    const rows = await this.db
      .select({ question: zuvyQuestions.question })
      .from(zuvyQuestions)
      .where(and(...conditions))
      .limit(limit);
    return rows.map((r) => r.question).filter(Boolean);
  }

  /**
   * The topic's most recently created questions, newest first.
   *
   * getQuestionTextsByTopic above has no ORDER BY, so Postgres is free to
   * return rows in physical order and a LIMIT then takes the OLDEST rows. For
   * duplicate avoidance that is precisely backwards: the rows that matter are
   * the ones written seconds ago by a sibling batch of the same request, and
   * on a topic with a few hundred questions they were never in the sample.
   * That is how six jobs of ten each produced the same stem.
   *
   * Ordering by id rather than createdAt on purpose: id is the primary key, so
   * this is an index scan, and within one generation run the two orders agree.
   */
  async getRecentQuestionTextsByTopic(
    topicName: string,
    orgId?: number,
    limit = 60,
  ): Promise<string[]> {
    const rows = await this.getRecentQuestionsByTopic(topicName, orgId, limit);
    return rows.map((r) => r.question).filter(Boolean);
  }

  /**
   * The same rows, with the options and the keyed answer.
   *
   * Repetition detection needs more than the text. A batch of permutation
   * questions repeated one exercise seven times by changing only the noun -
   * trophies, flags, markers, students - and every one was 3 -> 6. Wording
   * comparison cannot see that; the numbers and the answer can, and both live
   * in columns the text-only query left behind.
   */
  async getRecentQuestionsByTopic(
    topicName: string,
    orgId?: number,
    limit = 60,
  ): Promise<
    Array<{
      question: string;
      options: Record<string, string> | null;
      correctOption: number | null;
    }>
  > {
    const normalizedTopic = normalizeTopicName(topicName);
    if (!normalizedTopic) return [];

    const conditions = [
      topicNameEquals(zuvyQuestions.topicName, normalizedTopic),
    ];
    if (orgId) {
      conditions.push(eq(zuvyQuestions.orgId, orgId));
    }

    const rows = await this.db
      .select({
        question: zuvyQuestions.question,
        options: zuvyQuestions.options,
        correctOption: zuvyQuestions.correctOption,
      })
      .from(zuvyQuestions)
      .where(and(...conditions))
      .orderBy(desc(zuvyQuestions.id))
      .limit(limit);

    return rows
      .filter((r) => r.question)
      .map((r) => ({
        question: r.question,
        options: (r.options ?? null) as Record<string, string> | null,
        correctOption: (r.correctOption ?? null) as number | null,
      }));
  }
}
