import { and, eq, inArray, notInArray } from 'drizzle-orm';
import { AiAssessmentMappingHelpers } from 'src/ai-assessment/ai-assessment.mapping.helpers';
import { AiAssessmentMappingService } from 'src/ai-assessment/ai-assessment.mapping.service';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { withIsoTimes } from 'src/adaptive-assessment/iso-times.interceptor';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { levels } from 'src/db/schema/level';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import {
  zuvyChaptersRO,
  zuvyModulesRO,
} from 'src/db/schema/zuvy-readonly.schema';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import {
  ARJUN,
  BOOTCAMP,
  CHAPTER,
  Engine,
  MODULE,
  ORG,
  OTHER_ORG,
  PRIYA,
  STAFF,
  Services,
  codeOf,
  enrol,
  seedModule,
  servicesOn,
  startEngine,
  topicIds,
} from './engine';

/**
 * The whole redesign, end to end, against a real Postgres: an instructor
 * takes an assessment from the eligibility check to live, students take it,
 * staff read the reports, questions are generated and deleted, and the
 * earlier flow goes on beside it.
 *
 * Each test builds on the one before, as a person using the product would.
 * What is checked first of all is that every statement the services send is
 * one Postgres accepts; the outcomes are checked too.
 */

const DAY = 24 * 60 * 60 * 1000;
const inDays = (days: number) =>
  new Date(Date.now() + days * DAY).toISOString();
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

let engine: Engine;
let s: Services;

beforeAll(async () => {
  engine = await startEngine();
  await seedModule(engine.db);
  s = servicesOn(engine.db);
});

afterAll(async () => {
  await engine?.close();
});

/** The id of the Baseline made in the first block, for the later ones. */
let baselineId: number;

describe('an instructor takes a Baseline from eligibility to live', () => {
  it('checks the module, and is offered the latest three graded chapters', async () => {
    const eligibility = await s.assessments.eligibility(MODULE, STAFF);

    expect(eligibility).toEqual({
      moduleId: MODULE,
      moduleName: 'JavaScript Fundamentals',
      eligible: true,
      requirements: [],
      wouldBeBaseline: true,
    });

    const { chapters } = await s.assessments.gradedChapters(MODULE, STAFF);
    expect(chapters.map((c) => [c.chapterId, c.weightage])).toEqual([
      [CHAPTER.ASSESSMENT, 50],
      [CHAPTER.CODING, 30],
      [CHAPTER.QUIZ, 20],
    ]);
  });

  it('is refused for another org', async () => {
    expect(
      await codeOf(
        s.assessments.eligibility(MODULE, { userId: 8, orgId: OTHER_ORG }),
      ),
    ).toBe('ORG_MISMATCH');
  });

  it('creates the draft, which is the Baseline: one set', async () => {
    const created = await s.assessments.create(
      {
        moduleId: MODULE,
        chapterId: CHAPTER.ADAPTIVE,
        title: 'Baseline check',
        objective: 'wug',
        expectedOutcomes: 'lorp',
        questionsPerSet: 5,
      },
      STAFF,
    );
    baselineId = created.id;

    expect(created).toMatchObject({
      isBaseline: true,
      status: 'draft',
      wizardStep: 1,
    });
    expect(created.pool).toMatchObject({ status: 'not_built', setCount: 1 });
  });

  it('edits the details, under the lock an edit takes', async () => {
    const updated = await s.assessments.updateDetails(
      baselineId,
      { title: 'Baseline check, revised' },
      STAFF,
    );

    expect(updated.title).toBe('Baseline check, revised');
    expect(
      await codeOf(
        s.assessments.updateDetails(
          baselineId,
          { title: 'x' },
          { userId: 8, orgId: OTHER_ORG },
        ),
      ),
    ).toBe('ORG_MISMATCH');
  });

  it('proposes a table, checks it against the bank, and saves it', async () => {
    const ids = await topicIds(s);
    const proposal = await s.assessments.proposeDistribution(
      baselineId,
      { topicIds: [ids.Wug, ids.Lorp] },
      STAFF,
    );

    expect(proposal.check).toMatchObject({
      sets: 1,
      canBuild: true,
      totalShort: 0,
    });
    // Twelve, whether a question's difficulty was stored as "easy" or "EASY".
    expect(proposal.check.topics[0].cells.easy.has).toBe(12);

    const rows = proposal.distribution.map((d) => ({
      topicId: d.topicId as number,
      easy: d.easy,
      medium: d.medium,
      hard: d.hard,
    }));
    const check = await s.assessments.checkDistribution(
      baselineId,
      { distribution: rows },
      STAFF,
    );
    expect(check.totalPerSet).toBe(5);

    const saved = await s.assessments.saveBlueprint(
      baselineId,
      { distribution: rows },
      STAFF,
    );
    expect(saved.assessment.distribution).toHaveLength(2);
    expect(saved.assessment.wizardStep).toBe(2);
  });

  it('builds the one set, and saving the same table again leaves it built', async () => {
    const built = await s.assessments.buildPool(baselineId, STAFF);
    expect(built.sets).toEqual([{ id: expect.any(Number), levelCode: null }]);

    const review = await s.assessments.sets(baselineId, STAFF);
    expect(review.summary).toMatchObject({
      sets: 1,
      questionsPerSet: 5,
      common: 0,
      unique: 5,
    });

    // The stored table is read back with its keys in the database's order;
    // it is still the same table.
    const detail = await s.assessments.get(baselineId, STAFF);
    const again = await s.assessments.saveBlueprint(
      baselineId,
      {
        distribution: detail.distribution.map((d) => ({
          topicId: d.topicId as number,
          easy: d.easy,
          medium: d.medium,
          hard: d.hard,
        })),
      },
      STAFF,
    );
    expect(again.assessment.pool.status).toBe('built');
  });

  it('takes its settings and goes live, after which it is locked', async () => {
    await s.assessments.updateSettings(
      baselineId,
      {
        passingPercentage: 60,
        timeLimitMinutes: 45,
        proctoring: { copyPaste: true, tabChange: true, maxViolations: 3 },
      },
      STAFF,
    );
    const live = await s.assessments.publish(
      baselineId,
      { mode: 'now', endDatetime: inDays(1) },
      STAFF,
    );

    expect(live).toMatchObject({
      displayStatus: 'published',
      locked: true,
      visibility: 'current',
    });
    expect(
      await codeOf(
        s.assessments.updateDetails(baselineId, { title: 'x' }, STAFF),
      ),
    ).toBe('ASSESSMENT_LIVE_LOCKED');

    const list = await s.assessments.list(MODULE, STAFF);
    expect(list.assessments[0]).toMatchObject({
      id: baselineId,
      isBaseline: true,
      visibility: 'current',
      canDelete: false,
    });
  });
});

