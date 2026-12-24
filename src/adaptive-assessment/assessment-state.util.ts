/**
 * The lifecycle rules of an adaptive assessment.
 *
 * What an assessment shows as, when it stops being editable, whether a
 * schedule is acceptable, and which of a module's assessments students see.
 * All of it depends only on the assessment's stored fields and the clock, so
 * all of it is here as plain functions, with `now` passed in.
 */

export type StoredStatus = 'draft' | 'scheduled' | 'published';
export type DisplayStatus = 'draft' | 'scheduled' | 'published' | 'ended';

type Timed = {
  status: string;
  startDatetime: string | Date | null;
  endDatetime: string | Date | null;
};

const time = (value: string | Date | null | undefined): number | null => {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
};

/**
 * What an assessment is, as the instructor and student see it.
 *
 * The stored status says what the instructor chose; the clock says the rest.
 * A scheduled assessment becomes "published" - live - when its start arrives
 * and nobody has to do anything for that to happen, and any live assessment
 * becomes "ended" when its end passes.
 */
export function displayStatusOf(
  a: Timed,
  now: Date = new Date(),
): DisplayStatus {
  if (a.status !== 'scheduled' && a.status !== 'published') return 'draft';

  const at = now.getTime();
  const end = time(a.endDatetime);
  if (end !== null && at > end) return 'ended';

  if (a.status === 'scheduled') {
    const start = time(a.startDatetime);
    if (start === null || at < start) return 'scheduled';
  }
  return 'published';
}

/**
 * Whether the assessment can no longer be edited.
 *
 * "Editing is locked once it goes live." Students may be mid-attempt on the
 * sets as they stand, and results already recorded were scored against them.
 */
export function isLocked(display: DisplayStatus): boolean {
  return display === 'published' || display === 'ended';
}

export type PublishMode = 'now' | 'schedule' | 'draft';

/**
 * What is wrong with a schedule, as an error code, or null when it is fine.
 *
 * Checked against the server's clock at the moment of the call: "The
 * schedule is checked again when you click. If the end time has passed by
 * then, publishing is blocked."
 *
 * Publishing now starts now, so only its end can be wrong, and it may have
 * none. A schedule needs both, in order, and in the future.
 */
export function scheduleProblem(
  mode: 'now' | 'schedule',
  startDatetime: string | null | undefined,
  endDatetime: string | null | undefined,
  now: Date = new Date(),
): { code: string; message: string } | null {
  const at = now.getTime();
  const start = time(startDatetime);
  const end = time(endDatetime);

  if (mode === 'schedule') {
    if (start === null) {
      return {
        code: 'SCHEDULE_START_REQUIRED',
        message: 'Add a start date and time to schedule.',
      };
    }
    if (end === null) {
      return {
        code: 'SCHEDULE_END_REQUIRED',
        message: 'Add an end date and time to schedule.',
      };
    }
  } else if (endDatetime && end === null) {
    return {
      code: 'SCHEDULE_END_INVALID',
      message: 'The end date and time could not be read.',
    };
  }

  if (end !== null && end <= at) {
    return {
      code: 'SCHEDULE_END_IN_PAST',
      message: 'The end time has already passed.',
    };
  }
  if (mode === 'schedule') {
    if (start! <= at) {
      return {
        code: 'SCHEDULE_START_IN_PAST',
        message: 'The start time has already passed. Use Publish Now instead.',
      };
    }
    if (end! <= start!) {
      return {
        code: 'SCHEDULE_END_BEFORE_START',
        message: 'The end must be after the start.',
      };
    }
  }
  return null;
}

type Settings = {
  passingPercentage: number | null;
  timeLimitMinutes: number | null;
  proctorCopyPaste: boolean;
  proctorTabChange: boolean;
  maxViolations: number | null;
};

/** The settings an assessment still lacks before it can be published. */
export function missingSettings(a: Settings): string[] {
  const missing: string[] = [];
  if (a.passingPercentage === null) missing.push('passingPercentage');
  if (a.timeLimitMinutes === null) missing.push('timeLimitMinutes');
  if (
    (a.proctorCopyPaste || a.proctorTabChange) &&
    (a.maxViolations === null || a.maxViolations < 1)
  ) {
    missing.push('maxViolations');
  }
  return missing;
}

type Listed = {
  id: number;
  title: string;
  status: string;
  startDatetime: string | Date | null;
  endDatetime: string | Date | null;
  savedAt: string | Date | null;
  publishedAt?: string | Date | null;
  updatedAt?: string | Date | null;
  createdAt?: string | Date | null;
  deletedAt?: string | Date | null;
};

/** When an assessment was last saved; older rows fall back to what they have. */
export function savedTimeOf(a: Listed): number {
  return (
    time(a.savedAt) ??
    time(a.publishedAt) ??
    time(a.updatedAt) ??
    time(a.createdAt) ??
    0
  );
}

/**
 * The assessment students see, among one module's assessments.
 *
 * "Students only see the most recent one": of those that are scheduled or
 * published and not deleted, the one saved last. A draft is never seen and
 * never hides another, so saving a draft changes nothing for students.
 */
export function pickCurrent<T extends Listed>(assessments: T[]): T | null {
  let current: T | null = null;
  for (const a of assessments) {
    if (a.deletedAt) continue;
    if (a.status !== 'scheduled' && a.status !== 'published') continue;
    if (
      !current ||
      savedTimeOf(a) > savedTimeOf(current) ||
      (savedTimeOf(a) === savedTimeOf(current) && a.id > current.id)
    ) {
      current = a;
    }
  }
  return current;
}

export type Visibility = 'current' | 'hidden_newer_saved' | 'ended' | 'draft';

/** The one line the list shows under an assessment's name. */
export function visibilityOf(
  a: Listed,
  currentId: number | null,
  now: Date = new Date(),
): Visibility {
  const display = displayStatusOf(a, now);
  if (display === 'draft') return 'draft';
  if (display === 'ended') return 'ended';
  return a.id === currentId ? 'current' : 'hidden_newer_saved';
}

/**
 * Version numbers for assessments that share a name in a module, so the
 * second "JS Functions & Async" can be shown as "(v2)". Counted in the order
 * they were created; names are compared without regard to case or spacing.
 */
export function versionsOf(
  assessments: Array<{ id: number; title: string }>,
): Map<number, number> {
  const seen = new Map<string, number>();
  const versions = new Map<number, number>();
  for (const a of [...assessments].sort((x, y) => x.id - y.id)) {
    const key = a.title.replace(/\s+/g, ' ').trim().toLowerCase();
    const version = (seen.get(key) ?? 0) + 1;
    seen.set(key, version);
    versions.set(a.id, version);
  }
  return versions;
}
