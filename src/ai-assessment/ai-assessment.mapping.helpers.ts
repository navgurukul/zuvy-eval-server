import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { and, eq, inArray, ne, sql } from 'drizzle-orm';
import { DRIZZLE_DB } from 'src/db/constant';
import {
  aiAssessment,
  inOrg,
  madeByEarlierFlow,
} from 'src/db/schema/ai-assessment';
import { aiAssessmentQuestionSets } from './ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from './ai-assessment.questions.schema';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { EmbeddingsService } from 'src/llm/embeddings.service';
import { VectorService } from 'src/vector/vector.service';
import { TopicService } from 'src/topic/topic.service';
import { topic } from 'src/topic/db/topic.schema';
import {
  normalizeTopicName,
  topicNameEquals,
  topicNameKey,
} from 'src/topic/topic-name.util';

export type Tx = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

export type MapQuestionsContext = {
  orgId: number;
  authorization?: string;
};

const QDRANT_QUESTIONS_COLLECTION = 'QUESTIONS';

export const SAFETY_FACTOR = 2;

export const SET_DEFINITIONS = [
  { setIndex: 1, label: 'SET_E', levelCode: 'E', questionLevelId: 'E' },
  { setIndex: 2, label: 'SET_D', levelCode: 'D', questionLevelId: 'D' },
  { setIndex: 3, label: 'SET_C', levelCode: 'C', questionLevelId: 'C' },
  { setIndex: 4, label: 'SET_B', levelCode: 'B', questionLevelId: 'B' },
  { setIndex: 5, label: 'SET_A', levelCode: 'A', questionLevelId: 'A' },
  { setIndex: 6, label: 'SET_A_PLUS', levelCode: 'A+', questionLevelId: 'A+' },
] as const;

/**
 * How many candidates mapping looks at, per topic, for each one it keeps.
 *
 * Mapping used to keep exactly the closest matches to the assessment. Two
 * assessments on the same topic have nearly the same query, so they got nearly
 * the same questions, and students met questions in one assessment that they
 * had already answered in an earlier one. Looking further down the list gives
 * mapping questions that no other assessment uses to choose from. Every
 * candidate still comes from the assessment's own topics.
 */
export const FRESHNESS_OVERFETCH = 3;

/** An upper bound on one topic's search, however large the assessment. */
const MAX_CANDIDATES_PER_TOPIC = 2000;

/** First key of the advisory lock taken while mapping; the bootcamp is the second. */
const MAPPING_LOCK_NAMESPACE = 7301;

/** Where a question is already used, besides the assessment being mapped. */
export type QuestionUse = 'this-bootcamp' | 'other-bootcamp';

/**
 * Orders question ids freshest first: questions no other assessment uses, then
 * ones used only in other bootcamps' assessments, then ones another assessment
 * in this bootcamp uses - which its students may already have answered.
 *
 * Stable, so within each group the search's own order - closest match first -
 * is kept. Nothing is dropped: a question that has been used is still chosen
 * when the topic has nothing fresher.
 */
