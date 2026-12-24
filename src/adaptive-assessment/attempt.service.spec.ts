import { orderForStudent } from 'src/ai-assessment/student-question-order.util';
import { aiAssessmentViolations } from 'src/db/schema/assessmentViolation';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { AssessmentRow } from './adaptive-access.service';
import { AttemptRow, AttemptService } from './attempt.service';
import { AdaptiveError } from './errors';
import { fakeDb, textOf, valuesIn, written } from './testing/fake-db';

/**
 * A student's attempt, with the database replaced by a stand-in that answers
 * reads in order and records writes. Design pages 23 to 27, and the
 * proctoring log of page 13.
 */

const STUDENT = 501;
const MINUTE = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

const LIVE = {
  id: 15,
  bootcampId: 1040,
  moduleId: 896,
  title: 'JS Functions & Async — Adaptive Check',
  status: 'published',
  startDatetime: ago(60 * MINUTE),
  endDatetime: ahead(3 * 24 * 60 * MINUTE),
  savedAt: ago(90 * MINUTE),
  deletedAt: null,
  isBaseline: false,
  totalNumberOfQuestions: 20,
  timeLimitMinutes: 45,
  passingPercentage: 60,
  proctorCopyPaste: true,
  proctorTabChange: true,
  maxViolations: 3,
  levelSignal: [{ chapterId: 6688, weightage: 100 }],
} as unknown as AssessmentRow;

const SIX_SETS = ['A+', 'A', 'B', 'C', 'D', 'E'].map((levelCode, i) => ({
  id: 61 + i,
  levelCode,
}));
const BANDS = [
  { id: 1, grade: 'A+', scoreMin: 90, scoreMax: null },
  { id: 2, grade: 'A', scoreMin: 80, scoreMax: 89 },
  { id: 3, grade: 'B', scoreMin: 70, scoreMax: 79 },
  { id: 4, grade: 'C', scoreMin: 60, scoreMax: 69 },
  { id: 5, grade: 'D', scoreMin: null, scoreMax: 59 },
  { id: 6, grade: 'E', scoreMin: null, scoreMax: 39 },
];

/** A set of 20 questions whose correct option is always 1. */
const SET = Array.from({ length: 20 }, (_, i) => ({
  questionId: 100 + i,
  correctOption: 1,
}));
const QUESTIONS = SET.map((q) => ({
  questionId: q.questionId,
  question: `wug ${q.questionId}`,
  options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
}));

const NOT_STARTED = null;
const RUNNING = {
  id: 41,
  studentId: STUDENT,
  aiAssessmentId: 15,
  questionSetId: 64,
  status: 0,
  startedAt: ago(10 * MINUTE),
  deadlineAt: ahead(35 * MINUTE),
  violationCount: 0,
  score: null,
  totalQuestions: null,
  percentage: null,
  passed: null,
  submittedAt: null,
  submissionType: null,
} as unknown as AttemptRow;
const TIME_UP = { ...RUNNING, deadlineAt: ago(10 * MINUTE) } as AttemptRow;
const SUBMITTED = {
  ...RUNNING,
  status: 1,
  score: 13,
  totalQuestions: 20,
  percentage: '65.00',
  passed: true,
  submittedAt: ago(MINUTE),
  submissionType: 'manual',
} as unknown as AttemptRow;

