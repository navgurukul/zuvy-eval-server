import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AiAssessmentMappingHelpers,
  FRESHNESS_OVERFETCH,
  QuestionUse,
  SET_DEFINITIONS,
  interleave,
  rankFreshFirst,
} from './ai-assessment.mapping.helpers';
import { AiAssessmentMappingService } from './ai-assessment.mapping.service';

/**
 * Students met the same questions in two different assessments, and the six
 * level sets of one assessment shared most of their "unique" questions.
 *
 * Mapping kept only the closest matches to the assessment's query, so two
 * assessments on one topic - whose queries barely differ - got nearly the same
 * questions; and every level chose its own questions from one shared pool
 * without knowing what the levels before it had taken. These pin the fixes:
 * mapping prefers questions no other assessment uses, levels avoid each
 * other's questions, and when the bank runs short it still fills every set and
 * says how much it had to reuse.
 *
 * No database or vector store runs here.
 */

const dialect = new PgDialect();

function chain(result: unknown[], onWhere?: (cond: SQL) => void) {
  const c: Record<string, unknown> = {};
  for (const step of ['from', 'innerJoin', 'limit']) c[step] = () => c;
  c.where = (cond: SQL) => {
    onWhere?.(cond);
    return c;
  };
  c.then = (
    resolve: (v: unknown[]) => unknown,
    reject: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return c;
}

function buildHelpers(search: jest.Mock = jest.fn(() => Promise.resolve([]))) {
  const vectorService = {
    createPayloadIndex: jest.fn(() => Promise.resolve()),
    search,
  };
  const helpers = new AiAssessmentMappingHelpers(
    {} as never,
    {} as never,
    vectorService as never,
    {} as never,
  );
  const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
  (helpers as unknown as { logger: typeof logger }).logger = logger;
  return { helpers, vectorService, logger };
}

describe('rankFreshFirst', () => {
  const use = new Map<number, QuestionUse>([
    [1, 'this-bootcamp'],
    [2, 'other-bootcamp'],
    [4, 'this-bootcamp'],
    [5, 'other-bootcamp'],
  ]);

  it('puts unused questions first and ones this bootcamp has seen last', () => {
    expect(rankFreshFirst([1, 2, 3, 4, 5, 6], use)).toEqual([3, 6, 2, 5, 1, 4]);
  });

  it('keeps the search order within each group, and drops nothing', () => {
    expect(rankFreshFirst([6, 5, 4, 3, 2, 1], use)).toEqual([6, 3, 5, 2, 4, 1]);
    expect(rankFreshFirst([1, 4], use)).toEqual([1, 4]);
    expect(rankFreshFirst([], use)).toEqual([]);
  });
});

describe('interleave', () => {
  it('takes one from each list in turn, however uneven they are', () => {
    expect(interleave([[1, 2, 3], [10], [20, 21]])).toEqual([
      1, 10, 20, 2, 21, 3,
    ]);
    expect(interleave([])).toEqual([]);
    expect(interleave([[], [7]])).toEqual([7]);
  });
});

describe('AiAssessmentMappingHelpers.findQuestionUse', () => {
  it('leaves out the assessment being mapped, so a remap does not count its own questions', async () => {
    const { helpers } = buildHelpers();
    let where: SQL | undefined;
    const tx = {
      selectDistinct: () => chain([], (c) => (where = c)),
    };

    await helpers.findQuestionUse(tx as never, [11, 12], 77, 3);

    const query = dialect.sqlToQuery(where!);
    expect(query.sql).toMatch(/"ai_assessment_id" <> \$\d+/);
    expect(query.params).toContain(77);
    expect(query.params).toEqual(expect.arrayContaining([11, 12]));
  });

  it('marks a question this bootcamp uses as such, even if other bootcamps use it too', async () => {
    const { helpers } = buildHelpers();
    const tx = {
      selectDistinct: () =>
        chain([
          { questionId: 11, bootcampId: 9 },
          { questionId: 11, bootcampId: 3 },
          { questionId: 12, bootcampId: 9 },
        ]),
    };

    const use = await helpers.findQuestionUse(tx as never, [11, 12, 13], 77, 3);

    expect(use.get(11)).toBe('this-bootcamp');
    expect(use.get(12)).toBe('other-bootcamp');
    expect(use.has(13)).toBe(false);
  });

  it('asks nothing for no questions', async () => {
    const { helpers } = buildHelpers();
    const selectDistinct = jest.fn();

    const use = await helpers.findQuestionUse(
      { selectDistinct } as never,
      [],
      77,
      3,
    );

    expect(use.size).toBe(0);
    expect(selectDistinct).not.toHaveBeenCalled();
  });
});

describe('AiAssessmentMappingHelpers.searchTopicScoped with freshness', () => {
  /** Vector hits for each topic, closest first, numbered from `start`. */
  const hits = (start: number, count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: start + i,
      payload: { questionId: start + i },
    }));

  it('looks further down each topic and takes the questions nobody uses first', async () => {
    const search: jest.Mock = jest.fn(() => Promise.resolve(hits(1, 9)));
    const { helpers } = buildHelpers(search);
    // The three closest matches are in other assessments of this bootcamp.
    const tx = {
      selectDistinct: () =>
        chain([
          { questionId: 1, bootcampId: 3 },
          { questionId: 2, bootcampId: 3 },
          { questionId: 3, bootcampId: 3 },
        ]),
    };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint'],
      3,
      undefined,
      {
        tx: tx as never,
        aiAssessmentId: 77,
        bootcampId: 3,
      },
    );

    expect(search.mock.calls[0][0]).toMatchObject({
      limit: 3 * FRESHNESS_OVERFETCH,
      filter: { topic: 'blint' },
    });
    expect(ids).toEqual([4, 5, 6]);
  });

  it('reuses used questions when the topic has nothing fresher, rather than come up short', async () => {
    const search = jest.fn(() => Promise.resolve(hits(1, 4)));
    const { helpers } = buildHelpers(search);
    const tx = {
      selectDistinct: () =>
        chain(
          [1, 2, 3, 4].map((questionId) => ({ questionId, bootcampId: 3 })),
        ),
    };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint'],
      3,
      undefined,
      {
        tx: tx as never,
        aiAssessmentId: 77,
        bootcampId: 3,
      },
    );

    expect(ids).toEqual([1, 2, 3]);
  });

  it('mixes topics through the list instead of putting them one after another', async () => {
    const byTopic: Record<string, Array<{ id: number; payload: object }>> = {
      blint: hits(100, 6),
      wug: hits(200, 6),
    };
    const search = jest.fn((req: { filter: { topic: string } }) =>
      Promise.resolve(byTopic[req.filter.topic]),
    );
    const { helpers } = buildHelpers(search as never);
    const tx = { selectDistinct: () => chain([]) };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint', 'wug'],
      4,
      undefined,
      { tx: tx as never, aiAssessmentId: 77, bootcampId: 3 },
    );

    expect(ids).toEqual([100, 200, 101, 201]);
  });

  it("fills a thin topic's share from the other topics", async () => {
    const byTopic: Record<string, Array<{ id: number; payload: object }>> = {
      blint: hits(100, 1),
      wug: hits(200, 9),
    };
    const search = jest.fn((req: { filter: { topic: string } }) =>
      Promise.resolve(byTopic[req.filter.topic]),
    );
    const { helpers } = buildHelpers(search as never);
    const tx = { selectDistinct: () => chain([]) };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint', 'wug'],
      6,
      undefined,
      { tx: tx as never, aiAssessmentId: 77, bootcampId: 3 },
    );

    expect(ids).toHaveLength(6);
    expect(ids).toContain(100);
    expect(new Set(ids).size).toBe(6);
  });

  it('without freshness, searches exactly each share and asks the database nothing', async () => {
    const search: jest.Mock = jest.fn(() => Promise.resolve(hits(1, 3)));
    const { helpers } = buildHelpers(search);

    const ids = await helpers.searchTopicScoped([0.1], ['blint'], 3);

    expect(search.mock.calls[0][0]).toMatchObject({ limit: 3 });
    expect(ids).toEqual([1, 2, 3]);
  });

  /** A topic of `size` questions; the store returns the closest `limit`. */
  const topicOf = (size: number): jest.Mock =>
    jest.fn((req: { limit: number }) =>
      Promise.resolve(hits(1, Math.min(req.limit, size))),
    );

  it('keeps looking further down until it finds questions this bootcamp has not used', async () => {
    // A topic of 40 questions where an earlier assessment in this bootcamp
    // took the 20 closest: the first look (9) finds none fresh, nor the
    // second (18); the third (36) does.
    const search = topicOf(40);
    const { helpers } = buildHelpers(search);
    const tx = {
      selectDistinct: () =>
        chain(
          Array.from({ length: 20 }, (_, i) => ({
            questionId: i + 1,
            bootcampId: 3,
          })),
        ),
    };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint'],
      3,
      undefined,
      {
        tx: tx as never,
        aiAssessmentId: 77,
        bootcampId: 3,
      },
    );

    expect(search.mock.calls.map((c) => c[0].limit)).toEqual([9, 18, 36]);
    expect(ids).toEqual([21, 22, 23]);
  });

  it('stops looking once the topic has no more questions', async () => {
    // Five questions, all used here: the first look returns fewer than it
    // asked for, so there is nothing further down to find.
    const search = topicOf(5);
    const { helpers } = buildHelpers(search);
    const tx = {
      selectDistinct: () =>
        chain(
          [1, 2, 3, 4, 5].map((questionId) => ({ questionId, bootcampId: 3 })),
        ),
    };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint'],
      3,
      undefined,
      {
        tx: tx as never,
        aiAssessmentId: 77,
        bootcampId: 3,
      },
    );

    expect(search).toHaveBeenCalledTimes(1);
    expect(ids).toEqual([1, 2, 3]);
  });

  it('counts questions used only in other bootcamps as new to these students', async () => {
    // Nobody here has seen them, so they end the search; never-used ones are
    // still preferred among what was found.
    const search = topicOf(40);
    const { helpers } = buildHelpers(search);
    const tx = {
      selectDistinct: () =>
        chain(
          [1, 2, 3, 4, 5, 6, 7].map((questionId) => ({
            questionId,
            bootcampId: 9,
          })),
        ),
    };

    const ids = await helpers.searchTopicScoped(
      [0.1],
      ['blint'],
      3,
      undefined,
      {
        tx: tx as never,
        aiAssessmentId: 77,
        bootcampId: 3,
      },
    );

    expect(search).toHaveBeenCalledTimes(1);
    expect(ids).toEqual([8, 9, 1]);
  });
});

