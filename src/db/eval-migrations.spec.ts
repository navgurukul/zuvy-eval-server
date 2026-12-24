import * as fs from 'fs';
import * as path from 'path';

/**
 * The rules the migration runner holds every migration to.
 *
 * The runner refuses anything but a short list of statement forms. Migration
 * 003 needs two more than it knew - adding a column and adding a table - and
 * these tests pin both what it now lets through and what it still refuses, so
 * the list can never widen by accident to something that changes rows.
 *
 * Importing the runner must not run it: it connects to a database only when
 * started as a script. Nothing here touches one.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const runner = require('../../scripts/apply-eval-migrations.js') as {
  assertSqlSafe: (sql: string, schema: string, filename: string) => void;
  substituteSchema: (raw: string, schema: string) => string;
  splitStatements: (sql: string) => string[];
};

const migration = (filename: string) =>
  fs.readFileSync(
    path.join(__dirname, '..', '..', 'migrations', filename),
    'utf8',
  );

const check = (statement: string, schema = 'main') =>
  runner.assertSqlSafe(statement, schema, '009_wug.sql');

describe('migration 003', () => {
  const raw = migration('003_adaptive_redesign.sql');

  it('passes the runner for both environments', () => {
    for (const schema of ['main', 'stage_template']) {
      const sql = runner.substituteSchema(raw, schema);
      expect(() =>
        runner.assertSqlSafe(sql, schema, '003_adaptive_redesign.sql'),
      ).not.toThrow();
    }
  });

  it('only adds: every statement is a new column or a new table', () => {
    const statements = runner
      .splitStatements(runner.substituteSchema(raw, 'main'))
      .map((s) => s.replace(/\s+/g, ' '));

    expect(statements.length).toBeGreaterThan(20);
    for (const statement of statements) {
      expect(statement).toMatch(
        /^(ALTER TABLE "main"\."\w+" ADD COLUMN IF NOT EXISTS |CREATE TABLE IF NOT EXISTS "main"\.")/,
      );
    }
  });

  it('gives every new column on an existing table a default or leaves it nullable', () => {
    // A NOT NULL column with no default cannot be added to a table that has
    // rows; one with a default fills the new column and changes nothing else.
    const added = runner
      .splitStatements(runner.substituteSchema(raw, 'main'))
      .map((s) => s.replace(/\s+/g, ' '))
      .filter((s) => s.startsWith('ALTER TABLE'));

    for (const statement of added) {
      if (/NOT NULL/.test(statement)) expect(statement).toMatch(/ DEFAULT /);
    }
  });

  it('declares the columns the code reads', () => {
    for (const column of [
      'is_baseline',
      'question_distribution',
      'level_signal',
      'pool_status',
      'passing_percentage',
      'time_limit_minutes',
      'max_violations',
      'saved_at',
      'deleted_at',
      'started_at',
      'deadline_at',
      'submitted_at',
      'violation_count',
      'generation_request_id',
    ]) {
      expect(raw).toContain(`"${column}"`);
    }
    expect(raw).toContain('"question_generation_requests"');
    expect(raw).toContain('"ai_assessment_violations"');
  });
});

describe('what the runner lets a later migration do', () => {
  it('still accepts relaxing a column, as migration 002 does', () => {
    const sql = runner.substituteSchema(
      migration('002_zuvy_questions_domain_name_nullable.sql'),
      'main',
    );
    expect(() =>
      runner.assertSqlSafe(sql, 'main', '002_wug.sql'),
    ).not.toThrow();
  });

  it('accepts adding a column to an eval table', () => {
    expect(() =>
      check(
        'ALTER TABLE "main"."ai_assessment" ADD COLUMN IF NOT EXISTS "wug" numeric(5,2)',
      ),
    ).not.toThrow();
  });

  it('accepts creating a table it knows a later migration adds', () => {
    expect(() =>
      check(
        'CREATE TABLE IF NOT EXISTS "main"."ai_assessment_violations" ("id" serial PRIMARY KEY)',
      ),
    ).not.toThrow();
  });
});

describe('what the runner still refuses', () => {
  const refused: Array<[string, string]> = [
    [
      'a column on a table that is not an eval table',
      'ALTER TABLE "main"."users" ADD COLUMN IF NOT EXISTS "wug" integer',
    ],
    [
      'a table it was not told about',
      'CREATE TABLE IF NOT EXISTS "main"."wug" ("id" serial PRIMARY KEY)',
    ],
    [
      'a table in another schema',
      'CREATE TABLE IF NOT EXISTS "stage_template"."ai_assessment_violations" ("id" serial PRIMARY KEY)',
    ],
    [
      'a column in another schema',
      'ALTER TABLE "stage_template"."ai_assessment" ADD COLUMN IF NOT EXISTS "wug" integer',
    ],
    [
      'removing a column',
      'ALTER TABLE "main"."ai_assessment" DROP COLUMN "title"',
    ],
    [
      'a removal riding along with an added column',
      'ALTER TABLE "main"."ai_assessment" ADD COLUMN IF NOT EXISTS "wug" integer, DROP COLUMN "title"',
    ],
    [
      'retyping a column',
      'ALTER TABLE "main"."ai_assessment" ALTER COLUMN "title" TYPE text',
    ],
    [
      'renaming a column',
      'ALTER TABLE "main"."ai_assessment" RENAME COLUMN "title" TO "wug"',
    ],
    [
      'adding a column without IF NOT EXISTS',
      'ALTER TABLE "main"."ai_assessment" ADD COLUMN "wug" integer',
    ],
    [
      'changing rows',
      'UPDATE "main"."ai_assessment" SET "title" = \'wug\'',
    ],
    ['removing rows', 'DELETE FROM "main"."ai_assessment"'],
    ['removing a table', 'DROP TABLE "main"."ai_assessment"'],
    [
      'inserting rows',
      'INSERT INTO "main"."levels" ("grade") VALUES (\'A\')',
    ],
    [
      'an index',
      'CREATE INDEX IF NOT EXISTS "wug" ON "main"."ai_assessment" ("title")',
    ],
  ];

  it.each(refused)('refuses %s', (_what, statement) => {
    expect(() => check(statement)).toThrow();
  });
});
