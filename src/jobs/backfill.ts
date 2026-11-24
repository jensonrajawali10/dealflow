import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MODELS } from '../../config/models';
import { openAiCompatibleModel } from '../agents/model';
import { peopleListApproved } from '../core/people';
import { createJobs, FEEDS, retrySkipped, runBackfill, type Feed } from '../agents/runner';
import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';
import { count, describeRun } from './describe-run';

const FIRST_YEAR = 2012; // the scorecard starts here

export type BackfillArgs = { mode: 'run' } | { mode: 'create'; feeds: Feed[]; years: number[] } | { mode: 'retry-skipped'; jobId: number };

/**
 * The job's arguments. `--run` (or nothing) runs the day's backfill. `--create --years 2012-2026` adds the jobs of
 * those years (a range, one year or a comma-separated list, from 2012 to the current New York year), for
 * `--feeds tv,strategist,ceo,congress_scanned` or, left out, all four. `--retry-skipped 12` sends job 12 back to its
 * skipped units (see retrySkipped).
 */
export function parseArgs(argv: string[], now: Date): BackfillArgs {
  const given: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--run' || name === '--create') given[name] = true;
    else if (name === '--retry-skipped') {
      if (!/^[1-9]\d{0,8}$/.test(argv[i + 1] ?? '')) throw new Error('--retry-skipped needs a job id, for example --retry-skipped 12');
      given[name] = argv[++i];
    }
    else if (name === '--feeds' || name === '--years') {
      if (argv[i + 1] === undefined) throw new Error(`${name} needs a value`);
      given[name] = argv[++i];
    } else throw new Error(`Unknown argument "${name}"`);
  }
  if (given['--retry-skipped'] !== undefined) {
    if (Object.keys(given).length > 1) throw new Error('--retry-skipped can not be used with other arguments');
    return { mode: 'retry-skipped', jobId: Number(given['--retry-skipped']) };
  }
  if (given['--create'] === undefined) {
    if (given['--feeds'] !== undefined || given['--years'] !== undefined) throw new Error('--feeds and --years go with --create');
    return { mode: 'run' };
  }
  if (given['--run'] !== undefined) throw new Error('--run and --create can not be used together');
  if (given['--years'] === undefined) throw new Error('--create needs --years, for example --years 2012-2026');

  const feeds = given['--feeds'] === undefined ? [...FEEDS] : String(given['--feeds']).split(',').map((f) => f.trim());
  const unknown = feeds.filter((f) => !(FEEDS as readonly string[]).includes(f));
  if (unknown.length > 0) throw new Error(`--feeds takes ${FEEDS.join(', ')}; got "${unknown.join('", "')}"`);
  return { mode: 'create', feeds: feeds as Feed[], years: parseYears(String(given['--years']), Number(nyDate(now).slice(0, 4))) };
}

function parseYears(text: string, thisYear: number): number[] {
  const range = /^(\d{4})-(\d{4})$/.exec(text);
  const list = range ? [Number(range[1]), Number(range[2])] : text.split(',').map((y) => (/^\d{4}$/.test(y.trim()) ? Number(y.trim()) : NaN));
  if (list.some(Number.isNaN) || (range && list[0] > list[1])) {
    throw new Error(`--years takes a range (2012-2026), a year or a comma-separated list of years; got "${text}"`);
  }
  const years = range ? Array.from({ length: list[1] - list[0] + 1 }, (_, i) => list[0] + i) : [...new Set(list)];
  const outside = years.filter((y) => y < FIRST_YEAR || y > thisYear);
  if (outside.length > 0) throw new Error(`--years must be from ${FIRST_YEAR} to ${thisYear}; got ${outside.join(', ')}`);
  return years;
}

async function main() {
  const args = parseArgs(process.argv.slice(2), new Date());
  const db = getDb();
  if (args.mode === 'retry-skipped') {
    const n = await retrySkipped(db, args.jobId);
    console.log(`Job ${args.jobId}: ${count(n, 'skipped unit')} will be searched again at the next run.`);
    return;
  }
  if (args.mode === 'create') {
    const ids = await createJobs(db, args.feeds, args.years);
    console.log(`${count(ids.length, 'backfill job')} for ${args.feeds.join(', ')} in ${args.years.join(', ')} (existing ones were left as they are).`);
    return;
  }
  const today = nyDate(new Date());
  const summary = await runBackfill(db, today, { model: openAiCompatibleModel(MODELS.default), peopleApproved: peopleListApproved(), log: (message) => console.log(message) });
  console.log(describeRun(summary, today, 'Backfill'));
}

/**
 * Whether node was started with this file (npm run job:backfill), not a test that imports it. Node gives an entry
 * script its real path as import.meta.url, so argv[1] is resolved through any symlinks before comparing: a wrong
 * "no" would end the daily run with exit code 0 and nothing collected.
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
