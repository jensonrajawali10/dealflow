import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { syncSecurities, type SecuritiesSummary } from '../core/securities';
import { getDb, type Db } from '../db/client';
import { syncAssetsConfig } from '../prices/load';
import type { HttpDeps } from '../prices/providers/types';

/**
 * Config assets first (SPY, QQQ, ...), so the list finds them by ticker instead of adding a second asset that
 * the later config sync would duplicate; then the Nasdaq list.
 */
export async function runSyncSecurities(db: Db, deps: HttpDeps & { minSecurities?: number } = {}): Promise<SecuritiesSummary> {
  await syncAssetsConfig(db);
  return syncSecurities(db, deps);
}

async function main() {
  const { inserted, renamed, unchanged, dropped } = await runSyncSecurities(getDb());
  console.log(`Securities: ${inserted} inserted, ${renamed} renamed, ${unchanged} unchanged`);
  console.log(`Dropped: ${JSON.stringify(dropped)}`);
}

/** Whether node was started with this file, not a test that imports runSyncSecurities. */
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
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
