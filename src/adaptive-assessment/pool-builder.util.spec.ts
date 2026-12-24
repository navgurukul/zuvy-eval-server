import {
  Candidate,
  assignQuestions,
  cellKey,
  mixProblems,
} from './pool-builder.util';
import {
  ADAPTIVE_SETS,
  BASELINE_SET,
  TopicDistribution,
  planPool,
} from './pool-plan.util';

/**
 * Building the sets (design page 5: "Picked 8 common questions for every
 * set", "Assigning 12 unique questions to each set", "Checking difficulty
 * mix per set"). The table is the design's: 20 questions per set over three
 * topics, which needs a pool of 80.
 */

const TABLE: TopicDistribution[] = [
  { topicName: 'Functions & Closures', easy: 2, medium: 4, hard: 2 },
  { topicName: 'Async/Await & Promises', easy: 2, medium: 3, hard: 2 },
  { topicName: 'Error Handling', easy: 2, medium: 2, hard: 1 },
];

/** A bank holding `extra` more than each cell needs, ids unique per cell. */
function bankFor(
  cells: ReturnType<typeof planPool>['cells'],
  extra = 0,
  decorate: (c: Candidate, i: number, key: string) => Candidate = (c) => c,
) {
  const bank = new Map<string, Candidate[]>();
  cells.forEach((cell, cellIndex) => {
    const key = cellKey(cell.topicName, cell.difficulty);
    bank.set(
      key,
      Array.from({ length: cell.needs + extra }, (_, i) =>
        decorate(
          { id: cellIndex * 1000 + i + 1, levelId: null, usedElsewhere: false },
          i,
          key,
        ),
      ),
    );
  });
  return bank;
}

const bySet = (placed: ReturnType<typeof assignQuestions>['placed']) => {
  const sets = new Map<number, typeof placed>();
  for (const p of placed) {
    if (!sets.has(p.setIndex)) sets.set(p.setIndex, []);
    sets.get(p.setIndex)!.push(p);
  }
  return sets;
};

describe('assignQuestions for a six-set assessment', () => {
  const plan = planPool(TABLE, 20);
  const { placed, shortages } = assignQuestions(
    plan.cells,
    bankFor(plan.cells),
    ADAPTIVE_SETS,
  );
  const sets = bySet(placed);

  it('fills six sets of 20', () => {
    expect(shortages).toEqual([]);
    expect(sets.size).toBe(6);
    for (const rows of sets.values()) expect(rows).toHaveLength(20);
  });

  it('gives every set the same 8 common questions, in the first 8 places', () => {
    const commonOf = (setIndex: number) =>
      sets
        .get(setIndex)!
        .filter((p) => p.isCommon)
        .map((p) => p.questionId);

    expect(commonOf(1)).toHaveLength(8);
    for (const set of ADAPTIVE_SETS) {
      expect(commonOf(set.setIndex)).toEqual(commonOf(1));
      expect(
        sets
          .get(set.setIndex)!
          .filter((p) => p.isCommon)
          .map((p) => p.position),
      ).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    }
  });

  it('gives every set 12 questions of its own that no other set has', () => {
    const own = [...sets.values()].flatMap((rows) =>
      rows.filter((p) => !p.isCommon).map((p) => p.questionId),
    );

    expect(own).toHaveLength(6 * 12);
    expect(new Set(own).size).toBe(6 * 12);
  });

  it('never puts a question in a set twice, and numbers the places 1 to 20', () => {
    for (const rows of sets.values()) {
      expect(new Set(rows.map((p) => p.questionId)).size).toBe(20);
      expect(rows.map((p) => p.position)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1),
      );
    }
  });

  it('uses the whole pool of 80 and nothing else', () => {
    expect(new Set(placed.map((p) => p.questionId)).size).toBe(80);
  });

  it("gives every set exactly the table's mix of topic and difficulty", () => {
    const cellOf = new Map<number, string>();
    plan.cells.forEach((cell, cellIndex) => {
      for (let i = 1; i <= cell.needs; i++) {
        cellOf.set(
          cellIndex * 1000 + i,
          `${cell.topicName}|${cell.difficulty}`,
        );
      }
    });

    for (const rows of sets.values()) {
      const counts = new Map<string, number>();
      for (const p of rows) {
        const key = cellOf.get(p.questionId)!;
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const cell of plan.cells) {
        expect(counts.get(`${cell.topicName}|${cell.difficulty}`) ?? 0).toBe(
          cell.perSet,
        );
      }
    }
  });
});