describe('AiAssessmentMappingHelpers.lockBootcampForMapping', () => {
  it('takes a transaction-scoped advisory lock keyed by the bootcamp', async () => {
    const { helpers } = buildHelpers();
    const execute = jest.fn(() => Promise.resolve());

    await helpers.lockBootcampForMapping({ execute } as never, 3);

    const query = dialect.sqlToQuery(
      (execute.mock.calls[0] as unknown as [SQL])[0],
    );
    // xact: released at commit or rollback, so a failed mapping cannot hold it.
    expect(query.sql).toMatch(/pg_advisory_xact_lock\(\$1::int4, \$2::int4\)/);
    expect(query.params).toEqual([7301, 3]);
  });

  it('takes no lock for an assessment with no bootcamp', async () => {
    const { helpers } = buildHelpers();
    const execute = jest.fn();

    await helpers.lockBootcampForMapping({ execute } as never, null);

    expect(execute).not.toHaveBeenCalled();
  });
});

describe('AiAssessmentMappingHelpers.calculateSetSizes', () => {
  it('makes 40% of each set common and 60% its own', () => {
    const { helpers } = buildHelpers();
    expect(helpers.calculateSetSizes(20, false)).toMatchObject({
      commonPerSet: 8,
      uniquePerSet: 12,
    });
    expect(helpers.calculateSetSizes(50, false)).toMatchObject({
      commonPerSet: 20,
      uniquePerSet: 30,
    });
  });
});

