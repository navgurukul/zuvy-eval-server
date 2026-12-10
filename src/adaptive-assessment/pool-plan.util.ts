import { topicNameKey } from 'src/topic/topic-name.util';

/**
 * The arithmetic of an adaptive assessment's question pool.
 *
 * An instructor fills in a table: for each topic, how many easy, medium and
 * hard questions every set should hold. Each of the six sets is 40% questions
 * common to all sets and 60% questions of its own, so the bank must hold far
 * more questions than one set shows. Everything here answers one of three
 * questions about such a table:
 *
 *   - how many questions of each topic and difficulty the bank must hold;
 *   - whether it does, and exactly what is missing when it does not;
 *   - what table to propose when the instructor has not made one yet.
 *
 * The numbers are the ones the design shows on its "Topics & Level signal"
 * step, and the tests reproduce that page figure for figure. Nothing here
 * touches a database: the bank's counts are passed in.
 */

/** A+, A, B, C, D, E: one set per level. */
export const SET_COUNT = 6;

/** The sets, strongest first; ids are handed out in this order. */
export const ADAPTIVE_SETS = [
  { setIndex: 1, levelCode: 'A+', label: 'SET_A_PLUS' },
  { setIndex: 2, levelCode: 'A', label: 'SET_A' },
  { setIndex: 3, levelCode: 'B', label: 'SET_B' },
  { setIndex: 4, levelCode: 'C', label: 'SET_C' },
  { setIndex: 5, levelCode: 'D', label: 'SET_D' },
  { setIndex: 6, levelCode: 'E', label: 'SET_E' },
] as const;

/**
 * The one set of a Baseline assessment.
 *
 * A module's first adaptive assessment is its Baseline: there is nothing yet
 * to tell students apart by, so everyone gets the same set, and it has no
 * common and unique parts. The label is the one the earlier flow gave its
 * baseline set.
 */
export const BASELINE_SET = {
  setIndex: 1,
  levelCode: null,
  label: 'BASELINE',
} as const;

/** How many sets an assessment has: one for a Baseline, otherwise six. */
export function setCountFor(isBaseline: boolean): number {
  return isBaseline ? 1 : SET_COUNT;
}

/** The set for a student with no results in the module. */
export const DEFAULT_LEVEL_CODE = 'C';

/** The share of every set that is common to all six. */
const COMMON_PERCENT = 40;

/** How a topic's questions are proposed across difficulties, in percent. */
const PROPOSED_DIFFICULTY_MIX = { easy: 30, medium: 45, hard: 25 } as const;

export const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];
export type DifficultyCounts = Record<Difficulty, number>;

/** One row of the instructor's table. */
export type TopicDistribution = DifficultyCounts & {
  topicId?: number | null;
  topicName: string;
};

/** How many questions the bank holds for one topic. */
export type TopicAvailability = DifficultyCounts & {
  topicId?: number | null;
  topicName: string;
};

/**
 * Shares `total` between the weights in proportion, in whole numbers that add
 * up to `total` exactly.
 *
 * Each weight first gets the whole part of its share. What is left over goes,
 * one at a time, to the largest fractional parts - the largest-remainder
 * method. A tie goes to the larger weight, then to the earlier position, so
 * the result never depends on the order the runtime happens to sort in.
 *
 * Weights must be non-negative integers; the arithmetic then stays in
 * integers and no share can be off by one through rounding. When every weight
 * is zero the split is even.
 */
export function apportion(weights: number[], total: number): number[] {
  if (weights.length === 0) return [];
  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError('total must be a non-negative integer');
  }
  for (const w of weights) {
    if (!Number.isInteger(w) || w < 0) {
      throw new RangeError('weights must be non-negative integers');
    }
  }

  const sum = weights.reduce((a, b) => a + b, 0);
  const effective = sum === 0 ? weights.map(() => 1) : weights;
  const denominator = sum === 0 ? weights.length : sum;

  const shares = effective.map((w) => Math.floor((total * w) / denominator));
  const remainders = effective.map((w, index) => ({
    index,
    weight: w,
    remainder: (total * w) % denominator,
  }));
  remainders.sort(
    (a, b) =>
      b.remainder - a.remainder || b.weight - a.weight || a.index - b.index,
  );

  let left = total - shares.reduce((a, b) => a + b, 0);
  for (let i = 0; left > 0; i = (i + 1) % remainders.length, left--) {
    shares[remainders[i].index] += 1;
  }
  return shares;
}

/**
 * How one set of `perSet` questions divides into common and its own.
 *
 * With a single set - a Baseline - nothing is shared, so every question is
 * the set's own and the pool is just the set.
 */
export function splitCommonUnique(perSet: number, setCount = SET_COUNT) {
  const common =
    setCount === 1 ? 0 : Math.round((perSet * COMMON_PERCENT) / 100);
  const unique = perSet - common;
  return { common, unique, poolSize: common + setCount * unique };
}

function assertCount(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new RangeError(`${what} must be a whole number of 0 or more`);
  }
  return value;
}

