import { AdaptiveError, fail } from 'src/adaptive-assessment/errors';
import {
  fakeDb,
  textOf,
  valuesIn,
  written,
} from 'src/adaptive-assessment/testing/fake-db';
import { questionGenerationRequests } from 'src/db/schema/generationRequest';
import { STALE_AFTER_MS } from './generation-request.util';
import {
  GenerationRequestRow,
  GenerationRequestsService,
} from './generation-requests.service';

/**
 * The record of a "Generate with AI" request, with the database replaced by
 * a stand-in. Design pages 15 to 21: the badge's four states, and the gaps.
 */

const CALLER = { userId: 7, orgId: 4 };

const ASKED = [
  { topicName: 'Async/Await & Promises', easy: 0, medium: 4, hard: 4 },
  { topicName: 'Error Handling', easy: 7, medium: 7, hard: 6 },
];
const stored = (topicName: string, difficulty: string, count: number) => ({
  topicName,
  difficulty,
  count,
});
const ALL_28 = [
  stored('Async/Await & Promises', 'medium', 4),
  stored('Async/Await & Promises', 'hard', 4),
  stored('Error Handling', 'easy', 7),
  stored('Error Handling', 'medium', 7),
  stored('Error Handling', 'hard', 6),
];
const ONLY_23 = [
  stored('Async/Await & Promises', 'medium', 4),
  stored('Async/Await & Promises', 'hard', 3),
  stored('Error Handling', 'easy', 7),
  stored('Error Handling', 'medium', 7),
  stored('Error Handling', 'hard', 2),
];

const PAYLOAD = {
  numberOfQuestions: 28,
  bloomsLevel: 'apply',
  sourceAssessmentId: 15,
  topicConfigurations: [
    {
      topicName: 'Async/Await & Promises',
      topicDescription: 'promises',
      totalQuestions: 8,
      questionCounts: { easy: 0, medium: 4, hard: 4 },
    },
    {
      topicName: 'Error Handling',
      topicDescription: 'try and catch',
      totalQuestions: 20,
      questionCounts: { easy: 7, medium: 7, hard: 6 },
    },
  ],
};

const request = (over: Partial<GenerationRequestRow> = {}) =>
  ({
    id: 204,
    orgId: 4,
    requestedBy: 7,
    status: 'generating',
    sourceAssessmentId: null,
    retryOfId: null,
    requested: ASKED,
    params: { payload: PAYLOAD },
    totalRequested: 28,
    totalGenerated: 0,
    totalJobs: 4,
    finishedJobs: 0,
    error: null,
    dismissedAt: null,
    completedAt: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over,
  }) as GenerationRequestRow;

const COMPLETED = request({
  status: 'completed',
  totalGenerated: 28,
  finishedJobs: 4,
  completedAt: '2026-12-03T10:00:00.000Z',
});
const WITH_GAPS = request({
  status: 'completed_with_gaps',
  totalGenerated: 23,
  finishedJobs: 4,
  completedAt: '2026-12-03T10:00:00.000Z',
});
const FAILED = request({
  status: 'failed',
  finishedJobs: 4,
  completedAt: '2026-12-03T10:00:00.000Z',
});

const ASSESSMENT = {
  id: 15,
  title: 'JS Functions & Async — Adaptive Check',
  totalNumberOfQuestions: 20,
  isBaseline: false,
  questionDistribution: [
    { topicId: 2, topicName: 'Error Handling', easy: 2, medium: 3, hard: 2 },
  ],
};
const STILL_SHORT = {
  shortages: [
    {
      topicId: 2,
      topicName: 'Error Handling',
      difficulty: 'hard',
      needs: 13,
      has: 9,
      short: 4,
    },
  ],
  totalShort: 4,
};
const COVERED = { shortages: [], totalShort: 0 };

