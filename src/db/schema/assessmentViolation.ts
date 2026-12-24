import {
  integer,
  serial,
  timestamp,
  unique,
  varchar,
} from 'drizzle-orm/pg-core';
import { main } from './parentSchema';
import { studentAssessment } from './stdAssessment';

export type ViolationType = 'tab_change' | 'copy_paste';
export type ViolationAction = 'warning' | 'auto_submitted';

/**
 * One proctoring violation in a student's attempt.
 *
 * `sequence` numbers them within the attempt. It is unique per attempt, so
 * two violations reported at the same moment cannot both become "1 of 3".
 */
export const aiAssessmentViolations = main.table(
  'ai_assessment_violations',
  {
    id: serial('id').primaryKey().notNull(),
    studentAssessmentId: integer('student_assessment_id')
      .notNull()
      .references(() => studentAssessment.id, { onDelete: 'cascade' }),
    type: varchar('type', { length: 24 }).$type<ViolationType>().notNull(),
    sequence: integer('sequence').notNull(),
    action: varchar('action', { length: 24 })
      .$type<ViolationAction>()
      .notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'string' })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    uniqSequence: unique('uniq_assessment_violation_sequence').on(
      table.studentAssessmentId,
      table.sequence,
    ),
  }),
);
