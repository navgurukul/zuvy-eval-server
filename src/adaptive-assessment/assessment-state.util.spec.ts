import {
  displayStatusOf,
  isLocked,
  missingSettings,
  pickCurrent,
  scheduleProblem,
  versionsOf,
  visibilityOf,
} from './assessment-state.util';

/**
 * The lifecycle rules: design pages 8 (publish), 9 (the live lock) and 10
 * (which assessment students see). The schedule used throughout is the
 * design's: opens 10 Oct 10:00 IST, ends 14 Oct 18:00 IST.
 */

const START = '2026-10-10T10:00:00+05:30';
const END = '2026-10-14T18:00:00+05:30';
const before = new Date('2026-10-01T13:00:00+05:30');
const during = new Date('2026-10-11T10:00:00+05:30');
const after = new Date('2026-10-15T09:00:00+05:30');

const scheduled = {
  status: 'scheduled',
  startDatetime: START,
  endDatetime: END,
};

describe('displayStatusOf', () => {
  it('is draft for a draft, whatever times it carries', () => {
    expect(displayStatusOf({ ...scheduled, status: 'draft' }, during)).toBe(
      'draft',
    );
  });

  it('follows the clock for a scheduled assessment', () => {
    expect(displayStatusOf(scheduled, before)).toBe('scheduled');
    expect(displayStatusOf(scheduled, during)).toBe('published');
    expect(displayStatusOf(scheduled, after)).toBe('ended');
  });

  it('is live at once when published now, and ends at its end', () => {
    const published = {
      ...scheduled,
      status: 'published',
      startDatetime: null,
    };
    expect(displayStatusOf(published, before)).toBe('published');
    expect(displayStatusOf(published, after)).toBe('ended');
  });

  it('never ends when it has no end', () => {
    const open = {
      status: 'published',
      startDatetime: START,
      endDatetime: null,
    };
    expect(displayStatusOf(open, after)).toBe('published');
  });

  it('locks editing once live, and keeps it locked after the end', () => {
    expect(isLocked('draft')).toBe(false);
    expect(isLocked('scheduled')).toBe(false);
    expect(isLocked('published')).toBe(true);
    expect(isLocked('ended')).toBe(true);
  });
});

describe('scheduleProblem', () => {
  const code = (...args: Parameters<typeof scheduleProblem>) =>
    scheduleProblem(...args)?.code ?? null;

  it('accepts a schedule in the future with its end after its start', () => {
    expect(code('schedule', START, END, before)).toBeNull();
  });

  it("needs an end to schedule: 'Add an end date and time to schedule.'", () => {
    const problem = scheduleProblem('schedule', START, null, before);
    expect(problem).toEqual({
      code: 'SCHEDULE_END_REQUIRED',
      message: 'Add an end date and time to schedule.',
    });
    expect(code('schedule', null, END, before)).toBe('SCHEDULE_START_REQUIRED');
  });

  it('blocks an end that has passed by the time of the click', () => {
    expect(code('schedule', START, END, after)).toBe('SCHEDULE_END_IN_PAST');
    expect(code('now', null, END, after)).toBe('SCHEDULE_END_IN_PAST');
  });

  it('refuses a start that has passed, and an end not after the start', () => {
    expect(code('schedule', START, END, during)).toBe('SCHEDULE_START_IN_PAST');
    expect(code('schedule', END, START, before)).toBe(
      'SCHEDULE_END_BEFORE_START',
    );
    expect(code('schedule', START, START, before)).toBe(
      'SCHEDULE_END_BEFORE_START',
    );
  });

  it('lets Publish Now go without an end, or with one in the future', () => {
    expect(code('now', null, null, during)).toBeNull();
    expect(code('now', null, END, during)).toBeNull();
    expect(code('now', null, 'wug', during)).toBe('SCHEDULE_END_INVALID');
  });
});

