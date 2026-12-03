import * as fs from 'fs';
import * as path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { is } from 'drizzle-orm';
import { NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { AdaptiveAccessService } from 'src/adaptive-assessment/adaptive-access.service';
import { AdaptiveAssessmentService } from 'src/adaptive-assessment/adaptive-assessment.service';
import { AttemptService } from 'src/adaptive-assessment/attempt.service';
import { ModuleContentService } from 'src/adaptive-assessment/module-content.service';
import { PoolService } from 'src/adaptive-assessment/pool.service';
import { ReportsService } from 'src/adaptive-assessment/reports.service';
import { AiAssessmentCrudService } from 'src/ai-assessment/ai-assessment.crud.service';
import { AiAssessmentService } from 'src/ai-assessment/ai-assessment.service';
import { DB_SCHEMA_NAME } from 'src/db/schemaName';
import { LLMUsageService } from 'src/llm/llmUsage.service';
import { QuestionEvaluationService } from 'src/questions-by-llm/question-evaluation.service';
import { QuestionsByLlmService } from 'src/questions-by-llm/questions-by-llm.service';
import * as zuvy from 'src/db/schema/zuvy-readonly.schema';
import { GenerationRequestsService } from 'src/questions/generation-requests.service';
import { QuestionsCrudService } from 'src/questions/questions.crud.service';
import { QuestionsService } from 'src/questions/questions.service';
import { zuvyQuestions } from 'src/questions/schema/zuvy-questions.schema';
import { topic } from 'src/topic/db/topic.schema';
import { TopicService } from 'src/topic/topic.service';

// The migration runner's own two helpers, so the tables here are made by
// the same files, read the same way, as on a server. Importing the runner
// does not run it.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const runner = require('../../scripts/apply-eval-migrations.js') as {
  substituteSchema(sql: string, schema: string): string;
  splitStatements(sql: string): string[];
};

/**
 * A real Postgres for the services to run against.
 *
 * The unit tests answer queries from a list. That proves what a service
 * decides, and nothing about whether Postgres accepts what it sends: a row
 * lock written in a form Postgres refuses passed every one of them and
 * failed on the server. These tests send every statement to a real engine.
 *
 * By default the engine is PGlite: Postgres itself, compiled to run inside
 * this process, in memory. It connects to nothing and leaves nothing
 * behind. It has one connection, as the app once had, so it cannot show
 * what two requests at once do to each other.
 *
 * For that, set ENGINE_TEST_DATABASE_URL to an EMPTY, THROWAWAY database
 * on any Postgres server (a container, a local install). The same tests
 * then run over a small connection pool, and the tests of overlapping
 * requests run too. The schema the app uses is created in it and dropped
 * at the end. A database that already holds that schema is refused, so
 * this cannot be pointed at a real one by mistake.
 */

const SCHEMA = DB_SCHEMA_NAME;

/** Left in the schema these tests create, so a later run knows it as theirs. */
const MARKER = '__engine_test__';

/**
 * Kept small on purpose. A transaction that needed a second connection
 * while holding its own would go unnoticed with a large pool; with a few
 * requests at once and a pool this size it runs out, and the test fails.
 */
const POOL_MAX = 4;

export type Engine = {
  db: NodePgDatabase;
  /** Whether two requests really run side by side: false on PGlite. */
  manyConnections: boolean;
  /** Every statement sent, for a failure to quote. */
  statements: string[];
  close(): Promise<void>;
};

type Run = (statement: string) => Promise<unknown>;

/** CREATE TABLE for a Zuvy table the eval server only reads. */
function ddlOf(table: PgTable): string {
  const config = getTableConfig(table);
  const columns = config.columns.map(
    (c) => `"${c.name}" ${c.getSQLType()}${c.primary ? ' PRIMARY KEY' : ''}`,
  );
  return `CREATE TABLE "${config.schema}"."${config.name}" (${columns.join(', ')})`;
}

/** Makes the schema: Zuvy's tables as stubs, the eval tables by migration. */
async function createSchema(run: Run) {
  await run(`CREATE SCHEMA "${SCHEMA}"`);
  await run(`CREATE TABLE "${SCHEMA}"."${MARKER}" (id int)`);

  for (const table of Object.values(zuvy)) {
    if (is(table, PgTable)) await run(ddlOf(table));
  }

  const dir = path.join(__dirname, '..', '..', 'migrations');
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort();
  for (const file of files) {
    const raw = fs.readFileSync(path.join(dir, file), 'utf8');
    for (const statement of runner.splitStatements(
      runner.substituteSchema(raw, SCHEMA),
    )) {
      try {
        await run(statement);
      } catch (error) {
        throw new Error(
          `${file}: ${(error as Error).message}\n${statement.slice(0, 400)}`,
        );
      }
    }
  }
}

