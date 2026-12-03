import { topicNameKey } from 'src/topic/topic-name.util';
import { PoolCell } from './pool-plan.util';

/**
 * Putting questions into an assessment's sets.
 *
 * The plan (pool-plan.util) says how many questions of each topic and
 * difficulty every set holds and how many of those are common. This decides
 * which questions they are. It is a pure function of the plan and the bank's
 * candidates, so the same inputs always build the same sets and every rule
 * below can be tested without a database.
 */

/** A question that could go into a cell: one topic at one difficulty. */
export type Candidate = {
  id: number;
  /** The level the question was written for: A+ ... E, or none. */
  levelId: string | null;
  /** Already in another assessment of this module. */
  usedElsewhere: boolean;
};

export type SetDef = {
  setIndex: number;
  levelCode: string | null;
  label: string;
};

export type PlacedQuestion = {
  setIndex: number;
  questionId: number;
  isCommon: boolean;
  position: number;
};

/** How candidates are keyed: by topic, ignoring case and spacing, and difficulty. */
export function cellKey(topicName: string, difficulty: string): string {
  return `${topicNameKey(topicName)}|${difficulty.trim().toLowerCase()}`;
}

const sameLevel = (levelId: string | null, levelCode: string | null) =>
  !!levelId &&
  !!levelCode &&
  levelId.trim().toUpperCase() === levelCode.toUpperCase();

/**
 * Chooses the questions for every set.
 *
 * For each cell, in the plan's order:
 *   - questions no other assessment in the module uses come first, so a
 *     module's assessments differ where the bank allows; then by id, so the
 *     choice does not depend on the order rows happened to arrive in;
 *   - the first `common` of them go to every set;
 *   - each set then takes `unique` of the rest, first those written for its
 *     own level, then whatever is left. A question goes to one set only.
 *
 * Common questions take the first positions in a set and its own questions
 * follow.
 *
 * A cell with fewer candidates than it needs is reported in `shortages` and
 * nothing is placed at all: a partly built assessment is worse than none.
 */
export function assignQuestions(
  cells: PoolCell[],
  candidates: ReadonlyMap<string, Candidate[]>,
  sets: readonly SetDef[],
): {
  placed: PlacedQuestion[];
  shortages: Array<{
    topicName: string;
    difficulty: string;
    needs: number;
    has: number;
    short: number;
  }>;
} {
  const shortages: ReturnType<typeof assignQuestions>['shortages'] = [];
  const common: number[] = [];
  const own = new Map<number, number[]>(sets.map((s) => [s.setIndex, []]));

  for (const cell of cells) {
    if (cell.perSet === 0) continue;

    const pool = [
      ...(candidates.get(cellKey(cell.topicName, cell.difficulty)) ?? []),
    ].sort(
      (a, b) =>
        Number(a.usedElsewhere) - Number(b.usedElsewhere) || a.id - b.id,
    );
    const needs = cell.common + sets.length * cell.unique;
    if (pool.length < needs) {
      shortages.push({
        topicName: cell.topicName,
        difficulty: cell.difficulty,
        needs,
        has: pool.length,
        short: needs - pool.length,
      });
      continue;
    }

    common.push(...pool.slice(0, cell.common).map((c) => c.id));

    const rest = pool.slice(cell.common);
    const taken = new Set<number>();
    const forSet = new Map<number, number[]>(sets.map((s) => [s.setIndex, []]));
    const take = (set: SetDef, wanted: (c: Candidate) => boolean) => {
      const mine = forSet.get(set.setIndex)!;
      for (const candidate of rest) {
        if (mine.length >= cell.unique) break;
        if (taken.has(candidate.id) || !wanted(candidate)) continue;
        taken.add(candidate.id);
        mine.push(candidate.id);
      }
    };
    for (const set of sets)
      take(set, (c) => sameLevel(c.levelId, set.levelCode));
    for (const set of sets) take(set, () => true);

    for (const set of sets)
      own.get(set.setIndex)!.push(...forSet.get(set.setIndex)!);
  }

  if (shortages.length > 0) return { placed: [], shortages };

  const placed: PlacedQuestion[] = [];
  for (const set of sets) {
    let position = 0;
    for (const questionId of common) {
      placed.push({
        setIndex: set.setIndex,
        questionId,
        isCommon: true,
        position: ++position,
      });
    }
    for (const questionId of own.get(set.setIndex)!) {
      placed.push({
        setIndex: set.setIndex,
        questionId,
        isCommon: false,
        position: ++position,
      });
    }
  }
  return { placed, shortages };
}

/**
 * What is wrong with the sets as placed, if anything: "Checking difficulty
 * mix per set".
 *
 * Every set must hold exactly the table's count for each topic and
 * difficulty, and no question twice. assignQuestions gives every set that
 * mix by the way it works; this looks at what it produced rather than
 * taking that on trust, so a set that is wrong is refused before it is
 * stored.
 */
export function mixProblems(
  cells: PoolCell[],
  candidates: ReadonlyMap<string, Candidate[]>,
  sets: readonly SetDef[],
  placed: PlacedQuestion[],
): string[] {
  const cellOf = new Map<number, string>();
  for (const [key, list] of candidates) {
    for (const candidate of list) cellOf.set(candidate.id, key);
  }
  const wanted = new Map<string, number>();
  for (const cell of cells) {
    const key = cellKey(cell.topicName, cell.difficulty);
    wanted.set(key, (wanted.get(key) ?? 0) + cell.perSet);
  }

  const problems: string[] = [];
  for (const set of sets) {
    // "Set A+", or "The set" for a Baseline, which has one and no level.
    const name = set.levelCode ? `Set ${set.levelCode}` : 'The set';
    const mine = placed.filter((p) => p.setIndex === set.setIndex);
    if (new Set(mine.map((p) => p.questionId)).size !== mine.length) {
      problems.push(`${name} holds a question more than once.`);
    }
    const counts = new Map<string, number>();
    for (const p of mine) {
      const key = cellOf.get(p.questionId) ?? 'unknown';
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const key of new Set([...wanted.keys(), ...counts.keys()])) {
      const has = counts.get(key) ?? 0;
      const want = wanted.get(key) ?? 0;
      if (has !== want) {
        problems.push(
          `${name} has ${has} question(s) of ${key.replace('|', ', ')} where the table says ${want}.`,
        );
      }
    }
  }
  return problems;
}
