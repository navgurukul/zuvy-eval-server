-- =============================================================================
-- Production: creates the eval server's own tables, empty, in schema "main"
-- =============================================================================
-- Run once, by hand:   bash production/db.sh production/001_create_eval_tables.sql
--
-- It is migrations 001, 002 and 003 in one file, with three differences:
--   1. No link to any Zuvy table. The migrations tie six of these tables to
--      users and zuvy_bootcamps by foreign key. A key adds triggers to the
--      table it points at and can stop Zuvy deleting a row. Zuvy's tables are
--      not to be touched here, so there are none; ids are stored as plain numbers.
--   2. "orgId" and org_id are integers from the start, as the code declares.
--   3. Plain CREATE TABLE, not IF NOT EXISTS. Zuvy's own schema names ten of
--      these tables. If one is already there, this stops; it is never reused.
--
-- Everything is one transaction. On any error nothing at all is created.
-- =============================================================================

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';

DO $$
DECLARE
  taken text;
BEGIN
  IF current_database() <> 'main' THEN
    RAISE EXCEPTION 'This file is for the production database "main", not "%". Nothing was changed.', current_database();
  END IF;

  SELECT string_agg(c.relname, ', ' ORDER BY c.relname) INTO taken
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'main' AND c.relname IN (
    'levels', 'questions_by_llm', 'zuvy_questions', 'topic',
    'ai_assessment', 'mcq_question_options', 'correct_answers', 'question_level_relation',
    'zuvy_question_explanations', 'question_index_outbox', 'ai_assessment_question_sets', 'ai_assessment_questions',
    'student_assessment', 'student_answers', 'student_level_relation', 'question_evaluation',
    'question_student_answer_relation', 'llm_usage', 'question_generation_requests', 'ai_assessment_violations',
    'eval_schema_migrations'
  );
  IF taken IS NOT NULL THEN
    RAISE EXCEPTION 'Already in schema main: %. Nothing was changed.', taken;
  END IF;
END $$;

CREATE TABLE main."levels" (
  "id" serial NOT NULL,
  "grade" character varying(5) NOT NULL,
  "score_range" character varying(50) NOT NULL,
  "score_min" integer,
  "score_max" integer,
  "hardship" character varying(20),
  "meaning" text,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "levels_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_level_grade" UNIQUE (grade)
);

