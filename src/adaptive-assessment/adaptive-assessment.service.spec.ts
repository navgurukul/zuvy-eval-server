import { aiAssessment } from 'src/db/schema/ai-assessment';
import { AssessmentRow } from './adaptive-access.service';
import { AdaptiveAssessmentService } from './adaptive-assessment.service';
import { AdaptiveError } from './errors';
import { ModuleChapter } from './module-content.util';
import { fakeDb, textOf, written } from './testing/fake-db';

/**
 * The wizard and lifecycle of an adaptive assessment, with the database and
 * the services it leans on replaced by stand-ins. What is under test is what
 * this service decides: whether a new assessment is the Baseline, what it
 * saves and refuses, the order of the checks before publishing, and that a
 * delete removes nothing.
 */

const CALLER = { userId: 12, orgId: 4 };
const MODULE = {
  moduleId: 896,
  name: 'JavaScript Fundamentals',
  bootcampId: 1040,
  orgId: 4,
};
const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();

const chapter = (over: Partial<ModuleChapter>): ModuleChapter => ({
  chapterId: 1,
  title: 'wug',
  topicId: null,
  order: 1,
  quizIds: [],
  codingQuestionId: null,
  assessment: null,
  ...over,
});
const QUIZ = chapter({
  chapterId: 6688,
  title: 'Closures Quiz',
  topicId: 4,
  quizIds: [1],
});
const ADAPTIVE_CHAPTER = chapter({
  chapterId: 6702,
  title: 'Adaptive Assessment',
  order: 5,
});

const DRAFT = {
  id: 15,
  bootcampId: 1040,
  moduleId: 896,
  chapterId: 6702,
  title: 'JS Functions & Async — Adaptive Check',
  objective: 'wug',
  expectedOutcomes: 'lorp',
  totalNumberOfQuestions: 20,
  status: 'draft',
  startDatetime: null,
  endDatetime: null,
  publishedAt: null,
  isBaseline: false,
  questionDistribution: null,
  levelSignal: null,
  wizardStep: 1,
  poolStatus: 'not_built',
  poolBuiltAt: null,
  passingPercentage: null,
  timeLimitMinutes: null,
  proctorCopyPaste: false,
  proctorTabChange: false,
  maxViolations: null,
  createdBy: 12,
  savedBy: null,
  savedAt: null,
  deletedAt: null,
  createdAt: inDays(-2),
  updatedAt: inDays(-1),
} as unknown as AssessmentRow;

const READY = {
  ...DRAFT,
  poolStatus: 'built',
  passingPercentage: 60,
  timeLimitMinutes: 45,
  proctorCopyPaste: true,
  proctorTabChange: true,
  maxViolations: 3,
} as AssessmentRow;

const TOPICS: Record<number, string> = {
  1: 'Functions & Closures',
  2: 'Async/Await & Promises',
};
const TABLE = [
  { topicId: 1, easy: 4, medium: 4, hard: 2 },
  { topicId: 2, easy: 4, medium: 4, hard: 2 },
];
const NAMED_TABLE = TABLE.map((row) => ({
  topicId: row.topicId,
  topicName: TOPICS[row.topicId],
  easy: row.easy,
  medium: row.medium,
  hard: row.hard,
}));
const SIGNAL = [{ chapterId: 6688, weightage: 100 }];