describe('students take it', () => {
  let questionIds: number[];

  it('shows the card, starts the clock, and gives the questions without their answers', async () => {
    expect(await s.attempts.state(MODULE, PRIYA)).toMatchObject({
      assessmentId: baselineId,
      state: 'open',
      questions: 5,
      timeLimitMinutes: 45,
    });

    const attempt = withIsoTimes(await s.attempts.start(baselineId, PRIYA));
    questionIds = attempt.questions.map((q) => q.questionId);

    expect(attempt.questions).toHaveLength(5);
    expect(attempt.secondsLeft).toBeGreaterThan(44 * 60);
    // As a browser needs it, not as the database writes it.
    expect(attempt.deadlineAt).toMatch(ISO);
    expect(JSON.stringify(attempt)).not.toMatch(/correctOption/);

    // A reload resumes the same attempt.
    const resumed = await s.attempts.start(baselineId, PRIYA);
    expect(new Date(resumed.startedAt!).getTime()).toBe(
      new Date(attempt.startedAt!).getTime(),
    );
  });

  it('saves answers, counts a violation, and scores the submit against the whole set', async () => {
    expect(
      await s.attempts.saveAnswer(baselineId, questionIds[0], 1, PRIYA),
    ).toMatchObject({ saved: true, answered: 1 });
    // Changing an answer leaves one row.
    expect(
      await s.attempts.saveAnswer(baselineId, questionIds[0], 2, PRIYA),
    ).toMatchObject({ answered: 1 });
    expect(
      await codeOf(s.attempts.saveAnswer(baselineId, 999999, 1, PRIYA)),
    ).toBe('QUESTION_NOT_IN_SET');

    expect(await s.attempts.violation(baselineId, 'tab_change', PRIYA)).toEqual(
      {
        count: 1,
        limit: 3,
        autoSubmitted: false,
        counted: true,
      },
    );

    const result = await s.attempts.submit(
      baselineId,
      questionIds
        .slice(0, 4)
        .map((questionId) => ({ questionId, selectedOption: 1 })),
      PRIYA,
    );
    expect(result).toMatchObject({
      score: 4,
      totalQuestions: 5,
      percentage: 80,
      passed: true,
    });

    // A second submit returns the same result and changes nothing.
    expect(await s.attempts.submit(baselineId, [], PRIYA)).toMatchObject({
      score: 4,
      percentage: 80,
    });
    expect(await codeOf(s.attempts.start(baselineId, PRIYA))).toBe(
      'ATTEMPT_ALREADY_SUBMITTED',
    );
  });

  it('shows the result, and a module grade made of everything graded', async () => {
    // Still open to the rest of the class, so the score and no answer key.
    const result = await s.attempts.result(baselineId, PRIYA);
    expect(result).toMatchObject({ percentage: 80, answersVisible: false });
    expect(result.questions).toHaveLength(5);
    expect(
      result.questions.filter(
        (q) => q.correctOption !== null || q.isCorrect !== null,
      ),
    ).toHaveLength(0);

    // Quiz 100, coding 100, module assessment 70, this assessment 80.
    const grade = await s.reports.studentGrade(MODULE, PRIYA);
    expect(grade.grade).toBe(87.5);
    expect(grade.sources).toHaveLength(4);

    expect(await s.attempts.state(MODULE, PRIYA)).toMatchObject({
      state: 'completed',
    });
  });

  it('explains a question of her set right after she submits, once per question', async () => {
    const asked = (await s.attempts.result(baselineId, PRIYA)).questions[0]
      .questionId;
    const [stored] = await engine.db
      .select({
        correctOption: zuvyQuestions.correctOption,
        options: zuvyQuestions.options,
      })
      .from(zuvyQuestions)
      .where(eq(zuvyQuestions.id, asked));
    const rightText = (stored.options as Record<string, string>)[
      String(stored.correctOption)
    ];
    s.model.reply = JSON.stringify({
      statedCorrectOption: stored.correctOption,
      explanation: 'Because wug.',
    });
    const callsBefore = s.model.calls;

    // The baseline is still open to the class; she has submitted.
    const first = await s.attempts.explanation(baselineId, asked, PRIYA);
    expect(first).toEqual({
      questionId: asked,
      explanation: `Correct option: ${stored.correctOption} - ${rightText}\n\nBecause wug.`,
      cached: false,
    });
    // Kept: the second ask is read back, and the model was asked once.
    expect(await s.attempts.explanation(baselineId, asked, PRIYA)).toEqual({
      ...first,
      cached: true,
    });
    expect(s.model.calls - callsBefore).toBe(1);

    expect(
      await codeOf(s.attempts.explanation(baselineId, 999999, PRIYA)),
    ).toBe('QUESTION_NOT_IN_SET');
    // Arjun has not started yet: there is no attempt to explain.
    expect(await codeOf(s.attempts.explanation(baselineId, asked, ARJUN))).toBe(
      'ATTEMPT_NOT_SUBMITTED',
    );
  });

  it('submits an attempt by itself at the third violation', async () => {
    await s.attempts.start(baselineId, ARJUN);
    await s.attempts.violation(baselineId, 'tab_change', ARJUN);
    await s.attempts.violation(baselineId, 'copy_paste', ARJUN);

    expect(
      await s.attempts.violation(baselineId, 'tab_change', ARJUN),
    ).toMatchObject({ count: 3, autoSubmitted: true });
    expect(await s.attempts.state(MODULE, ARJUN)).toMatchObject({
      state: 'completed',
    });
  });
});

describe('staff read the reports', () => {
  it('lists submissions by student name, with one in full and the module grades', async () => {
    const list = await s.reports.submissions(baselineId, STAFF);
    expect(list.submissions.map((x) => [x.studentId, x.status])).toEqual([
      [ARJUN, 'submitted'],
      [PRIYA, 'submitted'],
    ]);
    // A Baseline's one set has no level.
    expect(list.submissions[0].set).toMatchObject({ levelCode: null });

    const one = withIsoTimes(
      await s.reports.submission(baselineId, ARJUN, STAFF),
    );
    expect(one.submissionType).toBe('violations');
    expect(one.violations.map((v) => [v.sequence, v.action, v.limit])).toEqual([
      [1, 'warning', 3],
      [2, 'warning', 3],
      [3, 'auto_submitted', 3],
    ]);
    expect(one.violations[0].occurredAt).toMatch(ISO);

    const grades = await s.reports.moduleGrades(MODULE, STAFF);
    expect(grades.students.map((x) => [x.studentId, x.noResults])).toEqual([
      [ARJUN, false],
      [PRIYA, false],
    ]);
  });
});

