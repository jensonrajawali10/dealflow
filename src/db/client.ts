import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { drizzle as drizzlePostgres } from 'drizzle-orm/postgres-js';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import * as schema from './schema';

export type PgliteDb = ReturnType<typeof drizzlePglite<typeof schema>>;
export type PostgresDb = ReturnType<typeof drizzlePostgres<typeof schema>>;
export type Db = PgliteDb | PostgresDb;

const MIGRATIONS_FOLDER = './drizzle';

function isPglite(db: Db): db is PgliteDb {
  return (db.$client as unknown) instanceof PGlite;
}

/** `pglite:memory`, `pglite:<dir>` or a postgres URL. */
export function getDb(url: string | undefined = process.env.DATABASE_URL): Db {
  if (!url) throw new Error('DATABASE_URL is not set');
  if (url.startsWith('pglite:')) {
    const target = url.slice('pglite:'.length);
    const client = target === 'memory' || target === '' ? new PGlite() : new PGlite(target);
    return drizzlePglite({ client, schema });
  }
  return drizzlePostgres({ client: postgres(url), schema });
}

export async function migrate(db: Db): Promise<void> {
  if (isPglite(db)) {
    await migratePglite(db, { migrationsFolder: MIGRATIONS_FOLDER });
  } else {
    await migratePostgres(db, { migrationsFolder: MIGRATIONS_FOLDER });
  }
}

/**
 * Runs `work` while holding the session advisory lock `key`, and gives the lock back afterwards. When the lock is
 * already held (by another session, or by an earlier call on this one) `work` is not run and `{ ran: false }` comes
 * back. On Postgres the lock lives on one connection reserved for the whole of `work`, so it needs a direct or
 * session-mode connection: a transaction-mode pooler does not keep session locks.
 */
export async function withAdvisoryLock<T>(db: Db, key: number, work: () => Promise<T>): Promise<{ ran: true; result: T } | { ran: false }> {
  if (!Number.isSafeInteger(key) || key < 0 || key > 0x7fffffff) throw new Error(`An advisory lock key must be a 31-bit integer, got ${key}`);
  let query: (text: string) => Promise<unknown[]>;
  let release = () => {};
  if (isPglite(db)) {
    const client = db.$client;
    query = async (text) => (await client.query(text)).rows;
  } else {
    const reserved = await db.$client.reserve();
    query = (text) => reserved.unsafe(text);
    release = () => reserved.release();
  }
  try {
    // pg_try_advisory_lock succeeds again for the session that holds the lock, so a holder of any kind is looked for first.
    const [row] = (await query(
      `select case when exists (
         select 1 from pg_locks
         where locktype = 'advisory' and classid = 0 and objid = ${key} and objsubid = 1
           and database = (select oid from pg_database where datname = current_database())
       ) then false else pg_try_advisory_lock(${key}) end as locked`,
    )) as { locked: boolean }[];
    if (!row.locked) return { ran: false };
    try {
      return { ran: true, result: await work() };
    } finally {
      await query(`select pg_advisory_unlock(${key})`);
    }
  } finally {
    release();
  }
}
