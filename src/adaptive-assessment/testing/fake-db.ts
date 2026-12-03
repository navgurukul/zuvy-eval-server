import { SQL, is } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

/**
 * A stand-in for the database in service tests.
 *
 * Reads are answered in the order the service makes them, from the list a
 * test supplies. A subquery written with select() is a read like any other
 * and takes an answer, though nothing ever looks at it. Writes are recorded,
 * so a test can say what was stored and - as often matters more - that
 * nothing was. No test using this connects to a database.
 */

type Recorded = { table: unknown; values: any };

export function fakeDb(answers: unknown[][] = []) {
  const log = {
    inserts: [] as Recorded[],
    updates: [] as Recorded[],
    deletes: [] as unknown[],
    /** Raw statements run: the advisory locks. */
    executed: 0,
    /** Selects that took a row lock (FOR UPDATE). */
    rowLocks: 0,
    /** The condition of each read, in order: see valuesIn. */
    conditions: [] as unknown[],
    /** The condition of each delete, in order. */
    deleteConditions: [] as unknown[],
  };
  /** The row an UPDATE ... RETURNING should be laid over, per test. */
  const state: { row: Record<string, unknown> } = { row: {} };
  let nextId = 900;

  const settled = <T>(value: T) => ({
    then: (resolve: (v: T) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(value).then(resolve, reject),
  });

  const read = () => {
    const result = answers.shift() ?? [];
    const chain: Record<string, unknown> = {};
    for (const step of [
      'from',
      'innerJoin',
      'limit',
      'offset',
      'orderBy',
      'groupBy',
    ]) {
      chain[step] = () => chain;
    }
    let outerJoined = false;
    chain.leftJoin = () => {
      outerJoined = true;
      return chain;
    };
    chain.where = (condition: unknown) => {
      log.conditions.push(condition);
      return chain;
    };
    // Postgres is particular about a row lock on a joined read, and this
    // refuses what it refuses. Every table here is written with its schema,
    // so "FOR UPDATE OF <table>" names one in a form Postgres does not
    // take; and a plain "FOR UPDATE" cannot reach across an outer join. A
    // lock written either way passed every test and failed on the server.
    chain.for = (_strength: string, config?: { of?: unknown }) => {
      if (config?.of !== undefined) {
        throw new Error('FOR UPDATE must specify unqualified relation names');
      }
      if (outerJoined) {
        throw new Error(
          'FOR UPDATE cannot be applied to the nullable side of an outer join',
        );
      }
      log.rowLocks += 1;
      return chain;
    };
    Object.assign(chain, settled(result));
    return chain;
  };

  const db: Record<string, unknown> = {
    select: read,
    selectDistinct: read,
    insert: (table: unknown) => ({
      values: (values: any) => {
        log.inserts.push({ table, values });
        const rows = (Array.isArray(values) ? values : [values]).map((v) => ({
          id: nextId++,
          ...v,
        }));
        const done: Record<string, unknown> = {
          returning: () => Promise.resolve(rows),
          onConflictDoNothing: () => done,
          onConflictDoUpdate: () => done,
          ...settled(undefined),
        };
        return done;
      },
    }),
    update: (table: unknown) => ({
      set: (values: any) => {
        log.updates.push({ table, values });
        const done: Record<string, unknown> = {
          where: () => done,
          returning: () =>
            Promise.resolve([{ ...state.row, ...stored(values) }]),
          ...settled(undefined),
        };
        return done;
      },
    }),
    delete: (table: unknown) => ({
      where: (condition: unknown) => {
        log.deletes.push(table);
        log.deleteConditions.push(condition);
        return {
          // DELETE ... RETURNING answers from the list, as a read does.
          returning: () => Promise.resolve(answers.shift() ?? []),
          ...settled(undefined),
        };
      },
    }),
    execute: () => {
      log.executed += 1;
      return Promise.resolve();
    },
  };
  db.transaction = (fn: (tx: typeof db) => unknown) => fn(db);

  return { db, log, state, answers };
}

/**
 * The values a write sets outright. A value the database would work out
 * (finished_jobs + 1) is left out, so the row a test supplies stands for it.
 */
function stored(values: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => !is(value, SQL)),
  );
}

/**
 * The values a condition compares against, in the order it names them: the
 * org and user a read is limited to, for one. What a test can say about a
 * WHERE without a database to run it.
 */
export function valuesIn(condition: unknown): unknown[] {
  return new PgDialect().sqlToQuery(condition as SQL).params;
}

/** The condition as SQL text, with its values as $1, $2 and so on. */
export function textOf(condition: unknown): string {
  return new PgDialect().sqlToQuery(condition as SQL).sql;
}

/** The values of the writes to one table, in order. */
export function written(list: Recorded[], table: unknown): any[] {
  return list.filter((entry) => entry.table === table).map((e) => e.values);
}