function build(
  opts: {
    assessment?: Partial<AssessmentRow>;
    answers?: unknown[][];
    chapters?: ModuleChapter[];
  } = {},
) {
  const { db, log, state } = fakeDb(opts.answers);
  const assessment = { ...DRAFT, ...opts.assessment } as AssessmentRow;
  state.row = assessment;

  const access = {
    moduleFor: jest.fn(() => Promise.resolve(MODULE)),
    assessmentFor: jest.fn(() => Promise.resolve(assessment)),
    // The locked read an edit starts from.
    assessmentForEdit: jest.fn(() => Promise.resolve(assessment)),
  };
  const moduleContent = {
    chaptersOfModule: jest.fn(() =>
      Promise.resolve(opts.chapters ?? [QUIZ, ADAPTIVE_CHAPTER]),
    ),
  };
  const pool = {
    resolveTopics: jest.fn((_orgId: number, ids: number[]) =>
      Promise.resolve(
        ids.map((id) => ({ topicId: id, topicName: TOPICS[id] })),
      ),
    ),
    check: jest.fn(() => Promise.resolve({ canBuild: false, totalShort: 28 })),
    build: jest.fn(() => Promise.resolve({ assessmentId: 15 })),
  };
  const attempts = { closeStarted: jest.fn(() => Promise.resolve()) };
  const service = new AdaptiveAssessmentService(
    db as never,
    access as never,
    moduleContent as never,
    pool as never,
    attempts as never,
  );
  // The page-shaped response is assembled from several reads of its own; here
  // the stored row stands for it.
  jest
    .spyOn(service as never, 'detail')
    .mockImplementation(((row: AssessmentRow) =>
      Promise.resolve(row)) as never);

  const stored = () => written(log.updates, aiAssessment);
  return { service, log, pool, access, attempts, stored };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

const NEW = {
  moduleId: 896,
  chapterId: 6702,
  title: 'JS Functions & Async — Adaptive Check',
  objective: 'wug',
  expectedOutcomes: 'lorp',
  questionsPerSet: 20,
};

describe('creating an assessment', () => {
  it("makes the module's first one the Baseline", async () => {
    const { service, log } = build({ answers: [[]] });

    await service.create(NEW, CALLER);

    expect(written(log.inserts, aiAssessment)[0]).toMatchObject({
      isBaseline: true,
      status: 'draft',
      wizardStep: 1,
      poolStatus: 'not_built',
      createdBy: 12,
      totalNumberOfQuestions: 20,
    });
  });

  it('counts only the wizard assessments of the module when deciding', async () => {
    // An assessment the earlier flow left in the module is not in the
    // list the instructor sees, and does not take the Baseline's place.
    const { service, log } = build({ answers: [[]] });

    await service.create(NEW, CALLER);

    expect(textOf(log.conditions[0])).toContain('"wizard_step" is not null');
  });

  it('does not make a later one the Baseline', async () => {
    const { service, log } = build({ answers: [[{ id: 3 }]] });

    await service.create(NEW, CALLER);

    expect(written(log.inserts, aiAssessment)[0].isBaseline).toBe(false);
  });

  it('always adds an assessment, and never changes an existing one', async () => {
    const { service, log } = build({ answers: [[{ id: 3 }]] });

    await service.create(NEW, CALLER);

    expect(written(log.inserts, aiAssessment)).toHaveLength(1);
    expect(log.updates).toHaveLength(0);
  });

  it("decides it under the module's lock, and takes the bootcamp from the module", async () => {
    const { service, log } = build({ answers: [[]] });

    await service.create(NEW, CALLER);

    expect(log.executed).toBe(1);
    expect(written(log.inserts, aiAssessment)[0]).toMatchObject({
      bootcampId: 1040,
      moduleId: 896,
    });
  });

  it('refuses a chapter that is not in the module', async () => {
    const { service, log } = build();

    expect(await codeOf(service.create({ ...NEW, chapterId: 1 }, CALLER))).toBe(
      'CHAPTER_NOT_IN_MODULE',
    );
    expect(log.inserts).toHaveLength(0);
  });

  it('creates one in a module that has no other chapter', async () => {
    // It used to need a quiz, coding or assessment chapter beside it.
    const { service, log } = build({
      chapters: [ADAPTIVE_CHAPTER],
      answers: [[]],
    });

    await service.create(NEW, CALLER);

    expect(written(log.inserts, aiAssessment)[0]).toMatchObject({
      moduleId: 896,
      chapterId: 6702,
      isBaseline: true,
    });
  });
});

describe('asking whether a module can have one', () => {
  it('says yes whatever chapters it has, and whether it would be the Baseline', async () => {
    const alone = build({ chapters: [ADAPTIVE_CHAPTER], answers: [[]] });
    const second = build({ answers: [[{ id: 3 }]] });

    expect(await alone.service.eligibility(896, CALLER)).toEqual({
      moduleId: 896,
      moduleName: 'JavaScript Fundamentals',
      eligible: true,
      requirements: [],
      wouldBeBaseline: true,
    });
    expect(await second.service.eligibility(896, CALLER)).toMatchObject({
      eligible: true,
      wouldBeBaseline: false,
    });
  });
});

describe('editing the details', () => {
  it('marks built sets stale when the questions per set change', async () => {
    const { service, stored } = build({ assessment: { poolStatus: 'built' } });

    await service.updateDetails(15, { questionsPerSet: 30 }, CALLER);

    expect(stored()[0]).toMatchObject({
      totalNumberOfQuestions: 30,
      poolStatus: 'stale',
    });
  });

  it('returns a scheduled assessment to draft when its sets go out of date', async () => {
    // Left scheduled it would open with sets built for another size, and
    // then be locked.
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        status: 'scheduled',
        startDatetime: inDays(1),
        endDatetime: inDays(3),
      },
    });

    await service.updateDetails(15, { questionsPerSet: 30 }, CALLER);

    expect(stored()[0]).toMatchObject({
      poolStatus: 'stale',
      status: 'draft',
      startDatetime: null,
      endDatetime: null,
    });
  });

  it('keeps a scheduled assessment scheduled when only the name changes', async () => {
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        status: 'scheduled',
        startDatetime: inDays(1),
        endDatetime: inDays(3),
      },
    });

    await service.updateDetails(15, { title: 'wug' }, CALLER);

    expect(stored()[0]).not.toHaveProperty('status');
    expect(stored()[0]).not.toHaveProperty('poolStatus');
  });

  it('edits the assessment as it stands under its lock', async () => {
    const { service, access } = build();

    await service.updateDetails(15, { title: 'wug' }, CALLER);

    expect(access.assessmentForEdit).toHaveBeenCalledWith(
      expect.anything(),
      15,
      CALLER,
    );
  });

  it('leaves built sets alone when only the name changes', async () => {
    const { service, stored } = build({ assessment: { poolStatus: 'built' } });

    await service.updateDetails(15, { title: 'wug' }, CALLER);

    expect(stored()[0]).toMatchObject({ title: 'wug' });
    expect(stored()[0]).not.toHaveProperty('poolStatus');
  });
});

