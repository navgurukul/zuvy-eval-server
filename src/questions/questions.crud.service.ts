import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Inject,
} from '@nestjs/common';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  sql,
} from 'drizzle-orm';
import { fail } from 'src/adaptive-assessment/errors';
import {
  displayStatusOf,
  isLocked,
} from 'src/adaptive-assessment/assessment-state.util';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { questionGenerationRequests } from 'src/db/schema/generationRequest';
import { zuvyBootcampsRO } from 'src/db/schema/zuvy-readonly.schema';
import { shownTo } from './generation-requests.service';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { VectorService } from 'src/vector/vector.service';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import {
  questionIndexOutbox,
  zuvyQuestions,
} from './schema/zuvy-questions.schema';
import { CreateQuestionDto } from './dto/create-question.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import {
  topicNameEquals,
  topicNameKey,
  normalizeTopicName,
} from 'src/topic/topic-name.util';

/** The vector collection questions are indexed in. */
const QUESTIONS_COLLECTION = 'QUESTIONS';

/** The most questions one bulk delete may name. */
export const MAX_BULK_DELETE = 100;

/**
 * An assessment that holds a question. One of another organization is
 * counted but not named: earlier assessments could take questions from any
 * org's bank, and whose they are is not this org's to see.
 */
type UsedIn = { id: number | null; title: string };

const ELSEWHERE: UsedIn = {
  id: null,
  title: 'An assessment in another organization',
};

/** Where one question is used: how many assessments, and those to name. */
type Usage = { count: number; assessments: UsedIn[] };

/**
 * What is wrong with a question's options and answer key, or null.
 *
 * Nothing checked them: a correct option of 5 on a question with four was
 * stored, and no student could ever be marked right on it.
 */
export function answerProblem(
  options: unknown,
  correctOption: unknown,
): string | null {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    return 'options must be an object of option number to text';
  }
  if (
    Object.values(options).some(
      (text) => typeof text !== 'string' || !text.trim(),
    )
  ) {
    return 'every option needs its text';
  }
  if (
    !Number.isInteger(correctOption) ||
    !Object.keys(options).includes(String(correctOption))
  ) {
    return 'correctOption must be the number of one of the options';
  }
  return null;
}

@Injectable()
export class QuestionsCrudService {
  private readonly logger = new Logger(QuestionsCrudService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly vectorService: VectorService,
  ) {}

  async create(orgId: number, dto: CreateQuestionDto) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    const problem = answerProblem(dto?.options, dto?.correctOption);
    if (problem) throw new BadRequestException(problem);

    // Queued for indexing in the same transaction as the insert, exactly as
    // generated questions are.
    //
    // Without this a hand-written question is stored and never embedded, so it
    // is invisible to everything that reads the search index: mapping cannot
    // select it into an assessment, and the duplicate checks cannot see it, so
    // generation is free to write it again.
    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .insert(zuvyQuestions)
        .values({
          orgId: orgId,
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
        } as any)
        .returning();

      await tx.insert(questionIndexOutbox).values({
        questionId: row.id,
        requestedByUserId: null,
        status: 'pending',
      });

