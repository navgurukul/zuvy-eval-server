import { asc } from 'drizzle-orm';
import { QuestionIndexOutboxProcessor } from 'src/questions/question-index-outbox.processor';
import { questionIndexOutbox } from 'src/questions/schema/zuvy-questions.schema';
import { Engine, startEngine } from './engine';

/**
 * Which stored questions the poll sends to be indexed.
 *
 * It runs every five seconds. It used to pick up every event still being
 * indexed and count the pick as an attempt, so the five attempts an event
 * has were gone in twenty-five seconds: after an outage of a minute nothing
 * waiting was ever indexed.
 */

const MINUTE = 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

describe('the poll of questions waiting to be indexed', () => {
  let engine: Engine;

  beforeAll(async () => {
    engine = await startEngine();
  });

  afterAll(async () => {
    await engine?.close();
  });

  it('takes what is new and what has waited its turn, and counts one attempt for each', async () => {
    await engine.db.insert(questionIndexOutbox).values([
      { questionId: 1, status: 'pending' },
      // Sent to be indexed five seconds ago: still on its first attempt.
      {
        questionId: 2,
        status: 'processing',
        attempts: 1,
        updatedAt: ago(5000),
      },
      {
        questionId: 3,
        status: 'failed',
        attempts: 2,
        updatedAt: ago(10 * MINUTE),
      },
      // Left "processing" by a crash, long enough ago.
      {
        questionId: 4,
        status: 'processing',
        attempts: 1,
        updatedAt: ago(10 * MINUTE),
      },
      {
        questionId: 5,
        status: 'failed',
        attempts: 5,
        updatedAt: ago(60 * MINUTE),
      },
      {
        questionId: 6,
        status: 'done',
        attempts: 1,
        updatedAt: ago(60 * MINUTE),
      },
    ]);
    const queued: Array<{ questionIds: number[] }> = [];
    const poll = new QuestionIndexOutboxProcessor(engine.db, {
      add: (_name: string, data: { questionIds: number[] }) => {
        queued.push(data);
        return Promise.resolve();
      },
    } as never);
    const run = () => poll.process({ name: 'poll-outbox' } as never);

    await run();

    expect(queued).toHaveLength(1);
    expect([...queued[0].questionIds].sort()).toEqual([1, 3, 4]);
    const rows = await engine.db
      .select({
        questionId: questionIndexOutbox.questionId,
        status: questionIndexOutbox.status,
        attempts: questionIndexOutbox.attempts,
      })
      .from(questionIndexOutbox)
      .orderBy(asc(questionIndexOutbox.questionId));
    expect(rows).toEqual([
      { questionId: 1, status: 'processing', attempts: 1 },
      { questionId: 2, status: 'processing', attempts: 1 },
      { questionId: 3, status: 'processing', attempts: 3 },
      { questionId: 4, status: 'processing', attempts: 2 },
      { questionId: 5, status: 'failed', attempts: 5 },
      { questionId: 6, status: 'done', attempts: 1 },
    ]);

    // Five seconds on, with all of them still being indexed, the next
    // poll takes nothing and spends no attempt.
    await run();
    await run();

    expect(queued).toHaveLength(1);
    const after = await engine.db
      .select({ attempts: questionIndexOutbox.attempts })
      .from(questionIndexOutbox)
      .orderBy(asc(questionIndexOutbox.questionId));
    expect(after.map((row) => row.attempts)).toEqual([1, 1, 3, 2, 5, 1]);
  });
});