describe('saving the table and the level signal', () => {
  it('saves a table that is short, so the instructor finds it as they left it', async () => {
    const { service, stored } = build();

    const result = await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(result.check).toMatchObject({ canBuild: false, totalShort: 28 });
    expect(stored()[0]).toMatchObject({
      questionDistribution: NAMED_TABLE,
      levelSignal: SIGNAL,
      poolTopics: [
        { id: 1, name: 'Functions & Closures' },
        { id: 2, name: 'Async/Await & Promises' },
      ],
      wizardStep: 2,
    });
  });

  it("names each topic from the org's own list, not from the request", async () => {
    const { service, pool } = build();

    await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(pool.resolveTopics).toHaveBeenCalledWith(4, [1, 2]);
  });

  it('refuses weights that do not add up to 100%', async () => {
    const { service, log } = build();

    const error = await service
      .saveBlueprint(
        15,
        {
          distribution: TABLE,
          levelSignal: [{ chapterId: 6688, weightage: 80 }],
        },
        CALLER,
      )
      .catch((e: AdaptiveError) => e);

    expect((error as AdaptiveError).code).toBe('LEVEL_SIGNAL_INVALID');
    expect((error as AdaptiveError).message).toBe(
      'Weightage must add up to 100%. It adds up to 80%.',
    );
    expect(log.updates).toHaveLength(0);
  });

  it('refuses a chapter that is not a graded chapter of the module', async () => {
    const { service } = build();

    expect(
      await codeOf(
        service.saveBlueprint(
          15,
          {
            distribution: TABLE,
            levelSignal: [{ chapterId: 6702, weightage: 100 }],
          },
          CALLER,
        ),
      ),
    ).toBe('LEVEL_SIGNAL_INVALID');
  });

  it('saves a table with no level signal: no other chapter has to count', async () => {
    // A six-set assessment used to need a graded chapter of its module to
    // tell students apart by. With none chosen, every student gets Set C.
    for (const isBaseline of [false, true]) {
      const { service, stored } = build({ assessment: { isBaseline } });

      await service.saveBlueprint(15, { distribution: TABLE }, CALLER);

      expect(stored()[0].levelSignal).toBeNull();
      expect(stored()[0].questionDistribution).toHaveLength(2);
    }
  });

  it('marks built sets stale when the table changes', async () => {
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        questionDistribution: [{ ...NAMED_TABLE[0], easy: 9 }, NAMED_TABLE[1]],
        levelSignal: SIGNAL,
      } as never,
    });

    await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(stored()[0].poolStatus).toBe('stale');
  });

  it('keeps built sets when what is saved is what was there', async () => {
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        questionDistribution: NAMED_TABLE,
        levelSignal: SIGNAL,
      } as never,
    });

    await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(stored()[0]).not.toHaveProperty('poolStatus');
  });

  it('knows an unchanged table however the database orders its keys', async () => {
    // A stored table comes back with its keys sorted the database's way,
    // not the way they were written.
    const asStored = NAMED_TABLE.map((row) => ({
      easy: row.easy,
      hard: row.hard,
      medium: row.medium,
      topicId: row.topicId,
      topicName: row.topicName,
    }));
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        questionDistribution: asStored,
        levelSignal: [{ weightage: 100, chapterId: 6688 }],
      } as never,
    });

    await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(stored()[0]).not.toHaveProperty('poolStatus');
  });

  it('returns a scheduled assessment to draft when the table changes', async () => {
    const { service, stored } = build({
      assessment: {
        poolStatus: 'built',
        status: 'scheduled',
        startDatetime: inDays(1),
        endDatetime: inDays(3),
        questionDistribution: [{ ...NAMED_TABLE[0], easy: 9 }, NAMED_TABLE[1]],
        levelSignal: SIGNAL,
      } as never,
    });

    await service.saveBlueprint(
      15,
      { distribution: TABLE, levelSignal: SIGNAL },
      CALLER,
    );

    expect(stored()[0]).toMatchObject({ poolStatus: 'stale', status: 'draft' });
  });

  it('is refused once the assessment is live', async () => {
    const { service, log } = build({ assessment: { status: 'published' } });

    expect(
      await codeOf(
        service.saveBlueprint(
          15,
          { distribution: TABLE, levelSignal: SIGNAL },
          CALLER,
        ),
      ),
    ).toBe('ASSESSMENT_LIVE_LOCKED');
    expect(log.updates).toHaveLength(0);
  });
});

