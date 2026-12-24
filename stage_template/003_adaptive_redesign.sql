-- =============================================================================
-- stage_template: the table changes dev has and stage does not
-- =============================================================================
--
-- Found on 24 December 2026 by comparing the eval tables of schema main (dev)
-- with schema stage_template (stage), both in the database "dev". Stage has
-- migrations 001 and 002 and the changes of align_eval_schema.sql. What it
-- lacks is migration 003, so the statements below are
-- migrations/003_adaptive_redesign.sql with the schema filled in.
--
--   ai_assessment      16 new columns
--   student_assessment 10 new columns
--   zuvy_questions      1 new column
--   question_generation_requests, ai_assessment_violations: new, empty tables
--
-- It only adds. No existing column, value or row is changed, and schema main
-- is never named. The stage server running today keeps working after it: every
-- new column is nullable or has a default.
--
-- The last statement records 003 as applied, as the migration runner does, so
-- the stage container skips it when it starts. Safe to run more than once.
--
--   psql -v ON_ERROR_STOP=1 \
--        "host=<db host> dbname=dev user=<user> sslmode=require" \
--        -f stage_template/003_adaptive_redesign.sql
-- =============================================================================

BEGIN;

-- Give up, changing nothing, rather than queue behind a long transaction.
SET LOCAL lock_timeout = '10s';

-- Adaptive assessment redesign: structure only.
-- Every statement adds a nullable or defaulted column, or a new empty table.
-- No existing column is changed and no existing row is touched.

-- ai_assessment: the wizard's saved state, settings, and lifecycle marks.
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "is_baseline" boolean NOT NULL DEFAULT false;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "question_distribution" jsonb;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "level_signal" jsonb;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "wizard_step" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "pool_status" varchar(16) NOT NULL DEFAULT 'not_built';
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "pool_built_at" timestamp with time zone;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "passing_percentage" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "time_limit_minutes" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "proctor_copy_paste" boolean NOT NULL DEFAULT false;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "proctor_tab_change" boolean NOT NULL DEFAULT false;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "max_violations" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "created_by" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "saved_by" integer;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "saved_at" timestamp with time zone;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "deleted_by" integer;

-- student_assessment: one attempt's clock, outcome and proctoring count.
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "started_at" timestamp with time zone;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "deadline_at" timestamp with time zone;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "submitted_at" timestamp with time zone;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "submission_type" varchar(16);
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "score" integer;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "total_questions" integer;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "percentage" numeric(5,2);
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "passed" boolean;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "violation_count" integer NOT NULL DEFAULT 0;
ALTER TABLE "stage_template"."student_assessment" ADD COLUMN IF NOT EXISTS "level_signal_score" numeric(5,2);

-- zuvy_questions: which generation request produced a question.
ALTER TABLE "stage_template"."zuvy_questions" ADD COLUMN IF NOT EXISTS "generation_request_id" integer;

-- One row per "Generate with AI" request: what was asked for and how it ended.
CREATE TABLE IF NOT EXISTS "stage_template"."question_generation_requests" (
  "id" serial PRIMARY KEY,
  "org_id" integer NOT NULL,
  "requested_by" integer,
  "status" varchar(24) NOT NULL DEFAULT 'generating',
  "source_assessment_id" integer,
  "retry_of_id" integer,
  "requested" jsonb NOT NULL,
  "params" jsonb,
  "total_requested" integer NOT NULL DEFAULT 0,
  "total_generated" integer NOT NULL DEFAULT 0,
  "total_jobs" integer NOT NULL DEFAULT 0,
  "finished_jobs" integer NOT NULL DEFAULT 0,
  "error" text,
  "dismissed_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);

-- One row per proctoring violation in an attempt, numbered within the attempt.
CREATE TABLE IF NOT EXISTS "stage_template"."ai_assessment_violations" (
  "id" serial PRIMARY KEY,
  "student_assessment_id" integer NOT NULL REFERENCES "stage_template"."student_assessment" ("id") ON DELETE CASCADE,
  "type" varchar(24) NOT NULL,
  "sequence" integer NOT NULL,
  "action" varchar(24) NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "uniq_assessment_violation_sequence" UNIQUE ("student_assessment_id", "sequence")
);

INSERT INTO "stage_template"."eval_schema_migrations" ("filename")
VALUES ('003_adaptive_redesign.sql')
ON CONFLICT ("filename") DO NOTHING;

COMMIT;