      return row;
    });
  }

  async findAll(params: {
    orgId: number;
    page?: number | string;
    limit?: number | string;
    difficulty?: string;
    topicName?: string;
    /** The caller, for marking the questions of their latest generation. */
    userId?: number;
  }): Promise<{
    data: unknown[];
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  }> {
    const pageRaw = params?.page ?? 1;
    const limitRaw = params?.limit ?? 20;

    const page =
      typeof pageRaw === 'string' ? Number.parseInt(pageRaw, 10) : pageRaw;
    const limit =
      typeof limitRaw === 'string' ? Number.parseInt(limitRaw, 10) : limitRaw;

    if (!Number.isFinite(page) || page < 1) {
      throw new BadRequestException('page must be a positive integer');
    }
    if (!Number.isFinite(limit) || limit < 1) {
      throw new BadRequestException('limit must be a positive integer');
    }

    const safeLimit = Math.min(100, Math.floor(limit));
    const safePage = Math.floor(page);
    const offset = (safePage - 1) * safeLimit;

    const orgId = params?.orgId;
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }

    const difficulty = params?.difficulty?.trim();
    const topicName = params?.topicName?.trim();

    const conditions = [
      eq(zuvyQuestions.orgId, orgId),
      // As the topic counts read it: "Easy" and " easy" are easy. Compared
      // exactly, a question stored that way was counted and never listed.
      difficulty
        ? sql`LOWER(TRIM(${zuvyQuestions.difficulty})) = ${difficulty.toLowerCase()}`
        : undefined,
      topicName
        ? topicNameEquals(zuvyQuestions.topicName, topicName)
        : undefined,
    ].filter(Boolean);

    const whereClause = and(...(conditions as any));

    const [{ count }] = await this.db
      .select({ count: sql<number>`count(*)` })
      .from(zuvyQuestions)
      .where(whereClause as any);

    const total = Number(count ?? 0);
    const totalPages = Math.max(1, Math.ceil(total / safeLimit));

    const rows = await this.db
      .select()
      .from(zuvyQuestions)
      .where(whereClause as any)
      .orderBy(desc(zuvyQuestions.createdAt))
      .limit(safeLimit)
      .offset(offset);

    const ids = rows.map((row) => row.id);
    const [usedIn, answered, newest] = await Promise.all([
      this.usedIn(orgId, ids),
      this.answered(ids),
      this.latestGenerationOf(orgId, params.userId),
    ]);
    const data = rows.map((row) => {
      const usage = usedIn.get(row.id)?.count ?? 0;
      return {
        ...row,
        usage,
        isNew: newest !== null && row.generationRequestId === newest,
        canDelete: usage === 0 && !answered.has(row.id),
      };
    });

    return {
      data,
      page: safePage,
      limit: safeLimit,
      total,
      totalPages,
    };
  }

  async findOne(orgId: number, id: number) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('id must be a positive integer');
    }

    const rows = await this.db
      .select()
      .from(zuvyQuestions)
      .where(and(eq(zuvyQuestions.id, id), eq(zuvyQuestions.orgId, orgId)))
      .limit(1);

    if (rows.length === 0) {
      throw new NotFoundException('Question not found');
    }

    return rows[0];
  }

  async update(orgId: number, id: number, dto: UpdateQuestionDto) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('id must be a positive integer');
    }

    const patch: Record<string, unknown> = {};
    const updatable: (keyof UpdateQuestionDto)[] = [
      'topicName',
      'topicDescription',
      'subtopics',
      'question',
      'difficulty',
      'language',
      'options',
      'correctOption',
      'learningObjectives',
      'targetAudience',
      'focusAreas',
      'bloomsLevel',
      'questionStyle',
      'difficultyDistribution',
      'questionCounts',
      'levelId',
    ];

    for (const key of updatable) {
      const v = dto[key];
      if (v !== undefined) patch[key] = v;
    }

    if (typeof patch.topicName === 'string') {
      patch.topicName = normalizeTopicName(patch.topicName);
    }

    patch.updatedAt = sql`now()`;

    // Whether this edit changes what the question means in the search index.
    //
    // The index embeds the question, topic name, topic description, subtopics
    // and difficulty. Editing any of those and leaving the old vector in place
    // means the stored point no longer describes the row: search ranks it for
    // wording it no longer has, and the duplicate checks compare new questions
    // against text that has been rewritten. Options and the correct answer are
    // not embedded, so fixing a wrong answer needs no re-index.
    const EMBEDDED_FIELDS = [
      'question',
      'topicName',
      'topicDescription',
      'subtopics',
      'difficulty',
    ] as const;
    const reindex = EMBEDDED_FIELDS.some((field) => field in patch);

    return this.db.transaction(async (tx) => {
      const [row] = await tx
        .update(zuvyQuestions)
        .set(patch as any)
        .where(and(eq(zuvyQuestions.id, id), eq(zuvyQuestions.orgId, orgId)))
        .returning();

      if (!row) {
        throw new NotFoundException('Question not found');
      }
      // Checked on the row as the edit leaves it, so a new answer key is
      // held against the options it will sit beside. Refusing here undoes
      // the edit: it is inside the transaction.
      if ('options' in patch || 'correctOption' in patch) {
        const problem = answerProblem(row.options, row.correctOption);
        if (problem) throw new BadRequestException(problem);
      }

      if (reindex) {
        await tx.insert(questionIndexOutbox).values({
          questionId: row.id,
          requestedByUserId: null,
          status: 'pending',
        });
      }

      return row;
    });
  }

  async remove(orgId: number, id: number) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('id must be a positive integer');
    }

    const { deleted, notDeleted } = await this.removeMany(orgId, [id]);
    if (deleted.length > 0) return { id };

    const [blocked] = notDeleted;
    if (!blocked) {
      throw new NotFoundException('Question not found');
    }
    throw fail(
      409,
      'QUESTION_IN_USE',
      blocked.reason === 'in_assessment'
        ? `This question is used in ${blocked.usedIn.map((a) => a.title).join(', ')}. Remove it from the assessment before deleting it.`
        : 'Students have answered this question, so it is kept with their results.',
      { reason: blocked.reason, usedIn: blocked.usedIn },
    );
  }

  /**
   * Deletes the questions that nothing depends on, and reports the rest.
   *
   * A question stays when a set of an assessment holds it, or when a student
   * has answered it. Deleting the row would take it out of the sets and
   * remove the students' answers with it - the database cascades both - so
   * the delete itself carries the two conditions: a question that gained a
   * use a moment ago is still not deleted.
   *
   * An assessment that was itself deleted does not hold a question back,
   * but an answer given in one still does: no recorded answer is ever
   * removed by deleting a question.
   */
  async removeMany(
    orgId: number,
    ids: number[],
  ): Promise<{
    deleted: number[];
    notDeleted: Array<{
      id: number;
      question: string;
      reason: 'in_assessment' | 'has_student_answers';
      usedIn: UsedIn[];
    }>;
    notFound: number[];
  }> {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.some((id) => !Number.isInteger(id) || id <= 0)
    ) {
      throw fail(
        400,
        'VALIDATION_FAILED',
        'ids must be a non-empty array of positive integers',
        { fields: ['ids'] },
      );
    }
    const wanted = [...new Set(ids)];
    if (wanted.length > MAX_BULK_DELETE) {
      throw fail(
        400,
        'VALIDATION_FAILED',
        `At most ${MAX_BULK_DELETE} questions can be deleted at once`,
        { fields: ['ids'] },
      );
    }

    const removed = await this.db
      .delete(zuvyQuestions)
      .where(
        and(
          eq(zuvyQuestions.orgId, orgId),
          inArray(zuvyQuestions.id, wanted),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(aiAssessmentQuestions)
              .innerJoin(
                aiAssessmentQuestionSets,
                eq(
                  aiAssessmentQuestionSets.id,
                  aiAssessmentQuestions.questionSetId,
                ),
              )
              .innerJoin(
                aiAssessment,
                eq(aiAssessment.id, aiAssessmentQuestionSets.aiAssessmentId),
              )
              .where(
                and(
                  eq(aiAssessmentQuestions.questionId, zuvyQuestions.id),
                  isNull(aiAssessment.deletedAt),
                ),
              ),
          ),
          notExists(
            this.db
              .select({ one: sql`1` })
              .from(studentAnswers)
              .where(eq(studentAnswers.questionId, zuvyQuestions.id)),
          ),
        ),
      )
      .returning({ id: zuvyQuestions.id });
    const deleted = removed.map((row) => row.id);

    // What is left of the org's own questions was held back; anything else
    // asked for is not this org's to know about.
    const left = wanted.filter((id) => !deleted.includes(id));
    const kept = left.length
      ? await this.db
          .select({ id: zuvyQuestions.id, question: zuvyQuestions.question })
          .from(zuvyQuestions)
          .where(
            and(
              eq(zuvyQuestions.orgId, orgId),
              inArray(zuvyQuestions.id, left),
            ),
          )
      : [];
    const usedIn = await this.usedIn(
      orgId,
      kept.map((row) => row.id),
    );

    await this.removeVectors(deleted);

    return {
      deleted,
      notDeleted: kept.map((row) => {
        const assessments = usedIn.get(row.id)?.assessments ?? [];
        return {
          id: row.id,
          question: row.question,
          reason:
            assessments.length > 0 ? 'in_assessment' : 'has_student_answers',
          usedIn: assessments,
        };
      }),
      notFound: left.filter((id) => !kept.some((row) => row.id === id)),
    };
  }

  /**
   * Takes deleted questions out of the search index.
   *
   * The rows are already gone, so a failure here is logged and not raised:
   * a vector with no question behind it is found by a search and then
   * dropped when its row is looked up, which is untidy but not wrong.
   */
  private async removeVectors(ids: number[]) {
    if (ids.length === 0) return;
    try {
      await this.vectorService.delete(QUESTIONS_COLLECTION, ids.map(String));
    } catch (error) {
      this.logger.warn(
        `Deleted question(s) ${ids.join(', ')} but could not remove them from the search index: ` +
          (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  /**
   * The assessments, not deleted, whose sets hold each question. A common
   * question sits in every set of its assessment, and is used once.
   */
  private async usedIn(
    orgId: number,
    ids: number[],
  ): Promise<Map<number, Usage>> {
    const out = new Map<number, Usage>();
    if (ids.length === 0) return out;

    const rows = await this.db
      .select({
        questionId: aiAssessmentQuestions.questionId,
        id: aiAssessment.id,
        title: aiAssessment.title,
        orgId: zuvyBootcampsRO.organizationId,
      })
      .from(aiAssessmentQuestions)
      .innerJoin(
        aiAssessmentQuestionSets,
        eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
      )
      .innerJoin(
        aiAssessment,
        eq(aiAssessment.id, aiAssessmentQuestionSets.aiAssessmentId),
      )
      .leftJoin(
        zuvyBootcampsRO,
        eq(zuvyBootcampsRO.id, aiAssessment.bootcampId),
      )
      .where(
        and(
          inArray(aiAssessmentQuestions.questionId, ids),
          isNull(aiAssessment.deletedAt),
        ),
      );

    const counted = new Map<number, Set<number>>();
    for (const row of rows) {
      if (!counted.has(row.questionId)) counted.set(row.questionId, new Set());
      const seen = counted.get(row.questionId)!;
      if (seen.has(row.id)) continue;
      seen.add(row.id);

      const usage = out.get(row.questionId) ?? { count: 0, assessments: [] };
      usage.count += 1;
      if (row.orgId === orgId) {
        usage.assessments.push({ id: row.id, title: row.title });
      } else if (!usage.assessments.includes(ELSEWHERE)) {
        usage.assessments.push(ELSEWHERE);
      }
      out.set(row.questionId, usage);
    }
    return out;
  }

  /** Which of these questions a student has answered. */
  private async answered(ids: number[]): Promise<Set<number>> {
    if (ids.length === 0) return new Set();
    const rows = await this.db
      .selectDistinct({ questionId: studentAnswers.questionId })
      .from(studentAnswers)
      .where(inArray(studentAnswers.questionId, ids));
    return new Set(rows.map((row) => row.questionId));
  }

  /**
   * The generation request whose questions are marked New for this caller:
   * the one the badge shows.
   */
  private async latestGenerationOf(
    orgId: number,
    userId: number | undefined,
  ): Promise<number | null> {
    if (!userId) return null;
    const [latest] = await this.db
      .select({ id: questionGenerationRequests.id })
      .from(questionGenerationRequests)
      .where(shownTo(orgId, userId))
      .orderBy(desc(questionGenerationRequests.id))
      .limit(1);
    return latest?.id ?? null;
  }

  async findReplacements(params: {
    orgId: number;
    topicName: string;
    difficulty: string;
    questionSetId: number;
    excludeId?: number;
  }): Promise<{ data: unknown[]; total: number; message?: string }> {
    const orgId = params.orgId;
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }

    const topicName = params.topicName?.trim();
    if (!topicName) {
      throw new BadRequestException('topicName is required');
    }

    const difficulty = params.difficulty?.trim();
    if (!difficulty) {
      throw new BadRequestException('difficulty is required');
    }
    if (!Number.isInteger(params.questionSetId) || params.questionSetId <= 0) {
      throw new BadRequestException('questionSetId must be a positive integer');
    }

    // What is already taken: the set's own questions, or for an assessment
    // the wizard built, those of all its sets, since replace refuses any.
    const [set] = await this.db
      .select({
        aiAssessmentId: aiAssessmentQuestionSets.aiAssessmentId,
        wizardStep: aiAssessment.wizardStep,
      })
      .from(aiAssessmentQuestionSets)
      .innerJoin(
        aiAssessment,
        eq(aiAssessment.id, aiAssessmentQuestionSets.aiAssessmentId),
      )
      .where(eq(aiAssessmentQuestionSets.id, params.questionSetId))
      .limit(1);
    const existingSetQuestions = await this.db
      .select({ questionId: aiAssessmentQuestions.questionId })
      .from(aiAssessmentQuestions)
      .innerJoin(
        aiAssessmentQuestionSets,
        eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
      )
      .where(
        set && set.wizardStep !== null
          ? eq(aiAssessmentQuestionSets.aiAssessmentId, set.aiAssessmentId)
          : eq(aiAssessmentQuestions.questionSetId, params.questionSetId),
      );

    const conditions: any[] = [
      eq(zuvyQuestions.orgId, orgId),
      topicNameEquals(zuvyQuestions.topicName, topicName),
      sql`LOWER(${zuvyQuestions.difficulty}) = LOWER(${difficulty})`,
    ];

    if (
      params.excludeId &&
      Number.isInteger(params.excludeId) &&
      params.excludeId > 0
    ) {
      conditions.push(ne(zuvyQuestions.id, params.excludeId));
    }

    const existingQuestionIds = existingSetQuestions.map(
      ({ questionId }) => questionId,
    );
    if (existingQuestionIds.length > 0) {
      conditions.push(notInArray(zuvyQuestions.id, existingQuestionIds));
    }

    const whereClause = and(...conditions);

    const data = await this.db
      .select({
        id: zuvyQuestions.id,
        topicName: zuvyQuestions.topicName,
        difficulty: zuvyQuestions.difficulty,
        question: zuvyQuestions.question,
        options: zuvyQuestions.options,
        correctOption: zuvyQuestions.correctOption,
        levelId: zuvyQuestions.levelId,
      })
      .from(zuvyQuestions)
      .where(whereClause as any)
      .orderBy(desc(zuvyQuestions.createdAt));

    return {
      data,
      total: data.length,
      message:
        data.length === 0
          ? 'No replacement questions are available for this topic and difficulty.'
          : undefined,
    };
  }

  async replaceInQuestionSet(
    oldQuestionId: number,
    questionSetId: number,
    newQuestionId: number,
    orgId: number,
  ) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }
    if (!Number.isInteger(oldQuestionId) || oldQuestionId <= 0) {
      throw new BadRequestException('oldQuestionId must be a positive integer');
    }
    if (!Number.isInteger(newQuestionId) || newQuestionId <= 0) {
      throw new BadRequestException(
        'replacementQuestionId must be a positive integer',
      );
    }
    if (!Number.isInteger(questionSetId) || questionSetId <= 0) {
      throw new BadRequestException('questionSetId must be a positive integer');
    }

    // One transaction, so the sets of an assessment can never be left half
    // replaced: either every set that held the question changes, or none does.
    return this.db.transaction(async (tx) => {
      const [target] = await tx
        .select({
          isCommon: aiAssessmentQuestions.isCommon,
          aiAssessmentId: aiAssessmentQuestionSets.aiAssessmentId,
          orgId: zuvyBootcampsRO.organizationId,
          wizardStep: aiAssessment.wizardStep,
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          aiAssessmentQuestionSets,
          eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
        )
        .innerJoin(
          aiAssessment,
          eq(aiAssessment.id, aiAssessmentQuestionSets.aiAssessmentId),
        )
        .innerJoin(
          zuvyBootcampsRO,
          eq(zuvyBootcampsRO.id, aiAssessment.bootcampId),
        )
        .where(
          and(
            eq(aiAssessmentQuestions.questionSetId, questionSetId),
            eq(aiAssessmentQuestions.questionId, oldQuestionId),
          ),
        )
        .limit(1);

      // A set of another org is not found, exactly as one that does not
      // exist is not: this route took any set's id from any staff member.
      if (!target || target.orgId !== orgId) {
        throw new NotFoundException('Question not found in the requested set');
      }
      const byWizard = target.wizardStep !== null;
      if (byWizard) {
        // Read under the row lock every wizard edit takes, so a build or a
        // publish waits for this swap and this swap for them. One table only:
        // Postgres refuses the lock clause on this schema's joined reads.
        const [assessment] = await tx
          .select({
            status: aiAssessment.status,
            startDatetime: aiAssessment.startDatetime,
            endDatetime: aiAssessment.endDatetime,
            deletedAt: aiAssessment.deletedAt,
          })
          .from(aiAssessment)
          .where(eq(aiAssessment.id, target.aiAssessmentId))
          .limit(1)
          .for('update');
        if (!assessment || assessment.deletedAt) {
          throw new NotFoundException(
            'Question not found in the requested set',
          );
        }
        // Students may be mid-attempt on the sets as they stand.
        if (isLocked(displayStatusOf(assessment))) {
          throw fail(
            409,
            'ASSESSMENT_LIVE_LOCKED',
            'Editing is locked once an assessment goes live.',
          );
        }
      }

      // Which sets change.
      //
      // A common question sits in every set of the assessment, so it is the
      // same question for every student whatever their level. Replacing it in
      // the one set an instructor happened to be looking at - which is all
      // this used to do - left the old question in the other five, and
      // students at those levels went on seeing a question the instructor
      // believed was gone. A question that is not common belongs to one set
      // only, and only that set changes.
      let setIds = [questionSetId];
      if (target.isCommon) {
        const holding = await tx
          .select({ setId: aiAssessmentQuestions.questionSetId })
          .from(aiAssessmentQuestions)
          .innerJoin(
            aiAssessmentQuestionSets,
            eq(
              aiAssessmentQuestionSets.id,
              aiAssessmentQuestions.questionSetId,
            ),
          )
          .where(
            and(
              eq(
                aiAssessmentQuestionSets.aiAssessmentId,
                target.aiAssessmentId,
              ),
              eq(aiAssessmentQuestions.questionId, oldQuestionId),
              eq(aiAssessmentQuestions.isCommon, true),
            ),
          );
        setIds = [...new Set([questionSetId, ...holding.map((h) => h.setId)])];
      }

      // A set may hold a question once. The replacement already being in any
      // of the sets about to change - as another set's own question, say -
      // would put it there twice. A wizard assessment holds a question in
      // one place only: in every set as a common one, or in one set as that
      // set's own. So there, any set of the assessment holding it clashes.
      const clashes = await tx
        .select({ setId: aiAssessmentQuestions.questionSetId })
        .from(aiAssessmentQuestions)
        .innerJoin(
          aiAssessmentQuestionSets,
          eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
        )
        .where(
          and(
            byWizard
              ? eq(
                  aiAssessmentQuestionSets.aiAssessmentId,
                  target.aiAssessmentId,
                )
              : inArray(aiAssessmentQuestions.questionSetId, setIds),
            eq(aiAssessmentQuestions.questionId, newQuestionId),
          ),
        );

      if (clashes.some((c) => c.setId === questionSetId)) {
        throw new BadRequestException(
          'Replacement question already exists in the set',
        );
      }
      if (clashes.length > 0) {
        const where = [...new Set(clashes.map((c) => c.setId))].join(', ');
        throw new BadRequestException(
          byWizard
            ? 'Replacement question is already in another set of this ' +
              'assessment, and a question may be in only one place in it ' +
              `(question set ids: ${where}). Choose a different replacement.`
            : 'Replacement question already exists in another set of this ' +
              'assessment, and the question being replaced is common to every ' +
              `set, so it would appear twice there (question set ids: ${where}). ` +
              'Choose a different replacement.',
        );
      }

      // The replacement must be the org's own question too.
      const shown = {
        id: zuvyQuestions.id,
        question: zuvyQuestions.question,
        topicName: zuvyQuestions.topicName,
        difficulty: zuvyQuestions.difficulty,
      };
      const [replacementQuestion] = await tx
        .select(shown)
        .from(zuvyQuestions)
        .where(
          and(
            eq(zuvyQuestions.id, newQuestionId),
            eq(zuvyQuestions.orgId, orgId),
          ),
        )
        .limit(1);
      if (!replacementQuestion) {
        throw new NotFoundException('Replacement question not found');
      }

      const [replacedQuestion] = await tx
        .select(shown)
        .from(zuvyQuestions)
        .where(eq(zuvyQuestions.id, oldQuestionId))
        .limit(1);

      // The wizard built every set to its table's mix of topics and
      // difficulties; a swap of another kind would quietly change it.
      const difficultyOf = (q?: { difficulty: string | null }) =>
        (q?.difficulty ?? '').trim().toLowerCase();
      if (
        byWizard &&
        (topicNameKey(replacementQuestion.topicName) !==
          topicNameKey(replacedQuestion?.topicName) ||
          difficultyOf(replacementQuestion) !== difficultyOf(replacedQuestion))
      ) {
        throw fail(
          400,
          'REPLACEMENT_MISMATCH',
          `The replacement must be a ${difficultyOf(replacedQuestion)} question ` +
            `of "${replacedQuestion?.topicName}", like the one it replaces, so ` +
            'every set keeps its mix.',
          {
            topicName: replacedQuestion?.topicName,
            difficulty: replacedQuestion?.difficulty,
          },
        );
      }

      const updated = await tx
        .update(aiAssessmentQuestions)
        .set({ questionId: newQuestionId, updatedAt: sql`now()` } as any)
        .where(
          and(
            inArray(aiAssessmentQuestions.questionSetId, setIds),
            eq(aiAssessmentQuestions.questionId, oldQuestionId),
          ),
        )
        .returning();
      // A build that committed while this waited for the lock replaced the
      // sets this read: the question is no longer in the requested set.
      if (updated.length === 0) {
        throw new NotFoundException('Question not found in the requested set');
      }

      // The requested set's row first, so a caller reading the response as it
      // did before - one row - still gets the row it asked about.
      const row =
        updated.find((r) => r.questionSetId === questionSetId) ?? updated[0];

      return {
        ...row,
        replacedQuestionId: oldQuestionId,
        replacementQuestionId: newQuestionId,
        replacedQuestion,
        replacementQuestion,
        setsUpdated: updated.length,
        updatedQuestionSetIds: updated.map((r) => r.questionSetId),
      };
    });
  }
}
