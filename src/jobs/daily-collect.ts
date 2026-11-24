import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MODELS } from '../../config/models';
import { dailyCollect } from '../agents/daily';
import { openAiCompatibleModel } from '../agents/model';
import { peopleListApproved } from '../core/people';
import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';
import { describeRun } from './describe-run';

/** Runs the daily collectors for today (New York) and prints how it went. The logic is in src/agents/daily.ts. */
async function main() {
  const db = getDb();
  const today = nyDate(new Date());
  const summary = await dailyCollect(db, today, { model: openAiCompatibleModel(MODELS.default), peopleApproved: peopleListApproved(), log: (message) => console.log(message) });
  console.log(describeRun(summary, today, 'Daily collection'));
}

/**
 * Whether node was started with this file (npm run job:daily-collect), not a test that imports it. Node gives an
 * entry script its real path as import.meta.url, so argv[1] is resolved through any symlinks before comparing: a
 * wrong "no" would end the daily run with exit code 0 and nothing collected.
 */
function isScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false; // argv[1] is no file on disk, so it is not this one
  }
}

// A pause (the allowance, the time limit, a held lock) is a normal end: exit 0. Only an unexpected error exits 1.
if (isScript()) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
