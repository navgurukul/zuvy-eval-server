import { and, eq, inArray } from 'drizzle-orm';
import { aiAssessmentQuestionSets } from 'src/ai-assessment/ai-assessment.question-set.schema';
import { aiAssessmentQuestions } from 'src/ai-assessment/ai-assessment.questions.schema';
import { aiAssessment } from 'src/db/schema/ai-assessment';
import { aiAssessmentViolations } from 'src/db/schema/assessmentViolation';
import { questionGenerationRequests } from 'src/db/schema/generationRequest';
import { studentAssessment } from 'src/db/schema/stdAssessment';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import * as zuvy from 'src/db/schema/zuvy-readonly.schema';
import { topic } from 'src/topic/db/topic.schema';
import {
  BOOTCAMP,
  CHAPTER,
  Engine,
  MODULE,
  ORG,
  STAFF,
  Services,
  codeOf,
  enrol,
  publishAssessment,
  seedModule,
  servicesOn,
  startEngine,
  topicIds,
} from './engine';

/**
 * Two requests at the same moment.
 *
 * The app once reached the database over a single connection. Requests
 * overlap, and on one connection a transaction of one is not apart from
 * the other: two proctoring violations reported together were both refused
 * and neither was recorded; a save and a submit sent together lost the
 * saved answer. It now uses a pool, where each transaction has a connection
 * of its own and the locks the code takes make requests wait their turn.
 *
 * These tests need a database that accepts several connections, so they
 * run only when ENGINE_TEST_DATABASE_URL names one (see engine.ts). The
 * pool they use is small on purpose: a transaction that held its connection
 * and waited for a second would, with a few requests at once, leave every
 * connection held and none to give - and fail here rather than on a server
 * with a class of students submitting together.
 */

const overlapping = process.env.ENGINE_TEST_DATABASE_URL
  ? describe
  : describe.skip;

/** A second module of the same bootcamp, with nothing in it yet. */
const EMPTY_MODULE = 897;
const ITS_QUIZ = 7001;
const ITS_ADAPTIVE = 7002;