describe('a second assessment in the module', () => {
  let id: number;

  it('is not the Baseline, may count chapters toward a level, and builds six sets', async () => {
    const created = await s.assessments.create(
      {
        moduleId: MODULE,
        chapterId: CHAPTER.ADAPTIVE,
        title: 'Second check',
        objective: 'wug',
        expectedOutcomes: 'lorp',
        questionsPerSet: 5,
      },
      STAFF,
    );
    id = created.id;
    expect(created.isBaseline).toBe(false);

    const ids = await topicIds(s);
    const distribution = [
      { topicId: ids.Wug, easy: 1, medium: 1, hard: 1 },
      { topicId: ids.Lorp, easy: 1, medium: 1, hard: 0 },
    ];
    // No chapter has to count: saved without any, it has no level signal.
    expect(
      (await s.assessments.saveBlueprint(id, { distribution }, STAFF))
        .assessment.levelSignal,
    ).toEqual([]);

    const saved = await s.assessments.saveBlueprint(
      id,
      {
        distribution,
        levelSignal: [
          { chapterId: CHAPTER.CODING, weightage: 60 },
          { chapterId: CHAPTER.QUIZ, weightage: 40 },
        ],
      },
      STAFF,
    );
    expect(saved.check).toMatchObject({ sets: 6, canBuild: true });

    const built = await s.assessments.buildPool(id, STAFF);
    expect(built.sets.map((x) => x.levelCode)).toEqual([
      'A+',
      'A',
      'B',
      'C',
      'D',
      'E',
    ]);
    expect((await s.assessments.sets(id, STAFF)).summary).toMatchObject({
      sets: 6,
      common: 2,
      unique: 3,
    });

    // Building again replaces the six sets with six.
    await s.assessments.buildPool(id, STAFF);
    expect((await s.assessments.sets(id, STAFF)).sets).toHaveLength(6);
  });

  it('is scheduled, rescheduled, and returns to draft when its size changes', async () => {
    await s.assessments.updateSettings(
      id,
      {
        passingPercentage: 50,
        timeLimitMinutes: 30,
        proctoring: { copyPaste: false, tabChange: false },
      },
      STAFF,
    );
    const scheduled = await s.assessments.publish(
      id,
      { mode: 'schedule', startDatetime: inDays(1), endDatetime: inDays(3) },
      STAFF,
    );
    expect(scheduled.displayStatus).toBe('scheduled');
    // Saved after the live Baseline, so it is the one students see.
    expect(await s.attempts.state(MODULE, PRIYA)).toMatchObject({
      assessmentId: id,
      state: 'scheduled',
    });

    const moved = await s.assessments.changeSchedule(
      id,
      { startDatetime: inDays(2), endDatetime: inDays(4) },
      STAFF,
    );
    expect(moved.displayStatus).toBe('scheduled');

    // Its sets were built for five questions. It cannot open with them.
    const resized = await s.assessments.updateDetails(
      id,
      { questionsPerSet: 6 },
      STAFF,
    );
    expect(resized).toMatchObject({ status: 'draft', displayStatus: 'draft' });
    expect(resized.pool.status).toBe('stale');
    expect(await codeOf(s.assessments.sets(id, STAFF))).toBe('POOL_NOT_BUILT');
    // And the Baseline is what students see again.
    expect(await s.attempts.state(MODULE, PRIYA)).toMatchObject({
      assessmentId: baselineId,
    });
  });

  it('is deleted without being removed, and is gone from every list', async () => {
    expect(await codeOf(s.assessments.remove(id, {}, STAFF))).toBe(
      'CONFIRMATION_REQUIRED',
    );
    expect(
      await s.assessments.remove(id, { confirm: true }, STAFF),
    ).toMatchObject({ deleted: true, wasBaseline: false });

    expect(await codeOf(s.assessments.get(id, STAFF))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    const list = await s.assessments.list(MODULE, STAFF);
    expect(list.assessments.map((a) => a.id)).not.toContain(id);
  });
});

describe('a six-set assessment gives each student the set their results earn', () => {
  it('reads the level signal at the start, and scores what was left open before a delete', async () => {
    const created = await s.assessments.create(
      {
        moduleId: MODULE,
        chapterId: CHAPTER.ADAPTIVE,
        title: 'Levelled',
        objective: 'wug',
        expectedOutcomes: 'lorp',
        questionsPerSet: 5,
      },
      STAFF,
    );
    const ids = await topicIds(s);
    await s.assessments.saveBlueprint(
      created.id,
      {
        distribution: [{ topicId: ids.Lorp, easy: 2, medium: 2, hard: 1 }],
        levelSignal: [
          { chapterId: CHAPTER.ASSESSMENT, weightage: 50 },
          { chapterId: CHAPTER.CODING, weightage: 30 },
          { chapterId: CHAPTER.QUIZ, weightage: 20 },
        ],
      },
      STAFF,
    );
    await s.assessments.buildPool(created.id, STAFF);
    await s.assessments.updateSettings(
      created.id,
      {
        passingPercentage: 60,
        timeLimitMinutes: 20,
        proctoring: { copyPaste: false, tabChange: true, maxViolations: 2 },
      },
      STAFF,
    );
    await s.assessments.publish(created.id, { mode: 'now' }, STAFF);

    await s.attempts.start(created.id, PRIYA);
    await s.attempts.start(created.id, ARJUN);
    const list = await s.reports.submissions(created.id, STAFF);
    const setOf = (studentId: number) =>
      list.submissions.find((x) => x.studentId === studentId)!.set!.levelCode;

    // Priya: 70 x 50% + 100 x 30% + 100 x 20% = 85, which is band A.
    expect(setOf(PRIYA)).toBe('A');
    // Arjun has no result in any of the three: Set C.
    expect(setOf(ARJUN)).toBe('C');

    const [attempt] = await engine.db
      .select()
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.studentId, PRIYA),
          eq(studentAssessment.aiAssessmentId, created.id),
        ),
      );
    expect(Number(attempt.levelSignalScore)).toBe(85);

    // Copy-paste is not tracked on this one.
    expect(
      await s.attempts.violation(created.id, 'copy_paste', PRIYA),
    ).toMatchObject({ counted: false });

    // It ends with both attempts open. Deleting it scores them first.
    await engine.db
      .update(aiAssessment)
      .set({ endDatetime: new Date(Date.now() - 60000).toISOString() })
      .where(eq(aiAssessment.id, created.id));
    expect(
      await s.assessments.remove(created.id, { confirm: true }, STAFF),
    ).toMatchObject({ deleted: true, attempted: 2 });

    const grade = await s.reports.studentGrade(MODULE, ARJUN);
    expect(grade.assessmentRemoved).toBe(true);
    expect(grade.sources).toContain('an earlier assessment');
  });
});

