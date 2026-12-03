/**
 * A stand-in for the database in service tests.
 *
 * Reads are answered in the order the service makes them, from the list a
 * test supplies. Writes are recorded, so a test can say what was stored and
 * - as often matters more - that nothing was. No test using this connects to
 * a database.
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
      'leftJoin',
      'where',
      'limit',
      'orderBy',
      'groupBy',
    ]) {
      chain[step] = () => chain;
    }
    chain.for = () => {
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
          returning: () => Promise.resolve([{ ...state.row, ...values }]),
          ...settled(undefined),
        };
        return done;
      },
    }),
    delete: (table: unknown) => ({
      where: () => {
        log.deletes.push(table);
        return Promise.resolve();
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

/** The values of the writes to one table, in order. */
export function written(list: Recorded[], table: unknown): any[] {
  return list.filter((entry) => entry.table === table).map((e) => e.values);
}