describe('settings', () => {
  const settings = {
    passingPercentage: 60,
    timeLimitMinutes: 45,
    proctoring: { copyPaste: true, tabChange: true, maxViolations: 3 },
  };

  it('stores the pass mark, time limit and proctoring', async () => {
    const { service, stored } = build();

    await service.updateSettings(15, settings, CALLER);

    expect(stored()[0]).toMatchObject({
      passingPercentage: 60,
      timeLimitMinutes: 45,
      proctorCopyPaste: true,
      proctorTabChange: true,
      maxViolations: 3,
    });
  });

  it('needs a violation limit when something is tracked', async () => {
    const { service } = build();

    expect(
      await codeOf(
        service.updateSettings(
          15,
          { ...settings, proctoring: { copyPaste: true, tabChange: false } },
          CALLER,
        ),
      ),
    ).toBe('SETTINGS_INVALID');
  });

  it('keeps no violation limit when nothing is tracked', async () => {
    const { service, stored } = build();

    await service.updateSettings(
      15,
      {
        ...settings,
        proctoring: { copyPaste: false, tabChange: false, maxViolations: 3 },
      },
      CALLER,
    );

    expect(stored()[0].maxViolations).toBeNull();
  });

  it('is refused once the assessment is live', async () => {
    const { service } = build({ assessment: { status: 'published' } });

    expect(await codeOf(service.updateSettings(15, settings, CALLER))).toBe(
      'ASSESSMENT_LIVE_LOCKED',
    );
  });
});