describe('a module with no chapter but the adaptive one', () => {
  const BARE_MODULE = 897;
  const ITS_CHAPTER = 6800;
  const NEW_IN_IT = {
    moduleId: BARE_MODULE,
    chapterId: ITS_CHAPTER,
    objective: 'wug',
    expectedOutcomes: 'lorp',
    questionsPerSet: 5,
  };

  it('has a Baseline and a six-set assessment, and every student sits Set C', async () => {
    await engine.db
      .insert(zuvyModulesRO)
      .values([
        { id: BARE_MODULE, bootcampId: BOOTCAMP, name: 'Nothing else in it' },
      ]);
    await engine.db.insert(zuvyChaptersRO).values([
      {
        id: ITS_CHAPTER,
        title: 'Adaptive Assessment',
        topicId: 9,
        moduleId: BARE_MODULE,
        order: 1,
      },
    ]);

    // It used to be refused here: the module has no quiz, coding or
    // assessment chapter for students to be told apart by.
    expect(await s.assessments.eligibility(BARE_MODULE, STAFF)).toMatchObject({
      eligible: true,
      wouldBeBaseline: true,
    });
    const baseline = await s.assessments.create(
      { ...NEW_IN_IT, title: 'On its own' },
      STAFF,
    );
    expect(baseline.isBaseline).toBe(true);

    // The one after it has six sets and nothing to choose between them by.
    const second = await s.assessments.create(
      { ...NEW_IN_IT, title: 'On its own, again' },
      STAFF,
    );
    expect(second.isBaseline).toBe(false);
    const ids = await topicIds(s);
    await s.assessments.saveBlueprint(
      second.id,
      { distribution: [{ topicId: ids.Lorp, easy: 2, medium: 2, hard: 1 }] },
      STAFF,
    );
    expect((await s.assessments.buildPool(second.id, STAFF)).sets).toHaveLength(
      6,
    );
    await s.assessments.updateSettings(
      second.id,
      {
        passingPercentage: 60,
        timeLimitMinutes: 20,
        proctoring: { copyPaste: false, tabChange: true, maxViolations: 2 },
      },
      STAFF,
    );
    await s.assessments.publish(second.id, { mode: 'now' }, STAFF);

    // Priya has results in the other module. Nothing counts here.
    await s.attempts.start(second.id, PRIYA);
    await s.attempts.start(second.id, ARJUN);
    const list = await s.reports.submissions(second.id, STAFF);
    const setOf = (studentId: number) =>
      list.submissions.find((x) => x.studentId === studentId)!.set!.levelCode;
    expect([setOf(PRIYA), setOf(ARJUN)]).toEqual(['C', 'C']);

    // And the rest of a student's way through it reads no other chapter:
    // the card, the submit, the result and the grade this module gives.
    expect(await s.attempts.state(BARE_MODULE, PRIYA)).toMatchObject({
      assessmentId: second.id,
      state: 'in_progress',
    });
    expect(await s.attempts.submit(second.id, [], PRIYA)).toMatchObject({
      score: 0,
      totalQuestions: 5,
    });
    expect((await s.attempts.result(second.id, PRIYA)).questions).toHaveLength(
      5,
    );
    // The module's grade is this assessment alone: nothing else is in it.
    expect(await s.reports.studentGrade(BARE_MODULE, PRIYA)).toMatchObject({
      grade: 0,
      sources: ['On its own, again'],
    });
    const grades = await s.reports.moduleGrades(BARE_MODULE, STAFF);
    expect(grades.students.find((x) => x.studentId === PRIYA)!.noResults).toBe(
      false,
    );
  });
});

describe('questions are generated, and the request is followed', () => {
  const request = {
    numberOfQuestions: 3,
    bloomsLevel: 'Apply',
    context: 'Week 3 notes',
    topicConfigurations: [
      {
        topicName: 'wug',
        topicDescription: 'd',
        totalQuestions: 3,
        questionCounts: { easy: 2, medium: 1, hard: 0 },
      },
    ],
  };
  const generated = (question: string, difficulty: string) => ({
    orgId: ORG,
    topicName: 'Wug',
    topicDescription: 'd',
    question,
    difficulty,
    options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
    correctOption: 1,
  });
  let requestId: number;

  it('records the request before its jobs, and shows it on the badge of its owner only', async () => {
    const started = await s.questions.enqueueGeneration(
      request as never,
      ORG,
      String(STAFF.userId),
    );
    requestId = started.generationRequestId;

    expect(started).toMatchObject({
      status: 'generating',
      totalRequested: 3,
      totalJobs: 1,
    });
    // The org's own spelling of the topic, and the request on the job.
    expect(s.queued.at(-1)).toMatchObject({
      topicName: 'Wug',
      generationRequestId: requestId,
      context: 'Week 3 notes',
      bloomsLevel: 'apply',
    });

    expect(await s.requests.current(STAFF)).toMatchObject({
      id: requestId,
      status: 'generating',
      canDismiss: false,
    });
    expect(await codeOf(s.requests.dismiss(requestId, STAFF))).toBe(
      'GENERATION_NOT_FINISHED',
    );
    const someoneElse = { userId: 99, orgId: ORG };
    expect(await s.requests.current(someoneElse)).toBeNull();
    expect(await codeOf(s.requests.detail(requestId, someoneElse))).toBe(
      'GENERATION_REQUEST_NOT_FOUND',
    );
  });

  it('closes with gaps when two of three arrive, and asks for the rest', async () => {
    await s.questions.createManyWithOutbox(
      [generated('new 1?', 'easy'), generated('new 2?', 'easy')] as never,
      String(STAFF.userId),
      requestId,
    );
    await s.requests.jobFinished(requestId);

    const detail = withIsoTimes(await s.requests.detail(requestId, STAFF));
    expect(detail).toMatchObject({
      status: 'completed_with_gaps',
      totalRequested: 3,
      totalGenerated: 2,
      canGenerateRemaining: true,
    });
    expect(detail.gaps).toEqual([
      {
        topicName: 'Wug',
        difficulty: 'medium',
        requested: 1,
        generated: 0,
        missing: 1,
      },
    ]);
    expect(detail.completedAt).toMatch(ISO);

    // The two that arrived are marked New for the person who asked.
    const page = (await s.bank.findAll({
      orgId: ORG,
      userId: STAFF.userId,
      limit: 5,
    })) as { data: Array<{ isNew: boolean }> };
    expect(page.data.filter((q) => q.isNew)).toHaveLength(2);

    const more = await s.questions.generateRemaining(requestId, STAFF);
    expect(more.totalRequested).toBe(1);
    expect(s.queued.at(-1)).toMatchObject({
      count: 1,
      batchQuestionCounts: { easy: 0, medium: 1, hard: 0 },
    });

    // That one fails outright: it can be retried, and then dismissed.
    await s.requests.jobFinished(
      more.generationRequestId,
      new Error('rate limited'),
    );
    expect(await s.requests.current(STAFF)).toMatchObject({
      id: more.generationRequestId,
      status: 'failed',
      canRetry: true,
    });
    const retried = await s.questions.retry(more.generationRequestId, STAFF);
    expect(retried.totalRequested).toBe(1);
    expect(await s.requests.dismiss(more.generationRequestId, STAFF)).toEqual({
      id: more.generationRequestId,
      dismissed: true,
    });
  });

  it('holds a request that fills a gap to what its assessment is short of', async () => {
    const created = await s.assessments.create(
      {
        moduleId: MODULE,
        chapterId: CHAPTER.ADAPTIVE,
        title: 'Short one',
        objective: 'wug',
        expectedOutcomes: 'lorp',
        questionsPerSet: 40,
      },
      STAFF,
    );
    const ids = await topicIds(s);
    const saved = await s.assessments.saveBlueprint(
      created.id,
      {
        distribution: [{ topicId: ids.Wug, easy: 20, medium: 20, hard: 0 }],
        levelSignal: [{ chapterId: CHAPTER.QUIZ, weightage: 100 }],
      },
      STAFF,
    );
    expect(saved.check.canBuild).toBe(false);
    expect(saved.check.totalShort).toBeGreaterThan(0);
    expect(await codeOf(s.assessments.buildPool(created.id, STAFF))).toBe(
      'POOL_SHORT',
    );

    expect(
      await codeOf(
        s.questions.enqueueGeneration(
          { ...request, sourceAssessmentId: created.id } as never,
          ORG,
          String(STAFF.userId),
        ),
      ),
    ).toBe('BELOW_ASSESSMENT_MINIMUM');

    const [prefill] = saved.check.generationPrefill;
    const total = prefill.easy + prefill.medium + prefill.hard;
    const started = await s.questions.enqueueGeneration(
      {
        numberOfQuestions: total,
        sourceAssessmentId: created.id,
        topicConfigurations: [
          {
            topicName: 'Wug',
            topicDescription: 'd',
            totalQuestions: total,
            questionCounts: {
              easy: prefill.easy,
              medium: prefill.medium,
              hard: prefill.hard,
            },
          },
        ],
      } as never,
      ORG,
      String(STAFF.userId),
    );
    expect(
      (await s.requests.detail(started.generationRequestId, STAFF))
        .startedFromAssessment,
    ).toMatchObject({ id: created.id });
    expect(
      (await s.assessments.get(created.id, STAFF)).questionsAddedSinceSave,
    ).toBe(0);
  });
});