CREATE TABLE main."questions_by_llm" (
  "id" serial NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "topic" character varying(100),
  "difficulty" character varying(50),
  "bootcamp_id" integer,
  "question" text NOT NULL,
  "language" character varying(255),
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "questions_by_llm_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."zuvy_questions" (
  "id" serial NOT NULL,
  "domain_name" character varying(255),
  "topic_name" character varying(255) NOT NULL,
  "topic_description" text NOT NULL,
  "learning_objectives" text,
  "target_audience" character varying(255),
  "focus_areas" text,
  "blooms_level" character varying(50),
  "question_style" character varying(50),
  "question" text NOT NULL,
  "difficulty" character varying(50),
  "language" character varying(255),
  "options" jsonb NOT NULL,
  "correct_option" integer NOT NULL,
  "difficulty_distribution" jsonb,
  "question_counts" jsonb,
  "level_id" character varying(255),
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "orgId" integer,
  "subtopics" jsonb,
  "generation_request_id" integer,
  CONSTRAINT "zuvy_questions_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."topic" (
  "id" serial NOT NULL,
  "name" character varying(255) NOT NULL,
  "description" text,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "subtopic" jsonb,
  "org_id" integer,
  CONSTRAINT "topic_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."ai_assessment" (
  "id" serial NOT NULL,
  "bootcamp_id" integer NOT NULL,
  "title" character varying(255) NOT NULL,
  "description" text,
  "audience" jsonb,
  "total_number_of_questions" integer NOT NULL,
  "total_questions_with_buffer" integer NOT NULL,
  "start_datetime" timestamp with time zone,
  "end_datetime" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "scope" character varying(255),
  "domain_id" integer,
  "published_at" date,
  "domainId" integer,
  "chapter_id" integer,
  "status" character varying(255) DEFAULT 'draft'::character varying,
  "objective" character varying(255),
  "expected_outcomes" character varying(255),
  "chapter_ids" jsonb DEFAULT '[]'::jsonb,
  "pool_topics" jsonb DEFAULT '[]'::jsonb,
  "is_baseline" boolean NOT NULL DEFAULT false,
  "question_distribution" jsonb,
  "level_signal" jsonb,
  "wizard_step" integer,
  "pool_status" varchar(16) NOT NULL DEFAULT 'not_built',
  "pool_built_at" timestamp with time zone,
  "passing_percentage" integer,
  "time_limit_minutes" integer,
  "proctor_copy_paste" boolean NOT NULL DEFAULT false,
  "proctor_tab_change" boolean NOT NULL DEFAULT false,
  "max_violations" integer,
  "created_by" integer,
  "saved_by" integer,
  "saved_at" timestamp with time zone,
  "deleted_at" timestamp with time zone,
  "deleted_by" integer,
  CONSTRAINT "ai_assessment_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."mcq_question_options" (
  "id" serial NOT NULL,
  "question_id" integer NOT NULL,
  "option_text" text NOT NULL,
  "option_number" integer NOT NULL,
  CONSTRAINT "mcq_question_options_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."correct_answers" (
  "id" serial NOT NULL,
  "question_id" integer NOT NULL,
  "correct_option_id" integer NOT NULL,
  CONSTRAINT "correct_answers_pkey" PRIMARY KEY (id),
  CONSTRAINT "correct_answers_correct_option_id_fkey" FOREIGN KEY (correct_option_id) REFERENCES main.mcq_question_options (id) ON DELETE CASCADE,
  CONSTRAINT "correct_answers_question_id_fkey" FOREIGN KEY (question_id) REFERENCES main.questions_by_llm (id) ON DELETE CASCADE
);

CREATE TABLE main."question_level_relation" (
  "id" serial NOT NULL,
  "level_id" integer NOT NULL,
  "question_id" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "question_level_relation_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_student_question" UNIQUE (level_id, question_id),
  CONSTRAINT "question_level_relation_level_id_fkey" FOREIGN KEY (level_id) REFERENCES main.levels (id),
  CONSTRAINT "question_level_relation_question_id_fkey" FOREIGN KEY (question_id) REFERENCES main.questions_by_llm (id)
);

CREATE TABLE main."zuvy_question_explanations" (
  "id" serial NOT NULL,
  "question_id" integer NOT NULL,
  "explanation" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "zuvy_question_explanations_pkey" PRIMARY KEY (id),
  CONSTRAINT "zuvy_question_explanations_question_id_key" UNIQUE (question_id),
  CONSTRAINT "fk_question_explanation" FOREIGN KEY (question_id) REFERENCES main.zuvy_questions (id) ON DELETE CASCADE
);

CREATE TABLE main."question_index_outbox" (
  "id" serial NOT NULL,
  "question_id" integer NOT NULL,
  "status" character varying(20) DEFAULT 'pending'::character varying NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "requested_by_user_id" character varying(255),
  CONSTRAINT "question_index_outbox_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."ai_assessment_question_sets" (
  "id" serial NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "set_index" integer NOT NULL,
  "label" character varying(32) NOT NULL,
  "level_code" character varying(8),
  "status" character varying(32) DEFAULT 'draft'::character varying NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "ai_assessment_question_sets_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_ai_assessment_set_index" UNIQUE (ai_assessment_id, set_index),
  CONSTRAINT "fk_ai_assessment" FOREIGN KEY (ai_assessment_id) REFERENCES main.ai_assessment (id) ON DELETE CASCADE
);

