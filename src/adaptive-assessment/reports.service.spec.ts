import { AssessmentRow } from './adaptive-access.service';
import { AdaptiveError } from './errors';
import { ReportsService } from './reports.service';
import { fakeDb } from './testing/fake-db';

/**
 * Module grades, the submissions list and one submission with its proctoring
 * log, with the database replaced by a stand-in. Design pages 12, 13 and 28.
 */

const CALLER = { userId: 7, orgId: 4 };
const MODULE = { moduleId: 896, name: 'wug', bootcampId: 1040, orgId: 4 };

const PRIYA = { id: 501, name: 'Priya Raman', email: 'priya@example.org' };
const ARJUN = { id: 502, name: 'Arjun Mehta', email: 'arjun@example.org' };

const BANDS = [
  { grade: 'A+', scoreMin: 90, scoreMax: null },
  { grade: 'A', scoreMin: 80, scoreMax: 89 },
  { grade: 'B', scoreMin: 70, scoreMax: 79 },
  { grade: 'C', scoreMin: 60, scoreMax: 69 },
  { grade: 'D', scoreMin: 40, scoreMax: 59 },
  { grade: 'E', scoreMin: null, scoreMax: 39 },
];

const chapter = (
  chapterId: number,
  title: string,
  order: number,
  topicId = 4,
) => ({
  chapterId,
  title,
  topicId,
  order,
  quizIds: topicId === 4 ? [1] : [],
  codingQuestionId: topicId === 3 ? 9 : null,
  assessment: null,
});
const CHAPTERS = [
  chapter(6688, 'Closures Quiz', 1),
  chapter(6690, 'Promises Coding Challenge', 2, 3),
  // An article: never part of a grade.
  chapter(6691, 'Reading', 3, 1),
];

const attempt = (
  studentId: number,
  assessmentId: number,
  percentage: string | null,
  deleted = false,
) => ({
  studentId,
  assessmentId,
  title: `Assessment ${assessmentId}`,
  deletedAt: deleted ? '2026-11-01T00:00:00.000Z' : null,
  percentage,
});

const ASSESSMENT = {
  id: 15,
  bootcampId: 1040,
  moduleId: 896,
  title: 'JS Functions & Async',
  passingPercentage: 60,
  maxViolations: 3,
} as unknown as AssessmentRow;