describe('assignQuestions preferences', () => {
  const plan = planPool(TABLE, 20);

  it('prefers questions no other assessment in the module uses', () => {
    // Each cell has 5 spare questions; the first 5 by id are used elsewhere.
    const bank = bankFor(plan.cells, 5, (c, i) => ({
      ...c,
      usedElsewhere: i < 5,
    }));

    const { placed } = assignQuestions(plan.cells, bank, ADAPTIVE_SETS);

    const used = new Set(
      [...bank.values()]
        .flat()
        .filter((c) => c.usedElsewhere)
        .map((c) => c.id),
    );
    expect(placed.some((p) => used.has(p.questionId))).toBe(false);
  });

  it('falls back to used questions rather than come up short', () => {
    const bank = bankFor(plan.cells, 0, (c) => ({ ...c, usedElsewhere: true }));

    const { placed, shortages } = assignQuestions(
      plan.cells,
      bank,
      ADAPTIVE_SETS,
    );

    expect(shortages).toEqual([]);
    expect(placed).toHaveLength(6 * 20);
  });

  it("puts a question written for a level in that level's set", () => {
    // In every cell, tag the last candidate for level E. Without the tag it
    // would fall to whichever set reached it; with it, Set E takes it.
    const bank = bankFor(plan.cells, 0, (c, i, key) => {
      const size = bankSizes.get(key)!;
      return i === size - 1 ? { ...c, levelId: 'e' } : c;
    });

    const { placed } = assignQuestions(plan.cells, bank, ADAPTIVE_SETS);

    const tagged = [...bank.values()].flat().filter((c) => c.levelId === 'e');
    const setE = ADAPTIVE_SETS.find((s) => s.levelCode === 'E')!.setIndex;
    for (const candidate of tagged) {
      const rows = placed.filter((p) => p.questionId === candidate.id);
      expect(rows.map((p) => [p.setIndex, p.isCommon])).toEqual([
        [setE, false],
      ]);
    }
  });

  const bankSizes = new Map(
    plan.cells.map((cell) => [
      cellKey(cell.topicName, cell.difficulty),
      cell.needs,
    ]),
  );

  it('builds the same sets whatever order the candidates arrive in', () => {
    const forward = bankFor(plan.cells, 3);
    const backward = new Map(
      [...forward].map(([key, list]) => [key, [...list].reverse()]),
    );

    expect(assignQuestions(plan.cells, backward, ADAPTIVE_SETS)).toEqual(
      assignQuestions(plan.cells, forward, ADAPTIVE_SETS),
    );
  });
});

describe('assignQuestions when the bank is short', () => {
  it('places nothing and says exactly what is missing', () => {
    const plan = planPool(TABLE, 20);
    const bank = bankFor(plan.cells);
    const key = cellKey('Error Handling', 'hard');
    bank.set(key, bank.get(key)!.slice(0, 2));

    const { placed, shortages } = assignQuestions(
      plan.cells,
      bank,
      ADAPTIVE_SETS,
    );

    expect(placed).toEqual([]);
    expect(shortages).toEqual([
      {
        topicName: 'Error Handling',
        difficulty: 'hard',
        needs: 6,
        has: 2,
        short: 4,
      },
    ]);
  });

  it('counts a topic the bank does not have as empty', () => {
    const plan = planPool(
      [{ topicName: 'wug', easy: 1, medium: 0, hard: 0 }],
      1,
      1,
    );

    const { shortages } = assignQuestions(plan.cells, new Map(), [
      BASELINE_SET,
    ]);

    expect(shortages).toEqual([
      { topicName: 'wug', difficulty: 'easy', needs: 1, has: 0, short: 1 },
    ]);
  });
});

