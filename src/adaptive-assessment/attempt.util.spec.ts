import {
  SUBMIT_GRACE_MS,
  averageOf,
  deadlineFor,
  levelCodeFor,
  passedAt,
  secondsLeft,
  setForLevel,
  studentStateOf,
  timeIsUp,
} from './attempt.util';

/**
 * A student's attempt: design pages 23 to 27. The schedule is the design's:
 * a 45-minute limit, ending 14 Oct 18:00 IST.
 */

describe('studentStateOf', () => {
  const started = { status: 0, startedAt: '2026-10-11T10:02:00+05:30' };
  const submitted = { status: 1, startedAt: '2026-10-11T10:02:00+05:30' };

  it('is scheduled until the assessment opens', () => {
    expect(studentStateOf('scheduled', null)).toBe('scheduled');
  });

  it('is open once it is live and the student has not started', () => {
    expect(studentStateOf('published', null)).toBe('open');
    // A row made by the earlier flow, never started.
    expect(studentStateOf('published', { status: 0, startedAt: null })).toBe(
      'open',
    );
  });

  it('is in progress from start to submit', () => {
    expect(studentStateOf('published', started)).toBe('in_progress');
  });

  it('is completed once submitted, and stays so after the assessment ends', () => {
    expect(studentStateOf('published', submitted)).toBe('completed');
    expect(studentStateOf('ended', submitted)).toBe('completed');
  });

  it('is ended for a student who never attempted it', () => {
    expect(studentStateOf('ended', null)).toBe('ended');
  });

  it('shows a draft to nobody', () => {
    expect(studentStateOf('draft', null)).toBeNull();
  });
});

describe('the attempt clock', () => {
  const end = '2026-10-14T18:00:00+05:30';

  it('gives the full time limit from the start', () => {
    const start = new Date('2026-10-11T10:02:00+05:30');
    expect(deadlineFor(start, 45, end)).toEqual(
      new Date('2026-10-11T10:47:00+05:30'),
    );
  });

  it("never runs past the assessment's end", () => {
    // Started 20 minutes before the end: 20 minutes, not 45.
    const start = new Date('2026-10-14T17:40:00+05:30');
    expect(deadlineFor(start, 45, end)).toEqual(new Date(end));
  });

  it('uses whichever of the two exists', () => {
    const start = new Date('2026-10-11T10:02:00+05:30');
    expect(deadlineFor(start, 45, null)).toEqual(
      new Date('2026-10-11T10:47:00+05:30'),
    );
    expect(deadlineFor(start, null, end)).toEqual(new Date(end));
    expect(deadlineFor(start, null, null)).toBeNull();
  });

  it('counts the seconds left, and stops at zero', () => {
    const deadline = '2026-10-11T10:47:00+05:30';
    expect(secondsLeft(deadline, new Date('2026-10-11T10:14:45+05:30'))).toBe(
      32 * 60 + 15,
    );
    expect(secondsLeft(deadline, new Date('2026-10-11T11:00:00+05:30'))).toBe(
      0,
    );
    expect(secondsLeft(null)).toBeNull();
  });

  it('takes a submit just after the deadline as sent, and a later one as late', () => {
    const deadline = '2026-10-11T10:47:00+05:30';
    const at = (seconds: number) =>
      new Date(new Date(deadline).getTime() + seconds * 1000);

    expect(timeIsUp(deadline, at(-1), SUBMIT_GRACE_MS)).toBe(false);
    expect(timeIsUp(deadline, at(10), SUBMIT_GRACE_MS)).toBe(false);
    expect(timeIsUp(deadline, at(5 * 60), SUBMIT_GRACE_MS)).toBe(true);
    // With no grace, the deadline itself is the line.
    expect(timeIsUp(deadline, at(10))).toBe(true);
    expect(timeIsUp(null, at(999999))).toBe(false);
  });
});

describe('the set a student gets', () => {
  // The seeded bands.
  const levels = [
    { grade: 'A+', scoreMin: 90, scoreMax: null },
    { grade: 'A', scoreMin: 80, scoreMax: 89 },
    { grade: 'B', scoreMin: 70, scoreMax: 79 },
    { grade: 'C', scoreMin: 60, scoreMax: 69 },
    { grade: 'D', scoreMin: null, scoreMax: 59 },
    { grade: 'E', scoreMin: null, scoreMax: 39 },
  ];
  const sets = ['A+', 'A', 'B', 'C', 'D', 'E'].map((levelCode, i) => ({
    id: 61 + i,
    levelCode,
  }));

  it("maps a level signal to its band's letter", () => {
    expect(levelCodeFor(levels, 91)).toBe('A+');
    expect(levelCodeFor(levels, 85)).toBe('A');
    expect(levelCodeFor(levels, 74.29)).toBe('B');
    expect(levelCodeFor(levels, 54)).toBe('D');
    expect(levelCodeFor(levels, 12)).toBe('E');
  });

  it('gives a student with no results in the module Set C', () => {
    expect(levelCodeFor(levels, null)).toBe('C');
    expect(setForLevel(sets, levelCodeFor(levels, null))).toEqual({
      id: 64,
      levelCode: 'C',
    });
  });

  it('gives Set C when no bands are seeded', () => {
    expect(levelCodeFor([], 95)).toBe('C');
  });

  it("picks the level's own set", () => {
    expect(setForLevel(sets, 'A+')?.id).toBe(61);
    expect(setForLevel(sets, 'e')?.id).toBe(66);
  });

  it('falls back to Set C for a level the assessment has no set for', () => {
    expect(setForLevel(sets, 'wug')?.id).toBe(64);
  });

  it("gives everyone a Baseline's one set, whatever their level", () => {
    const baseline = [{ id: 70, levelCode: null }];
    expect(setForLevel(baseline, 'A+')?.id).toBe(70);
    expect(setForLevel(baseline, 'E')?.id).toBe(70);
    expect(setForLevel([], 'C')).toBeNull();
  });
});

describe('pass or fail, and averages', () => {
  it('passes at or above the pass mark', () => {
    // "13 / 20 · 65%" with a pass mark of 60; "11 / 20 · 55%" below it.
    expect(passedAt(65, 60)).toBe(true);
    expect(passedAt(60, 60)).toBe(true);
    expect(passedAt(55, 60)).toBe(false);
    expect(passedAt(0, 0)).toBe(true);
  });

  it('has no verdict when no pass mark is set', () => {
    expect(passedAt(65, null)).toBeNull();
  });

  it('averages plainly, to two decimals', () => {
    expect(averageOf([80, 100, 55])).toBe(78.33);
    expect(averageOf([70])).toBe(70);
    expect(averageOf([])).toBeNull();
  });
});