CREATE TABLE main."ai_assessment_questions" (
  "id" serial NOT NULL,
  "question_set_id" integer NOT NULL,
  "question_id" integer NOT NULL,
  "is_common" boolean DEFAULT false NOT NULL,
  "position" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "ai_assessment_questions_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_ai_assessment_set_position" UNIQUE (question_set_id, "position"),
  CONSTRAINT "uniq_ai_assessment_set_question" UNIQUE (question_set_id, question_id),
  CONSTRAINT "fk_question" FOREIGN KEY (question_id) REFERENCES main.zuvy_questions (id) ON DELETE CASCADE,
  CONSTRAINT "fk_question_set" FOREIGN KEY (question_set_id) REFERENCES main.ai_assessment_question_sets (id) ON DELETE CASCADE
);

CREATE TABLE main."student_assessment" (
  "id" serial NOT NULL,
  "student_id" integer NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "status" integer DEFAULT 0 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "question_set_id" integer,
  "started_at" timestamp with time zone,
  "deadline_at" timestamp with time zone,
  "submitted_at" timestamp with time zone,
  "submission_type" varchar(16),
  "score" integer,
  "total_questions" integer,
  "percentage" numeric(5,2),
  "passed" boolean,
  "violation_count" integer NOT NULL DEFAULT 0,
  "level_signal_score" numeric(5,2),
  CONSTRAINT "student_assessment_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_student_assessment" UNIQUE (student_id, ai_assessment_id)
);

CREATE TABLE main."student_answers" (
  "id" serial NOT NULL,
  "student_id" integer NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "question_id" integer NOT NULL,
  "selected_option" integer,
  "is_correct" integer DEFAULT 0 NOT NULL,
  "answered_at" timestamp with time zone DEFAULT now(),
  "created_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "student_answers_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_student_answer" UNIQUE (student_id, ai_assessment_id, question_id),
  CONSTRAINT "fk_ai_assessment" FOREIGN KEY (ai_assessment_id) REFERENCES main.ai_assessment (id) ON DELETE CASCADE,
  CONSTRAINT "fk_question" FOREIGN KEY (question_id) REFERENCES main.zuvy_questions (id) ON DELETE CASCADE
);

CREATE TABLE main."student_level_relation" (
  "id" serial NOT NULL,
  "student_id" integer NOT NULL,
  "level_id" integer NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "assigned_at" timestamp with time zone DEFAULT now(),
  "created_at" timestamp with time zone DEFAULT now(),
  "bootcamp_id" integer,
  CONSTRAINT "student_level_relation_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_student_assessment_level" UNIQUE (student_id, ai_assessment_id),
  CONSTRAINT "student_level_relation_level_id_fkey" FOREIGN KEY (level_id) REFERENCES main.levels (id)
);
CREATE UNIQUE INDEX student_id_ai_assessment_id_bootcamp_id_1763801615880_index ON main.student_level_relation USING btree (student_id, ai_assessment_id, bootcamp_id);

CREATE TABLE main."question_evaluation" (
  "id" serial NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "question" text NOT NULL,
  "topic" character varying(255),
  "difficulty" character varying(50),
  "options" jsonb NOT NULL,
  "selected_answer_by_student" integer,
  "language" character varying(50),
  "status" character varying(50) DEFAULT NULL::character varying,
  "explanation" text,
  "summary" text,
  "recommendations" text,
  "student_id" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  "question_id" integer,
  CONSTRAINT "question_evaluation_pkey" PRIMARY KEY (id)
);

CREATE TABLE main."question_student_answer_relation" (
  "id" serial NOT NULL,
  "student_id" integer NOT NULL,
  "question_id" integer NOT NULL,
  "answer" integer,
  "answered_at" timestamp with time zone DEFAULT now(),
  "created_at" timestamp with time zone DEFAULT now(),
  "updated_at" timestamp with time zone DEFAULT now(),
  CONSTRAINT "question_student_answer_relation_pkey" PRIMARY KEY (id),
  CONSTRAINT "uniq_student_question_answer" UNIQUE (student_id, question_id),
  CONSTRAINT "question_student_answer_relation_question_id_fkey" FOREIGN KEY (question_id) REFERENCES main.questions_by_llm (id)
);

