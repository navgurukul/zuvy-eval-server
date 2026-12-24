import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { and, desc, eq, isNull, or, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import {
  AdaptiveAccessService,
  Caller,
} from 'src/adaptive-assessment/adaptive-access.service';
import { AdaptiveError, fail } from 'src/adaptive-assessment/errors';
import { PoolService } from 'src/adaptive-assessment/pool.service';
import { DRIZZLE_DB } from 'src/db/constant';
import {
  RequestedCounts,
  questionGenerationRequests,
} from 'src/db/schema/generationRequest';
import { NotificationzGateway } from 'src/notificationz/notificationz.gateway';
import { GenerateQuestionsDto } from './dto/generate-questions.dto';
import {
  StoredCount,
  isStale,
  outcomeOf,
  payloadFor,
  progressOf,
  remainingOf,
} from './generation-request.util';
import { zuvyQuestions } from './schema/zuvy-questions.schema';

export type GenerationRequestRow =
  typeof questionGenerationRequests.$inferSelect;

type Reader = Pick<NodePgDatabase, 'select'>;

type Shortage = Awaited<
  ReturnType<GenerationRequestsService['assessmentShortage']>
>;

/** The longest failure message kept on a request. */
const MAX_ERROR_LENGTH = 500;

/**
 * The record of each "Generate with AI" request.
 *
 * A request used to be queue jobs and nothing else, so nobody could be told
 * how it went. This keeps one row per request and decides its state the same
 * way every time: by counting the questions in the bank that carry its id.
 * Nothing is tallied as jobs run, so the state cannot drift from the bank.
 */
@Injectable()
export class GenerationRequestsService {
  private readonly logger = new Logger(GenerationRequestsService.name);

  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase,
    private readonly access: AdaptiveAccessService,
    private readonly pool: PoolService,
    private readonly gateway: NotificationzGateway,
    @InjectQueue('llm-generation') private readonly queue: Queue,
  ) {}

  // ─── Written by generation ───────────────────────────────────────────

  /** Records a request, before any of its jobs is queued. */
  async open(input: {
    orgId: number;
    requestedBy: number | null;
    requested: RequestedCounts[];
    totalRequested: number;
    totalJobs: number;
    payload: GenerateQuestionsDto;
    sourceAssessmentId: number | null;
    retryOfId: number | null;
  }): Promise<GenerationRequestRow> {
    const [row] = await this.db
      .insert(questionGenerationRequests)
      .values({
        orgId: input.orgId,
        requestedBy: input.requestedBy,
        requested: input.requested,
        totalRequested: input.totalRequested,
        totalJobs: input.totalJobs,
        params: { payload: input.payload },
        sourceAssessmentId: input.sourceAssessmentId,
        retryOfId: input.retryOfId,
      })
      .returning();
    this.notify(row);
    return row;
  }

  /**
   * Queueing stopped part-way: the request has only the jobs that were
   * added. With none, it is closed at once rather than left to look busy.
   */
  async queueingStopped(requestId: number, jobsAdded: number, error: unknown) {
    const [row] = await this.db
      .update(questionGenerationRequests)
      .set({ totalJobs: jobsAdded, error: messageOf(error) })
      .where(eq(questionGenerationRequests.id, requestId))
      .returning();
    await this.closeIfDone(row);
  }

  /**
   * One of the request's jobs has ended, with questions or without.
   *
   * The request is closed when the last one is in. A job that ends after
   * the request was closed - it was slow, or the request was closed as
   * stale - has it looked at again, since the bank may hold more now.
   */
  async jobFinished(requestId: number, error?: unknown) {
    const [row] = await this.db
      .update(questionGenerationRequests)
      .set({
        finishedJobs: sql`${questionGenerationRequests.finishedJobs} + 1`,
        updatedAt: new Date().toISOString(),
        ...(error === undefined ? {} : { error: messageOf(error) }),
      })
      .where(eq(questionGenerationRequests.id, requestId))
      .returning();
    await this.closeIfDone(row);
  }

  private async closeIfDone(row: GenerationRequestRow | undefined) {
    if (!row) return;
    if (row.status !== 'generating' || row.finishedJobs >= row.totalJobs) {
      await this.close(row.id);
    }
  }

  /**
   * Decides the request's state from the bank and stores it.
   *
   * Under a lock on the request, so two jobs ending together cannot each
   * count and then store in the wrong order.
   */
  private async close(requestId: number): Promise<GenerationRequestRow | null> {
    const { row, changed } = await this.db.transaction(async (tx) => {
      const [current] = await tx
        .select()
        .from(questionGenerationRequests)
        .where(eq(questionGenerationRequests.id, requestId))
        .limit(1)
        .for('update');
      if (!current) return { row: null, changed: false };

      const progress = progressOf(
        current.requested,
        await this.stored(tx, requestId),
      );
      const status = outcomeOf(progress);
      if (
        status === current.status &&
        progress.totalGenerated === current.totalGenerated
      ) {
        return { row: current, changed: false };
      }

      const now = new Date().toISOString();
      const [updated] = await tx
        .update(questionGenerationRequests)
        .set({
          status,
          totalGenerated: progress.totalGenerated,
          completedAt: current.completedAt ?? now,
          updatedAt: now,
        })
        .where(eq(questionGenerationRequests.id, requestId))
        .returning();
      return { row: updated, changed: status !== current.status };
    });

    if (row && changed) this.notify(row);
    return row;
  }

  // ─── Read by the badge and the gaps page ─────────────────────────────

  /**
   * What the badge shows: the caller's latest request that is still
   * generating, or has finished and not been dismissed.
   */
  async current(caller: Caller) {
    const [latest] = await this.db
      .select()
      .from(questionGenerationRequests)
      .where(shownTo(caller.orgId, caller.userId))
      .orderBy(desc(questionGenerationRequests.id))
      .limit(1);
    if (!latest) return null;

    const row = await this.settled(latest);
    return this.summary(row, await this.shortageFor(row, caller));
  }

  /** One request in full: what it asked for, what arrived, what is missing. */
  async detail(id: number, caller: Caller) {
    const row = await this.settled(await this.mine(id, caller));
    const [stored, shortage] = await Promise.all([
      this.stored(this.db, row.id),
      this.shortageFor(row, caller),
    ]);
    const progress = progressOf(row.requested, stored);
    const finished = row.status !== 'generating';

    return {
      ...this.summary(row, shortage),
      totalRequested: progress.totalRequested,
      totalGenerated: progress.totalGenerated,
      // While jobs are still running, what has not arrived is not a gap yet.
      gaps: finished ? progress.gaps : [],
      canGenerateRemaining: finished && progress.gaps.length > 0,
      remainingShortage: finished ? (shortage?.shortages ?? []) : [],
    };
  }

  /** Closes the badge. A request still generating cannot be dismissed. */
  async dismiss(id: number, caller: Caller) {
    const row = await this.settled(await this.mine(id, caller));
    if (row.status === 'generating') {
      throw fail(
        409,
        'GENERATION_NOT_FINISHED',
        'This stays until generation finishes.',
      );
    }
    if (!row.dismissedAt) {
      await this.db
        .update(questionGenerationRequests)
        .set({ dismissedAt: new Date().toISOString() })
        .where(eq(questionGenerationRequests.id, row.id));
    }
    return { id: row.id, dismissed: true };
  }

  /** The request body to send again for a request that failed. */
  async payloadForRetry(id: number, caller: Caller) {
    const row = await this.settled(await this.mine(id, caller));
    if (row.status !== 'failed') {
      throw fail(
        409,
        'GENERATION_NOT_FAILED',
        'Only a request that failed can be retried.',
        { status: row.status },
      );
    }
    return payloadOf(row);
  }

  /** The request body that asks for exactly what a request left missing. */
  async payloadForRemaining(id: number, caller: Caller) {
    const row = await this.settled(await this.mine(id, caller));
    if (row.status === 'generating') {
      throw fail(
        409,
        'GENERATION_NOT_FINISHED',
        'Generation has not finished yet.',
      );
    }
    const { gaps } = progressOf(
      row.requested,
      await this.stored(this.db, row.id),
    );
    if (gaps.length === 0) {
      throw fail(
        409,
        'GENERATION_NO_GAPS',
        'Everything this request asked for was generated.',
      );
    }
    return payloadFor(remainingOf(gaps), payloadOf(row));
  }

  /** A request of the caller's own. Anyone else's does not exist to them. */
  async mine(id: number, caller: Caller): Promise<GenerationRequestRow> {
    const [row] = await this.db
      .select()
      .from(questionGenerationRequests)
      .where(and(eq(questionGenerationRequests.id, id), mineIn(caller)))
      .limit(1);
    if (!row) {
      throw fail(
        404,
        'GENERATION_REQUEST_NOT_FOUND',
        'That generation request does not exist.',
      );
    }
    return row;
  }

  /**
   * What an assessment is short of right now, for the caller's org.
   * Refuses an assessment that is gone or belongs to another org.
   */
  async assessmentShortage(assessmentId: number, caller: Caller) {
    const assessment = await this.access.assessmentFor(assessmentId, caller);
    const check = await this.pool.check(
      assessment,
      caller.orgId,
      assessment.questionDistribution ?? [],
    );
    return {
      assessment: { id: assessment.id, title: assessment.title },
      shortages: check.shortages.map((s) => ({
        topicName: s.topicName,
        difficulty: s.difficulty,
        short: s.short,
      })),
      totalShort: check.totalShort,
    };
  }

  // ─── Shared ──────────────────────────────────────────────────────────

  /**
   * The request as it stands now: one that has made no progress for half an
   * hour is closed on what the bank holds, so a lost job cannot leave the
   * badge spinning for ever.
   */
  private async settled(
    row: GenerationRequestRow,
  ): Promise<GenerationRequestRow> {
    if (!isStale(row, new Date())) return row;
    // Jobs run one at a time, for everyone. A request queued behind a long
    // one makes no progress through no fault of its own; closed as failed,
    // its Retry would queue every job a second time.
    const counts = await this.queue.getJobCounts(
      'waiting',
      'active',
      'delayed',
    );
    if (Object.values(counts).some((count) => count > 0)) return row;
    this.logger.warn(
      `Generation request ${row.id} made no progress since ${row.updatedAt} ` +
        `(${row.finishedJobs} of ${row.totalJobs} jobs in); closing it.`,
    );
    return (await this.close(row.id)) ?? row;
  }

  /** Whether the request's assessment still has a shortage, once finished. */
  private async shortageFor(
    row: GenerationRequestRow,
    caller: Caller,
  ): Promise<Shortage | null> {
    if (row.sourceAssessmentId === null) return null;
    try {
      return await this.assessmentShortage(row.sourceAssessmentId, caller);
    } catch (error) {
      // The assessment was deleted since: the request stands without it.
      if (error instanceof AdaptiveError) return null;
      throw error;
    }
  }

  private summary(row: GenerationRequestRow, shortage: Shortage | null) {
    const finished = row.status !== 'generating';
    return {
      id: row.id,
      status: row.status,
      startedFromAssessment: shortage?.assessment ?? null,
      shortageCovered: finished && shortage ? shortage.totalShort === 0 : null,
      canDismiss: finished && !row.dismissedAt,
      canRetry: row.status === 'failed',
      retryOfId: row.retryOfId,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
    };
  }

  private async stored(db: Reader, requestId: number): Promise<StoredCount[]> {
    return db
      .select({
        topicName: zuvyQuestions.topicName,
        difficulty: zuvyQuestions.difficulty,
        count: sql<number>`count(*)::int`,
      })
      .from(zuvyQuestions)
      .where(eq(zuvyQuestions.generationRequestId, requestId))
      .groupBy(zuvyQuestions.topicName, zuvyQuestions.difficulty);
  }

  /** Tells the requester's open pages, so the badge need not poll. */
  private notify(row: GenerationRequestRow) {
    if (row.requestedBy === null) return;
    this.gateway.server
      ?.to(`user:${row.requestedBy}`)
      .emit('generation:updated', { id: row.id, status: row.status });
  }
}

/**
 * The requests of a user that are on show: generating, or finished and not
 * dismissed. The newest of them is the badge, and its questions are the ones
 * marked New in the Question Bank.
 *
 * A dismissed request is passed over rather than ending the search, so
 * dismissing a newer request does not hide an older one still generating.
 */
export const shownTo = (orgId: number, userId: number) =>
  and(
    eq(questionGenerationRequests.orgId, orgId),
    eq(questionGenerationRequests.requestedBy, userId),
    or(
      eq(questionGenerationRequests.status, 'generating'),
      isNull(questionGenerationRequests.dismissedAt),
    ),
  );

const mineIn = (caller: Caller) =>
  and(
    eq(questionGenerationRequests.orgId, caller.orgId),
    eq(questionGenerationRequests.requestedBy, caller.userId),
  );

const payloadOf = (row: GenerationRequestRow) =>
  (row.params as { payload: GenerateQuestionsDto }).payload;

function messageOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, MAX_ERROR_LENGTH);
}
