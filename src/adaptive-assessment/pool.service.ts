import { Inject, Injectable } from '@nestjs/common';
import { and, asc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { DRIZZLE_DB } from 'src/db/constant';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { topic } from 'src/topic/db/topic.schema';
import { topicNameKey } from 'src/topic/topic-name.util';
import { AssessmentRow } from './adaptive-access.service';
import { fail } from './errors';
import {
  Candidate,
  assignQuestions,
  cellKey,
  mixProblems,
} from './pool-builder.util';
import {
  ADAPTIVE_SETS,
  BASELINE_SET,
  DIFFICULTIES,
  Difficulty,
  DifficultyCounts,
  TopicAvailability,
  TopicDistribution,
  checkPool,
  levelSignalProblems,
  planPool,
  proposeDistribution,
  setCountFor,
  shortageAsGenerationCounts,
} from './pool-plan.util';

/** First key of the advisory lock taken for a module; the module is the second. */
const MODULE_LOCK_NAMESPACE = 7302;

export type Tx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

/**
 * Makes work on one module's assessments take turns, for the length of the
 * transaction.
 *
 * Two things decide by looking at the module's other assessments: whether a
 * new one is the Baseline, and which questions a build should prefer. Two of
 * either running at once would each miss what the other was about to save.
 * The lock is released when the transaction ends, however it ends, and work
 * on different modules does not wait.
 */
export async function lockModule(tx: Tx, moduleId: number | null) {
  if (moduleId === null) return;
  await tx.execute(
    sql`select pg_advisory_xact_lock(${MODULE_LOCK_NAMESPACE}::int4, ${moduleId}::int4)`,
  );
}

const isDifficulty = (value: string): value is Difficulty =>
  (DIFFICULTIES as readonly string[]).includes(value);

/** A topic of a question, compared as topics are everywhere: trimmed, lowercased. */
const topicKeySql = sql<string>`lower(trim(${zuvyQuestions.topicName}))`;
const difficultySql = sql<string>`lower(trim(${zuvyQuestions.difficulty}))`;

/**
 * The question pool of an assessment: what the bank holds for it, whether
 * that is enough, and the sets built from it.
 *
 * The arithmetic is in pool-plan.util and the choice of questions in
 * pool-builder.util. This fetches what they need and stores what they decide.
 */
@Injectable()
export class PoolService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase) {}

  /**
   * The org's topics for these ids, in the order asked for.
   *
   * A topic is named by its id and the name is always read from the org's
   * own list, so a request can neither reach another org's topic nor spell
   * one in a way the bank would not match.
   */
  async resolveTopics(
    orgId: number,
    topicIds: number[],
  ): Promise<Array<{ topicId: number; topicName: string }>> {
    const ids = [...new Set(topicIds)];
    if (ids.length !== topicIds.length) {
      throw fail(400, 'TOPIC_REPEATED', 'A topic is listed more than once.');
    }
    const rows = ids.length
      ? await this.db
          .select({ id: topic.id, name: topic.name })
          .from(topic)
          .where(and(eq(topic.orgId, orgId), inArray(topic.id, ids)))
      : [];
    const byId = new Map(rows.map((r) => [r.id, r.name]));
    const missing = ids.filter((id) => !byId.has(id));
    if (missing.length > 0) {
      throw fail(
        400,
        'TOPIC_NOT_FOUND',
        `Topic ${missing.join(', ')} is not in your organization's topic list.`,
        { topicIds: missing },
      );
    }
    // Questions belong to a topic by its name, so two topics of one name
    // are one pile of questions asked for twice: each row would look fully
    // stocked and the sets could not be built from them.
    const seen = new Map<string, number>();
    for (const id of ids) {
      const key = topicNameKey(byId.get(id)!);
      const other = seen.get(key);
      if (other !== undefined) {
        throw fail(
          400,
          'TOPIC_REPEATED',
          `Topics ${other} and ${id} are both named "${byId.get(id)}". Choose one of them.`,
          { topicIds: [other, id] },
        );
      }
      seen.set(key, id);
    }
    return ids.map((id) => ({ topicId: id, topicName: byId.get(id)! }));
  }

  /** How many questions the org's bank holds for each topic, by difficulty. */
  async availability(
    orgId: number,
    topics: Array<{ topicId: number | null; topicName: string }>,
  ): Promise<TopicAvailability[]> {
    const keys = [...new Set(topics.map((t) => topicNameKey(t.topicName)))];
    const rows = keys.length
      ? await this.db
          .select({
            topicKey: topicKeySql,
            difficulty: difficultySql,
            count: sql<number>`count(*)::int`,
          })
          .from(zuvyQuestions)
          .where(
            and(eq(zuvyQuestions.orgId, orgId), inArray(topicKeySql, keys)),
          )
          .groupBy(topicKeySql, difficultySql)
      : [];

    const counts = new Map<string, DifficultyCounts>();
    for (const row of rows) {
      if (!row.difficulty || !isDifficulty(row.difficulty)) continue;
      const entry = counts.get(row.topicKey) ?? { easy: 0, medium: 0, hard: 0 };
      entry[row.difficulty] += Number(row.count);
      counts.set(row.topicKey, entry);
    }
    return topics.map((t) => ({
      topicId: t.topicId,
      topicName: t.topicName,
      ...(counts.get(topicNameKey(t.topicName)) ?? {
        easy: 0,
        medium: 0,
        hard: 0,
      }),
    }));
  }

  /**
   * A table checked against the bank, in the shape the wizard shows it:
   * needs, has and short per cell, a status per topic, and what to generate
   * to cover the shortage.
   */
  async check(
    assessment: Pick<AssessmentRow, 'totalNumberOfQuestions' | 'isBaseline'>,
    orgId: number,
    distribution: TopicDistribution[],
  ) {
    const result = checkPool(
      distribution,
      assessment.totalNumberOfQuestions,
      await this.availability(
        orgId,
        distribution.map((d) => ({
          topicId: d.topicId ?? null,
          topicName: d.topicName,
        })),
      ),
      setCountFor(assessment.isBaseline),
    );

    const cell = (c: (typeof result.cells)[number]) => ({
      perSet: c.perSet,
      needs: c.needs,
      has: c.has,
      short: c.short,
    });
    return {
      sets: result.sets,
      questionsPerSet: result.perSet,
      totalPerSet: result.totalPerSet,
      totalMatches: result.totalMatches,
      common: result.common,
      unique: result.unique,
      poolSize: result.poolSize,
      mixPerSet: result.mixPerSet,
      topics: result.topics.map((t) => ({
        topicId: t.topicId,
        topicName: t.topicName,
        perSet: t.perSet,
        status: t.status,
        short: t.short,
        cells: {
          easy: cell(t.cells.easy),
          medium: cell(t.cells.medium),
          hard: cell(t.cells.hard),
        },
      })),
      shortages: result.shortages,
      totalShort: result.totalShort,
      canBuild: result.canBuild,
      /** What "Generate missing questions" asks for, and its minimums. */
      generationPrefill: shortageAsGenerationCounts(result.shortages),
    };
  }

  /** The table proposed for these topics, with its check. */
  async propose(
    assessment: Pick<AssessmentRow, 'totalNumberOfQuestions' | 'isBaseline'>,
    orgId: number,
    topicIds: number[],
  ) {
    const topics = await this.resolveTopics(orgId, topicIds);
    const distribution = proposeDistribution(
      await this.availability(orgId, topics),
      assessment.totalNumberOfQuestions,
    );
    return {
      distribution,
      check: await this.check(assessment, orgId, distribution),
    };
  }

  /**
   * Builds the assessment's sets from its saved table.
   *
   * Everything happens in the caller's transaction, which holds the lock on
   * the assessment, so an assessment has its old sets or its new ones and
   * never half of each. Builds in one module take turns:
   * each prefers questions no other assessment in the module uses, and two
   * running at once would each miss what the other was about to take.
   *
   * The bank is checked again here, inside the transaction, rather than
   * trusting the check the wizard showed: a question may have been removed
   * since.
   */
  async build(tx: Tx, assessment: AssessmentRow, orgId: number) {
    const distribution = assessment.questionDistribution ?? [];
    if (distribution.length === 0) {
      throw fail(
        409,
        'DISTRIBUTION_MISSING',
        'Save the question distribution before building the pool.',
      );
    }

    const setDefs = assessment.isBaseline ? [BASELINE_SET] : ADAPTIVE_SETS;
    const plan = planPool(
      distribution,
      assessment.totalNumberOfQuestions,
      setDefs.length,
    );
    if (!plan.totalMatches) {
      throw fail(
        409,
        'DISTRIBUTION_TOTAL_MISMATCH',
        `The table adds up to ${plan.totalPerSet} questions per set, not ${plan.perSet}.`,
        { totalPerSet: plan.totalPerSet, questionsPerSet: plan.perSet },
      );
    }
    if (!assessment.isBaseline) {
      const problems = levelSignalProblems(assessment.levelSignal ?? []);
      if (problems.length > 0) {
        throw fail(409, 'LEVEL_SIGNAL_INVALID', problems[0], { problems });
      }
    }

    await lockModule(tx, assessment.moduleId);

    const candidates = await this.candidates(
      tx,
      assessment,
      orgId,
      distribution,
    );
    const { placed, shortages } = assignQuestions(
      plan.cells,
      candidates,
      setDefs,
    );
    if (shortages.length > 0) {
      throw fail(409, 'POOL_SHORT', 'Not enough questions to build the sets.', {
        shortages,
        totalShort: shortages.reduce((sum, s) => sum + s.short, 0),
      });
    }

    // "Checking difficulty mix per set": every set must hold the table's
    // count for each topic and difficulty, and no question twice.
    const problems = mixProblems(plan.cells, candidates, setDefs, placed);
    if (problems.length > 0) {
      throw fail(409, 'POOL_MIX_MISMATCH', problems[0], { problems });
    }

    const oldSets = await tx
      .select({ id: aiAssessmentQuestionSets.id })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessment.id));
    if (oldSets.length > 0) {
      await tx.delete(aiAssessmentQuestions).where(
        inArray(
          aiAssessmentQuestions.questionSetId,
          oldSets.map((s) => s.id),
        ),
      );
      await tx
        .delete(aiAssessmentQuestionSets)
        .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessment.id));
    }

    // Inserted in order, so the ids rise from A+ to E as the design shows
    // them ("Set #61 to #66 (A+ to E)").
    const sets = await tx
      .insert(aiAssessmentQuestionSets)
      .values(
        setDefs.map((s) => ({
          aiAssessmentId: assessment.id,
          setIndex: s.setIndex,
          label: s.label,
          levelCode: s.levelCode,
          status: 'generated',
        })),
      )
      .returning({
        id: aiAssessmentQuestionSets.id,
        setIndex: aiAssessmentQuestionSets.setIndex,
        levelCode: aiAssessmentQuestionSets.levelCode,
      });
    const setIdByIndex = new Map(sets.map((s) => [s.setIndex, s.id]));

    await tx.insert(aiAssessmentQuestions).values(
      placed.map((p) => ({
        questionSetId: setIdByIndex.get(p.setIndex)!,
        questionId: p.questionId,
        isCommon: p.isCommon,
        position: p.position,
      })),
    );

    const now = new Date().toISOString();
    await tx
      .update(aiAssessment)
      .set({
        poolStatus: 'built',
        poolBuiltAt: now,
        wizardStep: Math.max(assessment.wizardStep ?? 1, 4),
        updatedAt: now,
      })
      .where(eq(aiAssessment.id, assessment.id));

    return {
      assessmentId: assessment.id,
      // The three lines of the "Building your question pool" screen.
      steps: [
        { key: 'common_picked', done: true, count: plan.common },
        { key: 'unique_assigned', done: true, perSet: plan.unique },
        { key: 'mix_checked', done: true, mixPerSet: plan.mixPerSet },
      ],
      sets: [...sets]
        .sort((a, b) => a.setIndex - b.setIndex)
        .map((s) => ({ id: s.id, levelCode: s.levelCode })),
    };
  }

  /**
   * The org's questions for each cell of the table, marked where another
   * assessment of the same module already uses them.
   */
  private async candidates(
    tx: Tx,
    assessment: AssessmentRow,
    orgId: number,
    distribution: TopicDistribution[],
  ): Promise<Map<string, Candidate[]>> {
    const keys = [
      ...new Set(distribution.map((d) => topicNameKey(d.topicName))),
    ];
    const [questions, used] = await Promise.all([
      tx
        .select({
          id: zuvyQuestions.id,
          topicKey: topicKeySql,
          difficulty: difficultySql,
          levelId: zuvyQuestions.levelId,
        })
        .from(zuvyQuestions)
        .where(and(eq(zuvyQuestions.orgId, orgId), inArray(topicKeySql, keys))),
      assessment.moduleId === null
        ? []
        : tx
            .selectDistinct({ questionId: aiAssessmentQuestions.questionId })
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
                eq(aiAssessment.moduleId, assessment.moduleId),
                ne(aiAssessment.id, assessment.id),
                isNull(aiAssessment.deletedAt),
              ),
            ),
    ]);

    const usedIds = new Set(used.map((u) => u.questionId));
    const byCell = new Map<string, Candidate[]>();
    for (const q of questions) {
      if (!q.difficulty) continue;
      const key = cellKey(q.topicKey, q.difficulty);
      if (!byCell.has(key)) byCell.set(key, []);
      byCell.get(key)!.push({
        id: q.id,
        levelId: q.levelId,
        usedElsewhere: usedIds.has(q.id),
      });
    }
    return byCell;
  }

  /** The built sets' ids by level, strongest first; empty when none are built. */
  async setIds(
    assessmentId: number,
  ): Promise<Array<{ id: number; levelCode: string | null }>> {
    return this.db
      .select({
        id: aiAssessmentQuestionSets.id,
        levelCode: aiAssessmentQuestionSets.levelCode,
      })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessmentId))
      .orderBy(asc(aiAssessmentQuestionSets.setIndex));
  }

  /**
   * The sets for review: for each, the common questions and its own, with
   * the text of each correct answer.
   */
  async review(assessment: AssessmentRow) {
    if (assessment.poolStatus !== 'built') {
      throw fail(
        409,
        'POOL_NOT_BUILT',
        assessment.poolStatus === 'stale'
          ? 'The assessment changed after its sets were built. Build the pool again.'
          : 'Build the pool to see the sets.',
        { poolStatus: assessment.poolStatus },
      );
    }

    const rows = await this.db
      .select({
        setId: aiAssessmentQuestionSets.id,
        setIndex: aiAssessmentQuestionSets.setIndex,
        levelCode: aiAssessmentQuestionSets.levelCode,
        position: aiAssessmentQuestions.position,
        isCommon: aiAssessmentQuestions.isCommon,
        questionId: zuvyQuestions.id,
        question: zuvyQuestions.question,
        topicName: zuvyQuestions.topicName,
        difficulty: zuvyQuestions.difficulty,
        options: zuvyQuestions.options,
        correctOption: zuvyQuestions.correctOption,
      })
      .from(aiAssessmentQuestionSets)
      .innerJoin(
        aiAssessmentQuestions,
        eq(aiAssessmentQuestions.questionSetId, aiAssessmentQuestionSets.id),
      )
      .innerJoin(
        zuvyQuestions,
        eq(zuvyQuestions.id, aiAssessmentQuestions.questionId),
      )
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, assessment.id))
      .orderBy(
        asc(aiAssessmentQuestionSets.setIndex),
        asc(aiAssessmentQuestions.position),
      );

    type ReviewQuestion = {
      position: number;
      questionId: number;
      question: string;
      topicName: string;
      difficulty: string | null;
      options: unknown;
      correctOption: number;
      answer: string | null;
    };
    const sets = new Map<
      number,
      {
        id: number;
        levelCode: string | null;
        common: ReviewQuestion[];
        unique: ReviewQuestion[];
      }
    >();
    for (const r of rows) {
      if (!sets.has(r.setId)) {
        sets.set(r.setId, {
          id: r.setId,
          levelCode: r.levelCode,
          common: [],
          unique: [],
        });
      }
      const options = (r.options ?? {}) as Record<string, unknown>;
      const answer = options[String(r.correctOption)];
      (r.isCommon ? sets.get(r.setId)!.common : sets.get(r.setId)!.unique).push(
        {
          position: r.position,
          questionId: r.questionId,
          question: r.question,
          topicName: r.topicName,
          difficulty: r.difficulty,
          options: r.options,
          correctOption: r.correctOption,
          answer: typeof answer === 'string' ? answer : null,
        },
      );
    }

    const list = [...sets.values()];
    const first = list[0];
    const mixPerSet: DifficultyCounts = { easy: 0, medium: 0, hard: 0 };
    for (const q of first ? [...first.common, ...first.unique] : []) {
      const difficulty = (q.difficulty ?? '').trim().toLowerCase();
      if (isDifficulty(difficulty)) mixPerSet[difficulty] += 1;
    }
    return {
      summary: {
        sets: list.length,
        questionsPerSet: first ? first.common.length + first.unique.length : 0,
        common: first?.common.length ?? 0,
        unique: first?.unique.length ?? 0,
        mixPerSet,
      },
      sets: list,
    };
  }
}
