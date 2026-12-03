import {
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { studentAnswers } from 'src/db/schema/studentAnswer';
import { studentLevelRelation } from 'src/db/schema/studentLevel';
import { AiAssessmentService } from './ai-assessment.service';
import {
  LATE_SUBMISSION_GRACE_MS,
  scoreSubmission,
  submissionsClosed,
} from './submit-score.util';

/**
 * submit-score trusted the client. It scored only the questions sent, so one
 * correct answer sent alone scored 100% and earned the top set next time; it
 * took questions from outside the student's set, submissions after the end,
 * submissions from students not assigned, and a second submission that
 * scored again and assigned a second level.
 *
 * No database runs here: queries are answered in the order the service makes
 * them, and inserts and updates are recorded.
 */

/** A set of ten questions whose correct option is always 1. */
const SET = Array.from({ length: 10 }, (_, i) => ({
  questionId: 100 + i,
  correctOption: 1,
}));
const answer = (questionId: number, option: unknown) => ({
  questionId,
  correctOptionSelectedByStudents: option,
});

describe('scoreSubmission', () => {
  it('scores over the whole set, not only the questions sent', () => {
    // The old exploit: send one question you got right.
    const result = scoreSubmission(SET, [answer(100, 1)]);

    expect(result.score).toBe(1);
    expect(result.totalQuestions).toBe(10);
    expect(result.percentage).toBe(10);
    expect(result.questions).toHaveLength(10);
  });

  it('counts a question that was not sent as unanswered', () => {
    const result = scoreSubmission(SET, [answer(100, 1)]);

    const unsent = result.questions.find((q) => q.questionId === 105)!;
    expect(unsent).toEqual({
      questionId: 105,
      correctOption: 1,
      selectedOption: null,
      isCorrect: false,
    });
  });

  it('ignores questions from outside the set', () => {
    const result = scoreSubmission(SET, [answer(100, 1), answer(999, 1)]);

    expect(result.score).toBe(1);
    expect(result.questions.map((q) => q.questionId)).not.toContain(999);
    expect(result.ignoredQuestionIds).toEqual([999]);
  });

  it('counts a question sent twice once, as first sent', () => {
    const result = scoreSubmission(SET, [answer(100, 2), answer(100, 1)]);

    expect(result.score).toBe(0);
    expect(result.questions.filter((q) => q.questionId === 100)).toHaveLength(
      1,
    );
  });

  it('scores a full, honest submission exactly as before', () => {
    const all = SET.map((q, i) => answer(q.questionId, i < 7 ? 1 : 2));

    const result = scoreSubmission(SET, all);

    expect(result).toMatchObject({
      score: 7,
      totalQuestions: 10,
      percentage: 70,
    });
    expect(result.ignoredQuestionIds).toEqual([]);
  });

  it('keeps the order the client sent, then the rest of the set', () => {
    const result = scoreSubmission(SET, [answer(107, 1), answer(102, 3)]);

    expect(result.questions.map((q) => q.questionId)).toEqual([
      107, 102, 100, 101, 103, 104, 105, 106, 108, 109,
    ]);
  });

  it('reads an option sent as a numeric string, and treats junk as no answer', () => {
    const result = scoreSubmission(SET, [
      answer(100, '1'),
      answer(101, 'wug'),
      answer(102, 0),
      answer(103, 1.5),
      answer(104, null),
    ]);

    expect(result.questions.slice(0, 5).map((q) => q.selectedOption)).toEqual([
      1,
      null,
      null,
      null,
      null,
    ]);
    expect(result.score).toBe(1);
  });

  it('survives a payload that is not a list at all', () => {
    expect(scoreSubmission(SET, 'wug').totalQuestions).toBe(10);
    expect(scoreSubmission(SET, [null, 7, {}]).score).toBe(0);
  });
});

describe('submissionsClosed', () => {
  const end = '2026-12-02T10:00:00.000Z';
  const at = (ms: number) => new Date(new Date(end).getTime() + ms);

  it('never closes an assessment with no end', () => {
    expect(submissionsClosed(null)).toBe(false);
    expect(submissionsClosed(undefined)).toBe(false);
  });

  it('stays open up to the end and through the grace after it', () => {
    expect(submissionsClosed(end, at(-60_000))).toBe(false);
    expect(submissionsClosed(end, at(0))).toBe(false);
    expect(submissionsClosed(end, at(LATE_SUBMISSION_GRACE_MS))).toBe(false);
  });

  it('closes once the grace has passed', () => {
    expect(submissionsClosed(end, at(LATE_SUBMISSION_GRACE_MS + 1))).toBe(true);
  });

  it('does not close on an end time it cannot read', () => {
    expect(submissionsClosed('wug', at(0))).toBe(false);
  });
});

describe('AiAssessmentService.submitAndScore', () => {
  const LIVE = {
    status: 'published',
    startDatetime: null,
    endDatetime: null,
    bootcampId: 3,
  };
  const ASSIGNED = { id: 41, status: 0, questionSetId: 31 };

  function build(answers: unknown[][]) {
    const calls: string[] = [];
    const inserts: Array<{ table: unknown; values: unknown }> = [];
    const updates: unknown[] = [];

    const chain = (result: unknown[]) => {
      const c: Record<string, unknown> = {};
      for (const step of ['from', 'innerJoin', 'where', 'limit', 'orderBy']) {
        c[step] = () => c;
      }
      c.for = (strength: string) => {
        calls.push(`for ${strength}`);
        return c;
      };
      c.then = (
        resolve: (v: unknown[]) => unknown,
        reject: (e: unknown) => unknown,
      ) => Promise.resolve(result).then(resolve, reject);
      return c;
    };

    const tx = {
      select: () => chain(answers.shift() ?? []),
      insert: (table: unknown) => ({
        values: (values: unknown) => {
          inserts.push({ table, values });
          return Promise.resolve();
        },
      }),
      update: () => ({
        set: (values: unknown) => ({
          where: () => {
            updates.push(values);
            return Promise.resolve();
          },
        }),
      }),
    };

    const service = new AiAssessmentService(
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      { transaction: (fn: (t: typeof tx) => unknown) => fn(tx) } as never,
    );
    const level = jest
      .spyOn(service as never, 'calculateStudentLevel')
      .mockImplementation((() =>
        Promise.resolve({
          id: 5,
          grade: 'E',
          meaning: 'm',
          hardship: 'h',
        })) as never);
    const savedResult = jest
      .spyOn(service, 'getSubmitScoreResult')
      .mockResolvedValue({ saved: true } as never);
    (service as unknown as { logger: Record<string, jest.Mock> }).logger = {
      warn: jest.fn(),
      log: jest.fn(),
      error: jest.fn(),
    };

    return { service, calls, inserts, updates, level, savedResult };
  }

  const submit = (questions: unknown) =>
    ({
      assessmentId: 7,
      courseId: 1,
      moduleId: 1,
      chapterId: 1,
      questions,
    }) as never;

  it('scores the one-correct-answer exploit as 1 of 10, and saves all ten', async () => {
    const { service, inserts, level } = build([[LIVE], [ASSIGNED], SET]);

    const result = await service.submitAndScore(501, submit([answer(100, 1)]));

    expect(result).toMatchObject({
      score: 1,
      totalQuestions: 10,
      percentage: 10,
    });
    // Read through the transaction, which has a connection of its own.
    expect(level).toHaveBeenCalledWith(
      10,
      expect.objectContaining({ select: expect.any(Function) }),
    );
    const saved = inserts.find((i) => i.table === studentAnswers)!
      .values as unknown[];
    expect(saved).toHaveLength(10);
  });

  it('answers in the shape the client already reads', async () => {
    const { service } = build([[LIVE], [ASSIGNED], SET]);

    const result = await service.submitAndScore(
      501,
      submit(SET.map((q) => answer(q.questionId, 1))),
    );

    expect(Object.keys(result).sort()).toEqual(
      ['level', 'percentage', 'questions', 'score', 'totalQuestions'].sort(),
    );
    expect(result).toMatchObject({
      score: 10,
      percentage: 100,
      level: { grade: 'E', meaning: 'm', hardship: 'h' },
    });
    expect(
      Object.keys((result as { questions: object[] }).questions[0]).sort(),
    ).toEqual(['correctOption', 'isCorrect', 'questionId', 'selectedOption']);
  });

  it("locks the student's row, so two submissions at once are taken in turn", async () => {
    const { service, calls, updates } = build([[LIVE], [ASSIGNED], SET]);

    await service.submitAndScore(501, submit([]));

    expect(calls).toContain('for update');
    expect(updates).toEqual([expect.objectContaining({ status: 1 })]);
  });

  it('returns the recorded result for a second submission, saving nothing', async () => {
    const { service, inserts, updates, savedResult } = build([
      [LIVE],
      [{ ...ASSIGNED, status: 1 }],
    ]);

    const result = await service.submitAndScore(501, submit([answer(100, 1)]));

    expect(result).toEqual({ saved: true });
    expect(savedResult).toHaveBeenCalledWith(501, 7);
    expect(inserts).toHaveLength(0);
    expect(updates).toHaveLength(0);
  });

  it('still returns the recorded result when the retry comes after the end', async () => {
    const ended = { ...LIVE, endDatetime: '2020-01-01T00:00:00.000Z' };
    const { service, savedResult } = build([
      [ended],
      [{ ...ASSIGNED, status: 1 }],
    ]);

    await expect(service.submitAndScore(501, submit([]))).resolves.toEqual({
      saved: true,
    });
    expect(savedResult).toHaveBeenCalled();
  });

  it('refuses a student who is not assigned to the assessment', async () => {
    const { service, inserts } = build([[LIVE], []]);

    await expect(
      service.submitAndScore(501, submit([answer(100, 1)])),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(inserts).toHaveLength(0);
  });

  it('refuses a submission after the end and its grace', async () => {
    const ended = { ...LIVE, endDatetime: '2020-01-01T00:00:00.000Z' };
    const { service, inserts } = build([[ended], [ASSIGNED]]);

    await expect(
      service.submitAndScore(501, submit([answer(100, 1)])),
    ).rejects.toThrow(/has ended/);
    expect(inserts).toHaveLength(0);
  });

  it('refuses before a set has been assigned', async () => {
    const { service } = build([[LIVE], [{ ...ASSIGNED, questionSetId: null }]]);

    await expect(
      service.submitAndScore(501, submit([])),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('still refuses an assessment that is not yet available', async () => {
    const { service } = build([[{ ...LIVE, status: 'draft' }]]);

    await expect(service.submitAndScore(501, submit([]))).rejects.toThrow(
      'Assessment is not yet available',
    );
  });

  it('assigns exactly one level per submission', async () => {
    const { service, inserts } = build([[LIVE], [ASSIGNED], SET]);

    await service.submitAndScore(501, submit([answer(100, 1)]));

    const levels = inserts.filter((i) => i.table === studentLevelRelation);
    expect(levels).toHaveLength(1);
    expect(levels[0].values).toMatchObject({
      studentId: 501,
      levelId: 5,
      aiAssessmentId: 7,
      bootcampId: 3,
    });
  });

  it('rejects a malformed request with a 400 instead of a database error', async () => {
    const { service } = build([]);

    await expect(
      service.submitAndScore(501, {
        assessmentId: 'wug',
        questions: [],
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.submitAndScore(501, {
        assessmentId: 7,
        questions: 'wug',
      } as never),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      service.submitAndScore(undefined as never, submit([])),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});
