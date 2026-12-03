import * as fs from 'fs';
import * as path from 'path';
import { is, sql } from 'drizzle-orm';
import { PgTable, getTableConfig } from 'drizzle-orm/pg-core';
import { DB_SCHEMA_NAME } from 'src/db/schemaName';
import * as zuvy from 'src/db/schema/zuvy-readonly.schema';
import { Engine, startEngine } from './engine';

/**
 * The tables as the code describes them, against the tables as the
 * migrations make them.
 *
 * The code reads and writes through descriptions of its tables. Nothing
 * ties a description to the table it stands for: one of them had lost a
 * column the table requires, so every insert through it left that column
 * out and the database refused the row. No test noticed, because no test
 * ran against a real table.
 *
 * This builds the tables from the migrations and compares every one the
 * eval server owns, column by column.
 */

/** Every table object exported from a schema file under src. */
function describedTables(): PgTable[] {
  const found = new Map<string, PgTable>();
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
        continue;
      }
      if (!/\.ts$/.test(entry.name) || /\.spec\.ts$/.test(entry.name)) continue;
      if (!/pgSchema|\.table\(/.test(fs.readFileSync(full, 'utf8'))) continue;
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const exported = require(full) as Record<string, unknown>;
      for (const value of Object.values(exported)) {
        if (!is(value, PgTable)) continue;
        const config = getTableConfig(value);
        if (config.schema !== DB_SCHEMA_NAME) continue;
        // Described in more than one file: the fullest description stands.
        const seen = found.get(config.name);
        if (
          !seen ||
          getTableConfig(seen).columns.length < config.columns.length
        ) {
          found.set(config.name, value);
        }
      }
    }
  };
  visit(path.join(__dirname, '..', '..', 'src'));
  return [...found.values()];
}

/** Zuvy's own tables: read here, made elsewhere, so not for these checks. */
const zuvysOwn = new Set(
  (Object.values(zuvy) as unknown[])
    .filter((value): value is PgTable => is(value, PgTable))
    .map((table) => getTableConfig(table).name),
);

/** Made by the test setup to mark its schema, not by a migration. */
const NOT_A_TABLE_OF_THE_APP = new Set(['__engine_test__']);

describe('the tables the code describes', () => {
  let engine: Engine;
  let inDatabase: Map<
    string,
    Map<string, { nullable: boolean; hasDefault: boolean }>
  >;
  const described = describedTables();
  /** The described tables the eval migrations make: the ones compared. */
  let owned: PgTable[];

  beforeAll(async () => {
    engine = await startEngine();
    const { rows } = await engine.db.execute(sql`
      select table_name, column_name, is_nullable, column_default
      from information_schema.columns
      where table_schema = ${DB_SCHEMA_NAME}
    `);
    inDatabase = new Map();
    for (const row of rows as Array<Record<string, string | null>>) {
      const table = row.table_name as string;
      if (zuvysOwn.has(table) || NOT_A_TABLE_OF_THE_APP.has(table)) continue;
      if (!inDatabase.has(table)) inDatabase.set(table, new Map());
      inDatabase.get(table)!.set(row.column_name as string, {
        nullable: row.is_nullable === 'YES',
        hasDefault: row.column_default !== null,
      });
    }
    // A table described in the code and not made by these migrations is
    // one of Zuvy's own, read here and made elsewhere.
    owned = described.filter((table) =>
      inDatabase.has(getTableConfig(table).name),
    );
  });

  afterAll(async () => {
    await engine?.close();
  });

  it('are found: this check is looking at something', () => {
    expect(owned.length).toBeGreaterThan(15);
  });

  it('include every table the migrations make', () => {
    const names = new Set(described.map((table) => getTableConfig(table).name));
    const undescribed = [...inDatabase.keys()].filter(
      (name) => !names.has(name),
    );

    expect(undescribed).toEqual([]);
  });

  it('name no column the database does not have', () => {
    const unknown = owned.flatMap((table) => {
      const config = getTableConfig(table);
      const real = inDatabase.get(config.name);
      if (!real) return [];
      return config.columns
        .filter((column) => !real.has(column.name))
        .map((column) => `${config.name}.${column.name}`);
    });

    expect(unknown).toEqual([]);
  });

  it('leave out no column the database insists on', () => {
    // A column that may not be empty and has no default must be given on
    // every insert, so a description without it cannot insert at all.
    const leftOut = owned.flatMap((table) => {
      const config = getTableConfig(table);
      const described = new Set(config.columns.map((column) => column.name));
      return [...(inDatabase.get(config.name) ?? [])]
        .filter(
          ([name, column]) =>
            !described.has(name) && !column.nullable && !column.hasDefault,
        )
        .map(([name]) => `${config.name}.${name}`);
    });

    expect(leftOut).toEqual([]);
  });

  it('agree with the database on which columns may be empty', () => {
    // Stricter in the code than in the database is harmless. Looser is
    // not: the code believes it may leave a value out that the database
    // will refuse.
    const looser = owned.flatMap((table) => {
      const config = getTableConfig(table);
      const real = inDatabase.get(config.name);
      if (!real) return [];
      return config.columns
        .filter((column) => {
          const actual = real.get(column.name);
          return (
            actual &&
            !actual.nullable &&
            !actual.hasDefault &&
            !column.notNull &&
            !column.hasDefault
          );
        })
        .map((column) => `${config.name}.${column.name}`);
    });

    expect(looser).toEqual([]);
  });
});