function build(
  answers: unknown[][],
  opts: {
    students?: Array<typeof PRIYA>;
    results?: Map<number, Map<number, number>>;
    enrolled?: boolean;
    module?: typeof MODULE | null;
  } = {},
) {
  const { db, log } = fakeDb(answers);
  const access = {
    moduleFor: jest.fn(() => Promise.resolve(MODULE)),
    assessmentFor: jest.fn(() => Promise.resolve(ASSESSMENT)),
  };
  const moduleContent = {
    moduleInfo: jest.fn(() =>
      Promise.resolve(opts.module === undefined ? MODULE : opts.module),
    ),
    isEnrolled: jest.fn(() => Promise.resolve(opts.enrolled ?? true)),
    studentsOfBootcamp: jest.fn(() =>
      Promise.resolve(opts.students ?? [PRIYA, ARJUN]),
    ),
    chaptersOfModule: jest.fn(() => Promise.resolve(CHAPTERS)),
    resultsFor: jest.fn(() => Promise.resolve(opts.results ?? new Map())),
  };
  const attempts = {
    closeExpired: jest.fn(() => Promise.resolve()),
    closeExpiredInModule: jest.fn(() => Promise.resolve()),
  };
  const service = new ReportsService(
    db as never,
    access as never,
    moduleContent as never,
    attempts as never,
  );
  return { service, log, access, moduleContent, attempts };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

const quizAndCoding = () =>
  new Map([
    [
      501,
      new Map([
        [6688, 80],
        [6690, 100],
      ]),
    ],
  ]);
const quizOnly = () => new Map([[501, new Map([[6688, 80]])]]);

describe('module grades for staff', () => {
  it('averages a student over every graded item they have a result in', async () => {
    const { service } = build([BANDS, [attempt(501, 15, '55.00')]], {
      results: quizAndCoding(),
    });

    const { students } = await service.moduleGrades(896, CALLER);

    // (80 + 100 + 55) / 3 = 78.33: band B.
    expect(students[0]).toMatchObject({
      studentId: 501,
      name: 'Priya Raman',
      grade: 78.33,
      levelCode: 'B',
      noResults: false,
    });
    expect(students[0].gradedFrom).toEqual([
      { type: 'quiz', title: 'Closures Quiz', chapterId: 6688, percentage: 80 },
      {
        type: 'coding_problem',
        title: 'Promises Coding Challenge',
        chapterId: 6690,
        percentage: 100,
      },
      {
        type: 'adaptive_assessment',
        title: 'Assessment 15',
        assessmentId: 15,
        percentage: 55,
        deleted: false,
      },
    ]);
  });

  it('keeps counting an assessment that has been deleted, and marks it', async () => {
    const live = build([BANDS, [attempt(501, 15, '50.00')]], {
      results: quizOnly(),
    });
    const deleted = build([BANDS, [attempt(501, 15, '50.00', true)]], {
      results: quizOnly(),
    });

    const before = (await live.service.moduleGrades(896, CALLER)).students[0];
    const after = (await deleted.service.moduleGrades(896, CALLER)).students[0];

    expect(after.grade).toBe(before.grade);
    expect(after.gradedFrom.at(-1)).toMatchObject({
      assessmentId: 15,
      deleted: true,
    });
  });

  it('gives a student with no results no grade, and Set C', async () => {
    const { service } = build([BANDS, []]);

    const { students } = await service.moduleGrades(896, CALLER);

    expect(students[1]).toMatchObject({
      studentId: 502,
      grade: null,
      levelCode: 'C',
      noResults: true,
      gradedFrom: [],
    });
  });

  it('works out a percentage for an attempt submitted before results were stored', async () => {
    const { service } = build([
      BANDS,
      [attempt(501, 9, null)],
      [{ studentId: 501, assessmentId: 9, correct: 3, total: 4 }],
    ]);

    const { students } = await service.moduleGrades(896, CALLER);

    expect(students[0].grade).toBe(75);
  });

  it('leaves out an old attempt that has no answers to work from', async () => {
    const { service } = build([BANDS, [attempt(501, 9, null)], []]);

    const { students } = await service.moduleGrades(896, CALLER);

    expect(students[0]).toMatchObject({ grade: null, noResults: true });
  });

  it('asks for nothing when the bootcamp has no students', async () => {
    const { service, moduleContent } = build([BANDS], { students: [] });

    expect((await service.moduleGrades(896, CALLER)).students).toEqual([]);
    expect(moduleContent.chaptersOfModule).not.toHaveBeenCalled();
  });

  it('closes attempts whose time ran out before working out a grade', async () => {
    // Only submitted attempts count; one left open must not wait for
    // someone to open the assessment's submissions.
    const { service, attempts } = build([BANDS, []]);

    await service.moduleGrades(896, CALLER);

    expect(attempts.closeExpiredInModule).toHaveBeenCalledWith(896);
  });

  it('is checked against the caller organisation', async () => {
    const { service, access } = build([BANDS, []]);

    await service.moduleGrades(896, CALLER);

    expect(access.moduleFor).toHaveBeenCalledWith(896, CALLER);
  });
});

describe("a student's own module grade", () => {
  it('is the grade staff see, with what it came from', async () => {
    const staff = build([BANDS, [attempt(501, 15, '55.00')]], {
      results: quizAndCoding(),
    });
    const student = build([[attempt(501, 15, '55.00')]], {
      results: quizAndCoding(),
    });

    const seen = (await staff.service.moduleGrades(896, CALLER)).students[0];
    const own = await student.service.studentGrade(896, 501);

    expect(own.grade).toBe(seen.grade);
    expect(own.sources).toEqual([
      'Closures Quiz',
      'Promises Coding Challenge',
      'Assessment 15',
    ]);
    expect(own.assessmentRemoved).toBe(false);
  });

  it('names a deleted assessment only as an earlier assessment', async () => {
    const { service } = build(
      [[attempt(501, 14, '40.00', true), attempt(501, 15, '60.00', true)]],
      { results: quizOnly() },
    );

    const own = await service.studentGrade(896, 501);

    // Two deleted assessments are still one phrase.
    expect(own.sources).toEqual(['Closures Quiz', 'an earlier assessment']);
    expect(own.assessmentRemoved).toBe(true);
    expect(own.grade).toBe(60);
  });

  it('never carries a level or a set', async () => {
    const { service } = build([[attempt(501, 15, '55.00')]]);

    const own = await service.studentGrade(896, 501);

    expect(Object.keys(own).sort()).toEqual([
      'assessmentRemoved',
      'grade',
      'moduleId',
      'sources',
    ]);
  });

  it('is refused for a missing module and for a student not enrolled', async () => {
    expect(
      await codeOf(build([], { module: null }).service.studentGrade(896, 501)),
    ).toBe('MODULE_NOT_FOUND');
    expect(
      await codeOf(
        build([], { enrolled: false }).service.studentGrade(896, 501),
      ),
    ).toBe('NOT_ENROLLED');
  });
});

const SUBMITTED_ROW = {
  id: 41,
  studentId: 501,
  questionSetId: 64,
  status: 1,
  score: 11,
  totalQuestions: 20,
  percentage: '55.00',
  passed: false,
  startedAt: '2026-12-01T10:00:00.000Z',
  submittedAt: '2026-12-01T10:20:00.000Z',
  submissionType: 'violations',
  violationCount: 3,
};
const SETS = [
  { id: 64, levelCode: 'C' },
  { id: 65, levelCode: 'D' },
];

describe('the submissions list', () => {
  it('lists every student, those who have not started too', async () => {
    const { service } = build([[SUBMITTED_ROW], SETS]);

    const { submissions } = await service.submissions(15, CALLER);

    expect(submissions).toHaveLength(2);
    expect(submissions[0]).toMatchObject({
      studentId: 501,
      status: 'submitted',
      set: { id: 64, levelCode: 'C' },
      score: 11,
      totalQuestions: 20,
      percentage: 55,
      passed: false,
      submissionType: 'violations',
      violationCount: 3,
    });
    expect(submissions[1]).toMatchObject({
      studentId: 502,
      status: 'not_started',
      set: null,
      score: null,
      percentage: null,
      passed: null,
      violationCount: 0,
    });
  });

  it('shows a running attempt as in progress', async () => {
    const running = {
      ...SUBMITTED_ROW,
      status: 0,
      score: null,
      percentage: null,
      passed: null,
      submittedAt: null,
      submissionType: null,
    };
    const { service } = build([[running], SETS]);

    const { submissions } = await service.submissions(15, CALLER);

    expect(submissions[0]).toMatchObject({
      status: 'in_progress',
      percentage: null,
    });
  });

  it('closes attempts whose time is up before listing them', async () => {
    const { service, attempts } = build([[], SETS]);

    await service.submissions(15, CALLER);

    expect(attempts.closeExpired).toHaveBeenCalledWith(ASSESSMENT);
  });
});

describe('one submission', () => {
  const LOG = [
    { sequence: 1, type: 'tab_change', action: 'warning', occurredAt: 't1' },
    { sequence: 2, type: 'copy_paste', action: 'warning', occurredAt: 't2' },
    {
      sequence: 3,
      type: 'tab_change',
      action: 'auto_submitted',
      occurredAt: 't3',
    },
  ];

  it('carries the result, the set and the proctoring log', async () => {
    const { service } = build([[SUBMITTED_ROW], [PRIYA], LOG, SETS]);

    const detail = await service.submission(15, 501, CALLER);

    expect(detail).toMatchObject({
      student: { id: 501, name: 'Priya Raman' },
      assessment: { id: 15 },
      set: { id: 64, levelCode: 'C' },
      status: 'submitted',
      score: 11,
      totalQuestions: 20,
      percentage: 55,
      passed: false,
      passingPercentage: 60,
      submissionType: 'violations',
      violationLimit: 3,
    });
    // Each row carries the limit: "Tab switch detected - 1 of 3".
    expect(detail.violations).toEqual(
      LOG.map((violation) => ({ ...violation, limit: 3 })),
    );
  });

  it('is not found for a student who has not started', async () => {
    expect(await codeOf(build([[]]).service.submission(15, 502, CALLER))).toBe(
      'ATTEMPT_NOT_FOUND',
    );
    // A row made when the assessment was mapped, never begun.
    const mapped = { ...SUBMITTED_ROW, status: 0, startedAt: null };
    expect(
      await codeOf(build([[mapped]]).service.submission(15, 502, CALLER)),
    ).toBe('ATTEMPT_NOT_FOUND');
  });
});