overlapping('requests that overlap', () => {
  let engine: Engine;
  let s: Services;
  let baselineId: number;
  let students: number[];

  const attemptOf = async (assessmentId: number, studentId: number) => {
    const [row] = await engine.db
      .select()
      .from(studentAssessment)
      .where(
        and(
          eq(studentAssessment.aiAssessmentId, assessmentId),
          eq(studentAssessment.studentId, studentId),
        ),
      );
    return row;
  };

  beforeAll(async () => {
    engine = await startEngine();
    await seedModule(engine.db);
    s = servicesOn(engine.db);
    baselineId = (await publishAssessment(s, 'Baseline')).id;
    students = await enrol(engine.db, 600, 24);

    await engine.db
      .insert(zuvy.zuvyModulesRO)
      .values([
        { id: EMPTY_MODULE, bootcampId: BOOTCAMP, name: 'Async JavaScript' },
      ]);
    await engine.db.insert(zuvy.zuvyChaptersRO).values([
      {
        id: ITS_QUIZ,
        title: 'Event Loop Quiz',
        topicId: zuvy.CHAPTER_TOPIC.QUIZ,
        moduleId: EMPTY_MODULE,
        quizQuestions: [1],
        order: 1,
      },
      {
        id: ITS_ADAPTIVE,
        title: 'Adaptive Assessment',
        topicId: 9,
        moduleId: EMPTY_MODULE,
        order: 2,
      },
    ]);
  });

  afterAll(async () => {
    await engine?.close();
  });

  describe('one student, two things at once', () => {
    it('counts two violations reported together as 1 of 3 and 2 of 3', async () => {
      const student = students[0];
      await s.attempts.start(baselineId, student);

      const both = await Promise.all([
        s.attempts.violation(baselineId, 'tab_change', student),
        s.attempts.violation(baselineId, 'copy_paste', student),
      ]);

      expect(both.map((v) => v.count).sort()).toEqual([1, 2]);
      expect(both.every((v) => v.counted && !v.autoSubmitted)).toBe(true);
      const attempt = await attemptOf(baselineId, student);
      expect(attempt.violationCount).toBe(2);
      const logged = await engine.db
        .select({ sequence: aiAssessmentViolations.sequence })
        .from(aiAssessmentViolations)
        .where(eq(aiAssessmentViolations.studentAssessmentId, attempt.id));
      expect(logged.map((v) => v.sequence).sort()).toEqual([1, 2]);
    });

    it('reaches the limit once: three at once submit the attempt one time', async () => {
      const student = students[1];
      await s.attempts.start(baselineId, student);

      const three = await Promise.all([
        s.attempts.violation(baselineId, 'tab_change', student),
        s.attempts.violation(baselineId, 'tab_change', student),
        s.attempts.violation(baselineId, 'copy_paste', student),
      ]);

      expect(three.map((v) => v.count).sort()).toEqual([1, 2, 3]);
      expect(three.filter((v) => v.autoSubmitted)).toHaveLength(1);
      expect(three.find((v) => v.autoSubmitted)!.count).toBe(3);
      expect(await attemptOf(baselineId, student)).toMatchObject({
        status: 1,
        submissionType: 'violations',
      });
      // Nothing counts once it is over.
      expect(
        await s.attempts.violation(baselineId, 'tab_change', student),
      ).toMatchObject({ counted: false });
    });

    it('never loses an answer the student was told was saved, when a submit lands with it', async () => {
      // Several students, so both orders - save first, submit first - occur.
      for (const student of students.slice(2, 8)) {
        const attempt = await s.attempts.start(baselineId, student);
        const [first, second] = attempt.questions.map((q) => q.questionId);

        const [save, submit] = await Promise.allSettled([
          s.attempts.saveAnswer(baselineId, first, 1, student),
          s.attempts.submit(
            baselineId,
            [{ questionId: second, selectedOption: 1 }],
            student,
          ),
        ]);

        expect(submit.status).toBe('fulfilled');
        const saved = save.status === 'fulfilled';
        if (!saved) {
          // The submit was first: the save is refused, not silently dropped.
          expect((save as PromiseRejectedResult).reason.code).toBe(
            'ATTEMPT_ALREADY_SUBMITTED',
          );
        }
        // Every option is 1, so each answer given is a mark.
        const expected = saved ? 2 : 1;
        expect(await attemptOf(baselineId, student)).toMatchObject({
          status: 1,
          score: expected,
        });
        const marked = await engine.db
          .select({ isCorrect: studentAnswers.isCorrect })
          .from(studentAnswers)
          .where(
            and(
              eq(studentAnswers.studentId, student),
              eq(studentAnswers.aiAssessmentId, baselineId),
            ),
          );
        expect(marked.filter((a) => a.isCorrect === 1)).toHaveLength(expected);
      }
    });

    it('starts one attempt when the start arrives twice', async () => {
      const student = students[8];

      const [a, b] = await Promise.all([
        s.attempts.start(baselineId, student),
        s.attempts.start(baselineId, student),
      ]);

      expect(new Date(a.startedAt!).getTime()).toBe(
        new Date(b.startedAt!).getTime(),
      );
      expect(new Date(a.deadlineAt!).getTime()).toBe(
        new Date(b.deadlineAt!).getTime(),
      );
      const rows = await engine.db
        .select({ id: studentAssessment.id })
        .from(studentAssessment)
        .where(
          and(
            eq(studentAssessment.aiAssessmentId, baselineId),
            eq(studentAssessment.studentId, student),
          ),
        );
      expect(rows).toHaveLength(1);
    });

    it('records one result when the submit arrives twice', async () => {
      const student = students[9];
      const attempt = await s.attempts.start(baselineId, student);
      const answers = attempt.questions
        .slice(0, 3)
        .map((q) => ({ questionId: q.questionId, selectedOption: 1 }));

      const [a, b] = await Promise.all([
        s.attempts.submit(baselineId, answers, student),
        s.attempts.submit(baselineId, answers, student),
      ]);

      expect(a).toMatchObject({ score: 3, totalQuestions: 5 });
      expect(b).toMatchObject({ score: 3, totalQuestions: 5 });
      const levels = await engine.db
        .select({ id: studentLevelRelation.id })
        .from(studentLevelRelation)
        .where(
          and(
            eq(studentLevelRelation.studentId, student),
            eq(studentLevelRelation.aiAssessmentId, baselineId),
          ),
        );
      expect(levels).toHaveLength(1);
    });
  });

  describe('a class at once, on fewer connections than students', () => {
    it('takes every student through start, save and submit together', async () => {
      const taking = students.slice(10, 22);

      const results = await Promise.all(
        taking.map(async (student) => {
          const attempt = await s.attempts.start(baselineId, student);
          const [first, second] = attempt.questions.map((q) => q.questionId);
          await s.attempts.saveAnswer(baselineId, first, 1, student);
          await s.attempts.violation(baselineId, 'tab_change', student);
          return s.attempts.submit(
            baselineId,
            [{ questionId: second, selectedOption: 1 }],
            student,
          );
        }),
      );

      expect(results).toHaveLength(12);
      for (const result of results) {
        expect(result).toMatchObject({ score: 2, totalQuestions: 5 });
      }
      const list = await s.reports.submissions(baselineId, STAFF);
      for (const student of taking) {
        expect(
          list.submissions.find((x) => x.studentId === student),
        ).toMatchObject({ status: 'submitted', violationCount: 1 });
      }
    });

    it('scores a class through the earlier submit as well', async () => {
      // An assessment as the earlier flow makes them, with every student
      // already assigned its one set.
      const taking = students.slice(10, 22);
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
          startDatetime: new Date(Date.now() - 3600000).toISOString(),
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
      const [first, second] = page.data.filter((q) => q.usage === 0);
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
      await engine.db.insert(studentAssessment).values(
        taking.map((studentId) => ({
          studentId,
          aiAssessmentId: earlier.id,
          questionSetId: set.id,
          status: 0,
        })) as never,
      );

      const results = await Promise.all(
        taking.map((student) =>
          s.earlierStudents.submitAndScore(student, {
            assessmentId: earlier.id,
            courseId: BOOTCAMP,
            moduleId: MODULE,
            chapterId: CHAPTER.QUIZ,
            questions: [
              { questionId: first.id, correctOptionSelectedByStudents: 1 },
              { questionId: second.id, correctOptionSelectedByStudents: 2 },
            ],
          } as never),
        ),
      );

      expect(results).toHaveLength(12);
      for (const result of results) {
        expect(result).toMatchObject({ score: 1, totalQuestions: 2 });
      }
    });
  });

  describe('two instructors at once', () => {
    const draft = (title: string) => ({
      moduleId: EMPTY_MODULE,
      chapterId: ITS_ADAPTIVE,
      title,
      objective: 'wug',
      expectedOutcomes: 'lorp',
      questionsPerSet: 5,
    });

    it('makes one Baseline when two create the first assessment of a module', async () => {
      const [a, b] = await Promise.all([
        s.assessments.create(draft('Mine'), STAFF),
        s.assessments.create(draft('Also mine'), STAFF),
      ]);

      expect([a.isBaseline, b.isBaseline].sort()).toEqual([false, true]);
    });

    it('adds a topic once when two add the same name', async () => {
      const outcomes = await Promise.all([
        codeOf(s.topics.create(ORG, { name: 'Zorp' })),
        codeOf(s.topics.create(ORG, { name: ' zorp ' })),
      ]);

      expect(outcomes.sort()).toEqual(['TOPIC_EXISTS', null].sort());
      const made = await engine.db
        .select({ id: topic.id })
        .from(topic)
        .where(eq(topic.name, 'Zorp'));
      expect(made).toHaveLength(1);
    });

    it('builds two assessments of a module from different questions, where the bank allows', async () => {
      const ids = await topicIds(s);
      const distribution = [
        { topicId: ids.Wug, easy: 1, medium: 1, hard: 1 },
        { topicId: ids.Lorp, easy: 1, medium: 1, hard: 0 },
      ];
      const levelSignal = [{ chapterId: ITS_QUIZ, weightage: 100 }];
      const made: number[] = [];
      for (const title of ['One', 'Two']) {
        const created = await s.assessments.create(draft(title), STAFF);
        await s.assessments.saveBlueprint(
          created.id,
          { distribution, levelSignal },
          STAFF,
        );
        made.push(created.id);
      }

      await Promise.all(made.map((id) => s.assessments.buildPool(id, STAFF)));

      // Each needs at most six questions of a topic and difficulty, the bank
      // holds twelve, and neither is used elsewhere in this module: the
      // second to build must have seen what the first took.
      const used = await engine.db
        .select({
          assessmentId: aiAssessmentQuestionSets.aiAssessmentId,
          questionId: aiAssessmentQuestions.questionId,
        })
        .from(aiAssessmentQuestions)
        .innerJoin(
          aiAssessmentQuestionSets,
          eq(aiAssessmentQuestionSets.id, aiAssessmentQuestions.questionSetId),
        )
        .where(inArray(aiAssessmentQuestionSets.aiAssessmentId, made));
      const of = (id: number) =>
        new Set(
          used.filter((u) => u.assessmentId === id).map((u) => u.questionId),
        );
      const one = of(made[0]);
      const two = of(made[1]);
      expect(one.size).toBe(20);
      expect(two.size).toBe(20);
      expect([...one].filter((id) => two.has(id))).toEqual([]);
    });

    it('leaves the sets and the table in step when a build and a save cross', async () => {
      const ids = await topicIds(s);
      const levelSignal = [{ chapterId: ITS_QUIZ, weightage: 100 }];
      const created = await s.assessments.create(draft('Crossing'), STAFF);
      await s.assessments.saveBlueprint(
        created.id,
        {
          distribution: [{ topicId: ids.Lorp, easy: 2, medium: 2, hard: 1 }],
          levelSignal,
        },
        STAFF,
      );

      await Promise.allSettled([
        s.assessments.buildPool(created.id, STAFF),
        s.assessments.saveBlueprint(
          created.id,
          {
            distribution: [{ topicId: ids.Lorp, easy: 1, medium: 1, hard: 3 }],
            levelSignal,
          },
          STAFF,
        ),
      ]);

      // Whichever went first, what is stored agrees with itself: either the
      // sets were built from the table now saved, or they are marked stale.
      const detail = await s.assessments.get(created.id, STAFF);
      expect(detail.distribution[0]).toMatchObject({
        easy: 1,
        medium: 1,
        hard: 3,
      });
      if (detail.pool.status === 'built') {
        const review = await s.assessments.sets(created.id, STAFF);
        expect(review.summary.mixPerSet).toEqual({
          easy: 1,
          medium: 1,
          hard: 3,
        });
      } else {
        expect(detail.pool.status).toBe('stale');
      }
    });
  });

  describe('two jobs of one generation ending together', () => {
    it('closes the request once, on what the bank holds', async () => {
      const record = await s.requests.open({
        orgId: ORG,
        requestedBy: STAFF.userId,
        requested: [{ topicName: 'Wug', easy: 2, medium: 0, hard: 0 }],
        totalRequested: 2,
        totalJobs: 2,
        payload: { numberOfQuestions: 2, topicConfigurations: [] } as never,
        sourceAssessmentId: null,
        retryOfId: null,
      });
      const question = (text: string) => ({
        orgId: ORG,
        topicName: 'Wug',
        topicDescription: 'd',
        question: text,
        difficulty: 'easy',
        options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
        correctOption: 1,
      });
      await s.questions.createManyWithOutbox(
        [question('from job one?'), question('from job two?')] as never,
        String(STAFF.userId),
        record.id,
      );

      await Promise.all([
        s.requests.jobFinished(record.id),
        s.requests.jobFinished(record.id),
      ]);

      const [row] = await engine.db
        .select()
        .from(questionGenerationRequests)
        .where(eq(questionGenerationRequests.id, record.id));
      expect(row).toMatchObject({
        status: 'completed',
        finishedJobs: 2,
        totalGenerated: 2,
      });
    });
  });
});