describe('the Question Bank and the topic list', () => {
  type Listed = {
    id: number;
    usage: number;
    canDelete: boolean;
    difficulty: string;
  };

  it('lists with usage, filters by difficulty however it was stored, and deletes only what is free', async () => {
    const easy = (await s.bank.findAll({
      orgId: ORG,
      userId: STAFF.userId,
      difficulty: 'easy',
      topicName: 'wug',
      limit: 100,
    })) as { data: Listed[] };
    const stored = new Set(easy.data.map((q) => q.difficulty));
    expect(stored.has('easy')).toBe(true);
    expect(stored.has('EASY')).toBe(true);

    const page = (await s.bank.findAll({
      orgId: ORG,
      userId: STAFF.userId,
      limit: 100,
    })) as { data: Listed[] };
    const used = page.data.find((q) => q.usage > 0)!;
    const free = page.data.find((q) => q.usage === 0 && q.canDelete)!;

    const result = await s.bank.removeMany(ORG, [used.id, free.id, 987654]);
    expect(result.deleted).toEqual([free.id]);
    expect(result.notDeleted[0]).toMatchObject({ id: used.id });
    expect(result.notFound).toEqual([987654]);

    expect(await codeOf(s.bank.remove(ORG, used.id))).toBe('QUESTION_IN_USE');
    // Another org's question is not found, and not revealed.
    expect(await codeOf(s.bank.remove(OTHER_ORG, used.id))).toBe(
      'NotFoundException',
    );
  });

  it('keeps one topic list: no duplicates, by adding or by renaming, and nothing in use is deleted', async () => {
    expect(await codeOf(s.topics.create(ORG, { name: ' wug ' }))).toBe(
      'TOPIC_EXISTS',
    );
    const created = await s.topics.create(ORG, { name: 'Async Iterators' });
    expect(
      await codeOf(s.topics.update(ORG, created.id, { name: 'LORP' })),
    ).toBe('TOPIC_EXISTS');
    expect(
      (await s.topics.update(ORG, created.id, { name: 'Async Generators' }))
        .name,
    ).toBe('Async Generators');

    const counts = await s.topics.getAllTopicsWithDifficultyLevels(ORG);
    const wug = counts.find((t) => t.name === 'Wug')!;
    expect(wug.total).toBeGreaterThan(30);
    expect(wug.difficultyLevel.easy).toBeGreaterThanOrEqual(12);
    expect(counts.find((t) => t.name === 'Async Generators')).toMatchObject({
      total: 0,
    });

    const ids = await topicIds(s);
    const refusal = await s.topics.remove(ORG, ids.Wug).catch((e) => e);
    expect(refusal.code).toBe('TOPIC_IN_USE');
    expect(refusal.getResponse().details.questions).toBeGreaterThan(0);
    // Nor renamed: its questions find it by name. Case alone may change.
    expect(await codeOf(s.topics.update(ORG, ids.Wug, { name: 'Wugs' }))).toBe(
      'TOPIC_IN_USE',
    );
    expect((await s.topics.update(ORG, ids.Wug, { name: 'WUG' })).name).toBe(
      'WUG',
    );
    await s.topics.update(ORG, ids.Wug, { name: 'Wug' });
    expect(await s.topics.remove(ORG, created.id)).toEqual({
      id: created.id,
      deleted: true,
    });
  });

  it('does not delete an empty topic that an assessment has selected', async () => {
    const empty = await s.topics.create(ORG, { name: 'Blint' });
    const created = await s.assessments.create(
      {
        moduleId: MODULE,
        chapterId: CHAPTER.ADAPTIVE,
        title: 'Names Blint',
        objective: 'wug',
        expectedOutcomes: 'lorp',
        questionsPerSet: 5,
      },
      STAFF,
    );
    await s.assessments.saveBlueprint(
      created.id,
      {
        distribution: [{ topicId: empty.id, easy: 5, medium: 0, hard: 0 }],
        levelSignal: [{ chapterId: CHAPTER.QUIZ, weightage: 100 }],
      },
      STAFF,
    );

    const refusal = await s.topics.remove(ORG, empty.id).catch((e) => e);
    expect(refusal.code).toBe('TOPIC_IN_USE');
    expect(refusal.getResponse().details.assessments).toEqual([
      { id: created.id, title: 'Names Blint' },
    ]);
  });
});