CREATE TABLE main."llm_usage" (
  "id" serial NOT NULL,
  "ai_assessment_id" integer NOT NULL,
  "provider" character varying(50) NOT NULL,
  "prompt" text NOT NULL,
  "response_text" text NOT NULL,
  "latency_ms" integer NOT NULL,
  "usage" jsonb,
  "created_at" timestamp without time zone DEFAULT now() NOT NULL,
  CONSTRAINT "llm_usage_pkey" PRIMARY KEY (id),
  CONSTRAINT "llm_usage_ai_assessment_id_fkey" FOREIGN KEY (ai_assessment_id) REFERENCES main.ai_assessment (id) ON DELETE CASCADE
);

-- One row per "Generate with AI" request: what was asked for and how it ended.
CREATE TABLE main."question_generation_requests" (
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
CREATE TABLE main."ai_assessment_violations" (
  "id" serial PRIMARY KEY,
  "student_assessment_id" integer NOT NULL REFERENCES main."student_assessment" ("id") ON DELETE CASCADE,
  "type" varchar(24) NOT NULL,
  "sequence" integer NOT NULL,
  "action" varchar(24) NOT NULL,
  "occurred_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "uniq_assessment_violation_sequence" UNIQUE ("student_assessment_id", "sequence")
);

-- What the container's migration step would have recorded.
CREATE TABLE main.eval_schema_migrations (
  filename text PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO main.eval_schema_migrations (filename) VALUES
  ('001_eval_tables.sql'),
  ('002_zuvy_questions_domain_name_nullable.sql'),
  ('003_adaptive_redesign.sql');

-- The six level bands: the only rows this file adds besides the three above.
INSERT INTO main."levels" (grade, score_range, score_min, score_max, hardship, meaning)
VALUES
  ('A+', '>= 90', 90, NULL, '+20%', 'Expert / Ready for next level'),
  ('A', '80-89', 80, 89, '+10%', 'Strong conceptual understanding'),
  ('B', '70-79', 70, 79, '+5%', 'Competent but needs revision'),
  ('C', '60-69', 60, 69, '0%', 'Basic grasp, needs reinforcement'),
  ('D', '>= 40', 40, 59, '-5%', 'Weak areas identified'),
  ('E', '< 40', NULL, 39, '-10%', 'Requires intervention');

-- Last check before anything is kept: no new table points at a table that is
-- not one of ours.
DO $$
DECLARE
  outside text;
BEGIN
  SELECT string_agg(k.conrelid::regclass || ' -> ' || k.confrelid::regclass, ', ') INTO outside
  FROM pg_constraint k
  JOIN pg_class own ON own.oid = k.conrelid
  JOIN pg_namespace n ON n.oid = own.relnamespace AND n.nspname = 'main'
  JOIN pg_class ref ON ref.oid = k.confrelid
  WHERE k.contype = 'f' AND own.relname IN (
    'levels', 'questions_by_llm', 'zuvy_questions', 'topic',
    'ai_assessment', 'mcq_question_options', 'correct_answers', 'question_level_relation',
    'zuvy_question_explanations', 'question_index_outbox', 'ai_assessment_question_sets', 'ai_assessment_questions',
    'student_assessment', 'student_answers', 'student_level_relation', 'question_evaluation',
    'question_student_answer_relation', 'llm_usage', 'question_generation_requests', 'ai_assessment_violations',
    'eval_schema_migrations'
  ) AND ref.relname NOT IN (
    'levels', 'questions_by_llm', 'zuvy_questions', 'topic',
    'ai_assessment', 'mcq_question_options', 'correct_answers', 'question_level_relation',
    'zuvy_question_explanations', 'question_index_outbox', 'ai_assessment_question_sets', 'ai_assessment_questions',
    'student_assessment', 'student_answers', 'student_level_relation', 'question_evaluation',
    'question_student_answer_relation', 'llm_usage', 'question_generation_requests', 'ai_assessment_violations',
    'eval_schema_migrations'
  );
  IF outside IS NOT NULL THEN
    RAISE EXCEPTION 'A new table is linked to a table that is not ours: %. Nothing was changed.', outside;
  END IF;
END $$;

COMMIT;
