import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { MODELS } from '../../config/models';
import { listOpenClaims, listOpenFlags, getOverview } from '../admin/queries';
import { adminConfig } from '../admin/session';
import { loadPeopleConfig, peopleListApproved } from '../core/people';
import { GROUPS, JOB_STATUSES } from '../core/types';
import type { Db } from '../db/client';
import { call, outcome, person, prices, source } from '../db/schema';
import { count } from '../jobs/describe-run';
import { coverageGaps, getCoverage, yearRanges } from '../site/queries';

export type CheckLine = { name: string; level: 'PASS' | 'FAIL' | 'NOTE'; detail: string };

export type LaunchCheckOptions = {
  /** Run the whole test suite as a child process (check "Tests"). */
  withTests?: boolean;
  /** The environment the settings are read from; process.env when left out. */
  env?: Record<string, string | undefined>;
  peoplePath?: string;
  fixturePath?: string;
  /** Runs the test suite and returns its exit code; the default runs `npx vitest run`. */
  runTests?: () => Promise<number>;
};

const FIRST_YEAR = 2012; // the scorecard starts here
const PRICE_MAX_AGE_DAYS = 5;
const IDS_SHOWN = 5;
const MIN_ADMIN_PASSWORD_LENGTH = 16;

const line = (name: string, level: CheckLine['level'], detail: string): CheckLine => ({ name, level, detail });

/** Names or ids as a list that stops after five: "a, b, c, d, e and 2 more". */
function listed(items: (string | number)[]): string {
  const shown = items.slice(0, IDS_SHOWN).join(', ');
  return items.length > IDS_SHOWN ? `${shown} and ${items.length - IDS_SHOWN} more` : shown;
}

/** Whole calendar days from `from` to `to` (both YYYY-MM-DD). */
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** Every published call has a source with a link and an archived copy. */
async function checkSources(db: Db): Promise<CheckLine[]> {
  const [total] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(call);
  const bad = await db
    .select({ id: call.id })
    .from(call)
    .leftJoin(source, eq(source.id, call.sourceId))
    .where(or(isNull(source.id), eq(source.url, ''), isNull(source.archivedUrl), eq(source.archivedUrl, '')))
    .orderBy(asc(call.id));
  if (bad.length === 0) return [line('Sources', 'PASS', `every published call has a source link and an archived copy (${total.n} checked)`)];
  const ids = bad.map((b) => b.id);
  return [line('Sources', 'FAIL', `${bad.length} of ${total.n} published calls lack a source link or an archived copy (call ids ${listed(ids)})`)];
}

/** The years with calls, per group of people, from 2012 to the current New York year. */
async function checkCoverage(db: Db, today: string): Promise<CheckLine[]> {
  const thisYear = Number(today.slice(0, 4));
  const coverage = await getCoverage(db);
  return GROUPS.map((group) => {
    const name = `Coverage: ${group}`;
    const years = coverage[group].filter((y) => y >= FIRST_YEAR && y <= thisYear);
    if (years.length === 0) return line(name, 'FAIL', 'no calls yet');
    const missing = coverageGaps(years, FIRST_YEAR, thisYear);
    if (missing.length === 0) return line(name, 'PASS', `calls in every year, ${FIRST_YEAR}-${thisYear}`);
    return line(name, 'NOTE', `calls in ${yearRanges(years)}; none in ${yearRanges(missing)}`);
  });
}

/**
 * Every call has an outcome. The nightly job (src/jobs/score-all.ts) stores an outcome row for every call it reads,
 * open and not scorable ones included, so a call without one has not been scored since it was stored.
 */
async function checkScoring(db: Db): Promise<CheckLine[]> {
  // A call a reviewer took down is not scored, so it has no outcome and is not counted.
  const [total] = await db.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(call).where(isNull(call.takenDownAt));
  const [missing] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(call)
    .leftJoin(outcome, eq(outcome.callId, call.id))
    .where(and(isNull(outcome.id), isNull(call.takenDownAt)));
  if (missing.n === 0) return [line('Scoring', 'PASS', `every call has an outcome (${total.n} checked)`)];
  return [line('Scoring', 'FAIL', `${missing.n} of ${total.n} calls have no outcome: run the scoring job (npm run job:score-all)`)];
}

/** The newest price day is within 5 calendar days of today. */
async function checkPrices(db: Db, today: string): Promise<CheckLine[]> {
  const [row] = await db.select({ newest: sql<string | null>`max(${prices.date})` }).from(prices);
  const fix = 'run the price job (npm run job:load-prices)';
  if (!row.newest) return [line('Prices', 'FAIL', `no prices are loaded: ${fix}`)];
  const age = daysBetween(row.newest, today);
  const base = `newest price day is ${row.newest}, ${count(age, 'day')} before ${today}`;
  return [age <= PRICE_MAX_AGE_DAYS ? line('Prices', 'PASS', base) : line('Prices', 'FAIL', `${base}: ${fix}`)];
}

