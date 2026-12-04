import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { Many, isNotNull, isNull, relations, sql } from 'drizzle-orm';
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
import { main, zuvyBootcamps, zuvyModuleChapter } from "./parentSchema";
import { zuvyCourseModules } from "src/topic/db/topic.schema";
import { zuvyBootcampsRO } from "./zuvy-readonly.schema";

export const assessmentScopeEnum = pgEnum('assessment_scope', ['bootcamp', 'domain']);
export const assessmentStatusEnum = pgEnum('assessment_status', ['draft', 'scheduled', 'published']);

export const aiAssessment = main.table("ai_assessment", {
  id: serial("id").primaryKey().notNull(),
  bootcampId: integer("bootcamp_id")
    .notNull()
    .references(() => zuvyBootcamps.id),
  chapterId: integer('chapter_id')
    .notNull()
    .references(() => zuvyModuleChapter.id),
  scope: assessmentScopeEnum('scope').notNull().default('bootcamp'),
  status: assessmentStatusEnum('status').notNull().default('draft'),
  /** Course module id (DB column kept as domain_id for compatibility). */
  moduleId: integer('domain_id').references(() => zuvyCourseModules.id),
  title: varchar("title", { length: 255 }).notNull(),
  description: text("description"),
  objective: varchar("objective", { length: 255 }).notNull(),
  expectedOutcomes: varchar("expected_outcomes", { length: 255 }),
  audience: jsonb("audience").default(null),
  chapterIds: jsonb("chapter_ids").$type<number[]>().default([]),
  poolTopics: jsonb("pool_topics").$type<Array<{ id: number; name: string }>>().default([]),
  totalNumberOfQuestions: integer("total_number_of_questions").notNull(),
  totalQuestionsWithBuffer: integer("total_questions_with_buffer").notNull(),
  startDatetime: timestamp('start_datetime', { withTimezone: true, mode: 'string' }),
  endDatetime: timestamp('end_datetime', { withTimezone: true, mode: 'string' }),
  publishedAt: timestamp('published_at', { withTimezone: true, mode: 'string' }),

  // ── Adaptive assessment redesign (migration 003) ─────────────────────
  /** The module's first adaptive assessment: one set, and a staff-only tag. */
  isBaseline: boolean('is_baseline').notNull().default(false),
  /** The instructor's table: questions per set, by topic and difficulty. */
  questionDistribution: jsonb('question_distribution').$type<
    Array<{
      topicId: number | null;
      topicName: string;
      easy: number;
      medium: number;
      hard: number;
    }>
  >(),
  /** The chapters that count toward a student's level, and their weights. */
  levelSignal: jsonb('level_signal').$type<
    Array<{ chapterId: number; weightage: number }>
  >(),
  /** The furthest wizard step reached, 1 to 6. */
  wizardStep: integer('wizard_step'),
  /** not_built | built | stale (the draft changed after the sets were built). */
  poolStatus: varchar('pool_status', { length: 16 })
    .notNull()
    .default('not_built'),
  poolBuiltAt: timestamp('pool_built_at', { withTimezone: true, mode: 'string' }),
  passingPercentage: integer('passing_percentage'),
  timeLimitMinutes: integer('time_limit_minutes'),
  proctorCopyPaste: boolean('proctor_copy_paste').notNull().default(false),
  proctorTabChange: boolean('proctor_tab_change').notNull().default(false),
  maxViolations: integer('max_violations'),
  createdBy: integer('created_by'),
  /** Who last published, scheduled or saved it as a draft, and when. */
  savedBy: integer('saved_by'),
  savedAt: timestamp('saved_at', { withTimezone: true, mode: 'string' }),
  /** Soft delete: the row and everything under it are kept. */
  deletedAt: timestamp('deleted_at', { withTimezone: true, mode: 'string' }),
  deletedBy: integer('deleted_by'),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "string" }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "string" }).defaultNow(),
});

/**
 * An assessment made by the earlier flow, under /ai-assessment.
 *
 * The redesigned wizard numbers its steps from the moment it creates an
 * assessment; the earlier flow never set one. The two flows share this
 * table, and each must leave the other's assessments alone: the earlier
 * routes know nothing of time limits, proctoring, soft deletes or which set
 * a student may be told about, so an assessment of the redesign reached
 * through them would lose all four. Every earlier route that looks an
 * assessment up adds this to its condition.
 */
export const madeByEarlierFlow = () => isNull(aiAssessment.wizardStep);

/**
 * An assessment of one of this org's courses.
 *
 * The earlier staff routes looked an assessment up by its id alone, so staff
 * of one org could open another org's sets with their answers, unpublish
 * it or map it again. Null is a super admin, who is held to no org.
 */
export const inOrg = (orgId: number | null) =>
  orgId === null
    ? undefined
    : sql`exists (select 1 from ${zuvyBootcampsRO} where ${zuvyBootcampsRO.id} = ${aiAssessment.bootcampId} and ${zuvyBootcampsRO.organizationId} = ${orgId})`;

/**
 * An assessment made by the redesigned wizard, under /adaptive-assessment.
 *
 * The other half of the same rule. The wizard's routes pass over an
 * assessment of the earlier flow: it has no time limit, pass mark or level
 * signal for an attempt to run on, and counted as "the most recent one" it
 * would hide a live assessment of the wizard from its students. What
 * students did in an earlier assessment still counts toward their module
 * grade; that is read by module, not through this.
 */
export const madeByWizard = () => isNotNull(aiAssessment.wizardStep);