function build(
  answers: unknown[][],
  opts: {
    row?: GenerationRequestRow;
    check?: typeof STILL_SHORT | typeof COVERED;
    assessmentGone?: boolean;
    /** Generation jobs still in the queue, anyone's. */
    queued?: number;
  } = {},
) {
  const { db, log, state } = fakeDb(answers);
  state.row = (opts.row ?? request()) as never;
  const access = {
    assessmentFor: jest.fn(() =>
      opts.assessmentGone
        ? Promise.reject(fail(404, 'ASSESSMENT_NOT_FOUND', 'gone'))
        : Promise.resolve(ASSESSMENT),
    ),
  };
  const pool = { check: jest.fn(() => Promise.resolve(opts.check ?? COVERED)) };
  const emit = jest.fn();
  const to = jest.fn(() => ({ emit }));
  const service = new GenerationRequestsService(
    db as never,
    access as never,
    pool as never,
    { server: { to } } as never,
    {
      getJobCounts: () =>
        Promise.resolve({ waiting: opts.queued ?? 0, active: 0, delayed: 0 }),
    } as never,
  );
  const writes = () => written(log.updates, questionGenerationRequests);
  return { service, log, access, pool, emit, to, writes };
}

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => null,
    (e: unknown) => (e instanceof AdaptiveError ? e.code : `not coded: ${e}`),
  );

describe('recording a request', () => {
  it('stores what was asked for, and tells the requester it has begun', async () => {
    const { service, log, to, emit } = build([]);

    const row = await service.open({
      orgId: 4,
      requestedBy: 7,
      requested: ASKED,
      totalRequested: 28,
      totalJobs: 4,
      payload: PAYLOAD as never,
      sourceAssessmentId: 15,
      retryOfId: null,
    });

    expect(written(log.inserts, questionGenerationRequests)[0]).toEqual({
      orgId: 4,
      requestedBy: 7,
      requested: ASKED,
      totalRequested: 28,
      totalJobs: 4,
      params: { payload: PAYLOAD },
      sourceAssessmentId: 15,
      retryOfId: null,
    });
    expect(to).toHaveBeenCalledWith('user:7');
    expect(emit).toHaveBeenCalledWith(
      'generation:updated',
      expect.objectContaining({ id: row.id }),
    );
  });
});

describe('when a job ends', () => {
  it('waits while other jobs are still running', async () => {
    const { service, log, writes, emit } = build([], {
      row: request({ finishedJobs: 3 }),
    });

    await service.jobFinished(204);

    // Only the count of finished jobs went up.
    expect(writes()).toHaveLength(1);
    expect(writes()[0]).not.toHaveProperty('status');
    expect(log.rowLocks).toBe(0);
    expect(emit).not.toHaveBeenCalled();
  });

  it('closes the request as completed when all 28 are in the bank', async () => {
    const last = request({ finishedJobs: 4 });
    const { service, writes, emit } = build([[last], ALL_28], { row: last });

    await service.jobFinished(204);

    expect(writes()[1]).toMatchObject({
      status: 'completed',
      totalGenerated: 28,
    });
    expect(writes()[1].completedAt).toEqual(expect.any(String));
    expect(emit).toHaveBeenCalledWith('generation:updated', {
      id: 204,
      status: 'completed',
    });
  });

  it('closes 23 of 28 as completed with gaps, never as completed', async () => {
    const last = request({ finishedJobs: 4 });
    const { service, writes } = build([[last], ONLY_23], { row: last });

    await service.jobFinished(204);

    expect(writes()[1]).toMatchObject({
      status: 'completed_with_gaps',
      totalGenerated: 23,
    });
  });

  it('closes the request as failed when nothing was stored', async () => {
    const last = request({ finishedJobs: 4 });
    const { service, writes, emit } = build([[last], []], { row: last });

    await service.jobFinished(204);

    expect(writes()[1]).toMatchObject({ status: 'failed', totalGenerated: 0 });
    expect(emit).toHaveBeenCalledWith('generation:updated', {
      id: 204,
      status: 'failed',
    });
  });

  it('counts a job that failed, and keeps why', async () => {
    const last = request({ finishedJobs: 4 });
    const { service, writes } = build([[last], ONLY_23], { row: last });

    await service.jobFinished(204, new Error('rate limited'));

    expect(writes()[0]).toMatchObject({ error: 'rate limited' });
    expect(writes()[1].status).toBe('completed_with_gaps');
  });

  it('decides under a lock on the request', async () => {
    const last = request({ finishedJobs: 4 });
    const { service, log } = build([[last], ALL_28], { row: last });

    await service.jobFinished(204);

    expect(log.rowLocks).toBe(1);
  });

  it('looks again when a job ends after the request was closed', async () => {
    // Closed with gaps while a slow job was still running; that job has now
    // stored the rest.
    const late = { ...WITH_GAPS, finishedJobs: 4 };
    const { service, writes, emit } = build([[late], ALL_28], { row: late });

    await service.jobFinished(204);

    expect(writes()[1]).toMatchObject({
      status: 'completed',
      totalGenerated: 28,
      // When it first closed, not now.
      completedAt: WITH_GAPS.completedAt,
    });
    expect(emit).toHaveBeenCalledWith('generation:updated', {
      id: 204,
      status: 'completed',
    });
  });

  it('writes nothing more when looking again changes nothing', async () => {
    const { service, writes, emit } = build([[COMPLETED], ALL_28], {
      row: COMPLETED,
    });

    await service.jobFinished(204);

    expect(writes()).toHaveLength(1);
    expect(emit).not.toHaveBeenCalled();
  });

  it('does nothing for a request that does not exist', async () => {
    const { db, log } = fakeDb([]);
    // An UPDATE that matched no row returns none.
    (db.update as unknown) = () => ({
      set: () => ({ where: () => ({ returning: () => Promise.resolve([]) }) }),
    });
    const service = new GenerationRequestsService(
      db as never,
      {} as never,
      {} as never,
      { server: undefined } as never,
      {} as never,
    );

    await expect(service.jobFinished(999)).resolves.toBeUndefined();
    expect(log.rowLocks).toBe(0);
  });
});