/** Drafts waiting for review, open flags, and claims past their deadline with no resolution. */
async function checkWaiting(db: Db, today: string): Promise<CheckLine[]> {
  const overview = await getOverview(db);
  const drafts = overview.jobs.reduce((sum, j) => sum + j.waiting, 0) + (overview.importer?.waiting ?? 0);
  const flags = (await listOpenFlags(db)).length;
  const claims = (await listOpenClaims(db, today)).length;
  if (drafts + flags + claims === 0) {
    return [line('Waiting for a person', 'PASS', 'no drafts waiting for review, no open flags, no claims past their deadline without a resolution')];
  }
  const detail = [
    `${count(drafts, 'draft')} waiting for review`,
    count(flags, 'open flag'),
    `${count(claims, 'claim')} past ${claims === 1 ? 'its' : 'their'} deadline without a resolution`,
  ].join(', ');
  return [line('Waiting for a person', 'NOTE', detail)];
}

/** The collector jobs by status, and why a paused one stopped. The backfill is expected to be in progress. */
async function checkCollectors(db: Db): Promise<CheckLine[]> {
  const { jobs } = await getOverview(db);
  if (jobs.length === 0) return [line('Collectors', 'NOTE', 'no jobs yet')];
  const byStatus = JOB_STATUSES.flatMap((s) => {
    const n = jobs.filter((j) => j.status === s).length;
    return n > 0 ? [`${n} ${s}`] : [];
  });
  const paused = jobs
    .filter((j) => j.note !== null && (j.status === 'capped' || j.status === 'blocked_total_cap'))
    .map((j) => `${j.feed} ${j.year ?? j.day} is paused: ${j.note}`);
  return [line('Collectors', 'NOTE', [`${count(jobs.length, 'job')}: ${byStatus.join(', ')}`, ...paused].join('; '))];
}

/** The units a job set aside because their page search kept failing for three days in a row. */
async function checkSkipped(db: Db): Promise<CheckLine[]> {
  const { jobs } = await getOverview(db);
  const withSkips = jobs.filter((j) => j.skipped.length > 0);
  if (withSkips.length === 0) return [line('Skipped searches', 'PASS', 'no search was skipped')];
  const total = withSkips.reduce((sum, j) => sum + j.skipped.length, 0);
  const where = withSkips.map((j) => `${j.feed} ${j.year ?? j.day}: ${j.skipped.length}`).join(', ');
  return [line('Skipped searches', 'NOTE', `${count(total, 'unit')} ${total === 1 ? 'was' : 'were'} skipped because their page search kept failing for 3 days in a row (${where})`)];
}

/** Everyone in config/people.yaml is in the person table and the reverse (members of Congress are not in the file). */
async function checkPeople(db: Db, path: string | undefined): Promise<CheckLine[]> {
  const inFile = new Set(loadPeopleConfig(path).map((p) => p.slug));
  const rows = await db.select({ slug: person.slug, group: person.group }).from(person);
  const inDb = new Set(rows.filter((r) => r.group !== 'congress').map((r) => r.slug));
  const notInDb = [...inFile].filter((s) => !inDb.has(s)).sort();
  const notInFile = [...inDb].filter((s) => !inFile.has(s)).sort();
  if (notInDb.length === 0 && notInFile.length === 0) {
    return [line('People list', 'PASS', `all ${inFile.size} people in config/people.yaml are in the database, and no others`)];
  }
  const parts = [
    ...(notInDb.length > 0 ? [`in config/people.yaml but not in the database: ${listed(notInDb)}`] : []),
    ...(notInFile.length > 0 ? [`in the database but not in config/people.yaml: ${listed(notInFile)}`] : []),
  ];
  return [line('People list', 'FAIL', `${parts.join('; ')}: run the people sync (npm run job:sync-people)`)];
}

/** The owner has checked config/people.yaml and set `approved: true`; the collectors wait for it. */
async function checkPeopleApproved(path: string | undefined): Promise<CheckLine[]> {
  if (peopleListApproved(path)) return [line('People list approved', 'PASS', 'approved: true in config/people.yaml')];
  return [line('People list approved', 'FAIL', 'set approved: true in config/people.yaml after checking docs/decisions/people-list.md')];
}

/** The plan asks the owner to re-derive ten of the scoring cases by hand (a fixture with fewer needs all of them). */
const MIN_CHECKED_CASES = 10;