export type PoolCell = {
  topicId: number | null;
  topicName: string;
  difficulty: Difficulty;
  /** Questions of this topic and difficulty in every set. */
  perSet: number;
  /** Of those, how many are common to all six sets. */
  common: number;
  /** And how many are the set's own. */
  unique: number;
  /** Different questions the bank must hold: common + 6 x unique. */
  needs: number;
};

/**
 * What the bank must hold for a table.
 *
 * The common questions are shared between the cells in proportion to each
 * cell's size (see apportion), so a cell that is a quarter of the set carries
 * about a quarter of the common questions. A cell then needs its common
 * questions once and its own questions once per set: six times over, or once
 * for a Baseline, whose single set needs exactly what the table says.
 *
 * A table whose counts do not add up to `perSet` is still planned, on the
 * total it actually has, so the instructor sees sensible numbers while they
 * are mid-edit; `totalMatches` says whether it can be built.
 */
export function planPool(
  distribution: TopicDistribution[],
  perSet: number,
  setCount = SET_COUNT,
) {
  assertCount(perSet, 'Questions per set');

  const flat = distribution.flatMap((row) =>
    DIFFICULTIES.map((difficulty) => ({
      topicId: row.topicId ?? null,
      topicName: row.topicName,
      difficulty,
      perSet: assertCount(
        row[difficulty],
        `${row.topicName} ${difficulty} count`,
      ),
    })),
  );

  const totalPerSet = flat.reduce((sum, cell) => sum + cell.perSet, 0);
  const { common, unique, poolSize } = splitCommonUnique(totalPerSet, setCount);
  const commonShares = apportion(
    flat.map((cell) => cell.perSet),
    common,
  );

  const cells: PoolCell[] = flat.map((cell, i) => {
    const cellCommon = Math.min(commonShares[i], cell.perSet);
    const cellUnique = cell.perSet - cellCommon;
    return {
      ...cell,
      common: cellCommon,
      unique: cellUnique,
      needs: cellCommon + setCount * cellUnique,
    };
  });

  const mixPerSet: DifficultyCounts = { easy: 0, medium: 0, hard: 0 };
  for (const cell of cells) mixPerSet[cell.difficulty] += cell.perSet;

  return {
    sets: setCount,
    perSet,
    totalPerSet,
    totalMatches: totalPerSet === perSet,
    common,
    unique,
    poolSize,
    mixPerSet,
    cells,
  };
}

export type CheckedCell = PoolCell & { has: number; short: number };

export type TopicCheck = {
  topicId: number | null;
  topicName: string;
  perSet: number;
  short: number;
  status: 'enough' | 'short';
  cells: Record<Difficulty, CheckedCell>;
};

/**
 * Checks a table against the bank: per topic and difficulty what is needed,
 * what the bank has, and what is missing.
 *
 * `availability` is the bank's count per topic. Topics are matched by name,
 * ignoring case and extra spaces, as everywhere else topics are compared. A
 * topic the bank has never heard of simply has none.
 */
export function checkPool(
  distribution: TopicDistribution[],
  perSet: number,
  availability: TopicAvailability[],
  setCount = SET_COUNT,
) {
  const plan = planPool(distribution, perSet, setCount);
  const bank = new Map(availability.map((a) => [topicNameKey(a.topicName), a]));

  const cells: CheckedCell[] = plan.cells.map((cell) => {
    const has = bank.get(topicNameKey(cell.topicName))?.[cell.difficulty] ?? 0;
    return { ...cell, has, short: Math.max(0, cell.needs - has) };
  });

  const topics: TopicCheck[] = distribution.map((row, i) => {
    const own = cells.slice(
      i * DIFFICULTIES.length,
      (i + 1) * DIFFICULTIES.length,
    );
    const short = own.reduce((sum, cell) => sum + cell.short, 0);
    return {
      topicId: row.topicId ?? null,
      topicName: row.topicName,
      perSet: own.reduce((sum, cell) => sum + cell.perSet, 0),
      short,
      status: short === 0 ? 'enough' : 'short',
      cells: {
        easy: own[0],
        medium: own[1],
        hard: own[2],
      },
    };
  });

  const shortages = cells
    .filter((cell) => cell.short > 0)
    .map(({ topicId, topicName, difficulty, needs, has, short }) => ({
      topicId,
      topicName,
      difficulty,
      needs,
      has,
      short,
    }));
  const totalShort = shortages.reduce((sum, s) => sum + s.short, 0);

  return {
    ...plan,
    cells,
    topics,
    shortages,
    totalShort,
    /** The pool can be built: the table adds up and nothing is short. */
    canBuild: plan.totalMatches && plan.totalPerSet > 0 && totalShort === 0,
  };
}

/**
 * The questions to generate to cover a shortage, as one row per topic.
 *
 * This is what "Generate missing questions" pre-fills, and the minimum the
 * instructor may not go below while filling the gap.
 */
