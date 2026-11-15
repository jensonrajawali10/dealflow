import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MODELS } from '../../config/models';
import { openAiCompatibleModel } from '../agents/model';
import { createJobs, FEEDS, runBackfill, type BackfillSummary, type Feed } from '../agents/runner';
import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';

const FIRST_YEAR = 2012; // the scorecard starts here

export type BackfillArgs = { mode: 'run' } | { mode: 'create'; feeds: Feed[]; years: number[] };

/**
 * The job's arguments. `--run` (or nothing) runs the day's backfill. `--create --years 2012-2026` adds the jobs of
 * those years (a range, one year or a comma-separated list, from 2012 to the current New York year), for
 * `--feeds tv,strategist,ceo,congress_scanned` or, left out, all four.
 */
export function parseArgs(argv: string[], now: Date): BackfillArgs {
  const given: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i];
    if (name === '--run' || name === '--create') given[name] = true;
    else if (name === '--feeds' || name === '--years') {
      if (argv[i + 1] === undefined) throw new Error(`${name} needs a value`);
      given[name] = argv[++i];
    } else throw new Error(`Unknown argument "${name}"`);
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

const ENDED: Record<Extract<BackfillSummary, { status: 'ran' }>['stoppedBy'], string> = {
  no_jobs_left: 'no job is left to work on',
  allowance: "today's request allowance is spent",
  time: 'the time limit was reached',
  rate_limited: 'the model provider says its limit is reached',
  model_error: 'the model failed',
  archive_down: 'Save Page Now failed',
};
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The summary of a run as the lines the job prints. */
export function describeRun(summary: BackfillSummary, today: string): string {
  if (summary.status !== 'ran') {
    return summary.status === 'blocked_total_cap'
      ? `Backfill not started: today's request allowance (${today}, New York) is spent.`
      : 'Backfill not started: another backfill run holds the lock.';
  }
  const head =
    `Backfill for ${today} (New York): ${count(summary.jobs.length, 'job')}, ${count(summary.requests, 'model request')}, ` +
    `${count(summary.drafts, 'draft')} stored. Ended because ${ENDED[summary.stoppedBy]}.`;
  const lines = summary.jobs.map(
    (j) =>
      `- job ${j.id} (${j.feed} ${j.year}): ${j.status}, ${count(j.requests, 'request')}, ${count(j.drafts, 'draft')}` +
      (j.stopped ? `, paused by ${j.stopped}` : ''),
  );
  return [head, ...lines].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2), new Date());
  const db = getDb();
  if (args.mode === 'create') {
    const ids = await createJobs(db, args.feeds, args.years);
    console.log(`${count(ids.length, 'backfill job')} for ${args.feeds.join(', ')} in ${args.years.join(', ')} (existing ones were left as they are).`);
    return;
  }
  const today = nyDate(new Date());
  const summary = await runBackfill(db, today, { model: openAiCompatibleModel(MODELS.default), log: (message) => console.log(message) });
  console.log(describeRun(summary, today));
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