describe('AiAssessmentMappingHelpers.createLeveledSets', () => {
  type Candidate = { id: number; levelId: string | null; difficulty: string };

  /** Runs createLeveledSets and returns each level's own questions. */
  async function mapLevels(
    candidates: Candidate[],
    commonPerSet: number,
    uniquePerSet: number,
  ) {
    const { helpers, logger } = buildHelpers();
    const inserted: Array<{
      questionSetId: number;
      questionId: number;
      isCommon: boolean;
    }> = [];
    const tx = {
      insert: () => ({
        values: (values: Array<Record<string, unknown>>) => {
          if ('label' in values[0]) {
            return {
              returning: () =>
                Promise.resolve(
                  values.map((s) => ({
                    id: 100 + Number(s.setIndex),
                    setIndex: s.setIndex,
                  })),
                ),
            };
          }
          inserted.push(...(values as typeof inserted));
          return Promise.resolve();
        },
      }),
      select: () => chain(candidates),
    };

    const result = await helpers.createLeveledSets(
      tx as never,
      7,
      candidates.map((c) => c.id),
      commonPerSet + uniquePerSet,
      commonPerSet,
      uniquePerSet,
    );

    const own = new Map<string, number[]>();
    const difficultyOf = new Map(candidates.map((c) => [c.id, c.difficulty]));
    for (const def of SET_DEFINITIONS) {
      own.set(
        def.levelCode,
        inserted
          .filter((r) => r.questionSetId === 100 + def.setIndex && !r.isCommon)
          .map((r) => r.questionId),
      );
    }
    return { result, own, inserted, difficultyOf, logger };
  }

  const bank = (
    start: number,
    count: number,
    difficulty: string,
  ): Candidate[] =>
    Array.from({ length: count }, (_, i) => ({
      id: start + i,
      levelId: null,
      difficulty,
    }));

  it('gives every level questions of its own when the bank has enough', async () => {
    // 4 per level needs 10 easy, 8 medium and 6 hard in all; 12 of each is
    // plenty. The levels used to share: E and D both took the first easy ones.
    const candidates = [
      ...bank(1, 2, 'medium'), // the common questions
      ...bank(100, 12, 'easy'),
      ...bank(200, 12, 'medium'),
      ...bank(300, 12, 'hard'),
    ];

    const { result, own } = await mapLevels(candidates, 2, 4);

    const all = [...own.values()].flat();
    expect(all).toHaveLength(6 * 4);
    expect(new Set(all).size).toBe(6 * 4);
    expect(result.sharedBetweenLevels).toBe(0);
  });

  it('keeps the hard levels hard when hard questions run out, reusing them before taking easy ones', async () => {
    // Only three hard questions. A and A+ want 2 and 3 of them; a fresh easy
    // question would add variety but measure the wrong thing.
    const candidates = [
      ...bank(100, 20, 'easy'),
      ...bank(200, 20, 'medium'),
      ...bank(300, 3, 'hard'),
    ];

    const { result, own, difficultyOf } = await mapLevels(candidates, 0, 4);

    const hardIn = (level: string) =>
      own.get(level)!.filter((id) => difficultyOf.get(id) === 'hard').length;
    expect(hardIn('A+')).toBe(3);
    expect(hardIn('A')).toBe(2);
    expect(result.sharedBetweenLevels).toBeGreaterThan(0);
  });

  it('still fills every set when the bank is far too small, never repeating within a set', async () => {
    const candidates = bank(100, 5, 'easy');

    const { own, logger } = await mapLevels(candidates, 0, 4);

    for (const def of SET_DEFINITIONS) {
      const ids = own.get(def.levelCode)!;
      expect(ids).toHaveLength(4);
      expect(new Set(ids).size).toBe(4);
    }
    expect(
      logger.warn.mock.calls.some((c) =>
        /shares \d+ of its/.test(String(c[0])),
      ),
    ).toBe(true);
  });

  it('puts the same common questions first in all six sets, then each set its own', async () => {
    // 20 questions a set: 8 common to every set, 12 that set's own.
    const candidates = [
      ...bank(1, 8, 'medium'),
      ...bank(100, 30, 'easy'),
      ...bank(200, 30, 'medium'),
      ...bank(300, 30, 'hard'),
    ];

    const { inserted, own } = await mapLevels(candidates, 8, 12);

    for (const def of SET_DEFINITIONS) {
      const rows = inserted
        .filter((r) => r.questionSetId === 100 + def.setIndex)
        .sort(
          (a, b) =>
            (a as unknown as { position: number }).position -
            (b as unknown as { position: number }).position,
        );
      expect(rows).toHaveLength(20);
      expect(rows.slice(0, 8).map((r) => r.questionId)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8,
      ]);
      expect(rows.slice(0, 8).every((r) => r.isCommon)).toBe(true);
      expect(rows.slice(8).every((r) => !r.isCommon)).toBe(true);
      expect(
        rows.map((r) => (r as unknown as { position: number }).position),
      ).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    }
    const all = [...own.values()].flat();
    expect(new Set(all).size).toBe(6 * 12);
  });

  it('never gives a level one of the common questions as its own', async () => {
    const candidates = [
      ...bank(1, 3, 'easy'),
      ...bank(100, 3, 'easy'),
      ...bank(200, 3, 'medium'),
    ];

    const { own } = await mapLevels(candidates, 3, 4);

    for (const ids of own.values()) {
      for (const common of [1, 2, 3]) expect(ids).not.toContain(common);
    }
  });
});