describe('publishing', () => {
  it('asks for the sets first, then the settings, then the schedule', async () => {
    // Nothing is ready: the first thing missing is what is reported.
    const nothing = build();
    expect(
      await codeOf(nothing.service.publish(15, { mode: 'schedule' }, CALLER)),
    ).toBe('POOL_NOT_BUILT');

    const noSettings = build({ assessment: { poolStatus: 'built' } });
    const error = await noSettings.service
      .publish(15, { mode: 'schedule' }, CALLER)
      .catch((e: AdaptiveError) => e);
    expect((error as AdaptiveError).code).toBe('SETTINGS_INCOMPLETE');
    expect((error as AdaptiveError).getResponse()).toMatchObject({
      details: { missing: ['passingPercentage', 'timeLimitMinutes'] },
    });

    const noEnd = build({ assessment: READY });
    expect(
      await codeOf(
        noEnd.service.publish(
          15,
          { mode: 'schedule', startDatetime: inDays(1) },
          CALLER,
        ),
      ),
    ).toBe('SCHEDULE_END_REQUIRED');
  });

  it('refuses sets that went stale after an edit', async () => {
    const { service } = build({
      assessment: { ...READY, poolStatus: 'stale' },
    });

    expect(await codeOf(service.publish(15, { mode: 'now' }, CALLER))).toBe(
      'POOL_NOT_BUILT',
    );
  });

  it('publishes now: live at once, and records who saved it', async () => {
    const { service, stored } = build({ assessment: READY });

    await service.publish(15, { mode: 'now' }, CALLER);

    expect(stored()[0]).toMatchObject({
      status: 'published',
      savedBy: 12,
      endDatetime: null,
      wizardStep: 6,
    });
    expect(stored()[0].startDatetime).toBe(stored()[0].publishedAt);
    expect(stored()[0].savedAt).toBeTruthy();
  });

  it('schedules with a start and an end', async () => {
    const { service, stored } = build({ assessment: READY });
    const start = inDays(5);
    const end = inDays(9);

    await service.publish(
      15,
      { mode: 'schedule', startDatetime: start, endDatetime: end },
      CALLER,
    );

    expect(stored()[0]).toMatchObject({
      status: 'scheduled',
      startDatetime: start,
      endDatetime: end,
      publishedAt: null,
      savedBy: 12,
    });
  });

  it('blocks an end time that has already passed', async () => {
    const { service, log } = build({ assessment: READY });

    expect(
      await codeOf(
        service.publish(15, { mode: 'now', endDatetime: inDays(-1) }, CALLER),
      ),
    ).toBe('SCHEDULE_END_IN_PAST');
    expect(log.updates).toHaveLength(0);
  });

  it('saves as a draft whatever is unfinished, clearing the times', async () => {
    const { service, stored } = build();

    await service.publish(15, { mode: 'draft' }, CALLER);

    expect(stored()[0]).toMatchObject({
      status: 'draft',
      startDatetime: null,
      endDatetime: null,
      savedBy: 12,
    });
  });

  it('is refused once the assessment is live', async () => {
    const { service } = build({
      assessment: { ...READY, status: 'published' },
    });

    expect(await codeOf(service.publish(15, { mode: 'draft' }, CALLER))).toBe(
      'ASSESSMENT_LIVE_LOCKED',
    );
  });
});

