import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { checkLock } from '../src/db/check-lock';
import { getDb, type Db } from '../src/db/client';
import { exitCodeOf, formatReport } from '../src/launch/check';

/**
 * npm run check-lock: proves on the database in DATABASE_URL that the "one collector at a time" lock works.
 * It takes a lock of its own (not one the app uses) and writes nothing to any table. On Postgres it opens two
 * separate connections; on the in-memory test database there is only one, and it says so.
 */
async function close(db: Db): Promise<void> {
  const client = db.$client as unknown;
  if (client instanceof PGlite) await client.close();
  else await (client as { end: () => Promise<void> }).end();
}

async function main(): Promise<number> {
  const a = getDb();
  const b = (process.env.DATABASE_URL ?? '').startsWith('pglite:') ? a : getDb();
  try {
    const lines = await checkLock(a, b);
    console.log(formatReport(lines));
    return exitCodeOf(lines);
  } finally {
    await close(a);
    if (b !== a) await close(b);
  }
}

/** Whether node was started with this file (npm run check-lock), not something that imports it. */
function isScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false;
  }
}

if (isScript()) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
