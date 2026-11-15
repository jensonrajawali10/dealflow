import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { importCongress, type Chamber, type ImportSummary } from '../congress/import';
import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';

const DEFAULT_DAYS = 14;
const DAY_MS = 86_400_000;
const CHAMBERS: readonly string[] = ['house', 'senate'] satisfies Chamber[];

export type ImportArgs = { from: string; to: string; chambers: Chamber[] };

/**
 * The job's arguments: `--from YYYY-MM-DD --to YYYY-MM-DD --chambers house`. Left out, the window is the last 14
 * days up to today's date in New York (filings are dated there), and the chamber is the House.
 */
export function parseArgs(argv: string[], now: Date): ImportArgs {
  const given: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i];
    if (!['--from', '--to', '--chambers'].includes(name)) throw new Error(`Unknown argument "${name}"`);
    if (argv[i + 1] === undefined) throw new Error(`${name} needs a value`);
    given[name] = argv[i + 1];
  }
  for (const name of ['--from', '--to']) {
    if (given[name] !== undefined && !isDay(given[name])) {
      throw new Error(`${name} must be a date as YYYY-MM-DD, got "${given[name]}"`);
    }
  }
  const chambers = (given['--chambers'] ?? 'house').split(',').map((c) => c.trim());
  if (chambers.some((c) => !CHAMBERS.includes(c))) {
    throw new Error(`--chambers takes house and senate, got "${given['--chambers']}"`);
  }
  const today = nyDate(now);
  const daysAgo = new Date(Date.parse(`${today}T00:00:00Z`) - DEFAULT_DAYS * DAY_MS).toISOString().slice(0, 10);
  return { from: given['--from'] ?? daysAgo, to: given['--to'] ?? today, chambers: chambers as Chamber[] };
}

function isDay(text: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(text);
}

const byReason = (tally: Record<string, number>) =>
  Object.entries(tally)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([reason, n]) => `${reason} ${n}`)
    .join(', ') || 'none';

const RETRY_WARNING =
  'these filings will be retried on the next run and will fall out of the 14-day window if they keep failing.';

/** The line GitHub Actions turns into a workflow annotation; null outside Actions or when every filing was archived. */
export function githubAnnotation(s: ImportSummary, env: Record<string, string | undefined>): string | null {
  if (!env.GITHUB_ACTIONS || s.archiveFailedFilings.length === 0) return null;
  const docIds = s.archiveFailedFilings.map((f) => f.docId).join(', ');
  return `::warning::Congress import: ${s.archiveFailedFilings.length} filings could not be archived and were not imported (${docIds}); ${RETRY_WARNING}`;
}

export function report(args: ImportArgs, s: ImportSummary): string {
  const skipped = Object.values(s.skipped).reduce((sum, n) => sum + n, 0);
  const unarchived =
    s.archiveFailedFilings.length === 0
      ? []
      : [
          `Filings NOT imported because Save Page Now failed (${s.archiveFailedFilings.length}):`,
          ...s.archiveFailedFilings.map((f) => `  ${f.docId}  ${f.url}`),
          `Warning: ${RETRY_WARNING}`,
        ];
  return [
    `Congress import, ${args.chambers.join(' and ')} filings from ${args.from} to ${args.to}`,
    `Filings: ${s.filings} in the window, ${s.alreadyImported} already imported, ${s.retried} read again for their retryable drafts`,
    `Filings left for a later run because Save Page Now failed: ${s.archiveFailed}`,
    `Calls stored: ${s.calls}; corrected by amended rows: ${s.amended}; withdrawn by deleted rows: ${s.withdrawn}`,
    `Rows skipped: ${skipped} (${byReason(s.skipped)})`,
    `Drafts for review: ${s.drafts} (${byReason(s.draftReasons)})`,
    `Drafts of earlier runs settled on this one: ${s.draftsResolved}`,
    `Filings stored with an estimated filing date: ${s.filingDateEstimated}`,
    ...unarchived,
  ].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2), new Date());
  const summary = await importCongress(getDb(), args);
  console.log(report(args, summary));
  // Exit code stays 0: a transient archive failure should not fail the workflow, but it must be visible there.
  const annotation = githubAnnotation(summary, process.env);
  if (annotation) console.log(annotation);
}

/**
 * Whether node was started with this file (npm run job:import-congress), not a test that imports parseArgs. Node
 * gives an entry script its real path as import.meta.url, so argv[1] is resolved through any symlinks before
 * comparing: a wrong "no" would end the scheduled run with exit code 0 and nothing imported.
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

if (isScript()) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
