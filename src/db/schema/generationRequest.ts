import {
  integer,
  jsonb,
  serial,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { main } from './parentSchema';

/** Questions asked for, per topic: one row of a generation request. */
export type RequestedCounts = {
  topicName: string;
  easy: number;
  medium: number;
  hard: number;
  /** Asked for with no difficulty named: left to the generator. */
  unspecified?: number;
};

export type GenerationStatus =
  | 'generating'
  | 'completed'
  | 'completed_with_gaps'
  | 'failed';

/**
 * One "Generate with AI" request.
 *
 * A request used to exist only as queue jobs, so nothing could say what had
 * been asked for or how much of it arrived. What arrived is counted from
 * zuvy_questions.generation_request_id rather than tallied here, so it cannot
 * drift from the bank; total_generated is that count when the request ended.
 */
export const questionGenerationRequests = main.table(
  'question_generation_requests',
  {
    id: serial('id').primaryKey().notNull(),
    orgId: integer('org_id').notNull(),
    requestedBy: integer('requested_by'),
    status: varchar('status', { length: 24 })
      .$type<GenerationStatus>()
      .notNull()
      .default('generating'),
    /** The assessment whose shortage this request fills, if it has one. */
    sourceAssessmentId: integer('source_assessment_id'),
    /** The request this one retries or completes. */
    retryOfId: integer('retry_of_id'),
    requested: jsonb('requested').$type<RequestedCounts[]>().notNull(),
    /** What the questions were generated with; replayed on a retry. */
    params: jsonb('params').$type<Record<string, unknown>>(),
    totalRequested: integer('total_requested').notNull().default(0),
    totalGenerated: integer('total_generated').notNull().default(0),
    totalJobs: integer('total_jobs').notNull().default(0),
    finishedJobs: integer('finished_jobs').notNull().default(0),
    error: text('error'),
    dismissedAt: timestamp('dismissed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    completedAt: timestamp('completed_at', {
      withTimezone: true,
      mode: 'string',
    }),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
);