/** Quotes the statement that failed, which the engine's own error does not. */
function withStatement(error: unknown, statement: string, params: unknown) {
  const err = error as Error;
  err.message = `${err.message}\n  SQL: ${statement}\n  PARAMS: ${JSON.stringify(params)}`;
  return err;
}

async function startPglite(): Promise<Engine> {
  const engine = new PGlite();
  await engine.waitReady;
  const statements: string[] = [];

  // As node-postgres hands them to the ORM: times, dates and numerics as
  // the text Postgres wrote, not as Date objects or numbers.
  const asText = (value: string) => value;
  const parsers = {
    20: asText,
    1082: asText,
    1114: asText,
    1184: asText,
    1700: asText,
  };

  // A node-postgres client, as far as the ORM uses one.
  const client = {
    query: async (
      config: string | { text: string; rowMode?: string; values?: unknown[] },
      params?: unknown[],
    ) => {
      const text = typeof config === 'string' ? config : config.text;
      const values =
        params ?? (typeof config === 'string' ? [] : (config.values ?? []));
      statements.push(text);
      try {
        const result = await engine.query(text, values as never[], {
          rowMode:
            typeof config !== 'string' && config.rowMode === 'array'
              ? 'array'
              : 'object',
          parsers,
        });
        return {
          rows: result.rows,
          rowCount: result.affectedRows ?? result.rows.length,
          fields: result.fields,
        };
      } catch (error) {
        throw withStatement(error, text, values);
      }
    },
  };

  await createSchema((statement) => engine.exec(statement));
  return {
    db: drizzle(client as never),
    manyConnections: false,
    statements,
    close: () => engine.close(),
  };
}

async function startPool(connectionString: string): Promise<Engine> {
  const pool = new Pool({
    connectionString,
    max: POOL_MAX,
    // A request left without a connection fails here, rather than hanging
    // until the test's own time limit with nothing to say why.
    connectionTimeoutMillis: 8000,
  });
  const statements: string[] = [];
  const run: Run = (statement) => pool.query(statement);

  const exists = async (table: string | null) => {
    const { rows } = await pool.query(
      table === null
        ? 'select 1 from information_schema.schemata where schema_name = $1'
        : 'select 1 from information_schema.tables where table_schema = $1 and table_name = $2',
      table === null ? [SCHEMA] : [SCHEMA, table],
    );
    return rows.length > 0;
  };

  if (await exists(null)) {
    if (!(await exists(MARKER))) {
      await pool.end();
      throw new Error(
        `ENGINE_TEST_DATABASE_URL points at a database that already has a ` +
          `schema named "${SCHEMA}", and these tests did not make it. They ` +
          `create and drop that schema, so they only run in an empty, ` +
          `throwaway database. Nothing was changed.`,
      );
    }
    // Left by an earlier run of these tests that did not finish.
    await run(`DROP SCHEMA "${SCHEMA}" CASCADE`);
  }
  await createSchema(run);

  const db = drizzle(pool, {
    logger: { logQuery: (query) => void statements.push(query) },
  });
  return {
    db,
    manyConnections: true,
    statements,
    close: async () => {
      await run(`DROP SCHEMA "${SCHEMA}" CASCADE`);
      await pool.end();
    },
  };
}

export function startEngine(): Promise<Engine> {
  const url = process.env.ENGINE_TEST_DATABASE_URL;
  return url ? startPool(url) : startPglite();
}

// ─── A module, as Zuvy holds one ───────────────────────────────────────

export const ORG = 4;
export const OTHER_ORG = 9;
export const BOOTCAMP = 1040;
export const MODULE = 896;
export const STAFF = { userId: 7, orgId: ORG };

/** The module's chapters. Latest first: 6701, 6690, 6688. */
export const CHAPTER = {
  QUIZ: 6688,
  CODING: 6690,
  ASSESSMENT: 6701,
  ADAPTIVE: 6702,
  ESSAY_ONLY: 6703,
} as const;

export const PRIYA = 501;
export const ARJUN = 502;

/**
 * One org with one bootcamp and one module, two enrolled students, a bank
 * of 72 questions over two topics, and results for one of the students:
 * Priya scored 100 in the quiz and the coding problem and 70 in the
 * module's assessment; Arjun has done nothing.
 */
