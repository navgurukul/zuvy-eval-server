import {
  ADAPTIVE_SETS,
  BASELINE_SET,
  DIFFICULTIES,
  SET_COUNT,
  TopicAvailability,
  TopicDistribution,
  apportion,
  checkPool,
  defaultLevelSignalWeights,
  levelSignalProblems,
  levelSignalScore,
  planPool,
  proposeDistribution,
  setCountFor,
  shortageAsGenerationCounts,
  splitCommonUnique,
} from './pool-plan.util';

/**
 * The pool arithmetic, checked against the design.
 *
 * The fixtures below are the "Topics & Level signal" step of the redesign
 * (pages 3 and 4 of "Adaptive Assessment Workflow Redesign.pdf") and its
 * "Generate with AI" gap-filling dialog (page 18). Every number asserted from
 * them is a number printed on those pages, so a change that moves one of them
 * no longer matches what the instructor is shown.
 */

/** The table on page 3: questions per set, by topic and difficulty. */
const TABLE: TopicDistribution[] = [
  {
    topicId: 1,
    topicName: 'Functions & Closures',
    easy: 2,
    medium: 4,
    hard: 2,
  },
  {
    topicId: 2,
    topicName: 'Async/Await & Promises',
    easy: 2,
    medium: 3,
    hard: 2,
  },
  { topicId: 3, topicName: 'Error Handling', easy: 2, medium: 2, hard: 1 },
];

/** The bank on page 3 ("has N"): 47, 22 and 0 questions. */
const BANK_BEFORE: TopicAvailability[] = [
  { topicName: 'Functions & Closures', easy: 14, medium: 22, hard: 11 },
  { topicName: 'Async/Await & Promises', easy: 10, medium: 9, hard: 3 },
  { topicName: 'Error Handling', easy: 0, medium: 0, hard: 0 },
];

/** The bank on page 4, after the 28 missing questions were generated. */
const BANK_AFTER: TopicAvailability[] = [
  { topicName: 'Functions & Closures', easy: 14, medium: 22, hard: 11 },
  { topicName: 'Async/Await & Promises', easy: 10, medium: 13, hard: 7 },
  { topicName: 'Error Handling', easy: 7, medium: 7, hard: 6 },
];

describe('splitCommonUnique', () => {
  it('makes 40% of a set common and 60% its own', () => {
    // "Per set: 8 common (shared by all 6 sets) + 12 unique ... 80 questions"
    expect(splitCommonUnique(20)).toEqual({
      common: 8,
      unique: 12,
      poolSize: 80,
    });
    expect(splitCommonUnique(50)).toEqual({
      common: 20,
      unique: 30,
      poolSize: 200,
    });
    expect(splitCommonUnique(10)).toEqual({
      common: 4,
      unique: 6,
      poolSize: 40,
    });
  });

  it('still adds up for set sizes 40% does not divide', () => {
    for (let perSet = 0; perSet <= 60; perSet++) {
      const { common, unique, poolSize } = splitCommonUnique(perSet);
      expect(common + unique).toBe(perSet);
      expect(poolSize).toBe(common + SET_COUNT * unique);
    }
  });
});

describe('apportion', () => {
  it('shares in proportion and always adds up to the total', () => {
    expect(apportion([1, 1, 1], 20)).toEqual([7, 7, 6]);
    expect(apportion([30, 45, 25], 8)).toEqual([2, 4, 2]);
    expect(apportion([30, 45, 25], 7)).toEqual([2, 3, 2]);
    expect(apportion([30, 45, 25], 5)).toEqual([2, 2, 1]);
    expect(apportion([5, 0, 5], 3)).toEqual([2, 0, 1]);
  });

  it('breaks a tie by the larger weight, then by position', () => {
    // 10 x 45% and 10 x 25% both leave a half; medium is the larger weight.
    expect(apportion([30, 45, 25], 10)).toEqual([3, 5, 2]);
    // Equal weights and equal remainders: the earlier one wins.
    expect(apportion([1, 1], 3)).toEqual([2, 1]);
  });

  it('splits evenly when there is nothing to weigh by', () => {
    expect(apportion([0, 0, 0], 7)).toEqual([3, 2, 2]);
    expect(apportion([], 7)).toEqual([]);
    expect(apportion([4, 2], 0)).toEqual([0, 0]);
  });

  it('refuses weights or totals that are not whole and non-negative', () => {
    expect(() => apportion([1, -1], 3)).toThrow(RangeError);
    expect(() => apportion([1.5], 3)).toThrow(RangeError);
    expect(() => apportion([1], -1)).toThrow(RangeError);
    expect(() => apportion([1], 2.5)).toThrow(RangeError);
  });
});