describe('the earlier flow, beside the wizard', () => {
  it('keeps to its own assessments, and the wizard to its own, with grades counting both', async () => {
    // An assessment as the earlier flow made them: no wizard step, one set,
    // one submitted attempt with answers and no stored percentage.
    const [earlier] = await engine.db
      .insert(aiAssessment)
      .values({
        bootcampId: BOOTCAMP,
        chapterId: CHAPTER.QUIZ,
        moduleId: MODULE,
        title: 'Made the earlier way',
        objective: 'wug',
        totalNumberOfQuestions: 2,
        totalQuestionsWithBuffer: 4,
        status: 'published',
        startDatetime: inDays(-1),
      } as never)
      .returning();
    const [set] = await engine.db
      .insert(aiAssessmentQuestionSets)
      .values({
        aiAssessmentId: earlier.id,
        setIndex: 1,
        label: 'BASELINE',
        levelCode: null,
        status: 'generated',
      } as never)
      .returning();
    const page = (await s.bank.findAll({ orgId: ORG, limit: 100 })) as {
      data: Array<{ id: number; usage: number }>;
    };
    const [first, second, spare] = page.data.filter((q) => q.usage === 0);
    await engine.db.insert(aiAssessmentQuestions).values([
      {
        questionSetId: set.id,
        questionId: first.id,
        isCommon: false,
        position: 1,
      },
      {
        questionSetId: set.id,
        questionId: second.id,
        isCommon: false,
        position: 2,
      },
    ]);
    await engine.db.insert(studentAssessment).values({
      studentId: ARJUN,
      aiAssessmentId: earlier.id,
      questionSetId: set.id,
      status: 1,
    } as never);
    await engine.db.insert(studentAnswers).values([
      {
        studentId: ARJUN,
        aiAssessmentId: earlier.id,
        questionId: first.id,
        selectedOption: 1,
        isCorrect: 1,
      },
      {
        studentId: ARJUN,
        aiAssessmentId: earlier.id,
        questionId: second.id,
        selectedOption: 2,
        isCorrect: 0,
      },
    ]);

    // Its attempt counts toward the module grade: one right of two.
    const grades = await s.reports.moduleGrades(MODULE, STAFF);
    const arjun = grades.students.find((x) => x.studentId === ARJUN)!;
    expect(
      arjun.gradedFrom.find((g) => g.assessmentId === earlier.id),
    ).toMatchObject({ percentage: 50 });

    // The wizard's routes do not see it: not by id, not in the list, and
    // not as what students are offered, though it was saved last.
    expect(await codeOf(s.assessments.get(earlier.id, STAFF))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    expect(await codeOf(s.attempts.start(earlier.id, ARJUN))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
    expect(
      (await s.assessments.list(MODULE, STAFF)).assessments.map((a) => a.id),
    ).not.toContain(earlier.id);
    expect(await s.attempts.state(MODULE, PRIYA)).toMatchObject({
      assessmentId: baselineId,
    });

    // The earlier routes serve it, and pass over the wizard's.
    expect(
      await s.earlierStudents.findAllAssessmentOfAStudent(ARJUN, BOOTCAMP),
    ).toHaveLength(1);
    expect(
      await codeOf(s.earlierStudents.getStudentQuestions(PRIYA, baselineId)),
    ).toBe('NotFoundException');
    expect(
      await codeOf(s.earlierStudents.getSubmitScoreResult(PRIYA, baselineId)),
    ).toBe('NotFoundException');
    expect(
      await codeOf(s.earlierStudents.getAssessmentTimeStatus(baselineId)),
    ).toBe('NotFoundException');
    expect(await codeOf(s.earlierStaff.draftAssessment(baselineId, ORG))).toBe(
      'NotFoundException',
    );
    expect(
      (
        (await s.earlierStaff.findAll(STAFF.userId, ORG)) as Array<{
          id: number;
        }>
      ).map((a) => a.id),
    ).toEqual([earlier.id]);

    // A question in its set is kept; replaced out of the set, it is still
    // kept, because a student answered it.
    expect(
      (await s.bank.removeMany(ORG, [first.id])).notDeleted[0],
    ).toMatchObject({ reason: 'in_assessment' });
    expect(
      await s.bank.replaceInQuestionSet(second.id, set.id, spare.id, ORG),
    ).toMatchObject({ replacementQuestionId: spare.id, setsUpdated: 1 });
    expect(
      (await s.bank.removeMany(ORG, [second.id])).notDeleted[0],
    ).toMatchObject({ reason: 'has_student_answers' });

    // Replace reaches only the caller's org, and not the wizard's sets.
    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(spare.id, set.id, first.id, OTHER_ORG),
      ),
    ).toBe('NotFoundException');
    const [wizardSet] = await engine.db
      .select()
      .from(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, baselineId));
    const [placed] = await engine.db
      .select()
      .from(aiAssessmentQuestions)
      .where(eq(aiAssessmentQuestions.questionSetId, wizardSet.id));
    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(
          placed.questionId,
          wizardSet.id,
          spare.id,
          ORG,
        ),
      ),
    ).toBe('ASSESSMENT_LIVE_LOCKED');
  });

  it('publishes again without moving a student who has submitted to another set', async () => {
    const [twice] = await engine.db
      .insert(aiAssessment)
      .values({
        bootcampId: BOOTCAMP,
        chapterId: CHAPTER.QUIZ,
        moduleId: MODULE,
        title: 'Published twice',
        objective: 'wug',
        totalNumberOfQuestions: 2,
        totalQuestionsWithBuffer: 4,
        status: 'published',
        startDatetime: inDays(-1),
      } as never)
      .returning();
    const [setA, setC] = await engine.db
      .insert(aiAssessmentQuestionSets)
      .values(
        ['A', 'C'].map((level, i) => ({
          aiAssessmentId: twice.id,
          setIndex: i + 1,
          label: `SET_${level}`,
          levelCode: level,
          status: 'generated',
        })) as never,
      )
      .returning();
    // Both were given Set C. One has submitted, the other has not started,
    // and both have since earned an A.
    const [finished, waiting] = await enrol(engine.db, 520, 2);
    await engine.db.insert(studentAssessment).values([
      {
        studentId: finished,
        aiAssessmentId: twice.id,
        questionSetId: setC.id,
        status: 1,
      },
      {
        studentId: waiting,
        aiAssessmentId: twice.id,
        questionSetId: setC.id,
        status: 0,
      },
    ] as never);
    const [gradeA] = await engine.db
      .select({ id: levels.id })
      .from(levels)
      .where(eq(levels.grade, 'A'));
    await engine.db.insert(studentLevelRelation).values(
      [finished, waiting].map((studentId) => ({
        studentId,
        levelId: gradeA.id,
        aiAssessmentId: twice.id,
        bootcampId: BOOTCAMP,
      })),
    );
    const setOf = async (studentId: number) => {
      const [row] = await engine.db
        .select({ questionSetId: studentAssessment.questionSetId })
        .from(studentAssessment)
        .where(
          and(
            eq(studentAssessment.aiAssessmentId, twice.id),
            eq(studentAssessment.studentId, studentId),
          ),
        );
      return row.questionSetId;
    };

    // Published again, as an instructor does to move the end date.
    await s.earlierStaff.publishAssessment(twice.id, ORG, inDays(3));

    // Moved to Set A, most of what they answered would no longer be theirs.
    expect(await setOf(finished)).toBe(setC.id);
    expect(await setOf(waiting)).toBe(setA.id);

    // The same when it is scheduled instead.
    await engine.db
      .update(studentAssessment)
      .set({ questionSetId: setC.id })
      .where(eq(studentAssessment.aiAssessmentId, twice.id));
    await s.earlierStaff.scheduleAssessment(
      twice.id,
      ORG,
      inDays(1),
      inDays(3),
    );
    expect(await setOf(finished)).toBe(setC.id);
    expect(await setOf(waiting)).toBe(setA.id);

    // Nothing of it is left for the tests that follow.
    await engine.db
      .delete(studentLevelRelation)
      .where(eq(studentLevelRelation.aiAssessmentId, twice.id));
    await engine.db
      .delete(studentAssessment)
      .where(eq(studentAssessment.aiAssessmentId, twice.id));
    await engine.db
      .delete(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, twice.id));
    await engine.db.delete(aiAssessment).where(eq(aiAssessment.id, twice.id));
  });

  it('keeps the staff of one org away from the assessments of another', async () => {
    const [theirs] = await engine.db
      .insert(aiAssessment)
      .values({
        bootcampId: BOOTCAMP,
        chapterId: CHAPTER.QUIZ,
        moduleId: MODULE,
        title: 'Of this org',
        objective: 'wug',
        totalNumberOfQuestions: 2,
        totalQuestionsWithBuffer: 4,
        status: 'published',
        startDatetime: inDays(-1),
      } as never)
      .returning();
    await engine.db.insert(aiAssessmentQuestionSets).values({
      aiAssessmentId: theirs.id,
      setIndex: 1,
      label: 'BASELINE',
      levelCode: null,
      status: 'generated',
    } as never);
    const helpers = new AiAssessmentMappingHelpers(
      engine.db,
      {} as never,
      {} as never,
      s.topics,
    );
    const mapping = new AiAssessmentMappingService(engine.db, helpers);
    const statusNow = async () =>
      (
        await engine.db
          .select({ status: aiAssessment.status })
          .from(aiAssessment)
          .where(eq(aiAssessment.id, theirs.id))
      )[0].status;

    // To staff of the other org it is not there: not to unpublish, publish
    // or schedule, not to read its sets with their answers, not to map.
    for (const act of [
      () => s.earlierStaff.draftAssessment(theirs.id, OTHER_ORG),
      () => s.earlierStaff.publishAssessment(theirs.id, OTHER_ORG),
      () => s.earlierStaff.scheduleAssessment(theirs.id, OTHER_ORG, inDays(1)),
      () => mapping.getInstructorQuestionSetsPreview(theirs.id, OTHER_ORG),
      () => helpers.loadAssessment(engine.db as never, theirs.id, OTHER_ORG),
    ]) {
      expect(await codeOf(act())).toBe('NotFoundException');
    }
    expect(await statusNow()).toBe('published');
    // Nor is it in their list, though it is in its own org's.
    const listFor = async (orgId: number) =>
      (
        (await s.earlierStaff.findAll(STAFF.userId, orgId)) as Array<{
          id: number;
        }>
      ).map((a) => a.id);
    expect(await listFor(OTHER_ORG)).toEqual([]);
    expect(await listFor(ORG)).toContain(theirs.id);
    // Nor may they make an assessment in one of its courses.
    expect(
      await codeOf(
        s.earlierStaff.create(
          STAFF.userId,
          {
            bootcampId: BOOTCAMP,
            chapterId: CHAPTER.QUIZ,
            title: 'Not theirs to make',
            objective: 'wug',
            totalNumberOfQuestions: 2,
          } as never,
          OTHER_ORG,
        ),
      ),
    ).toBe('ForbiddenException');

    // Its own staff, and a super admin, are served as before.
    expect(
      await mapping.getInstructorQuestionSetsPreview(theirs.id, ORG),
    ).toMatchObject({ aiAssessmentId: theirs.id, title: 'Of this org' });
    expect(
      (await helpers.loadAssessment(engine.db as never, theirs.id, null)).id,
    ).toBe(theirs.id);
    expect(await s.earlierStaff.draftAssessment(theirs.id, ORG)).toMatchObject({
      status: 'draft',
    });
    expect(
      await s.earlierStaff.publishAssessment(theirs.id, null),
    ).toMatchObject({ status: 'published' });

    // Nothing of it is left for the tests that follow.
    await engine.db
      .delete(studentAssessment)
      .where(eq(studentAssessment.aiAssessmentId, theirs.id));
    await engine.db
      .delete(aiAssessmentQuestionSets)
      .where(eq(aiAssessmentQuestionSets.aiAssessmentId, theirs.id));
    await engine.db.delete(aiAssessment).where(eq(aiAssessment.id, theirs.id));
  });

  it('finds a super admin org from the query, and says when there is none', async () => {
    const superAdmin = { sub: '1', rolesList: ['super_admin'], orgId: null };

    expect(
      await s.access.staffCaller({
        user: superAdmin,
        query: { orgId: String(ORG) },
      }),
    ).toEqual({ userId: 1, orgId: ORG });
    expect(
      await codeOf(
        s.access.staffCaller({ user: superAdmin, query: { orgId: '12345' } }),
      ),
    ).toBe('ORG_NOT_FOUND');
    expect(
      await codeOf(s.access.staffCaller({ user: superAdmin, query: {} })),
    ).toBe('ORG_CONTEXT_REQUIRED');
  });
});

