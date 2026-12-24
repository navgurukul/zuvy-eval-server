import {
  bigint,
  boolean,
  doublePrecision,
  integer,
  jsonb,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { main } from './parentSchema';

/**
 * Zuvy's tables, as far as the eval server reads them.
 *
 * These tables belong to Zuvy's main backend, which shares this database.
 * The eval server reads them - to know what a module holds and how its
 * students have done - and never writes to them. Each declaration lists only
 * the columns that are read, so it claims nothing about the rest of the
 * table. Names and types follow Zuvy's drizzle/schema.ts.
 *
 * They are declared apart from the stubs in parentSchema.ts, which exist for
 * foreign keys and carry different types for the same columns.
 */

/** Chapter types (`zuvy_module_chapter.topic_id`) that can be graded. */
export const CHAPTER_TOPIC = {
  CODING_PROBLEM: 3,
  QUIZ: 4,
  ASSESSMENT: 6,
} as const;

export const zuvyModulesRO = main.table('zuvy_course_modules', {
  id: integer('id').primaryKey(),
  bootcampId: integer('bootcamp_id'),
  name: varchar('name'),
});

export const zuvyBootcampsRO = main.table('zuvy_bootcamps', {
  id: integer('id').primaryKey(),
  organizationId: integer('organization_id'),
});

export const zuvyOrganizationsRO = main.table('zuvy_organizations', {
  id: integer('id').primaryKey(),
});

export const zuvyChaptersRO = main.table('zuvy_module_chapter', {
  id: integer('id').primaryKey(),
  title: varchar('title'),
  topicId: integer('topic_id'),
  moduleId: integer('module_id'),
  /** Quiz chapter: an array or map of zuvy_module_quiz ids. */
  quizQuestions: jsonb('quiz_questions'),
  /** Coding chapter: one zuvy_coding_questions id. */
  codingQuestions: integer('coding_questions'),
  order: integer('order'),
});

export const zuvyOutsourseAssessmentsRO = main.table(
  'zuvy_outsourse_assessments',
  {
    id: integer('id').primaryKey(),
    chapterId: integer('chapter_id'),
    totalMcqQuestions: integer('total_mcq_questions'),
    totalCodingQuestions: integer('total_coding_questions'),
  },
);

export const zuvyOutsourseQuizzesRO = main.table('zuvy_outsourse_quizzes', {
  id: integer('id').primaryKey(),
  assessmentOutsourseId: integer('assessment_outsourse_id'),
});

export const zuvyOutsourseCodingRO = main.table(
  'zuvy_outsourse_coding_questions',
  {
    id: integer('id').primaryKey(),
    assessmentOutsourseId: integer('assessment_outsourse_id'),
  },
);

export const zuvyOutsourseOpenEndedRO = main.table(
  'zuvy_outsourse_openEnded_questions',
  {
    id: integer('id').primaryKey(),
    assessmentOutsourseId: integer('assessment_outsourse_id'),
  },
);

export const zuvyQuizTrackingRO = main.table('zuvy_quiz_tracking', {
  id: integer('id').primaryKey(),
  userId: integer('user_id'),
  chapterId: integer('chapter_id'),
  /** Chapter quiz rows: a zuvy_module_quiz_variants id. */
  mcqId: integer('mcq_id'),
  chosenOption: integer('chosen_option'),
  /** Set only on rows written by an assessment, not by a quiz chapter. */
  assessmentSubmissionId: integer('assessment_submission_id'),
});

export const zuvyQuizVariantsRO = main.table('zuvy_module_quiz_variants', {
  id: integer('id').primaryKey(),
  quizId: integer('quiz_id'),
  correctOption: integer('correct_option'),
});

export const zuvyPracticeCodeRO = main.table('zuvy_practice_code', {
  id: integer('id').primaryKey(),
  userId: bigint('user_id', { mode: 'number' }),
  status: varchar('status', { length: 255 }),
  /** A Postgres enum in Zuvy ('submit' | 'run'); read here as text. */
  action: varchar('action'),
  chapterId: integer('chapter_id'),
  /** Set only on rows written by an assessment, not by a coding chapter. */
  submissionId: integer('submission_id'),
});

export const zuvyAssessmentSubmissionRO = main.table(
  'zuvy_assessment_submission',
  {
    id: integer('id').primaryKey(),
    assessmentOutsourseId: integer('assessment_outsourse_id'),
    userId: integer('user_id'),
    percentage: doublePrecision('percentage'),
    /** Zuvy's spelling. Null until the student submits. */
    submitedAt: timestamp('submited_at', { mode: 'string' }),
    active: boolean('active'),
  },
);

export const zuvyEnrollmentsRO = main.table('zuvy_batch_enrollments', {
  id: integer('id').primaryKey(),
  userId: bigint('user_id', { mode: 'number' }),
  bootcampId: integer('bootcamp_id'),
  batchId: integer('batch_id'),
});

export const usersRO = main.table('users', {
  id: bigint('id', { mode: 'number' }).primaryKey(),
  name: varchar('name', { length: 250 }),
  email: varchar('email', { length: 50 }),
});