describe('planPool', () => {
  it("gives every topic and difficulty the 'needs' the design shows", () => {
    const plan = planPool(TABLE, 20);

    expect(plan.cells.map((c) => c.needs)).toEqual([
      // Functions & Closures: needs 7 / 19 / 7
      7, 19, 7,
      // Async/Await & Promises: needs 7 / 13 / 7
      7, 13, 7,
      // Error Handling: needs 7 / 7 / 6
      7, 7, 6,
    ]);
    expect(plan).toMatchObject({
      common: 8,
      unique: 12,
      poolSize: 80,
      totalPerSet: 20,
      totalMatches: true,
    });
  });

  it("reports the mix every set has ('6 Easy · 9 Medium · 5 Hard')", () => {
    expect(planPool(TABLE, 20).mixPerSet).toEqual({
      easy: 6,
      medium: 9,
      hard: 5,
    });
  });

  it('shares the common questions so that they add up to the 8 every set holds', () => {
    const plan = planPool(TABLE, 20);

    expect(plan.cells.map((c) => c.common)).toEqual([
      1, 1, 1, 1, 1, 1, 1, 1, 0,
    ]);
    expect(plan.cells.reduce((sum, c) => sum + c.common, 0)).toBe(8);
    expect(plan.cells.reduce((sum, c) => sum + c.unique, 0)).toBe(12);
    expect(plan.cells.reduce((sum, c) => sum + c.needs, 0)).toBe(80);
  });

  it('holds its invariants for any table', () => {
    // A fixed pseudo-random walk over many tables, so a failure repeats.
    let seed = 20261202;
    const next = (max: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % (max + 1);
    };

    for (let run = 0; run < 300; run++) {
      const table: TopicDistribution[] = Array.from(
        { length: 1 + next(5) },
        (_, i) => ({
          topicName: `wug ${i}`,
          easy: next(6),
          medium: next(6),
          hard: next(6),
        }),
      );
      const perSet = table.reduce((s, t) => s + t.easy + t.medium + t.hard, 0);
      const plan = planPool(table, perSet);
      const split = splitCommonUnique(perSet);

      expect(plan.cells).toHaveLength(table.length * DIFFICULTIES.length);
      expect(plan.cells.reduce((s, c) => s + c.common, 0)).toBe(split.common);
      expect(plan.cells.reduce((s, c) => s + c.needs, 0)).toBe(split.poolSize);
      for (const cell of plan.cells) {
        expect(cell.common).toBeGreaterThanOrEqual(0);
        expect(cell.common).toBeLessThanOrEqual(cell.perSet);
        expect(cell.common + cell.unique).toBe(cell.perSet);
        expect(cell.needs).toBe(cell.common + SET_COUNT * cell.unique);
      }
    }
  });

  it('plans a table that does not add up, and says it does not', () => {
    const offByOne = [{ ...TABLE[0], easy: 3 }, TABLE[1], TABLE[2]];

    const plan = planPool(offByOne, 20);

    expect(plan.totalPerSet).toBe(21);
    expect(plan.totalMatches).toBe(false);
  });

  it('refuses a count that is not a whole number of 0 or more', () => {
    expect(() => planPool([{ ...TABLE[0], easy: -1 }], 20)).toThrow(RangeError);
    expect(() => planPool([{ ...TABLE[0], hard: 1.5 }], 20)).toThrow(
      RangeError,
    );
    expect(() =>
      planPool([{ ...TABLE[0], medium: '4' as unknown as number }], 20),
    ).toThrow(RangeError);
  });
});