describe('time running out', () => {
  it('refuses a late save, and scores the attempt the next time a report is read', async () => {
    const [meera] = await enrol(engine.db, 503, 1);
    const attempt = await s.attempts.start(baselineId, meera);
    await s.attempts.saveAnswer(
      baselineId,
      attempt.questions[0].questionId,
      1,
      meera,
    );
    // An hour past the deadline, as if they had walked away.
    await engine.db
      .update(studentAssessment)
      .set({ deadlineAt: new Date(Date.now() - 3600000).toISOString() })
      .where(eq(studentAssessment.studentId, meera));

    expect(
      await codeOf(
        s.attempts.saveAnswer(
          baselineId,
          attempt.questions[1].questionId,
          1,
          meera,
        ),
      ),
    ).toBe('ATTEMPT_TIME_UP');

    const list = await s.reports.submissions(baselineId, STAFF);
    expect(list.submissions.find((x) => x.studentId === meera)).toMatchObject({
      status: 'submitted',
      submissionType: 'timer',
      score: 1,
    });
    const grades = await s.reports.moduleGrades(MODULE, STAFF);
    expect(grades.students.find((x) => x.studentId === meera)!.noResults).toBe(
      false,
    );
  });
});

describe('ending a live assessment now', () => {
  it('ends one published with no end time, scores the open attempt, and lets it be deleted', async () => {
    // As "Publish now" leaves it when no end is given.
    await engine.db
      .update(aiAssessment)
      .set({ endDatetime: null })
      .where(eq(aiAssessment.id, baselineId));
    const [kabir] = await enrol(engine.db, 504, 1);
    const attempt = await s.attempts.start(baselineId, kabir);
    await s.attempts.saveAnswer(
      baselineId,
      attempt.questions[0].questionId,
      1,
      kabir,
    );
    expect(
      await codeOf(s.assessments.remove(baselineId, { confirm: true }, STAFF)),
    ).toBe('ASSESSMENT_LIVE_LOCKED');

    const ended = await s.assessments.endNow(baselineId, STAFF);

    expect(ended.displayStatus).toBe('ended');
    const list = await s.reports.submissions(baselineId, STAFF);
    expect(list.submissions.find((x) => x.studentId === kabir)).toMatchObject({
      status: 'submitted',
      submissionType: 'timer',
    });
    expect(await codeOf(s.assessments.endNow(baselineId, STAFF))).toBe(
      'NOT_LIVE',
    );
    expect(
      (await s.assessments.remove(baselineId, { confirm: true }, STAFF))
        .deleted,
    ).toBe(true);
  });
});

