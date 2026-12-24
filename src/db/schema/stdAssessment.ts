import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { Many, relations, sql } from 'drizzle-orm';
import {
  pgTable,
  jsonb,
  pgSchema,
  pgEnum,
  serial,
  varchar,
  timestamp,
  foreignKey,
  integer,
  text,
  unique,
  date,
  bigserial,
  boolean,
  bigint,
  index,
  char,
  json,
  uniqueIndex,
  doublePrecision,
  customType,
  numeric,
  primaryKey,
} from 'drizzle-orm/pg-core';
import { aiAssessment } from "./ai-assessment";
import { aiAssessmentQuestionSets } from "src/ai-assessment/ai-assessment.question-set.schema";
import { main, users } from "./parentSchema";

export const studentAssessment = main.table('student_assessment', {
  id: serial('id').primaryKey().notNull(),
  studentId: integer("student_id").notNull().references(() => users.id),
  aiAssessmentId: integer('ai_assessment_id').notNull().references(() => aiAssessment.id, { onDelete: "cascade" }),
  questionSetId: integer('question_set_id')
    .references(() => aiAssessmentQuestionSets.id, { onDelete: "set null" }),
  status: integer('status').notNull().default(0),

  // ── One attempt (migration 003). "In progress" is startedAt set, status 0.
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'string' }),
  /** startedAt + the time limit, or the assessment's end if that is sooner. */
  deadlineAt: timestamp('deadline_at', { withTimezone: true, mode: 'string' }),
  submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'string' }),
  /** manual | timer | violations */
  submissionType: varchar('submission_type', { length: 16 }),
  score: integer('score'),
  totalQuestions: integer('total_questions'),
  percentage: numeric('percentage', { precision: 5, scale: 2 }),
  passed: boolean('passed'),
  violationCount: integer('violation_count').notNull().default(0),
  /** The level signal that chose the set, kept for the record. */
  levelSignalScore: numeric('level_signal_score', { precision: 5, scale: 2 }),

  createdAt: timestamp('created_at', { withTimezone: true, mode: 'string' }).defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'string' }).defaultNow(),
}, (table) => ({
  uniqStudentAssessment: unique("uniq_student_assessment").on(table.studentId, table.aiAssessmentId),
}));