describe('checkPool', () => {
  it("finds the page's shortage: 28 short of the 80 the pool needs", () => {
    const check = checkPool(TABLE, 20, BANK_BEFORE);

    expect(check.poolSize).toBe(80);
    expect(check.totalShort).toBe(28);
    expect(check.canBuild).toBe(false);
    // "Here's exactly what's missing", line for line.
    expect(check.shortages).toEqual([
      expect.objectContaining({
        topicName: 'Async/Await & Promises',
        difficulty: 'medium',
        needs: 13,
        has: 9,
        short: 4,
      }),
      expect.objectContaining({
        topicName: 'Async/Await & Promises',
        difficulty: 'hard',
        needs: 7,
        has: 3,
        short: 4,
      }),
      expect.objectContaining({
        topicName: 'Error Handling',
        difficulty: 'easy',
        needs: 7,
        has: 0,
        short: 7,
      }),
      expect.objectContaining({
        topicName: 'Error Handling',
        difficulty: 'medium',
        needs: 7,
        has: 0,
        short: 7,
      }),
      expect.objectContaining({
        topicName: 'Error Handling',
        difficulty: 'hard',
        needs: 6,
        has: 0,
        short: 6,
      }),
    ]);
  });

  it("labels each topic 'Enough', '8 short', '20 short'", () => {
    const check = checkPool(TABLE, 20, BANK_BEFORE);

    expect(
      check.topics.map((t) => [t.topicName, t.perSet, t.status, t.short]),
    ).toEqual([
      ['Functions & Closures', 8, 'enough', 0],
      ['Async/Await & Promises', 7, 'short', 8],
      ['Error Handling', 5, 'short', 20],
    ]);
    expect(check.topics[0].cells.medium).toMatchObject({ needs: 19, has: 22 });
  });

  it('can build once the missing questions exist', () => {
    const check = checkPool(TABLE, 20, BANK_AFTER);

    expect(check.totalShort).toBe(0);
    expect(check.shortages).toEqual([]);
    expect(check.topics.every((t) => t.status === 'enough')).toBe(true);
    expect(check.canBuild).toBe(true);
  });

  it('matches topics by name whatever the case or spacing, and counts an unknown topic as empty', () => {
    const bank: TopicAvailability[] = [
      { topicName: '  functions &  closures ', easy: 14, medium: 22, hard: 11 },
    ];

    const check = checkPool([TABLE[0], TABLE[2]], 13, bank);

    expect(check.topics[0].status).toBe('enough');
    expect(check.topics[1].cells.easy.has).toBe(0);
    expect(check.topics[1].status).toBe('short');
  });

  it('cannot build a table that does not add up, even with a full bank', () => {
    const full: TopicAvailability[] = TABLE.map((t) => ({
      topicName: t.topicName,
      easy: 500,
      medium: 500,
      hard: 500,
    }));

    expect(checkPool(TABLE, 21, full).canBuild).toBe(false);
    expect(checkPool([], 0, []).canBuild).toBe(false);
  });
});

describe('shortageAsGenerationCounts', () => {
  it("pre-fills 'Generate with AI' with the page-18 minimums: 28 questions", () => {
    const { shortages } = checkPool(TABLE, 20, BANK_BEFORE);

    const rows = shortageAsGenerationCounts(shortages);

    expect(rows).toEqual([
      // Async/Await & Promises: Easy 0, Medium min 4, Hard min 4 (total 8)
      {
        topicId: 2,
        topicName: 'Async/Await & Promises',
        easy: 0,
        medium: 4,
        hard: 4,
      },
      // Error Handling: min 7 / 7 / 6 (total 20)
      { topicId: 3, topicName: 'Error Handling', easy: 7, medium: 7, hard: 6 },
    ]);
    expect(rows.reduce((s, r) => s + r.easy + r.medium + r.hard, 0)).toBe(28);
  });

  it('asks for nothing when nothing is short', () => {
    expect(
      shortageAsGenerationCounts(checkPool(TABLE, 20, BANK_AFTER).shortages),
    ).toEqual([]);
  });
});

