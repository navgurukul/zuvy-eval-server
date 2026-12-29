-- READ ONLY. Looks at the production database before the eval tables are created.
--   bash production/db.sh production/preflight.sql
-- The session is read-only, so the database itself refuses any change.
\set ON_ERROR_STOP on
SET default_transaction_read_only = on;
SET statement_timeout = '30s';

\echo '=== 1. Where am I, and may this login create tables in schema main?'
SELECT current_database() AS database, current_setting('server_version') AS version,
       has_schema_privilege(current_user, 'main', 'CREATE') AS may_create,
       current_setting('max_connections') AS max_connections,
       (SELECT count(*) FROM pg_stat_activity) AS connections_now;

\echo '=== 2. Names the eval server needs that are already taken (production/README.md says which to expect)'
SELECT n.nspname AS schema, c.relname AS name, c.relkind AS kind,
       pg_get_userbyid(c.relowner) AS owner,
       (SELECT count(*) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname NOT LIKE 'pg\_%' AND c.relkind IN ('r','v','m','p','f','S','i') AND (c.relname IN (
  'levels', 'questions_by_llm', 'zuvy_questions', 'topic',
  'ai_assessment', 'mcq_question_options', 'correct_answers', 'question_level_relation',
  'zuvy_question_explanations', 'question_index_outbox', 'ai_assessment_question_sets', 'ai_assessment_questions',
  'student_assessment', 'student_answers', 'student_level_relation', 'question_evaluation',
  'question_student_answer_relation', 'llm_usage', 'question_generation_requests', 'ai_assessment_violations',
  'eval_schema_migrations'
) OR (n.nspname = 'main' AND c.relname IN (
  'levels_id_seq', 'questions_by_llm_id_seq', 'zuvy_questions_id_seq',
  'topic_id_seq', 'ai_assessment_id_seq', 'mcq_question_options_id_seq',
  'correct_answers_id_seq', 'question_level_relation_id_seq', 'zuvy_question_explanations_id_seq',
  'question_index_outbox_id_seq', 'ai_assessment_question_sets_id_seq', 'ai_assessment_questions_id_seq',
  'student_assessment_id_seq', 'student_answers_id_seq', 'student_level_relation_id_seq',
  'question_evaluation_id_seq', 'question_student_answer_relation_id_seq', 'llm_usage_id_seq',
  'question_generation_requests_id_seq', 'ai_assessment_violations_id_seq',
  'uniq_level_grade', 'uniq_student_question',
  'zuvy_question_explanations_question_id_key', 'uniq_ai_assessment_set_index',
  'uniq_ai_assessment_set_position', 'uniq_ai_assessment_set_question',
  'uniq_student_assessment', 'uniq_student_answer',
  'uniq_student_assessment_level', 'uniq_student_question_answer',
  'uniq_assessment_violation_sequence', 'student_id_ai_assessment_id_bootcamp_id_1763801615880_index'
)))
ORDER BY 1, 2;

\echo '=== 3. How many rows those tables hold (nothing here if step 2 found none)'
SELECT string_agg(format('SELECT %L AS table_name, count(*) AS rows FROM %I.%I', c.relname, n.nspname, c.relname), ' UNION ALL ')
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = 'main' AND c.relkind IN ('r','p') AND c.relname IN (
  'levels', 'questions_by_llm', 'zuvy_questions', 'topic',
  'ai_assessment', 'mcq_question_options', 'correct_answers', 'question_level_relation',
  'zuvy_question_explanations', 'question_index_outbox', 'ai_assessment_question_sets', 'ai_assessment_questions',
  'student_assessment', 'student_answers', 'student_level_relation', 'question_evaluation',
  'question_student_answer_relation', 'llm_usage', 'question_generation_requests', 'ai_assessment_violations',
  'eval_schema_migrations'
) \gexec

\echo '=== 4. Zuvy tables and columns the eval server reads that are missing (best answer: 0 rows)'
WITH want (table_name, columns) AS (VALUES
  ('zuvy_course_modules', 'id,bootcamp_id,name'),
  ('zuvy_bootcamps', 'id,organization_id'),
  ('zuvy_organizations', 'id'),
  ('zuvy_module_chapter', 'id,title,topic_id,module_id,quiz_questions,coding_questions,order,description'),
  ('zuvy_outsourse_assessments', 'id,chapter_id,total_mcq_questions,total_coding_questions'),
  ('zuvy_outsourse_quizzes', 'id,assessment_outsourse_id'),
  ('zuvy_outsourse_coding_questions', 'id,assessment_outsourse_id'),
  ('zuvy_outsourse_openEnded_questions', 'id,assessment_outsourse_id'),
  ('zuvy_quiz_tracking', 'id,user_id,chapter_id,mcq_id,chosen_option,assessment_submission_id'),
  ('zuvy_module_quiz_variants', 'id,quiz_id,correct_option'),
  ('zuvy_practice_code', 'id,user_id,status,action,chapter_id,submission_id'),
  ('zuvy_assessment_submission', 'id,assessment_outsourse_id,user_id,percentage,submited_at,active'),
  ('zuvy_batch_enrollments', 'id,user_id,bootcamp_id,batch_id'),
  ('users', 'id,name,email'),
  ('user_tokens', 'id,user_id,user_email,access_token,refresh_token'),
  ('blacklisted_tokens', 'id,token'),
  ('zuvy_user_roles', 'id'),
  ('zuvy_user_roles_assigned', 'id'),
  ('sansaar_user_roles', 'id')
)
SELECT w.table_name, w_col AS missing_column
FROM want w CROSS JOIN LATERAL unnest(string_to_array(w.columns, ',')) AS w_col
WHERE NOT EXISTS (
  SELECT 1 FROM information_schema.columns c
  WHERE c.table_schema = 'main' AND c.table_name = w.table_name AND c.column_name = w_col)
ORDER BY 1, 2;

\echo '=== done: nothing was changed'
