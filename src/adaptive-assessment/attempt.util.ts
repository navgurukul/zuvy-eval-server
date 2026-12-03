import { LevelBand, resolveLevelBand } from 'src/level/level-band.util';
import { DisplayStatus } from './assessment-state.util';
import { DEFAULT_LEVEL_CODE } from './pool-plan.util';

/**
 * The rules of one student's attempt: what state they are in, when their
 * time is up, and which set their results earn them. Plain functions of the
 * stored fields and the clock.
 */

/**
 * How long after its deadline a submission is still taken as sent.
 *
 * It covers a submit sent as the countdown reaches zero and still on its way
 * when the deadline passes. Anything later is scored from what was saved in
 * time, so a longer look at the questions earns nothing.
 */
export const SUBMIT_GRACE_MS = 30 * 1000;

export type StudentState =
  | 'scheduled'
  | 'open'
  | 'in_progress'
  | 'completed'
  | 'ended';

type AttemptLike = {
  status: number;
  startedAt: string | Date | null;
} | null;

/**
 * What a student sees for an assessment.
 *
 * A submitted attempt is "completed" whatever the clock says, so a student
 * who took the assessment still sees their result after it ends. One who
 * never started sees "ended" once it closes.
 */
export function studentStateOf(
  display: DisplayStatus,
  attempt: AttemptLike,
): StudentState | null {
  if (attempt?.status === 1) return 'completed';
  if (display === 'draft') return null;
  if (display === 'scheduled') return 'scheduled';
  if (display === 'ended') return 'ended';
  return attempt?.startedAt ? 'in_progress' : 'open';
}

/**
 * When an attempt started at `startedAt` must be in: after the time limit,
 * or at the assessment's end if that comes first. "Once you start, the
 * timer can't be paused", and it cannot outlast the assessment either.
 */
export function deadlineFor(
  startedAt: Date,
  timeLimitMinutes: number | null,
  endDatetime: string | Date | null,
): Date | null {
  const byLimit =
    timeLimitMinutes === null
      ? null
      : startedAt.getTime() + timeLimitMinutes * 60 * 1000;
  const byEnd = endDatetime ? new Date(endDatetime).getTime() : null;

  const candidates = [byLimit, byEnd].filter(
    (t): t is number => t !== null && !Number.isNaN(t),
  );
  return candidates.length ? new Date(Math.min(...candidates)) : null;
}

/** Whole seconds until the deadline, never negative; null with no deadline. */
export function secondsLeft(
  deadlineAt: string | Date | null,
  now: Date = new Date(),
): number | null {
  if (!deadlineAt) return null;
  return Math.max(
    0,
    Math.floor((new Date(deadlineAt).getTime() - now.getTime()) / 1000),
  );
}

/** Whether the deadline has passed. */
export function timeIsUp(
  deadlineAt: string | Date | null,
  now: Date = new Date(),
  graceMs = 0,
): boolean {
  if (!deadlineAt) return false;
  return now.getTime() > new Date(deadlineAt).getTime() + graceMs;
}

/**
 * The level a score earns, as the letter of its band: A+ ... E.
 *
 * No score at all - a student with no results in the module - is Set C, the
 * middle, and so is a database with no bands seeded.
 */
export function levelCodeFor(
  levels: ReadonlyArray<LevelBand>,
  score: number | null,
): string {
  if (score === null) return DEFAULT_LEVEL_CODE;
  return (
    resolveLevelBand(levels, score)?.grade?.trim().toUpperCase() ||
    DEFAULT_LEVEL_CODE
  );
}

/**
 * The set for a level: its own, or Set C when the assessment has none for
 * it, or the only set there is - a Baseline's.
 */
export function setForLevel<T extends { levelCode: string | null }>(
  sets: T[],
  levelCode: string,
): T | null {
  if (sets.length === 0) return null;
  if (sets.length === 1) return sets[0];
  const byCode = (code: string) =>
    sets.find((s) => s.levelCode?.toUpperCase() === code.toUpperCase());
  return byCode(levelCode) ?? byCode(DEFAULT_LEVEL_CODE) ?? sets[0];
}

/** Whether a percentage meets the pass mark; null when no pass mark is set. */
export function passedAt(
  percentage: number,
  passingPercentage: number | null,
): boolean | null {
  return passingPercentage === null ? null : percentage >= passingPercentage;
}

/** The plain average of some percentages, to two decimals; null for none. */
export function averageOf(percentages: number[]): number | null {
  if (percentages.length === 0) return null;
  const sum = percentages.reduce((a, b) => a + b, 0);
  return Math.round((sum / percentages.length) * 100) / 100;
}