describe('proposeDistribution', () => {
  it("proposes the design's table from the page's bank", () => {
    // 47, 22 and 0 questions -> 8, 7 and 5 per set, split 2-4-2, 2-3-2, 2-2-1.
    expect(
      proposeDistribution(
        BANK_BEFORE.map((b, i) => ({ ...b, topicId: i + 1 })),
        20,
      ),
    ).toEqual(TABLE);
  });

  it('always adds up to the questions per set', () => {
    for (let perSet = 0; perSet <= 40; perSet++) {
      for (const topics of [
        BANK_BEFORE,
        BANK_AFTER,
        BANK_BEFORE.slice(0, 1),
        BANK_BEFORE.slice(1),
      ]) {
        const table = proposeDistribution(topics, perSet);
        expect(table.reduce((s, t) => s + t.easy + t.medium + t.hard, 0)).toBe(
          perSet,
        );
      }
    }
  });

  it('splits evenly when the bank is empty, and keeps a topic that has no questions', () => {
    const empty: TopicAvailability[] = ['wug', 'blint', 'lorp'].map(
      (topicName) => ({ topicName, easy: 0, medium: 0, hard: 0 }),
    );

    const table = proposeDistribution(empty, 20);

    expect(table.map((t) => t.easy + t.medium + t.hard)).toEqual([7, 7, 6]);
    expect(proposeDistribution([], 20)).toEqual([]);
  });

  it('gives a better-stocked topic at least as much as a thinner one', () => {
    const table = proposeDistribution(
      [
        { topicName: 'wug', easy: 1, medium: 1, hard: 1 },
        { topicName: 'blint', easy: 90, medium: 90, hard: 90 },
      ],
      20,
    );

    const total = (i: number) =>
      table[i].easy + table[i].medium + table[i].hard;
    expect(total(1)).toBeGreaterThanOrEqual(total(0));
    expect(total(0)).toBeGreaterThan(0);
  });
});

describe('a Baseline assessment', () => {
  // A module's first adaptive assessment has one set that every student
  // gets, so nothing is common or unique and the pool is the set itself.

  it('has one set; every other assessment has six', () => {
    expect(setCountFor(true)).toBe(1);
    expect(setCountFor(false)).toBe(SET_COUNT);
    expect(BASELINE_SET).toEqual({
      setIndex: 1,
      levelCode: null,
      label: 'BASELINE',
    });
  });

  it('needs exactly the questions its table asks for', () => {
    expect(splitCommonUnique(20, 1)).toEqual({
      common: 0,
      unique: 20,
      poolSize: 20,
    });

    const plan = planPool(TABLE, 20, 1);

    expect(plan.sets).toBe(1);
    expect(plan.poolSize).toBe(20);
    expect(plan.cells.map((c) => c.needs)).toEqual([2, 4, 2, 2, 3, 2, 2, 2, 1]);
    expect(plan.cells.every((c) => c.common === 0)).toBe(true);
    expect(plan.mixPerSet).toEqual({ easy: 6, medium: 9, hard: 5 });
  });

  it('is short only where the bank cannot fill the one set', () => {
    // The same bank that leaves six sets 28 short: only Error Handling, with
    // no questions at all, is short for a single set - by its own 5.
    const check = checkPool(TABLE, 20, BANK_BEFORE, 1);

    expect(check.totalShort).toBe(5);
    expect(check.topics.map((t) => t.status)).toEqual([
      'enough',
      'enough',
      'short',
    ]);
    expect(shortageAsGenerationCounts(check.shortages)).toEqual([
      { topicId: 3, topicName: 'Error Handling', easy: 2, medium: 2, hard: 1 },
    ]);
  });

  it('leaves the six-set numbers exactly as they were', () => {
    expect(planPool(TABLE, 20)).toEqual(planPool(TABLE, 20, SET_COUNT));
    expect(planPool(TABLE, 20).sets).toBe(6);
    expect(checkPool(TABLE, 20, BANK_BEFORE).totalShort).toBe(28);
  });
});

