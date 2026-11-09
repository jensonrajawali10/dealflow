import { getDb, type Db } from '../db/client';

const shared = globalThis as typeof globalThis & { siteDb?: Db };

/**
 * The one database client the site's pages and actions share. Opening a client per request would leak Postgres
 * connections, and a PGlite folder must have only one owner; kept on globalThis so dev reloads reuse it.
 */
export function siteDb(): Db {
  shared.siteDb ??= getDb();
  return shared.siteDb;
}