describe('replacing one question in a set the wizard built', () => {
  // Decided 17 December 2026: allowed until the assessment goes live, with a
  // question of the same topic and difficulty that is in no set of the
  // assessment yet, and a common question replaced in every set.
  const NEW_DRAFT = {
    moduleId: MODULE,
    chapterId: CHAPTER.ADAPTIVE,
    objective: 'wug',
    expectedOutcomes: 'lorp',
    questionsPerSet: 5,
  };
  let assessmentId: number;
  type Placed = { setId: number; questionId: number; isCommon: boolean };

  const draftWithSixSets = async (title: string) => {
    const created = await s.assessments.create({ ...NEW_DRAFT, title }, STAFF);
    const ids = await topicIds(s);
    await s.assessments.saveBlueprint(
      created.id,
      { distribution: [{ topicId: ids.Lorp, easy: 2, medium: 2, hard: 1 }] },
      STAFF,
    );
    await s.assessments.buildPool(created.id, STAFF);
    return created.id;
  };
  const setsOf = async (id: number) =>
    (
      await engine.db
        .select({ id: aiAssessmentQuestionSets.id })
        .from(aiAssessmentQuestionSets)
        .where(eq(aiAssessmentQuestionSets.aiAssessmentId, id))
        .orderBy(aiAssessmentQuestionSets.setIndex)
    ).map((set) => set.id);
  const placedIn = async (id: number): Promise<Placed[]> =>
    engine.db
      .select({
        setId: aiAssessmentQuestions.questionSetId,
        questionId: aiAssessmentQuestions.questionId,
        isCommon: aiAssessmentQuestions.isCommon,
      })
      .from(aiAssessmentQuestions)
      .where(inArray(aiAssessmentQuestions.questionSetId, await setsOf(id)));
  const kindOf = async (questionId: number) => {
    const [row] = await engine.db
      .select({
        topicName: zuvyQuestions.topicName,
        difficulty: zuvyQuestions.difficulty,
      })
      .from(zuvyQuestions)
      .where(eq(zuvyQuestions.id, questionId));
    return row;
  };
  /** What the Replace dialog is offered for one question of one set. */
  const offered = async (questionId: number, setId: number) => {
    const kind = await kindOf(questionId);
    const page = await s.bank.findReplacements({
      orgId: ORG,
      topicName: kind.topicName,
      difficulty: kind.difficulty!,
      questionSetId: setId,
      excludeId: questionId,
    });
    return (page.data as Array<{ id: number }>).map((q) => q.id);
  };

  it('offers only questions of the same kind that no set of the assessment holds', async () => {
    assessmentId = await draftWithSixSets('Replace in place');
    const [first] = await setsOf(assessmentId);
    const placed = await placedIn(assessmentId);
    const common = placed.find((p) => p.setId === first && p.isCommon)!;

    const ids = await offered(common.questionId, first);

    expect(ids.length).toBeGreaterThan(0);
    // Not only the set being looked at: a question another set holds would
    // sit twice in the assessment.
    const used = new Set(placed.map((p) => p.questionId));
    expect(ids.filter((id) => used.has(id))).toEqual([]);
    const kind = await kindOf(common.questionId);
    for (const id of ids) {
      const other = await kindOf(id);
      expect(other.topicName.toLowerCase()).toBe(kind.topicName.toLowerCase());
      expect(other.difficulty!.trim().toLowerCase()).toBe(
        kind.difficulty!.trim().toLowerCase(),
      );
    }
  });

  it("replaces a common question in all six sets, and a set's own in that set only", async () => {
    const sets = await setsOf(assessmentId);
    const before = await placedIn(assessmentId);
    const common = before.find((p) => p.setId === sets[0] && p.isCommon)!;
    const own = before.find((p) => p.setId === sets[0] && !p.isCommon)!;

    const [forCommon] = await offered(common.questionId, sets[0]);
    const replacedCommon = await s.bank.replaceInQuestionSet(
      common.questionId,
      sets[0],
      forCommon,
      ORG,
    );
    expect(replacedCommon).toMatchObject({
      questionSetId: sets[0],
      replacementQuestionId: forCommon,
      setsUpdated: 6,
    });

    // The question just swapped out is in no set now, so it is offered
    // again; the one now common to every set is not.
    const forOwnOffers = await offered(own.questionId, sets[0]);
    expect(forOwnOffers).not.toContain(forCommon);
    const forOwn = forOwnOffers.find((id) => id !== common.questionId)!;
    expect(
      await s.bank.replaceInQuestionSet(own.questionId, sets[0], forOwn, ORG),
    ).toMatchObject({ setsUpdated: 1, updatedQuestionSetIds: [sets[0]] });

    const after = await placedIn(assessmentId);
    const holding = (questionId: number) =>
      after.filter((p) => p.questionId === questionId).map((p) => p.setId);
    expect(holding(common.questionId)).toEqual([]);
    expect(holding(forCommon).sort()).toEqual([...sets].sort());
    expect(holding(own.questionId)).toEqual([]);
    expect(holding(forOwn)).toEqual([sets[0]]);
    // The six sets keep their shape: as many questions, as many common.
    expect(after).toHaveLength(before.length);
    expect(after.filter((p) => p.isCommon)).toHaveLength(
      before.filter((p) => p.isCommon).length,
    );
    // The pool is still the one built: the table's mix is unchanged.
    expect((await s.assessments.get(assessmentId, STAFF)).pool).toMatchObject({
      status: 'built',
    });
  });

  it('refuses a replacement of another topic or difficulty, and one another set holds', async () => {
    const sets = await setsOf(assessmentId);
    const placed = await placedIn(assessmentId);
    const own = placed.find((p) => p.setId === sets[1] && !p.isCommon)!;
    const kind = await kindOf(own.questionId);

    // Of another topic: the assessment's table asks for Lorp only.
    const [elsewhere] = await engine.db
      .select({ id: zuvyQuestions.id })
      .from(zuvyQuestions)
      .where(
        and(
          eq(zuvyQuestions.orgId, ORG),
          eq(zuvyQuestions.topicName, 'Wug'),
          notInArray(
            zuvyQuestions.id,
            placed.map((p) => p.questionId),
          ),
        ),
      )
      .limit(1);
    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(own.questionId, sets[1], elsewhere.id, ORG),
      ),
    ).toBe('REPLACEMENT_MISMATCH');

    // Of the same kind, but already another set's own question.
    let takenElsewhere: number | undefined;
    for (const p of placed) {
      if (p.setId === sets[1] || p.isCommon) continue;
      const other = await kindOf(p.questionId);
      if (other.difficulty === kind.difficulty) takenElsewhere = p.questionId;
    }
    expect(takenElsewhere).toBeDefined();
    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(
          own.questionId,
          sets[1],
          takenElsewhere!,
          ORG,
        ),
      ),
    ).toBe('BadRequestException');

    // Nothing changed.
    expect(await placedIn(assessmentId)).toEqual(placed);
  });

  it('is refused once the assessment is live, and for one that is deleted', async () => {
    const sets = await setsOf(assessmentId);
    const placed = await placedIn(assessmentId);
    const own = placed.find((p) => p.setId === sets[2] && !p.isCommon)!;
    const [spare] = await offered(own.questionId, sets[2]);
    await s.assessments.updateSettings(
      assessmentId,
      {
        passingPercentage: 60,
        timeLimitMinutes: 20,
        proctoring: { copyPaste: false, tabChange: true, maxViolations: 2 },
      },
      STAFF,
    );
    await s.assessments.publish(assessmentId, { mode: 'now' }, STAFF);

    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(own.questionId, sets[2], spare, ORG),
      ),
    ).toBe('ASSESSMENT_LIVE_LOCKED');
    expect(await placedIn(assessmentId)).toEqual(placed);

    const gone = await draftWithSixSets('Deleted before its replace');
    const [goneSet] = await setsOf(gone);
    const goneOwn = (await placedIn(gone)).find(
      (p) => p.setId === goneSet && !p.isCommon,
    )!;
    const [goneSpare] = await offered(goneOwn.questionId, goneSet);
    await s.assessments.remove(gone, { confirm: true }, STAFF);
    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(
          goneOwn.questionId,
          goneSet,
          goneSpare,
          ORG,
        ),
      ),
    ).toBe('NotFoundException');
  });

  it('is not found for staff of another org, whose bank this is not', async () => {
    const [first] = await setsOf(assessmentId);
    const own = (await placedIn(assessmentId)).find(
      (p) => p.setId === first && !p.isCommon,
    )!;

    expect(
      await codeOf(
        s.bank.replaceInQuestionSet(
          own.questionId,
          first,
          own.questionId + 1,
          OTHER_ORG,
        ),
      ),
    ).toBe('NotFoundException');
  });
});