export function shortageAsGenerationCounts(
  shortages: Array<{
    topicId: number | null;
    topicName: string;
    difficulty: Difficulty;
    short: number;
  }>,
): TopicDistribution[] {
  const rows = new Map<string, TopicDistribution>();
  for (const s of shortages) {
    const key = topicNameKey(s.topicName);
    const row = rows.get(key) ?? {
      topicId: s.topicId,
      topicName: s.topicName,
      easy: 0,
      medium: 0,
      hard: 0,
    };
    row[s.difficulty] += s.short;
    rows.set(key, row);
  }
  return [...rows.values()];
}

/**
 * The table proposed for a set of topics - "Proposed from availability".
 *
 * Between topics, the set is shared three parts evenly and one part by how
 * many questions each topic has, so a well-stocked topic gets a little more
 * without a thin one being dropped: a topic with no questions at all still
 * gets its even part, and the shortage report then says what to generate.
 * Within a topic the split is 30% easy, 45% medium, 25% hard.
 *
 * Both steps round with apportion, so the table always adds up to `perSet`.
 */
export function proposeDistribution(
  topics: TopicAvailability[],
  perSet: number,
): TopicDistribution[] {
  assertCount(perSet, 'Questions per set');
  if (topics.length === 0) return [];

  const available = topics.map(
    (t) =>
      assertCount(t.easy, `${t.topicName} easy count`) +
      assertCount(t.medium, `${t.topicName} medium count`) +
      assertCount(t.hard, `${t.topicName} hard count`),
  );
  const allAvailable = available.reduce((a, b) => a + b, 0);
  // 0.75 x (1 / topics) + 0.25 x (own / all), over a common denominator of
  // 4 x topics x all, leaves the integer weight 3 x all + topics x own.
  const weights = available.map((own) =>
    allAvailable === 0 ? 1 : 3 * allAvailable + topics.length * own,
  );
  const perTopic = apportion(weights, perSet);

  const mix = DIFFICULTIES.map((d) => PROPOSED_DIFFICULTY_MIX[d]);
  return topics.map((t, i) => {
    const [easy, medium, hard] = apportion(mix, perTopic[i]);
    return {
      topicId: t.topicId ?? null,
      topicName: t.topicName,
      easy,
      medium,
      hard,
    };
  });
}

/**
 * The weights proposed for the chapters that count toward a student's level,
 * latest chapter first: 100, 60/40, or 50/30/20. Beyond three chapters the
 * rest share what an even split would give them.
 */
export function defaultLevelSignalWeights(chapters: number): number[] {
  if (chapters <= 0) return [];
  if (chapters === 1) return [100];
  if (chapters === 2) return [60, 40];
  if (chapters === 3) return [50, 30, 20];
  return apportion(
    Array.from({ length: chapters }, () => 1),
    100,
  );
}

export type LevelSignalEntry = { chapterId: number; weightage: number };

/**
 * What is wrong with a level signal, as messages for the instructor; empty
 * when it is valid. Weights are whole percentages that add up to 100, and a
 * chapter counts once.
 *
 * No chapters at all is valid: an assessment leans on no other chapter
 * unless the instructor counts some, and with none every student gets Set C.
 */
export function levelSignalProblems(entries: LevelSignalEntry[]): string[] {
  const problems: string[] = [];
  if (!Array.isArray(entries) || entries.length === 0) return problems;
  const seen = new Set<number>();
  for (const entry of entries) {
    if (!Number.isInteger(entry?.chapterId) || entry.chapterId <= 0) {
      problems.push('Every chapter needs a valid id.');
      continue;
    }
    if (seen.has(entry.chapterId)) {
      problems.push(`Chapter ${entry.chapterId} is listed more than once.`);
    }
    seen.add(entry.chapterId);
    if (
      !Number.isInteger(entry.weightage) ||
      entry.weightage < 1 ||
      entry.weightage > 100
    ) {
      problems.push(
        `The weightage for chapter ${entry.chapterId} must be a whole number from 1 to 100.`,
      );
    }
  }
  const total = entries.reduce(
    (sum, e) => sum + (Number.isInteger(e?.weightage) ? e.weightage : 0),
    0,
  );
  if (total !== 100) {
    problems.push(`Weightage must add up to 100%. It adds up to ${total}%.`);
  }
  return problems;
}

/**
 * A student's level signal: the weighted average of their percentage in the
 * chapters that count, or null when they have a result in none of them.
 *
 * A chapter the student has no result in is left out and the other weights
 * are scaled up to fill the gap, so a student is judged on what they have
 * done rather than marked down for what they have not reached.
 */
export function levelSignalScore(
  entries: LevelSignalEntry[],
  percentageByChapter: ReadonlyMap<number, number | null | undefined>,
): number | null {
  let weighted = 0;
  let weight = 0;
  for (const entry of entries) {
    const percentage = percentageByChapter.get(entry.chapterId);
    if (percentage === null || percentage === undefined) continue;
    weighted += percentage * entry.weightage;
    weight += entry.weightage;
  }
  if (weight === 0) return null;
  return Math.round((weighted / weight) * 100) / 100;
}