describe('when queueing stops part-way', () => {
  it('closes a request none of whose jobs were queued, as failed', async () => {
    const none = request({ totalJobs: 0 });
    const { service, writes } = build([[none], []], { row: none });

    await service.queueingStopped(204, 0, new Error('redis is down'));

    expect(writes()[0]).toEqual({ totalJobs: 0, error: 'redis is down' });
    expect(writes()[1]).toMatchObject({ status: 'failed' });
  });

  it('leaves a request with jobs queued to finish with those', async () => {
    const some = request({ totalJobs: 2 });
    const { service, writes } = build([], { row: some });

    await service.queueingStopped(204, 2, new Error('redis is down'));

    expect(writes()).toHaveLength(1);
    expect(writes()[0].totalJobs).toBe(2);
  });
});

describe('the badge', () => {
  it('is empty when the caller has made no request', async () => {
    const { service } = build([[]]);

    expect(await service.current(CALLER)).toBeNull();
  });

  it('is empty once every finished request is dismissed', async () => {
    // The database leaves dismissed requests out; nothing is left to show.
    const { service, log } = build([[]]);

    expect(await service.current(CALLER)).toBeNull();
    expect(textOf(log.conditions[0])).toContain('"dismissed_at" is null');
  });

  it('passes over a dismissed request to an older one still generating', async () => {
    // Request 205 finished and was dismissed while 204 was still running:
    // 204 is what the search finds, because it asks for generating OR not
    // dismissed, newest first.
    const { service, log } = build([[request()]]);

    const badge = await service.current(CALLER);

    expect(badge).toMatchObject({ id: 204, status: 'generating' });
    expect(textOf(log.conditions[0])).toMatch(
      /"status" = \$3 or .*"dismissed_at" is null/,
    );
  });

  it("looks only among the caller's own requests in their org", async () => {
    const { service, log } = build([[]]);

    await service.current(CALLER);

    expect(valuesIn(log.conditions[0])).toEqual([4, 7, 'generating']);
  });

  it('cannot be closed while generating', async () => {
    const { service } = build([[request()]]);

    expect(await service.current(CALLER)).toMatchObject({
      id: 204,
      status: 'generating',
      canDismiss: false,
      canRetry: false,
      shortageCovered: null,
      startedFromAssessment: null,
    });
  });

  it('carries no counts', async () => {
    const { service } = build([[COMPLETED]]);

    const badge = await service.current(CALLER);

    expect(JSON.stringify(badge)).not.toMatch(/total|requested|generated/i);
  });

  it('says the shortage is covered, for a request started from an assessment', async () => {
    const fromAssessment = { ...COMPLETED, sourceAssessmentId: 15 };
    const { service, access } = build([[fromAssessment]], { check: COVERED });

    expect(await service.current(CALLER)).toMatchObject({
      status: 'completed',
      startedFromAssessment: {
        id: 15,
        title: 'JS Functions & Async — Adaptive Check',
      },
      shortageCovered: true,
      canDismiss: true,
    });
    expect(access.assessmentFor).toHaveBeenCalledWith(15, CALLER);
  });

  it('says the shortage is not covered when the assessment is still short', async () => {
    const fromAssessment = { ...WITH_GAPS, sourceAssessmentId: 15 };
    const { service } = build([[fromAssessment]], { check: STILL_SHORT });

    expect(await service.current(CALLER)).toMatchObject({
      status: 'completed_with_gaps',
      shortageCovered: false,
    });
  });

  it('offers a retry only for a request that failed', async () => {
    expect(await build([[FAILED]]).service.current(CALLER)).toMatchObject({
      canRetry: true,
      canDismiss: true,
    });
    expect(await build([[WITH_GAPS]]).service.current(CALLER)).toMatchObject({
      canRetry: false,
    });
  });

  it('stands without its assessment when that has been deleted', async () => {
    const fromAssessment = { ...COMPLETED, sourceAssessmentId: 15 };
    const { service } = build([[fromAssessment]], { assessmentGone: true });

    expect(await service.current(CALLER)).toMatchObject({
      status: 'completed',
      startedFromAssessment: null,
      shortageCovered: null,
    });
  });

  it('closes a request that has made no progress for half an hour', async () => {
    const stuck = request({
      finishedJobs: 2,
      updatedAt: new Date(Date.now() - STALE_AFTER_MS - 1000).toISOString(),
    });
    const { service, writes } = build([[stuck], [stuck], ONLY_23], {
      row: stuck,
    });

    const badge = await service.current(CALLER);

    expect(writes()[0]).toMatchObject({
      status: 'completed_with_gaps',
      totalGenerated: 23,
    });
    expect(badge).toMatchObject({
      status: 'completed_with_gaps',
      canDismiss: true,
    });
  });

  it('leaves a quiet request open while jobs are still waiting in the queue', async () => {
    // Queued behind someone else's long request, it has not had its turn.
    // Closed as failed, its Retry would queue every job a second time.
    const waiting = request({
      updatedAt: new Date(Date.now() - STALE_AFTER_MS - 1000).toISOString(),
    });
    const { service, writes } = build([[waiting]], {
      row: waiting,
      queued: 50,
    });

    expect((await service.current(CALLER))!.status).toBe('generating');
    expect(writes()).toHaveLength(0);
  });

  it('leaves a request that is still making progress alone', async () => {
    const { service, writes } = build([[request({ finishedJobs: 2 })]]);

    expect((await service.current(CALLER))!.status).toBe('generating');
    expect(writes()).toHaveLength(0);
  });
});