describe('the sets', () => {
  it('run strongest first, so their ids rise from A+ to E', () => {
    // "Set #61 to #66 (A+ to E)"; a student in Set C is in "Set #64".
    expect(ADAPTIVE_SETS.map((s) => s.levelCode)).toEqual([
      'A+',
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
    expect(ADAPTIVE_SETS.map((s) => s.setIndex)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ADAPTIVE_SETS).toHaveLength(SET_COUNT);
  });
});

describe('the level signal', () => {
  it('proposes 50 / 30 / 20 for the latest three chapters', () => {
    expect(defaultLevelSignalWeights(3)).toEqual([50, 30, 20]);
    expect(defaultLevelSignalWeights(2)).toEqual([60, 40]);
    expect(defaultLevelSignalWeights(1)).toEqual([100]);
    expect(defaultLevelSignalWeights(0)).toEqual([]);
    expect(defaultLevelSignalWeights(4).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('accepts weights that add up to 100%', () => {
    expect(
      levelSignalProblems([
        { chapterId: 11, weightage: 50 },
        { chapterId: 12, weightage: 30 },
        { chapterId: 13, weightage: 20 },
      ]),
    ).toEqual([]);
  });

  it('finds nothing wrong with no chapters at all: none has to count', () => {
    // Every student then gets Set C, as one with no results always did.
    expect(levelSignalProblems([])).toEqual([]);
  });

  it('says what is wrong when they do not', () => {
    expect(
      levelSignalProblems([
        { chapterId: 11, weightage: 50 },
        { chapterId: 12, weightage: 30 },
      ]),
    ).toEqual(['Weightage must add up to 100%. It adds up to 80%.']);
    expect(
      levelSignalProblems([
        { chapterId: 11, weightage: 60 },
        { chapterId: 11, weightage: 40 },
      ]),
    ).toEqual(['Chapter 11 is listed more than once.']);
    expect(
      levelSignalProblems([
        { chapterId: 11, weightage: 0 },
        { chapterId: 12, weightage: 100 },
      ]),
    ).toContain(
      'The weightage for chapter 11 must be a whole number from 1 to 100.',
    );
  });

  const SIGNAL = [
    { chapterId: 11, weightage: 50 },
    { chapterId: 12, weightage: 30 },
    { chapterId: 13, weightage: 20 },
  ];

  it("is the weighted average of the student's results", () => {
    const results = new Map([
      [11, 80],
      [12, 100],
      [13, 50],
    ]);

    // 80 x 0.5 + 100 x 0.3 + 50 x 0.2
    expect(levelSignalScore(SIGNAL, results)).toBe(80);
  });

  it('judges a student on the chapters they have done', () => {
    // No result in chapter 12: its weight is left out, not counted as zero.
    const results = new Map<number, number | null>([
      [11, 80],
      [12, null],
      [13, 60],
    ]);

    // (80 x 50 + 60 x 20) / 70
    expect(levelSignalScore(SIGNAL, results)).toBe(74.29);
  });

  it('counts a real 0% as a result', () => {
    expect(levelSignalScore(SIGNAL, new Map([[11, 0]]))).toBe(0);
  });

  it('is null with no results at all, which is what sends a student to Set C', () => {
    expect(levelSignalScore(SIGNAL, new Map())).toBeNull();
    expect(levelSignalScore(SIGNAL, new Map([[99, 70]]))).toBeNull();
  });
});