export function rankFreshFirst(
  ids: number[],
  use: ReadonlyMap<number, QuestionUse>,
): number[] {
  const rank = (id: number) => {
    const u = use.get(id);
    if (u === 'this-bootcamp') return 2;
    if (u === 'other-bootcamp') return 1;
    return 0;
  };
  return ids
    .map((id, index) => ({ id, index, rank: rank(id) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((c) => c.id);
}

/**
 * Takes one id from each list in turn.
 *
 * The sets are filled from the front of the mapped list - the common questions
 * are its first 40%, and each level takes the earliest questions of the
 * difficulties it needs. That list used to be every question of the first
 * topic, then every question of the second, so the common questions and most
 * of each set came from the first topic or two. Taking topics in turn makes
 * every part of the list cover all of them.
 */
export function interleave(lists: number[][]): number[] {
  const out: number[] = [];
  const longest = lists.reduce((max, l) => Math.max(max, l.length), 0);
  for (let i = 0; i < longest; i++) {
    for (const list of lists) {
      if (i < list.length) out.push(list[i]);
    }
  }
  return out;
}

/** What mapping needs to prefer questions no other assessment uses. */
export type FreshnessScope = {
  tx: Tx;
  aiAssessmentId: number;
  bootcampId: number | null;
};

@Injectable()
export class AiAssessmentMappingHelpers {
  private readonly logger = new Logger(AiAssessmentMappingHelpers.name);

  /**
   * Settles once the topic index has been confirmed this process; cleared on
   * failure so the next mapping tries again rather than giving up for good.
   */
  private topicIndexReady: Promise<void> | null = null;

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly embeddingsService: EmbeddingsService,
    private readonly vectorService: VectorService,
    private readonly topicService: TopicService,
  ) {}

  // ─── Load & validate ───────────────────────────────────────────────

  async loadAssessment(tx: Tx, aiAssessmentId: number, orgId: number | null) {
    const [assessment] = await tx
      .select()
      .from(aiAssessment)
      // The redesign builds its own sets; mapping one of its assessments
      // here would replace them, live or not.
      .where(
        and(
          eq(aiAssessment.id, aiAssessmentId),
          madeByEarlierFlow(),
          inOrg(orgId),
        ),
      )
      .limit(1);

    if (!assessment) {
      throw new NotFoundException(
        `AI assessment with id=${aiAssessmentId} not found`,
      );
    }
    if (
      !assessment.totalNumberOfQuestions ||
      assessment.totalNumberOfQuestions <= 0
    ) {
      throw new BadRequestException(
        'totalNumberOfQuestions must be > 0 to map questions',
      );
    }
    return assessment;
  }

  // ─── Idempotent cleanup ────────────────────────────────────────────

  async clearExistingSets(tx: Tx, aiAssessmentId: number) {
    const existingSets = await tx
      .select({ id: aiAssessmentQuestionSets.id })
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));

    if (existingSets.length > 0) {
      const setIds = existingSets.map((s) => s.id);
      await tx
        .delete(aiAssessmentQuestions)
        .where(inArray(aiAssessmentQuestions.questionSetId, setIds));
      await tx
        .delete(aiAssessmentQuestionSets)
        .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));
    }

    await tx
      .update(aiAssessment)
      .set({ publishedAt: null, updatedAt: new Date().toISOString() } as any)
      .where(eq(aiAssessment.id, aiAssessmentId));
  }

  // ─── Baseline detection ────────────────────────────────────────────

  async checkIsBaseline(tx: Tx, assessment: any): Promise<boolean> {
    const [first] = await tx
      .select({ id: aiAssessment.id })
      .from(aiAssessment)
      // First among this flow's own: an assessment of the redesign made
      // earlier in the bootcamp does not take the place.
      .where(
        and(
          eq(aiAssessment.bootcampId, assessment.bootcampId),
          madeByEarlierFlow(),
        ),
      )
      .orderBy(aiAssessment.id)
      .limit(1);
    return first?.id === assessment.id;
  }

  // ─── Topic resolution (poolTopics + chapter tags) ──────────────────

  async resolveAssessmentTopicNames(
    assessment: any,
    ctx: MapQuestionsContext,
  ): Promise<string[]> {
    const poolNames = this.normalizeNames(
      (Array.isArray(assessment.poolTopics) ? assessment.poolTopics : []).map(
        (t: { name?: string }) => t?.name,
      ),
    );

    const chapterIds = Array.isArray(assessment.chapterIds)
      ? (assessment.chapterIds as number[]).filter(
          (id) => typeof id === 'number' && Number.isFinite(id),
        )
      : [];

    let chapterTopicNames: string[] = [];
    if (chapterIds.length > 0) {
      const moduleId = assessment.moduleId ?? null;
      if (moduleId == null) {
        this.logger.warn(
          `Assessment id=${assessment.id} has chapterIds but no moduleId; skipping chapter tag resolve`,
        );
      } else if (!ctx.orgId) {
        this.logger.warn(
          `Assessment id=${assessment.id}: orgId missing; skipping chapter tag resolve`,
        );
      } else {
        try {
          const tags = await this.topicService.resolveTagsFromChapterIds(
            ctx.orgId,
            {
              chapterIds,
              bootcampId: assessment.bootcampId,
              moduleId: Number(moduleId),
            },
            ctx.authorization,
          );
          chapterTopicNames = this.normalizeNames(
            (tags ?? []).map((t) => t.topicName),
          );
        } catch (err) {
          this.logger.warn(
            `Failed to resolve chapter tags for assessment id=${assessment.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }

    return this.normalizeNames([...poolNames, ...chapterTopicNames]);
  }

  // ─── Embedding query ───────────────────────────────────────────────

  async buildQueryVector(assessment: any): Promise<number[]> {
    return this.embeddingsService.embed(
      [
        assessment.title ?? '',
        assessment.description ?? '',
        this.audienceToText(assessment.audience),
      ]
        .filter(Boolean)
        .join(' '),
    );
  }

  async buildScopedQueryVector(
    assessment: any,
    topicNames: string[],
  ): Promise<number[]> {
    const audienceText =
      typeof assessment.audience === 'string'
        ? assessment.audience
        : JSON.stringify(assessment.audience ?? '');
    const topicContext =
      topicNames.length > 0
        ? `Topics in scope: ${topicNames.slice(0, 80).join(', ')}`
        : '';

    const queryText = [
      assessment.title ?? '',
      assessment.description ?? '',
      audienceText,
      topicContext,
    ]
      .filter(Boolean)
      .join(' ');

    return this.embeddingsService.embed(queryText);
  }

  // ─── Set size math ─────────────────────────────────────────────────

  calculateSetSizes(totalQuestions: number, isBaseline: boolean) {
    const commonPerSet = Math.round(totalQuestions * 0.4);
    const uniquePerSet = totalQuestions - commonPerSet;
    const distinctNeeded = commonPerSet + uniquePerSet * 6;
    const neededTotal = isBaseline
      ? totalQuestions
      : distinctNeeded * SAFETY_FACTOR;
    return { commonPerSet, uniquePerSet, neededTotal };
  }

  // ─── Vector search ─────────────────────────────────────────────────

  async searchQuestions(
    queryVector: number[],
    limit: number,
    filter?: Record<string, any>,
  ): Promise<number[]> {
    const results = await this.vectorService.search({
      collectionName: QDRANT_QUESTIONS_COLLECTION,
      queryVector,
      limit,
      filter,
    });

    return results
      .map((r) => Number(r.payload?.questionId ?? r.id))
      .filter((id) => Number.isFinite(id));
  }

  /**
   * Makes sure the QUESTIONS collection can be filtered by topic.
   *
   * Mapping is the only search in the service that filters, and it filters on
   * `topic`. Qdrant Cloud refuses a filter on a field with no payload index -
   * "Index required but not found for topic" - and that index was only ever
   * created by a manual, one-time admin endpoint. The indexer creates the
   * collection itself but never its indexes, so a collection that was ever
   * recreated could not be filtered at all, and every mapping failed with a
   * bare 500 while generation, whose searches use no filter, kept working.
   *
   * Creating the index is idempotent and fast on a collection this size, so
   * doing it before the first filtered search makes the problem impossible to
   * reintroduce. It never fails the request: if it cannot be confirmed, the
   * search runs anyway and either works or fails with its own error.
   */
  async ensureTopicFilterIndex(): Promise<void> {
    if (!this.topicIndexReady) {
      this.topicIndexReady = this.vectorService
        .createPayloadIndex(QDRANT_QUESTIONS_COLLECTION, 'topic', 'keyword')
        .catch((err) => {
          this.topicIndexReady = null;
          this.logger.warn(
            `Could not confirm the "topic" index on ${QDRANT_QUESTIONS_COLLECTION}; ` +
              `searching anyway: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
    return this.topicIndexReady;
  }

  /**
   * Search QUESTIONS collection evenly across topic names (no domain filter).
   *
   * With `freshness`, each topic's candidates are ranked freshest first (see
   * rankFreshFirst) before its share is taken.
   */
  async searchTopicScoped(
    queryVector: number[],
    topicNames: string[],
    neededTotal: number,
    orgId?: number,
    freshness?: FreshnessScope,
  ): Promise<number[]> {
    await this.ensureTopicFilterIndex();
    return this.searchEvenlyByTopics(
      queryVector,
      topicNames,
      neededTotal,
      {},
      orgId,
      freshness,
    );
  }

  // ─── Question reuse across assessments ─────────────────────────────

  /**
   * Makes mappings in one bootcamp take turns.
   *
   * Mapping avoids the questions other assessments use by reading their sets.
   * Two assessments in one bootcamp mapped at the same moment would each read
   * the other's sets before either was saved, and could both take the same
   * fresh questions. The lock makes the second wait until the first commits;
   * it is a transaction lock, so it is released however the first one ends.
   * Mappings in different bootcamps do not wait for each other.
   */
  async lockBootcampForMapping(tx: Tx, bootcampId: number | null) {
    if (bootcampId == null) return;
    await tx.execute(
      sql`select pg_advisory_xact_lock(${MAPPING_LOCK_NAMESPACE}::int4, ${bootcampId}::int4)`,
    );
  }

  /**
   * Which of these questions another assessment already uses, and whether
   * that assessment is in this bootcamp. The assessment being mapped is left
   * out, so remapping it does not count its own questions against it.
   *
   * Every assessment counts, published or not: a draft that uses a question
   * now will show it to students once it is published.
   */
  async findQuestionUse(
    tx: Tx,
    questionIds: number[],
    aiAssessmentId: number,
    bootcampId: number | null,
  ): Promise<Map<number, QuestionUse>> {
    const use = new Map<number, QuestionUse>();
    const ids = [...new Set(questionIds)];
    if (ids.length === 0) return use;

    const rows = await tx
      .selectDistinct({
        questionId: aiAssessmentQuestions.questionId,
        bootcampId: aiAssessment.bootcampId,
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
      .where(
        and(
          inArray(aiAssessmentQuestions.questionId, ids),
          ne(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId),
        ),
      );

    for (const row of rows) {
      if (bootcampId != null && row.bootcampId === bootcampId) {
        use.set(row.questionId, 'this-bootcamp');
      } else if (!use.has(row.questionId)) {
        use.set(row.questionId, 'other-bootcamp');
      }
    }
    return use;
  }

  /**
   * How many of the questions just mapped into this assessment other
   * assessments also use - for the response, so the instructor can see when
   * the bank has run short and more questions need generating.
   */
  async summarizeQuestionReuse(
    tx: Tx,
    aiAssessmentId: number,
    bootcampId: number | null,
  ) {
    const rows = await tx
      .selectDistinct({ questionId: aiAssessmentQuestions.questionId })
      .from(aiAssessmentQuestions)
      .innerJoin(
        aiAssessmentQuestionSets,
        eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
      )
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, aiAssessmentId));
    const ids = rows.map((r) => r.questionId);
    const use = await this.findQuestionUse(tx, ids, aiAssessmentId, bootcampId);
    let alreadyInThisBootcamp = 0;
    let alreadyInOtherBootcamps = 0;
    for (const u of use.values()) {
      if (u === 'this-bootcamp') alreadyInThisBootcamp += 1;
      else alreadyInOtherBootcamps += 1;
    }
    return {
      distinctQuestions: ids.length,
      alreadyInThisBootcamp,
      alreadyInOtherBootcamps,
    };
  }

  private async getTopicNameVariants(
    orgId: number | undefined,
    topicName: string,
    // Inside a mapping this is its transaction, so the lookup needs no
    // connection but the one the mapping already holds.
    db: Pick<NodePgDatabase, 'select' | 'selectDistinct'> = this.db,
  ): Promise<string[]> {
    const variants = new Set<string>();
    const trimmed = normalizeTopicName(topicName);
    if (trimmed) variants.add(trimmed);

    const scopedOrgId = orgId;
    if (!scopedOrgId || !trimmed) return [...variants];

    const questionRows = await db
      .selectDistinct({ topicName: zuvyQuestions.topicName })
      .from(zuvyQuestions)
      .where(
        and(
          eq(zuvyQuestions.orgId, scopedOrgId),
          topicNameEquals(zuvyQuestions.topicName, trimmed),
        ),
      );
    for (const row of questionRows) {
      const name = normalizeTopicName(row.topicName);
      if (name) variants.add(name);
    }

    const [ownedTopic] = await db
      .select({ name: topic.name })
      .from(topic)
      .where(
        and(eq(topic.orgId, scopedOrgId), topicNameEquals(topic.name, trimmed)),
      )
      .limit(1);
    if (ownedTopic?.name) variants.add(ownedTopic.name);

    return [...variants];
  }

  private async searchQuestionsForTopicVariants(
    queryVector: number[],
    variants: string[],
    limit: number,
    baseFilter: Record<string, any>,
    seen: Set<number>,
  ): Promise<number[]> {
    const ids: number[] = [];
    for (const variant of variants) {
      const found = await this.searchQuestions(queryVector, limit, {
        ...baseFilter,
        topic: variant,
      });
      for (const id of found) {
        if (!seen.has(id)) {
          seen.add(id);
          ids.push(id);
        }
      }
    }
    return ids;
  }

  private async searchEvenlyByTopics(
    queryVector: number[],
    topicNames: string[],
    totalNeeded: number,
    baseFilter: Record<string, any>,
    orgId?: number,
    freshness?: FreshnessScope,
  ): Promise<number[]> {
    const topics = this.normalizeNames(topicNames);
    if (topics.length === 0 || totalNeeded <= 0) return [];

    // Where each candidate looked at so far is already used.
    const use = new Map<number, QuestionUse>();
    const noteUse = async (ids: number[]) => {
      if (!freshness) return;
      const found = await this.findQuestionUse(
        freshness.tx,
        ids,
        freshness.aiAssessmentId,
        freshness.bootcampId,
      );
      for (const [id, u] of found) use.set(id, u);
    };
    const rank = (ids: number[]) =>
      freshness ? rankFreshFirst(ids, use) : ids;

    const perTopic = this.allocateEvenly(totalNeeded, topics.length);
    const seen = new Set<number>();
    // Each topic's share, and the candidates it found beyond that share.
    const shares: number[][] = [];
    const spares: number[][] = [];
    const deficits: Array<{
      share: number[];
      variants: string[];
      missing: number;
    }> = [];

    for (let i = 0; i < topics.length; i++) {
      const topicName = topics[i];
      const quota = perTopic[i];
      if (quota <= 0) continue;

      const variants = await this.getTopicNameVariants(
        orgId,
        topicName,
        freshness?.tx,
      );
      let found: number[];
      if (!freshness) {
        found = await this.searchQuestionsForTopicVariants(
          queryVector,
          variants,
          quota,
          baseFilter,
          seen,
        );
      } else {
        // Look three times further than the share. If this bootcamp already
        // uses too many of those, keep doubling - up to a bound - so a later
        // assessment gets questions its students have not seen whenever the
        // bank has them, however far down the list they sit. Every candidate
        // is still from this topic.
        found = [];
        let limit = Math.max(
          quota,
          Math.min(quota * FRESHNESS_OVERFETCH, MAX_CANDIDATES_PER_TOPIC),
        );
        for (;;) {
          const batch = await this.searchQuestionsForTopicVariants(
            queryVector,
            variants,
            limit,
            baseFilter,
            seen,
          );
          await noteUse(batch);
          found.push(...batch);
          const notUsedHere = found.filter(
            (id) => use.get(id) !== 'this-bootcamp',
          ).length;
          if (notUsedHere >= quota) break;
          // Fewer results than asked for: the topic has no more questions.
          if (batch.length === 0 || found.length < limit) break;
          if (limit >= MAX_CANDIDATES_PER_TOPIC) break;
          limit = Math.min(limit * 2, MAX_CANDIDATES_PER_TOPIC);
        }
      }
      const ranked = rank(found);
      const share = ranked.slice(0, quota);
      shares.push(share);
      spares.push(ranked.slice(quota));

      if (share.length < quota) {
        deficits.push({ share, variants, missing: quota - share.length });
      }
    }

    for (const deficit of deficits) {
      const extra = await this.searchQuestionsForTopicVariants(
        queryVector,
        deficit.variants,
        Math.max(deficit.missing * 3, deficit.missing),
        baseFilter,
        seen,
      );
      await noteUse(extra);
      deficit.share.push(...rank(extra).slice(0, deficit.missing));
    }

    // A topic short of its share is made up from the others' spares, so a
    // thin topic does not leave the assessment short when others have plenty.
    return [...interleave(shares), ...interleave(spares)].slice(0, totalNeeded);
  }

  private allocateEvenly(total: number, buckets: number): number[] {
    if (buckets <= 0) return [];
    const base = Math.floor(total / buckets);
    const remainder = total % buckets;
    return Array.from(
      { length: buckets },
      (_, i) => base + (i < remainder ? 1 : 0),
    );
  }

  private normalizeNames(values: Array<string | null | undefined>): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const v of values) {
      const t = normalizeTopicName(v);
      if (!t) continue;
      const key = topicNameKey(t);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(t);
    }
    return out;
  }

  private audienceToText(audience: unknown): string {
    return typeof audience === 'string'
      ? audience
      : JSON.stringify(audience ?? '');
  }

  // ─── Baseline set creation ─────────────────────────────────────────

  async createBaselineSet(
    tx: Tx,
    aiAssessmentId: number,
    scopedIds: number[],
    totalQuestions: number,
  ) {
    const [insertedSet] = await tx
      .insert(aiAssessmentQuestionSets)
      .values({
        aiAssessmentId,
        setIndex: 1,
        label: 'BASELINE',
        levelCode: null,
        status: 'generated',
      } as any)
      .returning({ id: aiAssessmentQuestionSets.id });

    const baselineIds = scopedIds.slice(0, totalQuestions);

    const existing = await tx
      .select({ id: zuvyQuestions.id })
      .from(zuvyQuestions)
      .where(inArray(zuvyQuestions.id, baselineIds));

    const existingSet = new Set(existing.map((q) => q.id));
    const finalIds = baselineIds.filter((id) => existingSet.has(id));

    if (finalIds.length > 0) {
      await tx.insert(aiAssessmentQuestions).values(
        finalIds.map((id, idx) => ({
          questionSetId: insertedSet.id,
          questionId: id,
          isCommon: false,
          position: idx + 1,
        })) as any,
      );
    }

    return {
      aiAssessmentId,
      isBaseline: true,
      setsCreated: 1,
      totalQuestionsPerSet: totalQuestions,
    };
  }

  // ─── Non-baseline (6 leveled sets) ─────────────────────────────────

  async createLeveledSets(
    tx: Tx,
    aiAssessmentId: number,
    scopedIds: number[],
    totalQuestions: number,
    commonPerSet: number,
    uniquePerSet: number,
  ) {
    const insertedSets = await tx
      .insert(aiAssessmentQuestionSets)
      .values(
        SET_DEFINITIONS.map((s) => ({
          aiAssessmentId,
          setIndex: s.setIndex,
          label: s.label,
          levelCode: s.levelCode,
          status: 'generated',
        })) as any,
      )
      .returning({
        id: aiAssessmentQuestionSets.id,
        setIndex: aiAssessmentQuestionSets.setIndex,
      });

    const setIdByIndex = new Map<number, number>();
    insertedSets.forEach((s) => setIdByIndex.set(s.setIndex, s.id));

    const candidates = await tx
      .select({
        id: zuvyQuestions.id,
        levelId: zuvyQuestions.levelId,
        difficulty: zuvyQuestions.difficulty,
      })
      .from(zuvyQuestions)
      .where(inArray(zuvyQuestions.id, scopedIds));

    const byId = new Map(
      candidates.map((c) => [
        c.id,
        {
          levelId: (c.levelId as string) ?? null,
          difficulty: (c.difficulty as string) ?? null,
        },
      ]),
    );
    const orderedCandidates = scopedIds
      .map((id, index) => {
        const meta = byId.get(id);
        if (!meta) return null;
        return {
          id,
          index,
          levelId: meta.levelId,
          difficulty: meta.difficulty,
        };
      })
      .filter(Boolean) as Array<{
      id: number;
      index: number;
      levelId: string | null;
      difficulty: string | null;
    }>;

    const commonIds = orderedCandidates.slice(0, commonPerSet).map((c) => c.id);
    const remainingCandidates = orderedCandidates.slice(commonPerSet);

    const commonRows: any[] = [];
    for (const def of SET_DEFINITIONS) {
      const setId = setIdByIndex.get(def.setIndex)!;
      for (let i = 0; i < commonIds.length; i++) {
        commonRows.push({
          questionSetId: setId,
          questionId: commonIds[i],
          isCommon: true,
          position: i + 1,
        });
      }
    }
    if (commonRows.length > 0) {
      await tx.insert(aiAssessmentQuestions).values(commonRows);
    }

    // Every level used to choose its "unique" questions from the same pool
    // without knowing what the levels before it had taken, so neighbouring
    // levels - which want the same difficulties - often ended up with mostly
    // the same questions. Each level now sees which questions the earlier
    // levels hold and takes those only when its difficulty has nothing else
    // left.
    const timesUsed = new Map<number, number>();
    const takenByEarlierSets = new Set<number>();
    for (const def of SET_DEFINITIONS) {
      const setId = setIdByIndex.get(def.setIndex)!;
      const chosen = this.selectUniqueForSet(
        remainingCandidates,
        def.questionLevelId,
        def.levelCode,
        uniquePerSet,
        takenByEarlierSets,
      );
      if (chosen.length < uniquePerSet) {
        this.logger.warn(
          `Not enough unique questions for set=${def.levelCode} (assessment=${aiAssessmentId}); need=${uniquePerSet}, got=${chosen.length}`,
        );
      }
      const reused = chosen.filter((id) => takenByEarlierSets.has(id)).length;
      if (reused > 0) {
        this.logger.warn(
          `set=${def.levelCode} (assessment=${aiAssessmentId}) shares ${reused} of its ${chosen.length} unique questions with an earlier level: ` +
            `the bank has too few questions of the difficulties this level needs`,
        );
      }
      for (const id of chosen) {
        takenByEarlierSets.add(id);
        timesUsed.set(id, (timesUsed.get(id) ?? 0) + 1);
      }

      if (chosen.length > 0) {
        await tx.insert(aiAssessmentQuestions).values(
          chosen.map((id, idx) => ({
            questionSetId: setId,
            questionId: id,
            isCommon: false,
            position: commonPerSet + idx + 1,
          })) as any,
        );
      }
    }

    return {
      aiAssessmentId,
      isBaseline: false,
      setsCreated: SET_DEFINITIONS.length,
      totalQuestionsPerSet: totalQuestions,
      commonPerSet,
      uniquePerSet,
      /** Questions that are "unique" to more than one level's set. */
      sharedBetweenLevels: [...timesUsed.values()].filter((n) => n > 1).length,
    };
  }

  private selectUniqueForSet(
    candidates: Array<{
      id: number;
      index: number;
      levelId: string | null;
      difficulty: string | null;
    }>,
    targetLevelId: string,
    setLevelCode: string,
    uniquePerSet: number,
    /** Questions another level's set already holds; preferred last. */
    takenByOtherSets: ReadonlySet<number> = new Set<number>(),
  ) {
    const quotas = this.getDifficultyQuotasForSet(setLevelCode, uniquePerSet);
    const byDifficulty: Record<'easy' | 'medium' | 'hard', typeof candidates> =
      {
        easy: [],
        medium: [],
        hard: [],
      };

    for (const candidate of candidates) {
      const d = this.normalizeDifficulty(candidate.difficulty);
      if (d) byDifficulty[d].push(candidate);
    }

    const sortByLevelThenIndex = (
      a: { levelId: string | null; index: number },
      b: { levelId: string | null; index: number },
    ) => {
      const aLevelScore = a.levelId === targetLevelId ? 1 : 0;
      const bLevelScore = b.levelId === targetLevelId ? 1 : 0;
      if (aLevelScore !== bLevelScore) return bLevelScore - aLevelScore;
      return a.index - b.index;
    };

    // Within one difficulty, a question no other level holds comes before one
    // that another level already has. Difficulty still decides first: a set
    // reuses another level's question of the right difficulty before it takes
    // a fresh one of the wrong difficulty, because a hard set filled with easy
    // questions for the sake of variety measures the wrong thing.
    const sortFreshThenLevelThenIndex = (
      a: { id: number; levelId: string | null; index: number },
      b: { id: number; levelId: string | null; index: number },
    ) => {
      const aTaken = takenByOtherSets.has(a.id) ? 1 : 0;
      const bTaken = takenByOtherSets.has(b.id) ? 1 : 0;
      if (aTaken !== bTaken) return aTaken - bTaken;
      return sortByLevelThenIndex(a, b);
    };

    (Object.keys(byDifficulty) as Array<'easy' | 'medium' | 'hard'>).forEach(
      (key) => {
        byDifficulty[key].sort(sortFreshThenLevelThenIndex);
      },
    );

    const chosenIds: number[] = [];
    const chosenSet = new Set<number>();
    const takeFromBucket = (bucket: Array<{ id: number }>, count: number) => {
      for (const c of bucket) {
        if (count <= 0) break;
        if (chosenSet.has(c.id)) continue;
        chosenSet.add(c.id);
        chosenIds.push(c.id);
        count -= 1;
      }
      return count;
    };

    for (const key of quotas.order) {
      takeFromBucket(byDifficulty[key], quotas.counts[key]);
    }

    if (chosenIds.length < uniquePerSet) {
      const fallbackRanked = [...candidates].sort((a, b) => {
        const aDifficulty = this.normalizeDifficulty(a.difficulty);
        const bDifficulty = this.normalizeDifficulty(b.difficulty);
        const aDifficultyScore = aDifficulty
          ? quotas.preference[aDifficulty]
          : 0;
        const bDifficultyScore = bDifficulty
          ? quotas.preference[bDifficulty]
          : 0;
        if (aDifficultyScore !== bDifficultyScore)
          return bDifficultyScore - aDifficultyScore;
        return sortFreshThenLevelThenIndex(a, b);
      });
      for (const c of fallbackRanked) {
        if (chosenIds.length >= uniquePerSet) break;
        if (chosenSet.has(c.id)) continue;
        chosenSet.add(c.id);
        chosenIds.push(c.id);
      }
    }

    return chosenIds;
  }

  private getDifficultyQuotasForSet(
    setLevelCode: string,
    uniquePerSet: number,
  ) {
    const profiles: Record<
      string,
      {
        hard: number;
        medium: number;
        easy: number;
        order: Array<'easy' | 'medium' | 'hard'>;
      }
    > = {
      'A+': {
        hard: 0.75,
        medium: 0.2,
        easy: 0.05,
        order: ['hard', 'medium', 'easy'],
      },
      A: {
        hard: 0.55,
        medium: 0.3,
        easy: 0.15,
        order: ['hard', 'medium', 'easy'],
      },
      B: {
        hard: 0.3,
        medium: 0.5,
        easy: 0.2,
        order: ['medium', 'hard', 'easy'],
      },
      C: {
        hard: 0.15,
        medium: 0.45,
        easy: 0.4,
        order: ['medium', 'easy', 'hard'],
      },
      D: {
        hard: 0.05,
        medium: 0.3,
        easy: 0.65,
        order: ['easy', 'medium', 'hard'],
      },
      E: { hard: 0, medium: 0.2, easy: 0.8, order: ['easy', 'medium', 'hard'] },
    };
    const profile = profiles[setLevelCode] ?? profiles.D;

    const raw = {
      hard: profile.hard * uniquePerSet,
      medium: profile.medium * uniquePerSet,
      easy: profile.easy * uniquePerSet,
    };
    const counts = {
      hard: Math.floor(raw.hard),
      medium: Math.floor(raw.medium),
      easy: Math.floor(raw.easy),
    };
    let assigned = counts.hard + counts.medium + counts.easy;
    const remainders = (['hard', 'medium', 'easy'] as const)
      .map((k) => ({ key: k, remainder: raw[k] - Math.floor(raw[k]) }))
      .sort((a, b) => b.remainder - a.remainder);
    let idx = 0;
    while (assigned < uniquePerSet) {
      const key = remainders[idx % remainders.length].key;
      counts[key] += 1;
      assigned += 1;
      idx += 1;
    }

    const preference = {
      hard:
        profile.order[0] === 'hard' ? 3 : profile.order[1] === 'hard' ? 2 : 1,
      medium:
        profile.order[0] === 'medium'
          ? 3
          : profile.order[1] === 'medium'
            ? 2
            : 1,
      easy:
        profile.order[0] === 'easy' ? 3 : profile.order[1] === 'easy' ? 2 : 1,
    } as Record<'easy' | 'medium' | 'hard', number>;

    return { counts, order: profile.order, preference };
  }

  private normalizeDifficulty(
    value: string | null,
  ): 'easy' | 'medium' | 'hard' | null {
    const v = (value ?? '').trim().toLowerCase();
    if (v === 'easy' || v === 'medium' || v === 'hard') return v;
    return null;
  }
}