describe('one request in full', () => {
  it('lists exactly what is missing', async () => {
    const fromAssessment = { ...WITH_GAPS, sourceAssessmentId: 15 };
    const { service } = build([[fromAssessment], ONLY_23], {
      check: STILL_SHORT,
    });

    const detail = await service.detail(204, CALLER);

    expect(detail).toMatchObject({
      id: 204,
      status: 'completed_with_gaps',
      totalRequested: 28,
      totalGenerated: 23,
      canGenerateRemaining: true,
      shortageCovered: false,
      remainingShortage: [
        { topicName: 'Error Handling', difficulty: 'hard', short: 4 },
      ],
    });
    expect(detail.gaps).toEqual([
      {
        topicName: 'Async/Await & Promises',
        difficulty: 'hard',
        requested: 4,
        generated: 3,
        missing: 1,
      },
      {
        topicName: 'Error Handling',
        difficulty: 'hard',
        requested: 6,
        generated: 2,
        missing: 4,
      },
    ]);
  });

  it('has no gaps and nothing to generate when everything arrived', async () => {
    const { service } = build([[COMPLETED], ALL_28]);

    expect(await service.detail(204, CALLER)).toMatchObject({
      totalGenerated: 28,
      gaps: [],
      canGenerateRemaining: false,
      remainingShortage: [],
    });
  });

  it('does not call what has not arrived yet a gap', async () => {
    const { service } = build([[request({ finishedJobs: 2 })], ONLY_23]);

    expect(await service.detail(204, CALLER)).toMatchObject({
      status: 'generating',
      totalGenerated: 23,
      gaps: [],
      canGenerateRemaining: false,
    });
  });

  it("is not found for another user's request", async () => {
    const { service, log } = build([[]]);

    expect(await codeOf(service.detail(204, CALLER))).toBe(
      'GENERATION_REQUEST_NOT_FOUND',
    );
    // Looked up by id, org and user together.
    expect(valuesIn(log.conditions[0])).toEqual([204, 4, 7]);
  });
});