export async function seedModule(db: NodePgDatabase) {
  await db
    .insert(zuvy.zuvyOrganizationsRO)
    .values([{ id: ORG }, { id: OTHER_ORG }]);
  await db
    .insert(zuvy.zuvyBootcampsRO)
    .values([{ id: BOOTCAMP, organizationId: ORG }]);
  await db.insert(zuvy.zuvyModulesRO).values([
    {
      id: MODULE,
      bootcampId: BOOTCAMP,
      name: 'JavaScript Fundamentals',
    },
  ]);
  await db.insert(zuvy.zuvyChaptersRO).values([
    {
      id: CHAPTER.QUIZ,
      title: 'Closures Quiz',
      topicId: zuvy.CHAPTER_TOPIC.QUIZ,
      moduleId: MODULE,
      quizQuestions: [1, 2],
      order: 1,
    },
    {
      id: CHAPTER.CODING,
      title: 'Promises Coding Challenge',
      topicId: zuvy.CHAPTER_TOPIC.CODING_PROBLEM,
      moduleId: MODULE,
      codingQuestions: 9,
      order: 2,
    },
    {
      id: CHAPTER.ASSESSMENT,
      title: 'Module Assessment',
      topicId: zuvy.CHAPTER_TOPIC.ASSESSMENT,
      moduleId: MODULE,
      order: 4,
    },
    {
      id: CHAPTER.ADAPTIVE,
      title: 'Adaptive Assessment',
      topicId: 9,
      moduleId: MODULE,
      order: 5,
    },
    {
      id: CHAPTER.ESSAY_ONLY,
      title: 'Essay Only',
      topicId: zuvy.CHAPTER_TOPIC.ASSESSMENT,
      moduleId: MODULE,
      order: 6,
    },
  ]);
  await db.insert(zuvy.zuvyOutsourseAssessmentsRO).values([
    {
      id: 77,
      chapterId: CHAPTER.ASSESSMENT,
      totalMcqQuestions: 2,
      totalCodingQuestions: 0,
    },
    {
      id: 78,
      chapterId: CHAPTER.ESSAY_ONLY,
      totalMcqQuestions: 0,
      totalCodingQuestions: 0,
    },
  ]);
  await db
    .insert(zuvy.zuvyOutsourseQuizzesRO)
    .values([{ id: 1, assessmentOutsourseId: 77 }]);
  await db
    .insert(zuvy.zuvyOutsourseOpenEndedRO)
    .values([{ id: 1, assessmentOutsourseId: 78 }]);
  await db.insert(zuvy.zuvyQuizVariantsRO).values([
    { id: 11, quizId: 1, correctOption: 1 },
    { id: 12, quizId: 2, correctOption: 2 },
  ]);

  await db.insert(zuvy.usersRO).values([
    { id: STAFF.userId, name: 'Riya Sharma', email: 'riya@example.org' },
    { id: PRIYA, name: 'Priya Raman', email: 'priya@example.org' },
    { id: ARJUN, name: 'Arjun Mehta', email: 'arjun@example.org' },
  ]);
  await db.insert(zuvy.zuvyEnrollmentsRO).values([
    { id: 1, userId: PRIYA, bootcampId: BOOTCAMP, batchId: 1 },
    { id: 2, userId: ARJUN, bootcampId: BOOTCAMP, batchId: 1 },
  ]);

  await db.insert(zuvy.zuvyQuizTrackingRO).values([
    {
      id: 1,
      userId: PRIYA,
      chapterId: CHAPTER.QUIZ,
      mcqId: 11,
      chosenOption: 1,
    },
    {
      id: 2,
      userId: PRIYA,
      chapterId: CHAPTER.QUIZ,
      mcqId: 12,
      chosenOption: 2,
    },
  ]);
  await db.insert(zuvy.zuvyPracticeCodeRO).values([
    {
      id: 1,
      userId: PRIYA,
      status: 'Accepted',
      action: 'submit',
      chapterId: CHAPTER.CODING,
    },
  ]);
  await db.insert(zuvy.zuvyAssessmentSubmissionRO).values([
    {
      id: 1,
      assessmentOutsourseId: 77,
      userId: PRIYA,
      percentage: 70,
      submitedAt: new Date().toISOString(),
      active: true,
    },
    // Started and never submitted: not a result.
    {
      id: 2,
      assessmentOutsourseId: 77,
      userId: PRIYA,
      percentage: 10,
      submitedAt: null,
      active: true,
    },
  ]);

  await db.insert(topic).values([
    { orgId: ORG, name: 'Wug' },
    { orgId: ORG, name: 'Lorp' },
  ]);
  const questions: (typeof zuvyQuestions.$inferInsert)[] = [];
  for (const topicName of ['Wug', 'Lorp']) {
    for (const difficulty of ['easy', 'medium', 'hard']) {
      for (let i = 0; i < 12; i++) {
        questions.push({
          orgId: ORG,
          topicName,
          topicDescription: 'd',
          question: `${topicName} ${difficulty} ${i}?`,
          // Half stored in capitals, as a model sometimes writes them.
          difficulty: i % 2 ? difficulty : difficulty.toUpperCase(),
          options: { '1': 'a', '2': 'b', '3': 'c', '4': 'd' },
          correctOption: 1,
        });
      }
    }
  }
  await db.insert(zuvyQuestions).values(questions);
}