function build(
  answers: unknown[][],
  opts: {
    enrolled?: boolean;
    results?: Map<number, Map<number, number>>;
    row?: AttemptRow;
  } = {},
) {
  const { db, log, state } = fakeDb(answers);
  state.row = (opts.row ?? RUNNING) as never;
  const moduleContent = {
    moduleInfo: jest.fn(() =>
      Promise.resolve({
        moduleId: 896,
        name: 'wug',
        bootcampId: 1040,
        orgId: 4,
      }),
    ),
    isEnrolled: jest.fn(() => Promise.resolve(opts.enrolled ?? true)),
    chaptersOfModule: jest.fn(() =>
      Promise.resolve([
        {
          chapterId: 6688,
          title: 'Closures Quiz',
          topicId: 4,
          order: 2,
          quizIds: [1],
          codingQuestionId: null,
          assessment: null,
        },
      ]),
    ),
    resultsFor: jest.fn(() => Promise.resolve(opts.results ?? new Map())),
  };
  // Stands in for the explanation service: its answer names the question
  // it was asked about, so a test can see which one reached it.
  const explanations = {
    explanationFor: jest.fn((questionId: number) =>
      Promise.resolve({
        questionId,
        explanation: `why ${questionId}`,
        cached: false,
      }),
    ),
  };
  const service = new AttemptService(
    db as never,
    moduleContent as never,
    explanations as never,
  );
  const attemptWrites = () => written(log.updates, studentAssessment);
  return { service, log, moduleContent, attemptWrites, explanations };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

describe('the student card', () => {
  it('is empty when the module has no assessment for students', async () => {
    const { service } = build([[]]);

    expect(await service.state(896, STUDENT)).toEqual({ assessmentId: null });
  });

  it('shows an open assessment with its tiles and proctoring numbers', async () => {
    const { service } = build([[LIVE], []]);

    const card = await service.state(896, STUDENT);

    expect(card).toMatchObject({
      assessmentId: 15,
      state: 'open',
      questions: 20,
      timeLimitMinutes: 45,
      passingPercentage: 60,
      proctoring: { copyPaste: true, tabChange: true, maxViolations: 3 },
      attempt: null,
      result: null,
    });
  });

  it('shows a completed attempt with its result', async () => {
    const { service } = build([[LIVE], [SUBMITTED]]);

    const card = await service.state(896, STUDENT);

    expect(card).toMatchObject({
      state: 'completed',
      result: { score: 13, totalQuestions: 20, percentage: 65, passed: true },
    });
  });

  it('never shows the set, the level or the Baseline tag', async () => {
    const { service } = build([[LIVE], [SUBMITTED]]);

    const text = JSON.stringify(await service.state(896, STUDENT));

    expect(text).not.toMatch(/questionSetId|levelCode|isBaseline|levelSignal/);
  });

  it('refuses a student who is not enrolled', async () => {
    const { service } = build([[LIVE], []], { enrolled: false });

    expect(await codeOf(service.state(896, STUDENT))).toBe('NOT_ENROLLED');
  });

  it('is chosen among the assessments the wizard made', async () => {
    // One made by the earlier flow, saved later, must not hide a live
    // assessment of the wizard, nor be offered here with no time limit.
    const { service, log } = build([[LIVE], []]);

    await service.state(896, STUDENT);

    expect(textOf(log.conditions[0])).toContain('"wizard_step" is not null');
  });
});

describe('starting an attempt', () => {
  it('is refused before the assessment opens and after it ends', async () => {
    const scheduled = {
      ...LIVE,
      status: 'scheduled',
      startDatetime: ahead(60 * MINUTE),
    };
    const ended = { ...LIVE, endDatetime: ago(MINUTE) };

    expect(
      await codeOf(
        build([[scheduled], [NOT_STARTED]]).service.start(15, STUDENT),
      ),
    ).toBe('ASSESSMENT_NOT_OPEN');
    expect(
      await codeOf(build([[ended], [NOT_STARTED]]).service.start(15, STUDENT)),
    ).toBe('ASSESSMENT_ENDED');
  });

  it('is refused for an assessment a newer one has replaced', async () => {
    const newer = { ...LIVE, id: 16, savedAt: ago(MINUTE) };
    const { service } = build([[LIVE], [NOT_STARTED], [LIVE, newer]]);

    expect(await codeOf(service.start(15, STUDENT))).toBe(
      'ASSESSMENT_NOT_OPEN',
    );
  });

  it('is refused for a student who is not enrolled', async () => {
    const { service } = build([[LIVE]], { enrolled: false });

    expect(await codeOf(service.start(15, STUDENT))).toBe('NOT_ENROLLED');
  });

  it('does not find an assessment the earlier flow made', async () => {
    // The database, asked for a wizard assessment with that id, has none.
    const { service, log } = build([[]]);

    expect(await codeOf(service.start(15, STUDENT))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    expect(textOf(log.conditions[0])).toContain('"wizard_step" is not null');
  });

  const firstStart = (sets: unknown[], rest: unknown[][] = []) => [
    [LIVE],
    [NOT_STARTED],
    [LIVE],
    sets,
    ...rest,
    [{ ...RUNNING, startedAt: null, questionSetId: null }],
    QUESTIONS,
    [],
  ];

  it("gives everyone a Baseline's one set", async () => {
    const { service, attemptWrites, moduleContent } = build(
      firstStart([{ id: 70, levelCode: null }]),
    );

    await service.start(15, STUDENT);

    expect(attemptWrites()[0]).toMatchObject({
      questionSetId: 70,
      levelSignalScore: null,
    });
    // No results are looked up: there is nothing to choose between.
    expect(moduleContent.resultsFor).not.toHaveBeenCalled();
  });

  it('gives a student the set their results in the module earn', async () => {
    const { service, attemptWrites } = build(firstStart(SIX_SETS, [BANDS]), {
      results: new Map([[STUDENT, new Map([[6688, 85]])]]),
    });

    await service.start(15, STUDENT);

    // 85% is band A: Set A, the second of the six.
    expect(attemptWrites()[0]).toMatchObject({
      questionSetId: 62,
      levelSignalScore: '85',
    });
  });

  it('gives a student with no results in the module Set C', async () => {
    const { service, attemptWrites } = build(firstStart(SIX_SETS, [BANDS]));

    await service.start(15, STUDENT);

    expect(attemptWrites()[0]).toMatchObject({
      questionSetId: 64,
      levelSignalScore: null,
    });
  });

  it('starts the clock: 45 minutes from now', async () => {
    const { service, attemptWrites } = build(
      firstStart([{ id: 70, levelCode: null }]),
    );

    await service.start(15, STUDENT);

    const { startedAt, deadlineAt } = attemptWrites()[0];
    expect(new Date(deadlineAt).getTime() - new Date(startedAt).getTime()).toBe(
      45 * MINUTE,
    );
    expect(Math.abs(new Date(startedAt).getTime() - Date.now())).toBeLessThan(
      5000,
    );
  });

  it('returns the questions in the student own order, with no correct answers', async () => {
    const { service } = build(firstStart([{ id: 70, levelCode: null }]));

    const attempt = await service.start(15, STUDENT);

    expect(attempt.questions.map((q) => q.questionId)).toEqual(
      orderForStudent(QUESTIONS, 15, STUDENT).map((q) => q.questionId),
    );
    expect(attempt.questions.map((q) => q.position)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
    expect(JSON.stringify(attempt)).not.toMatch(/correctOption/);
  });

  it('resumes a running attempt: same clock, saved answers, nothing rewritten', async () => {
    const { service, log } = build([
      [LIVE],
      [RUNNING],
      QUESTIONS,
      [{ questionId: 103, selectedOption: 2 }],
    ]);

    const attempt = await service.start(15, STUDENT);

    expect(attempt.startedAt).toBe(RUNNING.startedAt);
    expect(attempt.deadlineAt).toBe(RUNNING.deadlineAt);
    expect(attempt.secondsLeft).toBeGreaterThan(34 * 60);
    expect(
      attempt.questions.find((q) => q.questionId === 103)!.selectedOption,
    ).toBe(2);
    expect(log.updates).toHaveLength(0);
    expect(log.inserts).toHaveLength(0);
  });

  it('does not start a second attempt after submitting', async () => {
    const { service } = build([[LIVE], [SUBMITTED]]);

    expect(await codeOf(service.start(15, STUDENT))).toBe(
      'ATTEMPT_ALREADY_SUBMITTED',
    );
  });
});

describe('saving an answer', () => {
  it('stores the answer and says how many are answered', async () => {
    const { service, log } = build([
      [LIVE],
      [RUNNING],
      [{ id: 1 }],
      [{ count: 7 }],
    ]);

    const result = await service.saveAnswer(15, 103, 2, STUDENT);

    expect(result).toMatchObject({ saved: true, answered: 7 });
    expect(written(log.inserts, studentAnswers)[0]).toMatchObject({
      studentId: STUDENT,
      aiAssessmentId: 15,
      questionId: 103,
      selectedOption: 2,
    });
  });

  it("refuses a question that is not in the student's set", async () => {
    const { service, log } = build([[LIVE], [RUNNING], []]);

    expect(await codeOf(service.saveAnswer(15, 999, 1, STUDENT))).toBe(
      'QUESTION_NOT_IN_SET',
    );
    expect(log.inserts).toHaveLength(0);
  });

  it('refuses after the deadline, and closes the attempt', async () => {
    const { service, log, attemptWrites } = build(
      [[LIVE], [TIME_UP], SET, [], BANDS],
      { row: TIME_UP },
    );

    expect(await codeOf(service.saveAnswer(15, 103, 1, STUDENT))).toBe(
      'ATTEMPT_TIME_UP',
    );
    expect(attemptWrites()[0]).toMatchObject({
      status: 1,
      submissionType: 'timer',
    });
    // The answer that came too late is not among those scored.
    expect(
      written(log.inserts, studentAnswers)[0].every(
        (row: { selectedOption: number | null }) => row.selectedOption === null,
      ),
    ).toBe(true);
  });

  it('refuses just after the deadline, but leaves the attempt open for a submit on its way', async () => {
    // One second late. A submit sent at 0:00 is allowed thirty; closing the
    // attempt here would throw away the answers it carries.
    const justLate = { ...RUNNING, deadlineAt: ago(1000) } as AttemptRow;
    const { service, log } = build([[LIVE], [justLate]], { row: justLate });

    expect(await codeOf(service.saveAnswer(15, 103, 1, STUDENT))).toBe(
      'ATTEMPT_TIME_UP',
    );
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
  });

  it('takes the attempt lock, so it cannot slip between a submit and its scoring', async () => {
    const { service, log } = build([
      [LIVE],
      [RUNNING],
      [{ id: 1 }],
      [{ count: 7 }],
    ]);

    await service.saveAnswer(15, 103, 2, STUDENT);

    expect(log.rowLocks).toBe(1);
  });

  it('refuses before the attempt has started and after it is submitted', async () => {
    expect(
      await codeOf(
        build([[LIVE], [NOT_STARTED]]).service.saveAnswer(15, 103, 1, STUDENT),
      ),
    ).toBe('ATTEMPT_NOT_FOUND');
    expect(
      await codeOf(
        build([[LIVE], [SUBMITTED]]).service.saveAnswer(15, 103, 1, STUDENT),
      ),
    ).toBe('ATTEMPT_ALREADY_SUBMITTED');
  });
});

describe('proctoring violations', () => {
  it('warns on the first: 1 of 3', async () => {
    const { service, log } = build([[LIVE], [RUNNING]]);

    const result = await service.violation(15, 'tab_change', STUDENT);

    expect(result).toEqual({
      count: 1,
      limit: 3,
      autoSubmitted: false,
      counted: true,
    });
    expect(written(log.inserts, aiAssessmentViolations)[0]).toMatchObject({
      studentAssessmentId: 41,
      type: 'tab_change',
      sequence: 1,
      action: 'warning',
    });
  });

  it('submits the attempt on the third', async () => {
    const two = { ...RUNNING, violationCount: 2 } as AttemptRow;
    const { service, log, attemptWrites } = build(
      [[LIVE], [two], SET, [], BANDS],
      { row: two },
    );

    const result = await service.violation(15, 'copy_paste', STUDENT);

    expect(result).toMatchObject({ count: 3, limit: 3, autoSubmitted: true });
    expect(written(log.inserts, aiAssessmentViolations)[0]).toMatchObject({
      sequence: 3,
      action: 'auto_submitted',
    });
    expect(attemptWrites().at(-1)).toMatchObject({
      status: 1,
      submissionType: 'violations',
    });
  });

  it('counts under a lock on the attempt, so two at once cannot both be the first', async () => {
    const { service, log } = build([[LIVE], [RUNNING]]);

    await service.violation(15, 'tab_change', STUDENT);

    expect(log.rowLocks).toBe(1);
  });

  it('does not count a kind that is not being tracked', async () => {
    const untracked = { ...LIVE, proctorTabChange: false };
    const { service, log } = build([[untracked], [RUNNING]]);

    const result = await service.violation(15, 'tab_change', STUDENT);

    expect(result).toMatchObject({
      count: 0,
      counted: false,
      autoSubmitted: false,
    });
    expect(log.inserts).toHaveLength(0);
  });

  it('does not count a violation after the time is up', async () => {
    // The attempt has not been closed yet, but it is over.
    const two = { ...TIME_UP, violationCount: 2 } as AttemptRow;
    const { service, log } = build([[LIVE], [two]], { row: two });

    const result = await service.violation(15, 'tab_change', STUDENT);

    expect(result).toMatchObject({
      count: 2,
      counted: false,
      autoSubmitted: false,
    });
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
  });

  it('ignores a violation after the attempt is submitted', async () => {
    const { service, log } = build([[LIVE], [SUBMITTED]]);

    const result = await service.violation(15, 'tab_change', STUDENT);

    expect(result.counted).toBe(false);
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
  });
});

describe('submitting', () => {
  const answer = (questionId: number, selectedOption: number) => ({
    questionId,
    selectedOption,
  });

  it("scores against the student's whole set, not only what was sent", async () => {
    // Sending one question answered correctly used to score 100%.
    const { service, log } = build([[LIVE], [RUNNING], SET, [], BANDS]);

    const result = await service.submit(15, [answer(100, 1)], STUDENT);

    expect(result).toMatchObject({
      score: 1,
      totalQuestions: 20,
      percentage: 5,
      passed: false,
      passingPercentage: 60,
    });
    // Every question of the set has an answer row, unanswered ones too.
    expect(written(log.inserts, studentAnswers)[0]).toHaveLength(20);
  });

  it('passes at the pass mark: 13 of 20 is 65%', async () => {
    const thirteen = SET.slice(0, 13).map((q) => answer(q.questionId, 1));
    const { service, attemptWrites } = build([
      [LIVE],
      [RUNNING],
      SET,
      [],
      BANDS,
    ]);

    const result = await service.submit(15, thirteen, STUDENT);

    expect(result).toMatchObject({ score: 13, percentage: 65, passed: true });
    expect(attemptWrites()[0]).toMatchObject({
      status: 1,
      submissionType: 'manual',
      score: 13,
      totalQuestions: 20,
      percentage: '65',
      passed: true,
    });
  });

  it('lays answers sent with the submit over the saved ones', async () => {
    const saved = [
      { questionId: 100, selectedOption: 2 },
      { questionId: 101, selectedOption: 1 },
    ];
    const { service } = build([[LIVE], [RUNNING], SET, saved, BANDS]);

    // 100 is corrected by the submit; 101 stands as saved.
    const result = await service.submit(15, [answer(100, 1)], STUDENT);

    expect(result.score).toBe(2);
  });

  it('keeps a saved answer when the submit names its question with no choice', async () => {
    const saved = [
      { questionId: 100, selectedOption: 1 },
      { questionId: 101, selectedOption: 1 },
    ];
    const { service } = build([[LIVE], [RUNNING], SET, saved, BANDS]);

    // 100 arrives with no choice at all and stands as saved; 101 is
    // cleared on purpose, with an explicit null.
    const result = await service.submit(
      15,
      [{ questionId: 100 }, { questionId: 101, selectedOption: null }],
      STUDENT,
    );

    expect(result.score).toBe(1);
  });

  it('ignores a question from outside the set', async () => {
    const { service } = build([[LIVE], [RUNNING], SET, [], BANDS]);

    const result = await service.submit(
      15,
      [answer(999, 1), answer(100, 1)],
      STUDENT,
    );

    expect(result).toMatchObject({ score: 1, totalQuestions: 20 });
  });

  it('scores a late submit from what was saved in time', async () => {
    const saved = [{ questionId: 100, selectedOption: 1 }];
    const everything = SET.map((q) => answer(q.questionId, 1));
    const { service, attemptWrites } = build(
      [[LIVE], [TIME_UP], SET, saved, BANDS],
      { row: TIME_UP },
    );

    const result = await service.submit(15, everything, STUDENT);

    expect(result.score).toBe(1);
    expect(attemptWrites()[0].submissionType).toBe('timer');
  });

  it('returns the recorded result for a second submit, and writes nothing', async () => {
    const { service, log } = build([[LIVE], [SUBMITTED]]);

    const result = await service.submit(15, [answer(100, 1)], STUDENT);

    expect(result).toMatchObject({ score: 13, percentage: 65, passed: true });
    expect(log.inserts).toHaveLength(0);
    expect(log.updates).toHaveLength(0);
  });

  it('records the level the result earns, once', async () => {
    const all = SET.map((q) => answer(q.questionId, 1));
    const { service, log } = build([[LIVE], [RUNNING], SET, [], BANDS]);

    await service.submit(15, all, STUDENT);

    expect(written(log.inserts, studentLevelRelation)).toEqual([
      expect.objectContaining({
        studentId: STUDENT,
        levelId: 1,
        aiAssessmentId: 15,
        bootcampId: 1040,
      }),
    ]);
  });

  it('is refused before the attempt has started', async () => {
    const { service } = build([[LIVE], [NOT_STARTED]]);

    expect(await codeOf(service.submit(15, [], STUDENT))).toBe(
      'ATTEMPT_NOT_FOUND',
    );
  });
});

describe('closing what students left open', () => {
  const open = [{ studentId: 501 }, { studentId: 502 }];
  const closing = (studentId: number) => [
    [{ ...TIME_UP, studentId }],
    SET,
    [],
    BANDS,
    [{ ...SUBMITTED, studentId }],
  ];

  it('before a delete, closes every started attempt whatever its deadline', async () => {
    const { service, log, attemptWrites } = build(
      [open, ...closing(501), ...closing(502)],
      { row: TIME_UP },
    );

    await service.closeStarted(LIVE);

    expect(attemptWrites()).toHaveLength(2);
    expect(attemptWrites()[0]).toMatchObject({
      status: 1,
      submissionType: 'timer',
    });
    // No deadline in the condition: the assessment, open, started.
    expect(valuesIn(log.conditions[0])).toEqual([15, 0]);
  });

  it('for a report, closes only attempts past their deadline and its grace', async () => {
    const { service, log } = build([[]]);

    await service.closeExpired(LIVE);

    const values = valuesIn(log.conditions[0]);
    expect(values.slice(0, 2)).toEqual([15, 0]);
    const cutoff = new Date(values[2] as string).getTime();
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(30 * 1000);
    expect(Date.now() - cutoff).toBeLessThan(35 * 1000);
  });

  it('for a grade, looks at every assessment of the module', async () => {
    const other = { ...LIVE, id: 16 };
    const { service, log } = build([[LIVE, other], [], []]);

    await service.closeExpiredInModule(896);

    expect(valuesIn(log.conditions[1])[0]).toBe(15);
    expect(valuesIn(log.conditions[2])[0]).toBe(16);
  });
});

describe('the result', () => {
  const ENDED = { ...LIVE, endDatetime: ago(MINUTE) };

  it('shows the marks as they were recorded, not as the answer key reads now', async () => {
    // Question 100 was marked wrong when the attempt was scored. Its answer
    // key has since been corrected to the option the student chose; the
    // list must still add up to the score beside it.
    const { service } = build([
      [ENDED],
      [SUBMITTED],
      QUESTIONS.map((q) => ({ ...q, correctOption: 1 })),
      [{ questionId: 100, selectedOption: 1, isCorrect: 0 }],
    ]);

    const result = await service.result(15, STUDENT);

    expect(result.questions.find((q) => q.questionId === 100)).toMatchObject({
      selectedOption: 1,
      correctOption: 1,
      isCorrect: false,
    });
  });

  it('holds back which answers were right while classmates can still take it', async () => {
    // The first to submit a Baseline, which has one set for everyone, used
    // to be handed its whole answer key with days still to run.
    const { service } = build([
      [LIVE],
      [SUBMITTED],
      QUESTIONS.map((q) => ({ ...q, correctOption: 1 })),
      [{ questionId: 100, selectedOption: 1, isCorrect: 1 }],
    ]);

    const result = await service.result(15, STUDENT);

    expect(result).toMatchObject({ score: 13, answersVisible: false });
    for (const question of result.questions) {
      expect(question.correctOption).toBeNull();
      expect(question.isCorrect).toBeNull();
    }
    expect(result.questions.find((q) => q.questionId === 100)).toMatchObject({
      selectedOption: 1,
    });
  });

  it('is not given before the student submits', async () => {
    const { service } = build([[LIVE], [RUNNING]]);

    expect(await codeOf(service.result(15, STUDENT))).toBe(
      'ATTEMPT_NOT_SUBMITTED',
    );
  });

  it('lists every question in the order the student saw it, with the right answer', async () => {
    const withAnswers = QUESTIONS.map((q) => ({ ...q, correctOption: 1 }));
    const { service } = build([
      [ENDED],
      [SUBMITTED],
      withAnswers,
      [
        { questionId: 100, selectedOption: 1, isCorrect: 1 },
        { questionId: 101, selectedOption: 3, isCorrect: 0 },
      ],
    ]);

    const result = await service.result(15, STUDENT);

    expect(result).toMatchObject({ score: 13, percentage: 65, passed: true });
    expect(result.questions.map((q) => q.questionId)).toEqual(
      orderForStudent(QUESTIONS, 15, STUDENT).map((q) => q.questionId),
    );
    const byId = new Map(result.questions.map((q) => [q.questionId, q]));
    expect(byId.get(100)).toMatchObject({ selectedOption: 1, isCorrect: true });
    expect(byId.get(101)).toMatchObject({
      selectedOption: 3,
      isCorrect: false,
    });
    expect(byId.get(102)).toMatchObject({
      selectedOption: null,
      isCorrect: false,
    });
  });
});

describe('explaining a question', () => {
  it("explains a question of the student's own set once they have submitted", async () => {
    const { service, log } = build([[LIVE], [SUBMITTED], [{ id: 7 }]]);

    expect(await service.explanation(15, 100, STUDENT)).toEqual({
      questionId: 100,
      explanation: 'why 100',
      cached: false,
    });
    // Looked for in the set this student was given, and nowhere else.
    expect(valuesIn(log.conditions[2])).toEqual([64, 100]);
  });

  it('is given right after submitting, while the rest of the class can still take it', async () => {
    // Decided on 16 December 2026: unlike the answer key on the result, an
    // explanation does not wait for the assessment to end.
    const { service } = build([[LIVE], [SUBMITTED], [{ id: 7 }]]);

    expect(new Date(LIVE.endDatetime as string).getTime()).toBeGreaterThan(
      Date.now(),
    );
    expect((await service.explanation(15, 100, STUDENT)).explanation).toBe(
      'why 100',
    );
  });

  it('is not given before the student submits, nor to one who never started', async () => {
    for (const attempt of [[RUNNING], []]) {
      const { service, explanations } = build([[LIVE], attempt]);

      expect(await codeOf(service.explanation(15, 100, STUDENT))).toBe(
        'ATTEMPT_NOT_SUBMITTED',
      );
      expect(explanations.explanationFor).not.toHaveBeenCalled();
    }
  });

  it("is refused for a question that is not in the student's set", async () => {
    const { service, explanations } = build([[LIVE], [SUBMITTED], []]);

    expect(await codeOf(service.explanation(15, 999, STUDENT))).toBe(
      'QUESTION_NOT_IN_SET',
    );
    expect(explanations.explanationFor).not.toHaveBeenCalled();
  });

  it('is not found for an assessment that is deleted or the earlier flow made', async () => {
    const { service, log } = build([[]]);

    expect(await codeOf(service.explanation(15, 100, STUDENT))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    expect(textOf(log.conditions[0])).toContain('"wizard_step" is not null');
  });
});
