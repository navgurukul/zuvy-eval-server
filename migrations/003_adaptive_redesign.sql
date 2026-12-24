-- Adaptive assessment redesign: structure only.
-- Every statement adds a nullable or defaulted column, or a new empty table.
-- No existing column is changed and no existing row is touched.

-- ai_assessment: the wizard's saved state, settings, and lifecycle marks.
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "is_baseline" boolean NOT NULL DEFAULT false;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "question_distribution" jsonb;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "level_signal" jsonb;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "wizard_step" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "pool_status" varchar(16) NOT NULL DEFAULT 'not_built';
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "pool_built_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "passing_percentage" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "time_limit_minutes" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "proctor_copy_paste" boolean NOT NULL DEFAULT false;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "proctor_tab_change" boolean NOT NULL DEFAULT false;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "max_violations" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "created_by" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "saved_by" integer;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "saved_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "deleted_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."ai_assessment" ADD COLUMN IF NOT EXISTS "deleted_by" integer;

-- student_assessment: one attempt's clock, outcome and proctoring count.
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "started_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "deadline_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "submitted_at" timestamp with time zone;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "submission_type" varchar(16);
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "score" integer;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "total_questions" integer;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "percentage" numeric(5,2);
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "passed" boolean;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "violation_count" integer NOT NULL DEFAULT 0;
ALTER TABLE "__SCHEMA__"."student_assessment" ADD COLUMN IF NOT EXISTS "level_signal_score" numeric(5,2);

-- zuvy_questions: which generation request produced a question.
ALTER TABLE "__SCHEMA__"."zuvy_questions" ADD COLUMN IF NOT EXISTS "generation_request_id" integer;

-- One row per "Generate with AI" request: what was asked for and how it ended.
CREATE TABLE IF NOT EXISTS "__SCHEMA__"."question_generation_requests" (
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
CREATE TABLE IF NOT EXISTS "__SCHEMA__"."ai_assessment_violations" (
  "id" serial PRIMARY KEY,
  "student_assessment_id" integer NOT NULL REFERENCES "__SCHEMA__"."student_assessment" ("id") ON DELETE CASCADE,
  "type" varchar(24) NOT NULL,
  "sequence" integer NOT NULL,
  "action" varchar(24) NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "uniq_assessment_violation_sequence" UNIQUE ("student_assessment_id", "sequence")
);
