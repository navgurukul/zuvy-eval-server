import {
  BadRequestException,
  Injectable,
  NotFoundException,
  Inject,
} from '@nestjs/common';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, desc, eq, inArray, ne, notInArray, sql } from 'drizzle-orm';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import {
  questionIndexOutbox,
  zuvyQuestions,
} from './schema/zuvy-questions.schema';
import { CreateQuestionDto } from './dto/create-question.dto';
import { UpdateQuestionDto } from './dto/update-question.dto';
import { topicNameEquals, normalizeTopicName } from 'src/topic/topic-name.util';

@Injectable()
export class QuestionsCrudService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase) {}

  async create(orgId: number, dto: CreateQuestionDto) {
    if (!orgId) {
      throw new BadRequestException('orgId is required');
    }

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
      difficulty ? eq(zuvyQuestions.difficulty, difficulty) : undefined,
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

    const data = await this.db
      .select()
      .from(zuvyQuestions)
      .where(whereClause as any)
      .orderBy(desc(zuvyQuestions.createdAt))
      .limit(safeLimit)
      .offset(offset);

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

    const [row] = await this.db
      .delete(zuvyQuestions)
      .where(and(eq(zuvyQuestions.id, id), eq(zuvyQuestions.orgId, orgId)))
      .returning({ id: zuvyQuestions.id });

    if (!row) {
      throw new NotFoundException('Question not found');
    }

    return row;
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

    const existingSetQuestions = await this.db
      .select({ questionId: aiAssessmentQuestions.questionId })
      .from(aiAssessmentQuestions)
      .where(eq(aiAssessmentQuestions.questionSetId, params.questionSetId));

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
  ) {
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
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          aiAssessmentQuestionSets,
          eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
        )
        .where(
          and(
            eq(aiAssessmentQuestions.questionSetId, questionSetId),
            eq(aiAssessmentQuestions.questionId, oldQuestionId),
          ),
        )
        .limit(1);

      if (!target) {
        throw new NotFoundException('Question not found in the requested set');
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
      // would put it there twice.
      const clashes = await tx
        .select({ setId: aiAssessmentQuestions.questionSetId })
        .from(aiAssessmentQuestions)
        .where(
          and(
            inArray(aiAssessmentQuestions.questionSetId, setIds),
            eq(aiAssessmentQuestions.questionId, newQuestionId),
          ),
        );

      if (clashes.some((c) => c.setId === questionSetId)) {
        throw new BadRequestException(
          'Replacement question already exists in the set',
        );
      }
      if (clashes.length > 0) {
        throw new BadRequestException(
          'Replacement question already exists in another set of this ' +
            'assessment, and the question being replaced is common to every ' +
            `set, so it would appear twice there (question set ids: ${[
              ...new Set(clashes.map((c) => c.setId)),
            ].join(', ')}). Choose a different replacement.`,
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

      const [[replacedQuestion], [replacementQuestion]] = await Promise.all([
        tx
          .select({ id: zuvyQuestions.id, question: zuvyQuestions.question })
          .from(zuvyQuestions)
          .where(eq(zuvyQuestions.id, oldQuestionId))
          .limit(1),
        tx
          .select({ id: zuvyQuestions.id, question: zuvyQuestions.question })
          .from(zuvyQuestions)
          .where(eq(zuvyQuestions.id, newQuestionId))
          .limit(1),
      ]);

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