describe('missingSettings', () => {
  const complete = {
    passingPercentage: 60,
    timeLimitMinutes: 45,
    proctorCopyPaste: true,
    proctorTabChange: true,
    maxViolations: 3,
  };

  it('is empty when everything is set', () => {
    expect(missingSettings(complete)).toEqual([]);
  });

  it('names what is not set', () => {
    expect(
      missingSettings({
        ...complete,
        passingPercentage: null,
        timeLimitMinutes: null,
      }),
    ).toEqual(['passingPercentage', 'timeLimitMinutes']);
  });

  it('needs a violation limit only when something is being tracked', () => {
    expect(missingSettings({ ...complete, maxViolations: null })).toEqual([
      'maxViolations',
    ]);
    expect(
      missingSettings({
        ...complete,
        proctorCopyPaste: false,
        proctorTabChange: false,
        maxViolations: null,
      }),
    ).toEqual([]);
  });

  it('accepts a pass mark of 0', () => {
    expect(missingSettings({ ...complete, passingPercentage: 0 })).toEqual([]);
  });
});

describe('which assessment students see', () => {
  // Design page 10: #16 saved by Riya two minutes after #15; #12 ended.
  const a12 = {
    id: 12,
    title: 'JS Fundamentals Checkpoint',
    status: 'published',
    startDatetime: '2026-09-08T11:30:00+05:30',
    endDatetime: '2026-09-20T18:00:00+05:30',
    savedAt: '2026-09-08T11:30:00+05:30',
  };
  const a15 = {
    id: 15,
    title: 'JS Functions & Async — Adaptive Check',
    ...scheduled,
    savedAt: '2026-10-01T13:10:00+05:30',
  };
  const a16 = {
    id: 16,
    title: 'JS Functions & Async — Adaptive Check',
    ...scheduled,
    savedAt: '2026-10-01T13:12:00+05:30',
  };
  const now = new Date('2026-10-01T13:15:00+05:30');

  it('is the one saved last', () => {
    expect(pickCurrent([a12, a15, a16])?.id).toBe(16);
  });

  it('labels the rows as the design does', () => {
    const currentId = pickCurrent([a12, a15, a16])!.id;
    expect(visibilityOf(a16, currentId, now)).toBe('current');
    expect(visibilityOf(a15, currentId, now)).toBe('hidden_newer_saved');
    expect(visibilityOf(a12, currentId, now)).toBe('ended');
  });

  it('is not changed by a draft saved later', () => {
    const draft = {
      ...a16,
      id: 17,
      status: 'draft',
      savedAt: '2026-10-01T14:00:00+05:30',
    };
    expect(pickCurrent([a15, a16, draft])?.id).toBe(16);
    expect(visibilityOf(draft, 16, now)).toBe('draft');
  });

  it('skips a deleted assessment, so the one before it becomes current', () => {
    const deleted = { ...a16, deletedAt: '2026-10-01T13:14:00+05:30' };
    expect(pickCurrent([a12, a15, deleted])?.id).toBe(15);
  });

  it('is nothing when the module has only drafts', () => {
    expect(pickCurrent([{ ...a15, status: 'draft' }])).toBeNull();
    expect(pickCurrent([])).toBeNull();
  });

  it('orders rows from the earlier flow, which have no saved time, by what they have', () => {
    const old = {
      ...a15,
      id: 3,
      savedAt: null,
      publishedAt: '2026-08-01T10:00:00+05:30',
    };
    expect(pickCurrent([old, a15])?.id).toBe(15);
    expect(pickCurrent([old])?.id).toBe(3);
  });
});

describe('versionsOf', () => {
  it("numbers assessments that share a name, so the second is '(v2)'", () => {
    const versions = versionsOf([
      { id: 16, title: 'JS Functions & Async — Adaptive Check' },
      { id: 12, title: 'JS Fundamentals Checkpoint' },
      { id: 15, title: ' js functions &  async — adaptive check ' },
    ]);

    expect(versions.get(15)).toBe(1);
    expect(versions.get(16)).toBe(2);
    expect(versions.get(12)).toBe(1);
  });
});