/** More enrolled students, with ids from `from`. */
export async function enrol(db: NodePgDatabase, from: number, count: number) {
  const ids = Array.from({ length: count }, (_, i) => from + i);
  await db.insert(zuvy.usersRO).values(
    ids.map((id) => ({
      id,
      name: `Student ${id}`,
      email: `s${id}@example.org`,
    })),
  );
  await db.insert(zuvy.zuvyEnrollmentsRO).values(
    ids.map((id) => ({
      id: 1000 + id,
      userId: id,
      bootcampId: BOOTCAMP,
      batchId: 1,
    })),
  );
  return ids;
}

// ─── The services, put together as Nest puts them together ─────────────

export function servicesOn(db: NodePgDatabase) {
  const moduleContent = new ModuleContentService(db);
  const access = new AdaptiveAccessService(db, moduleContent);
  const pool = new PoolService(db);
  const attempts = new AttemptService(db, moduleContent);
  const assessments = new AdaptiveAssessmentService(
    db,
    access,
    moduleContent,
    pool,
    attempts,
  );
  const reports = new ReportsService(db, access, moduleContent, attempts);

  // No websocket, queue, search index or model: what would have gone to
  // each is kept here to look at.
  const queued: Array<Record<string, unknown>> = [];
  const requests = new GenerationRequestsService(
    db,
    access,
    pool,
    { server: undefined } as never,
    { getJobCounts: () => Promise.resolve({}) } as never,
  );
  const questions = new QuestionsService(
    {
      add: async (_name: string, data: Record<string, unknown>) => {
        queued.push(data);
        return { id: `job-${queued.length}` };
      },
    } as never,
    db,
    requests,
  );
  const bank = new QuestionsCrudService(db, {
    delete: async () => undefined,
  } as never);
  const topics = new TopicService(db);

  const earlierStaff = new AiAssessmentCrudService(
    db,
    {} as never,
    {} as never,
    {} as never,
  );
  // The model is a stand-in that answers with whatever a test puts here.
  const model = { reply: '', calls: 0 };
  const earlierStudents = new AiAssessmentService(
    {
      generateCompletion: async () => {
        model.calls += 1;
        if (!model.reply) throw new Error('the model did not answer');
        return { text: model.reply, provider: 'stand-in', latencyMs: 1 };
      },
    } as never,
    new QuestionEvaluationService(db),
    {} as never,
    {} as never,
    new LLMUsageService(db),
    db,
  );

  return {
    access,
    assessments,
    attempts,
    reports,
    requests,
    questions,
    bank,
    topics,
    queued,
    model,
    earlierStaff,
    earlierStudents,
    earlierQuestions: new QuestionsByLlmService(db),
  };
}

export type Services = ReturnType<typeof servicesOn>;

/** The code a refusal carries, or the name of what was thrown. */
export function codeOf(promise: Promise<unknown>): Promise<string | null> {
  return promise.then(
    () => null,
    (error: { code?: string; constructor?: { name?: string } }) =>
      error?.code ?? error?.constructor?.name ?? String(error),
  );
}

/** The ids of the org's topics, by name. */
export async function topicIds(services: Services) {
  const list = await services.topics.findAll(ORG);
  return Object.fromEntries(list.map((t) => [t.name, t.id])) as Record<
    string,
    number
  >;
}

const SETTINGS = {
  passingPercentage: 60,
  timeLimitMinutes: 45,
  proctoring: { copyPaste: true, tabChange: true, maxViolations: 3 },
};

/**
 * A wizard assessment taken all the way to live: created, its table saved,
 * its pool built, its settings set, published now. The first in a module is
 * the Baseline, with one set; later ones have six.
 */
export async function publishAssessment(
  services: Services,
  title: string,
  options: { moduleId?: number; questionsPerSet?: number } = {},
) {
  const { assessments } = services;
  const created = await assessments.create(
    {
      moduleId: options.moduleId ?? MODULE,
      chapterId: CHAPTER.ADAPTIVE,
      title,
      objective: 'wug',
      expectedOutcomes: 'lorp',
      questionsPerSet: options.questionsPerSet ?? 5,
    },
    STAFF,
  );
  const ids = await topicIds(services);
  await assessments.saveBlueprint(
    created.id,
    {
      distribution: [
        { topicId: ids.Wug, easy: 1, medium: 1, hard: 1 },
        { topicId: ids.Lorp, easy: 1, medium: 1, hard: 0 },
      ],
      levelSignal: created.isBaseline
        ? undefined
        : [{ chapterId: CHAPTER.QUIZ, weightage: 100 }],
    },
    STAFF,
  );
  await assessments.buildPool(created.id, STAFF);
  await assessments.updateSettings(created.id, SETTINGS, STAFF);
  return assessments.publish(
    created.id,
    {
      mode: 'now',
      endDatetime: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    },
    STAFF,
  );
}
