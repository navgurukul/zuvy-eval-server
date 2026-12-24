import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Inject, Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { DRIZZLE_DB } from 'src/db/constant';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { questionIndexOutbox } from './schema/zuvy-questions.schema';
import { and, eq, inArray, lt, or } from 'drizzle-orm';

const OUTBOX_QUEUE = 'question-index-outbox';
const INDEX_QUEUE = 'question-index';
const POLL_JOB_NAME = 'poll-outbox';
const MAX_ATTEMPTS = 5;
/**
 * How long an event that was tried is left before it is tried again.
 *
 * The poll runs every five seconds and used to pick up every event still
 * being indexed, counting each pick as an attempt. All five were gone in
 * twenty-five seconds, so an outage of a minute left every waiting question
 * out of the index for good.
 */
const RETRY_AFTER_MS = 5 * 60 * 1000;
const BATCH_SIZE = 50;

@Processor(OUTBOX_QUEUE)
export class QuestionIndexOutboxProcessor extends WorkerHost {
  private readonly logger = new Logger('QuestionIndexOutboxProcessor.name');

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    @InjectQueue(INDEX_QUEUE) private readonly indexQueue: Queue,
  ) {
    super();
  }

  // This worker only handles the poll-outbox job.
  override async process(job: Job): Promise<void> {
    if (job.name !== POLL_JOB_NAME) {
      this.logger.warn(`Unknown job name ${job.name} on ${OUTBOX_QUEUE}`);
      return;
    }
    await this.pollAndEnqueue();
  }

  private async pollAndEnqueue(): Promise<void> {
    // 1) Find a batch of new events, and of tried ones whose turn has come.
    const pending = await this.db
      .select({
        id: questionIndexOutbox.id,
        questionId: questionIndexOutbox.questionId,
        requestedByUserId: questionIndexOutbox.requestedByUserId,
        attempts: questionIndexOutbox.attempts,
      })
      .from(questionIndexOutbox)
      .where(
        and(
          or(
            eq(questionIndexOutbox.status, 'pending'),
            // One that failed, or was left "processing" by a crash, is
            // driven again - once it has been left alone for a while.
            and(
              inArray(questionIndexOutbox.status, ['failed', 'processing']),
              lt(
                questionIndexOutbox.updatedAt,
                new Date(Date.now() - RETRY_AFTER_MS).toISOString(),
              ),
            ),
          ),
          lt(questionIndexOutbox.attempts, MAX_ATTEMPTS),
        ),
      )
      .limit(BATCH_SIZE);

    if (pending.length === 0) {
      this.logger.debug('No pending question index outbox events to process.');
      return;
    }

    this.logger.log(`Found ${pending.length} outbox events to process.`);

    // 2) Mark them as processing and bump attempts.
    const now = new Date().toISOString();
    for (const evt of pending) {
      await this.db
        .update(questionIndexOutbox)
        .set({
          status: 'processing',
          attempts: evt.attempts + 1,
          updatedAt: now as any,
        })
        .where(eq(questionIndexOutbox.id, evt.id));
    }

    const questionIds = pending.map((p) => p.questionId);
    const requestedByUserIds = [
      ...new Set(
        pending
          .map((p) => p.requestedByUserId)
          .filter((id): id is string => id != null && id !== ''),
      ),
    ];

    // 3) Enqueue a single batch index job.
    await this.indexQueue.add(
      'index-questions',
      { questionIds, requestedByUserIds },
      {
        attempts: 3,
        backoff: {
          type: 'exponential',
          delay: 5_000,
        },
        removeOnComplete: true,
        removeOnFail: false,
      },
    );

    this.logger.log(
      `Enqueued index-questions job for ${questionIds.length} questions.`,
    );
  }
}