describe('changing the schedule', () => {
  const scheduled = {
    ...READY,
    status: 'scheduled',
    startDatetime: inDays(5),
    endDatetime: inDays(9),
  } as AssessmentRow;

  it('moves a scheduled assessment that has not gone live', async () => {
    const { service, stored } = build({ assessment: scheduled });
    const start = inDays(6);
    const end = inDays(10);

    await service.changeSchedule(
      15,
      { startDatetime: start, endDatetime: end },
      CALLER,
    );

    expect(stored()[0]).toMatchObject({
      startDatetime: start,
      endDatetime: end,
    });
    // Changing the schedule is not a new save: it must not change which
    // assessment students see.
    expect(stored()[0]).not.toHaveProperty('savedAt');
  });

  it('is refused once it has gone live', async () => {
    const { service } = build({
      assessment: { ...scheduled, startDatetime: inDays(-1) },
    });

    expect(
      await codeOf(
        service.changeSchedule(
          15,
          { startDatetime: inDays(1), endDatetime: inDays(2) },
          CALLER,
        ),
      ),
    ).toBe('ASSESSMENT_LIVE_LOCKED');
  });

  it('is refused for a draft, which has no schedule', async () => {
    const { service } = build();

    expect(
      await codeOf(
        service.changeSchedule(
          15,
          { startDatetime: inDays(1), endDatetime: inDays(2) },
          CALLER,
        ),
      ),
    ).toBe('NOT_SCHEDULED');
  });
});

describe('the list of a module', () => {
  // Design page 10: #16 saved by Riya two minutes after #15; #12 has ended.
  const a12 = {
    ...DRAFT,
    id: 12,
    title: 'JS Fundamentals Checkpoint',
    isBaseline: true,
    status: 'published',
    startDatetime: inDays(-30),
    endDatetime: inDays(-20),
    savedBy: 12,
    savedAt: inDays(-30),
  };
  const a15 = {
    ...DRAFT,
    status: 'scheduled',
    startDatetime: inDays(5),
    endDatetime: inDays(9),
    savedBy: 12,
    savedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
  };
  const a16 = {
    ...a15,
    id: 16,
    savedBy: 77,
    savedAt: new Date(Date.now() - 3 * 60 * 1000).toISOString(),
  };

  const list = async () => {
    const { service } = build({
      answers: [
        [a12, a15, a16],
        [{ assessmentId: 12, count: 42 }],
        [
          { id: 12, name: 'Sana Khan' },
          { id: 77, name: 'Riya Sharma' },
        ],
      ],
    });
    return (await service.list(896, CALLER)).assessments;
  };

  it('puts the newest save first and says which one students see', async () => {
    const rows = await list();

    expect(rows.map((r) => [r.id, r.visibility])).toEqual([
      [16, 'current'],
      [15, 'hidden_newer_saved'],
      [12, 'ended'],
    ]);
  });

  it('says who saved the version that hid an older one', async () => {
    const rows = await list();

    expect(rows[1].supersededBy).toMatchObject({
      id: 16,
      savedBy: { id: 77, name: 'Riya Sharma' },
    });
    expect(rows[0].supersededBy).toBeNull();
    expect(rows[1].savedByMe).toBe(true);
    expect(rows[0].savedByMe).toBe(false);
  });

  it('counts attempts, numbers repeated names, and carries the Baseline tag', async () => {
    const rows = await list();

    expect(
      rows.map((r) => [r.id, r.attempted, r.version, r.isBaseline]),
    ).toEqual([
      [16, 0, 2, false],
      [15, 0, 1, false],
      [12, 42, 1, true],
    ]);
  });
});