describe('AiAssessmentMappingService reports reuse', () => {
  const ASSESSMENT = {
    id: 7,
    bootcampId: 3,
    title: 'wug',
    description: 'lorp',
    totalNumberOfQuestions: 5,
  };

  function buildService(overrides: Record<string, jest.Mock> = {}) {
    const helpers = {
      loadAssessment: jest.fn(() => Promise.resolve(ASSESSMENT)),
      resolveAssessmentTopicNames: jest.fn(() => Promise.resolve(['blint'])),
      buildScopedQueryVector: jest.fn(() => Promise.resolve([0.1, 0.2])),
      clearExistingSets: jest.fn(() => Promise.resolve()),
      checkIsBaseline: jest.fn(() => Promise.resolve(false)),
      calculateSetSizes: jest.fn(() => ({
        commonPerSet: 2,
        uniquePerSet: 3,
        neededTotal: 40,
      })),
      searchTopicScoped: jest.fn(() => Promise.resolve([11, 12])),
      createBaselineSet: jest.fn(),
      createLeveledSets: jest.fn(() =>
        Promise.resolve({ setsCreated: 6, sharedBetweenLevels: 2 }),
      ),
      summarizeQuestionReuse: jest.fn(() =>
        Promise.resolve({
          distinctQuestions: 20,
          alreadyInThisBootcamp: 0,
          alreadyInOtherBootcamps: 0,
        }),
      ),
      lockBootcampForMapping: jest.fn(() => Promise.resolve()),
      ...overrides,
    };
    const tx = {
      update: () => ({ set: () => ({ where: () => Promise.resolve() }) }),
    };
    const service = new AiAssessmentMappingService(
      { transaction: (fn: (t: unknown) => unknown) => fn(tx) } as never,
      helpers as never,
    );
    const logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    (service as unknown as { logger: typeof logger }).logger = logger;
    return { service, helpers, tx, logger };
  }

  it("takes the bootcamp's mapping lock before it reads or clears anything", async () => {
    // Two assessments in one bootcamp mapped at once would otherwise each
    // read the other's sets before either was saved.
    const order: string[] = [];
    const lock = jest.fn(() => {
      order.push('lock');
      return Promise.resolve();
    });
    const { service, tx } = buildService({
      lockBootcampForMapping: lock,
      clearExistingSets: jest.fn(() => {
        order.push('clear');
        return Promise.resolve();
      }),
      searchTopicScoped: jest.fn(() => {
        order.push('search');
        return Promise.resolve([11, 12]);
      }),
    });

    await service.mapQuestionsForAssessment(7, { orgId: 1 });

    expect(order).toEqual(['lock', 'clear', 'search']);
    expect(lock).toHaveBeenCalledWith(tx, 3);
  });

  it('asks the search to prefer questions other assessments do not use', async () => {
    const { service, helpers, tx } = buildService();

    await service.mapQuestionsForAssessment(7, { orgId: 1 });

    expect(helpers.searchTopicScoped).toHaveBeenCalledWith(
      [0.1, 0.2],
      ['blint'],
      40,
      1,
      { tx, aiAssessmentId: 7, bootcampId: 3 },
    );
  });

  it('reports reuse, and says nothing more when there is none in this bootcamp', async () => {
    const { service, logger } = buildService();

    const result = await service.mapQuestionsForAssessment(7, { orgId: 1 });

    expect(result).toEqual({
      setsCreated: 6,
      sharedBetweenLevels: 2,
      questionReuse: {
        distinctQuestions: 20,
        alreadyInThisBootcamp: 0,
        alreadyInOtherBootcamps: 0,
        sharedBetweenLevels: 2,
      },
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('warns the instructor when students may meet a question again', async () => {
    const { service, logger } = buildService({
      summarizeQuestionReuse: jest.fn(() =>
        Promise.resolve({
          distinctQuestions: 20,
          alreadyInThisBootcamp: 5,
          alreadyInOtherBootcamps: 1,
        }),
      ),
    });

    const result = await service.mapQuestionsForAssessment(7, { orgId: 1 });

    expect(result).toMatchObject({
      questionReuse: { alreadyInThisBootcamp: 5 },
    });
    expect((result as { reuseWarning?: string }).reuseWarning).toMatch(
      /^5 of the 20 questions .*Generate more questions/,
    );
    expect(String(logger.warn.mock.calls[0][0])).toContain('assessment=7');
  });
});