describe('dismissing', () => {
  it('is refused while the request is generating', async () => {
    const { service, writes } = build([[request()]]);

    expect(await codeOf(service.dismiss(204, CALLER))).toBe(
      'GENERATION_NOT_FINISHED',
    );
    expect(writes()).toHaveLength(0);
  });

  it('closes a finished request', async () => {
    const { service, writes } = build([[WITH_GAPS]]);

    expect(await service.dismiss(204, CALLER)).toEqual({
      id: 204,
      dismissed: true,
    });
    expect(writes()[0].dismissedAt).toEqual(expect.any(String));
  });

  it('keeps the first time when dismissed twice', async () => {
    const dismissed = { ...WITH_GAPS, dismissedAt: '2026-12-03T11:00:00.000Z' };
    const { service, writes } = build([[dismissed]]);

    expect(await service.dismiss(204, CALLER)).toEqual({
      id: 204,
      dismissed: true,
    });
    expect(writes()).toHaveLength(0);
  });
});

describe('retrying', () => {
  it('is refused unless the request failed', async () => {
    for (const row of [request(), COMPLETED, WITH_GAPS]) {
      expect(
        await codeOf(build([[row]]).service.payloadForRetry(204, CALLER)),
      ).toBe('GENERATION_NOT_FAILED');
    }
  });

  it('asks again for what the failed request asked', async () => {
    const { service } = build([[FAILED]]);

    expect(await service.payloadForRetry(204, CALLER)).toEqual(PAYLOAD);
  });
});

describe('generating the remaining questions', () => {
  it('is refused while the request is generating', async () => {
    const { service } = build([[request()]]);

    expect(await codeOf(service.payloadForRemaining(204, CALLER))).toBe(
      'GENERATION_NOT_FINISHED',
    );
  });

  it('is refused when there is no gap', async () => {
    const { service } = build([[COMPLETED], ALL_28]);

    expect(await codeOf(service.payloadForRemaining(204, CALLER))).toBe(
      'GENERATION_NO_GAPS',
    );
  });

  it('asks for the five missing questions and nothing else', async () => {
    const { service } = build([[WITH_GAPS], ONLY_23]);

    const payload = await service.payloadForRemaining(204, CALLER);

    expect(payload).toMatchObject({
      numberOfQuestions: 5,
      bloomsLevel: 'apply',
      sourceAssessmentId: 15,
    });
    expect(
      payload.topicConfigurations.map((c) => [
        c.topicName,
        c.totalQuestions,
        c.questionCounts,
      ]),
    ).toEqual([
      ['Async/Await & Promises', 1, { easy: 0, medium: 0, hard: 1 }],
      ['Error Handling', 4, { easy: 0, medium: 0, hard: 4 }],
    ]);
  });

  it('can follow a failed request too: everything is missing', async () => {
    const { service } = build([[FAILED], []]);

    const payload = await service.payloadForRemaining(204, CALLER);

    expect(payload.numberOfQuestions).toBe(28);
  });
});

describe("an assessment's shortage", () => {
  it('is checked against the table the assessment has saved', async () => {
    const { service, pool } = build([], { check: STILL_SHORT });

    const shortage = await service.assessmentShortage(15, CALLER);

    expect(pool.check).toHaveBeenCalledWith(
      ASSESSMENT,
      4,
      ASSESSMENT.questionDistribution,
    );
    expect(shortage).toEqual({
      assessment: { id: 15, title: 'JS Functions & Async — Adaptive Check' },
      shortages: [
        { topicName: 'Error Handling', difficulty: 'hard', short: 4 },
      ],
      totalShort: 4,
    });
  });

  it('is refused for an assessment that is gone or is another org', async () => {
    const { service } = build([], { assessmentGone: true });

    expect(await codeOf(service.assessmentShortage(15, CALLER))).toBe(
      'ASSESSMENT_NOT_FOUND',
    );
  });
});