describe('ending an assessment now', () => {
  it('ends a live one, even with no end time, and scores the open attempts', async () => {
    // Published with no end, it used to stay live for ever: no edit, no
    // delete, and no route that could end it.
    const { service, attempts, stored } = build({
      assessment: {
        ...READY,
        status: 'published',
        startDatetime: inDays(-1),
        endDatetime: null,
      },
    });
    attempts.closeStarted.mockImplementation(() => {
      // Only once the end is stored, so no attempt starts after the sweep.
      expect(stored()).toHaveLength(1);
      return Promise.resolve();
    });
    const before = Date.now();

    await service.endNow(15, CALLER);

    const end = new Date(stored()[0].endDatetime as string).getTime();
    expect(end).toBeGreaterThanOrEqual(before);
    expect(end).toBeLessThanOrEqual(Date.now());
    expect(attempts.closeStarted).toHaveBeenCalledTimes(1);
  });

  it('is refused for one that is not live', async () => {
    for (const assessment of [
      {},
      { status: 'scheduled', startDatetime: inDays(2), endDatetime: inDays(3) },
      {
        status: 'published',
        startDatetime: inDays(-9),
        endDatetime: inDays(-1),
      },
    ] as Partial<AssessmentRow>[]) {
      const { service, log, attempts } = build({ assessment });

      expect(await codeOf(service.endNow(15, CALLER))).toBe('NOT_LIVE');
      expect(log.updates).toHaveLength(0);
      expect(attempts.closeStarted).not.toHaveBeenCalled();
    }
  });
});

describe('deleting an assessment', () => {
  it('needs the confirmation', async () => {
    const { service, log } = build();

    expect(await codeOf(service.remove(15, {}, CALLER))).toBe(
      'CONFIRMATION_REQUIRED',
    );
    expect(await codeOf(service.remove(15, { confirm: false }, CALLER))).toBe(
      'CONFIRMATION_REQUIRED',
    );
    expect(log.updates).toHaveLength(0);
  });

  it('marks it deleted and removes nothing', async () => {
    const { service, log, stored } = build({
      assessment: { isBaseline: true },
      answers: [[{ count: 42 }]],
    });

    const result = await service.remove(15, { confirm: true }, CALLER);

    expect(result).toMatchObject({
      deleted: true,
      attempted: 42,
      wasBaseline: true,
    });
    expect(stored()[0].deletedBy).toBe(12);
    expect(stored()[0].deletedAt).toBeTruthy();
    // Sets, attempts, answers and violations all stay.
    expect(log.deletes).toHaveLength(0);
  });

  it('is refused while the assessment is live', async () => {
    const { service, log, attempts } = build({
      assessment: { status: 'published' },
    });

    expect(await codeOf(service.remove(15, { confirm: true }, CALLER))).toBe(
      'ASSESSMENT_LIVE_LOCKED',
    );
    expect(log.updates).toHaveLength(0);
    expect(attempts.closeStarted).not.toHaveBeenCalled();
  });

  it('first scores the attempts students started and never submitted', async () => {
    // After the delete nothing reads the assessment again, so an attempt
    // left open would never count toward its student's grade.
    const { service, attempts, stored } = build({
      assessment: {
        status: 'published',
        startDatetime: inDays(-9),
        endDatetime: inDays(-1),
      },
      answers: [[{ count: 3 }]],
    });
    attempts.closeStarted.mockImplementation(() => {
      expect(stored()).toHaveLength(0);
      return Promise.resolve();
    });

    await service.remove(15, { confirm: true }, CALLER);

    expect(attempts.closeStarted).toHaveBeenCalledTimes(1);
    expect(stored()).toHaveLength(1);
  });

  it('is allowed again once it has ended', async () => {
    const { service } = build({
      assessment: {
        status: 'published',
        startDatetime: inDays(-9),
        endDatetime: inDays(-1),
      },
      answers: [[{ count: 3 }]],
    });

    expect((await service.remove(15, { confirm: true }, CALLER)).deleted).toBe(
      true,
    );
  });
});