/** At least ten scoring fixture cases carry the name of the person who re-derived them by hand. */
async function checkFixtureCases(path: string): Promise<CheckLine[]> {
  const cases = (parse(readFileSync(path, 'utf8')) as { cases?: { checked_by?: unknown }[] }).cases ?? [];
  if (cases.length === 0) return [line('Scoring cases', 'FAIL', 'the scoring fixture has no cases')];
  const checked = cases.filter((c) => typeof c.checked_by === 'string' && c.checked_by.trim() !== '').length;
  const needed = Math.min(MIN_CHECKED_CASES, cases.length);
  if (checked >= needed) return [line('Scoring cases', 'PASS', `${checked} of ${cases.length} cases were checked by a person (at least ${needed} needed)`)];
  return [line('Scoring cases', 'FAIL', `only ${checked} of ${cases.length} cases were checked by a person; at least ${needed} needed`)];
}

/** The admin area is open, and its password is long enough to be hard to guess. The values are never printed. */
async function checkAdmin(env: Record<string, string | undefined>): Promise<CheckLine[]> {
  const config = adminConfig(env);
  if (config === null) return [line('Admin login', 'FAIL', 'ADMIN_PASSWORD and SESSION_SECRET (at least 32 characters) must both be set; until then the admin area is closed')];
  if (config.password.length < MIN_ADMIN_PASSWORD_LENGTH) {
    return [line('Admin login', 'FAIL', `ADMIN_PASSWORD is too short: use at least ${MIN_ADMIN_PASSWORD_LENGTH} random characters`)];
  }
  return [line('Admin login', 'PASS', 'ADMIN_PASSWORD (long enough) and SESSION_SECRET are set')];
}

/** Whether the model key is set; the key itself is never printed. */
async function checkModelKey(env: Record<string, string | undefined>): Promise<CheckLine[]> {
  const name = MODELS.default.keyEnv;
  return [line('Model key', 'NOTE', env[name] ? `${name} is set` : `${name} is not set`)];
}

function runVitest(): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn('npx', ['vitest', 'run'], { shell: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 1));
  });
}

async function checkTests(opts: LaunchCheckOptions): Promise<CheckLine[]> {
  if (!opts.withTests) return [line('Tests', 'NOTE', 'not run; use --with-tests')];
  const code = await (opts.runTests ?? runVitest)();
  return [code === 0 ? line('Tests', 'PASS', 'npx vitest run passed') : line('Tests', 'FAIL', `npx vitest run failed (exit code ${code})`)];
}

/**
 * The launch check as of `today` (a New York day): the lines of every check, in order. Each check runs on its own, so
 * one that throws shows as a FAIL line with the error message and the others still run. Nothing here writes to the
 * database or makes a network request.
 */
export async function launchCheck(db: Db, today: string, opts: LaunchCheckOptions = {}): Promise<CheckLine[]> {
  const env = opts.env ?? process.env;
  const checks: [string, () => Promise<CheckLine[]>][] = [
    ['Sources', () => checkSources(db)],
    ['Coverage', () => checkCoverage(db, today)],
    ['Scoring', () => checkScoring(db)],
    ['Prices', () => checkPrices(db, today)],
    ['Waiting for a person', () => checkWaiting(db, today)],
    ['Collectors', () => checkCollectors(db)],
    ['Skipped searches', () => checkSkipped(db)],
    ['People list', () => checkPeople(db, opts.peoplePath)],
    ['People list approved', () => checkPeopleApproved(opts.peoplePath)],
    ['Scoring cases', () => checkFixtureCases(opts.fixturePath ?? 'tests/fixtures/scoring-cases.yaml')],
    ['Admin login', () => checkAdmin(env)],
    ['Model key', () => checkModelKey(env)],
    ['Tests', () => checkTests(opts)],
  ];
  const lines: CheckLine[] = [];
  for (const [name, run] of checks) {
    try {
      lines.push(...(await run()));
    } catch (err) {
      lines.push(line(name, 'FAIL', err instanceof Error ? err.message : String(err)));
    }
  }
  return lines;
}

/** 1 when any line is FAIL, else 0. */
export const exitCodeOf = (lines: CheckLine[]): number => (lines.some((l) => l.level === 'FAIL') ? 1 : 0);

/** One line per check (`PASS  name: detail`), then a one-line total. */
export function formatReport(lines: CheckLine[]): string {
  const n = (level: CheckLine['level']) => lines.filter((l) => l.level === level).length;
  return [...lines.map((l) => `${l.level}  ${l.name}: ${l.detail}`), `${n('PASS')} PASS, ${n('NOTE')} NOTE, ${n('FAIL')} FAIL`].join('\n');
}
