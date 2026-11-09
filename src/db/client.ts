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
