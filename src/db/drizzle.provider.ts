import { Logger, Provider } from '@nestjs/common';
import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, PoolConfig } from 'pg';
import { DRIZZLE_DB } from './constant';

/** Connections the pool may hold open when DB_POOL_MAX does not say. */
export const DEFAULT_POOL_MAX = 10;

/**
 * How long a request waits for a free connection before it fails. Without
 * a limit, a request that cannot get one waits for ever and takes its
 * caller with it; with one, it fails and says why.
 */
const CONNECTION_TIMEOUT_MS = 15000;

/**
 * The pool's settings, from the environment.
 *
 * DB_POOL_MAX is the most connections this server holds at once. Every
 * instance of the server, and the main Zuvy backend, draw on the same
 * database's limit, so it is kept modest and can be set per deployment.
 */
export function poolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const max = Number(env.DB_POOL_MAX);
  return {
    host: env.DB_HOST,
    user: env.DB_USER,
    port: 5432,
    password: env.DB_PASS,
    database: env.DB_NAME,
    ssl: { rejectUnauthorized: false },
    max: Number.isInteger(max) && max > 0 ? max : DEFAULT_POOL_MAX,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  };
}

/**
 * The database, over a pool of connections.
 *
 * It used to be one connection shared by every request. Requests overlap,
 * and on one connection a transaction of one is not apart from the other:
 * their statements run in whichever transaction happens to be open, a
 * rollback in one undoes the other's writes, and a row lock or an advisory
 * lock, held by the session they share, makes neither wait. Two proctoring
 * violations reported together were both refused and neither recorded; a
 * save and a submit sent together lost the saved answer.
 *
 * With a pool each transaction takes a connection for itself and returns
 * it when it ends, so the locks the code takes are locks again. A statement
 * outside any transaction borrows whichever connection is free.
 *
 * What this asks of the code: inside a transaction, read and write through
 * the transaction's own handle. The shared handle there is another
 * connection - it cannot see what the transaction has not committed, and it
 * waits on rows the transaction has locked.
 */
export const drizzleProvider: Provider = {
  provide: DRIZZLE_DB,
  useFactory: async () => {
    const logger = new Logger('Database');
    const pool = new Pool(poolConfig());

    // A connection that fails while idle - the database restarted, a
    // network drop - is reported here. Unhandled, it would end the process.
    pool.on('error', (error) => {
      logger.error(`Idle database connection failed: ${error.message}`);
    });

    // Fail at start-up, as the single connection did, rather than on the
    // first request.
    await pool.query('select 1');
    console.log('🟢 Database connected');

    process.on('beforeExit', async () => {
      await pool.end();
      console.log('🔴 Database disconnected');
    });

    return drizzle(pool);
  },
};
