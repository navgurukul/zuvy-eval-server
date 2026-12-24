import { Pool } from 'pg';
import {
  DEFAULT_POOL_MAX,
  drizzleProvider,
  poolConfig,
} from './drizzle.provider';

/**
 * The database is reached over a pool, so each transaction has a connection
 * of its own. Nothing here connects: the pool is replaced before it is used.
 */

jest.mock('pg', () => {
  const made: unknown[] = [];
  class Pool {
    static made = made;
    handlers: Record<string, unknown> = {};
    query = jest.fn(() => Promise.resolve({ rows: [] }));
    end = jest.fn(() => Promise.resolve());
    constructor(public config: unknown) {
      made.push(this);
    }
    on(event: string, handler: unknown) {
      this.handlers[event] = handler;
      return this;
    }
  }
  return { Pool };
});

const ENV = {
  DB_HOST: 'db.example.org',
  DB_USER: 'eval',
  DB_PASS: 'not-a-real-password',
  DB_NAME: 'dev',
};

describe('the pool settings', () => {
  it('come from the environment, with ten connections unless told otherwise', () => {
    expect(poolConfig(ENV)).toMatchObject({
      host: 'db.example.org',
      user: 'eval',
      database: 'dev',
      max: DEFAULT_POOL_MAX,
    });
    expect(DEFAULT_POOL_MAX).toBe(10);
  });

  it('take the limit from DB_POOL_MAX', () => {
    expect(poolConfig({ ...ENV, DB_POOL_MAX: '4' }).max).toBe(4);
  });

  it('fall back to the default for a limit that is not a positive whole number', () => {
    for (const value of ['0', '-3', '2.5', 'many', '']) {
      expect(poolConfig({ ...ENV, DB_POOL_MAX: value }).max).toBe(
        DEFAULT_POOL_MAX,
      );
    }
  });

  it('give a request that cannot get a connection a limit to its wait', () => {
    expect(poolConfig(ENV).connectionTimeoutMillis).toBeGreaterThan(0);
  });
});

describe('the database handle', () => {
  const made = (Pool as unknown as { made: any[] }).made;

  it('is built on a pool, checked once at start-up', async () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const factory = (drizzleProvider as { useFactory: () => Promise<any> })
      .useFactory;

    const db = await factory();

    expect(made).toHaveLength(1);
    // Fails at start-up, not on the first request, when it cannot connect.
    expect(made[0].query).toHaveBeenCalledWith('select 1');
    // A dropped idle connection is reported, not left to end the process.
    expect(typeof made[0].handlers.error).toBe('function');
    expect(() => made[0].handlers.error(new Error('gone'))).not.toThrow();
    expect(typeof db.transaction).toBe('function');
    log.mockRestore();
  });
});