describe('assignQuestions for a Baseline', () => {
  const plan = planPool(TABLE, 20, 1);
  const { placed, shortages } = assignQuestions(
    plan.cells,
    bankFor(plan.cells),
    [BASELINE_SET],
  );

  it('builds one set of 20 with nothing marked common', () => {
    expect(shortages).toEqual([]);
    expect(placed).toHaveLength(20);
    expect(new Set(placed.map((p) => p.setIndex))).toEqual(new Set([1]));
    expect(placed.every((p) => !p.isCommon)).toBe(true);
    expect(placed.map((p) => p.position)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(new Set(placed.map((p) => p.questionId)).size).toBe(20);
  });

  it('needs only the 20 questions of the table, not 80', () => {
    expect(plan.poolSize).toBe(20);
    expect(plan.cells.reduce((sum, c) => sum + c.needs, 0)).toBe(20);
  });
});

describe('checking the mix of what was built', () => {
  const plan = planPool(TABLE, 20, 6);
  const bank = bankFor(plan.cells);
  const { placed } = assignQuestions(plan.cells, bank, ADAPTIVE_SETS);

  it('finds nothing wrong with sets built from a table', () => {
    expect(mixProblems(plan.cells, bank, ADAPTIVE_SETS, placed)).toEqual([]);
  });

  it('finds nothing wrong with the one set of a Baseline', () => {
    const one = planPool(TABLE, 20, 1);
    const oneBank = bankFor(one.cells);
    const built = assignQuestions(one.cells, oneBank, [BASELINE_SET]);

    expect(
      mixProblems(one.cells, oneBank, [BASELINE_SET], built.placed),
    ).toEqual([]);
  });

  it('names a set that is a question short of the table', () => {
    const lastOfSetOne = placed.filter((p) => p.setIndex === 1).at(-1)!;
    const short = placed.filter((p) => p !== lastOfSetOne);

    const problems = mixProblems(plan.cells, bank, ADAPTIVE_SETS, short);

    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(
      /^Set A\+ has \d+ question\(s\) of .* where the table says \d+\.$/,
    );
  });

  it('names a set that holds a question twice', () => {
    const first = placed.find((p) => p.setIndex === 3 && !p.isCommon)!;
    const twice = [...placed, { ...first, position: 21 }];

    const problems = mixProblems(plan.cells, bank, ADAPTIVE_SETS, twice);

    expect(problems[0]).toBe('Set B holds a question more than once.');
  });

  it('catches two topics of one name, which would fill a set from one pile twice', () => {
    // Both rows read the same questions: each cell looks fully stocked, and
    // the same questions are then placed for both.
    const twins: TopicDistribution[] = [
      { topicName: 'Wug', easy: 3, medium: 0, hard: 0 },
      { topicName: 'wug', easy: 2, medium: 0, hard: 0 },
    ];
    const twinPlan = planPool(twins, 5, 1);
    const pile = new Map<string, Candidate[]>([
      [
        cellKey('Wug', 'easy'),
        Array.from({ length: 5 }, (_, i) => ({
          id: i + 1,
          levelId: null,
          usedElsewhere: false,
        })),
      ],
    ]);
    const built = assignQuestions(twinPlan.cells, pile, [BASELINE_SET]);

    expect(built.shortages).toEqual([]);
    expect(
      mixProblems(twinPlan.cells, pile, [BASELINE_SET], built.placed),
    ).toContain('The set holds a question more than once.');
  });
});
