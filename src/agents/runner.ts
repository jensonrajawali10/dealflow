// The job runner: one backfill job per feed and year, and one daily job per person feed and day (src/agents/daily.ts),
// read a unit at a time on a free model tier with a daily allowance. A job pauses when its share of the day is spent
// and resumes the next day where it stopped. This file orchestrates; pages come from discovery, extractCalls and
// extractScannedFiling read them, src/review closes a job.
import { and, asc, eq, exists, inArray, isNotNull, isNull, like, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { MODELS } from '../../config/models';
import { archiveUrl } from '../core/archive';
import type { Conn } from '../core/calls';
import { loadPeopleConfig, type PersonConfig } from '../core/people';
import type { JobStatus } from '../core/types';
import { withAdvisoryLock, type Db } from '../db/client';
import { draft, job, jobPage, type SkippedUnit } from '../db/schema';
import { createRobotsChecker, discoverPages, type DiscoverArgs, type DiscoveryResult } from '../discovery';
import { ceoPeriods, ceoSpec } from '../feeds/ceo';
import { extractScannedFiling } from '../feeds/congress-scanned';
import { strategistPeriods, strategistSpec } from '../feeds/strategist';
import { tvPeriods, tvSpec } from '../feeds/tv';
import { nyDate } from '../prices/calendar';
import { finalizeJob, markSample } from '../review/sampling';
import { RequestBudget, recordUsage, usedOn } from './budget';
import { extractCalls, isArchiveOrg, type ExtractDeps, type FeedSpec, type PageRef } from './extract';
import type { ExtractionModel } from './model';

/** The feeds a backfill job can have, in the order they run within a year. */
export const FEEDS = ['tv', 'strategist', 'ceo', 'congress_scanned'] as const;
export type Feed = (typeof FEEDS)[number];
/** The feeds read page by page for one person at a time; the daily collectors run these three. */
export type PersonFeed = Exclude<Feed, 'congress_scanned'>;
type Period = { from: string; to: string };

const PERSON_FEEDS: Record<PersonFeed, { spec: FeedSpec; periods: (year: number) => Period[] }> = {
  tv: { spec: tvSpec, periods: tvPeriods },
  strategist: { spec: strategistSpec, periods: strategistPeriods },
  ceo: { spec: ceoSpec, periods: ceoPeriods },
};

/** A unit whose page search has failed on this many different days in a row is skipped. */
export const SKIP_AFTER_DAYS = 3;

/** Pages handed to extractCalls at a time. Progress is saved after each batch, so a crash costs at most one batch. */
export const PAGES_PER_BATCH = 20;
const INSERT_CHUNK = 500;
const ARCHIVE_GAP_MS = 5000;
/** Session advisory lock held for a whole backfill or daily run, so the two never overlap (the call-write lock in src/core/calls.ts is 7301001). */
export const COLLECT_LOCK = 7_301_002;

/** Why a job's run ended before its last unit. */
export type Stop = 'budget' | 'rate_limited' | 'model_error' | 'archive_down' | 'discovery' | 'time';

/**
 * Where a job resumes: `unit` is the index of its first unit that is not finished and `key` is that unit's key (a
 * person unit's `<slug>|<from>|<to>`, a scanned filing's `draft:<id>`), so a list that changed since (a person
 * removed, a window narrowed) is not read at the wrong index. A cursor without a key resumes at its index. `retry`
 * says discovery failed for that unit, so it is searched again. `note` says why a paused job stopped, when that is
 * not just the day's budget. `tries` is how many different New York days in a row the search failed at this unit and
 * `triedOn` the last of them; both are dropped when the job moves on.
 */
type Cursor = { unit: number; key?: string; retry?: true; note?: string; tries?: number; triedOn?: string };

/**
 * What a run needs from outside; everything but the model and the budget has a working default. `fetchImpl`,
 * `archive`, `canRead`, `sleep` and `now` are passed on to extractCalls. One `archive` and one `canRead` serve the
 * whole run, so Save Page Now captures stay 5 seconds apart and a site's robots.txt is fetched once, across units
 * and jobs; the GDELT pacer is shared through `now`.
 */
export type RunDeps = ExtractDeps & {
  model: ExtractionModel;
  /** Stops the run when it is spent. The caller sets the cap. */
  budget: RequestBudget;
  discover?: (args: DiscoverArgs) => Promise<DiscoveryResult>;
  extract?: typeof extractCalls;
  readScanned?: typeof extractScannedFiling;
  /** config/people.yaml by default. */
  people?: PersonConfig[];
  log?: (message: string) => void;
  /** No new unit is started at or after this time. */
  stopAt?: Date;
};

type JobRun = { status: JobStatus; drafts: number; stopped: Stop | null; skipped: number };
type UnitEnd = { stopped: Stop | null; note?: string; retry?: boolean; tries?: number; triedOn?: string; skipped?: true };

/** One job per feed and year, leaving the ones that exist as they are. Returns the ids of all of them, newest year first. */
export async function createJobs(db: Db, feeds: Feed[], years: number[]): Promise<number[]> {
  const wanted = years.flatMap((year) => feeds.map((feed) => ({ feed, year })));
  if (wanted.length === 0) return [];
  await db
    .insert(job)
    .values(wanted)
    .onConflictDoNothing({ target: [job.feed, job.year], where: isNotNull(job.year) });
  const rows = await db
    .select({ id: job.id, feed: job.feed, year: job.year })
    .from(job)
    .where(and(inArray(job.feed, feeds), inArray(job.year, years)));
  return rows.sort(newestFirst).map((r) => r.id);
}

const newestFirst = (a: { feed: string; year: number | null }, b: { feed: string; year: number | null }) =>
  (b.year ?? 0) - (a.year ?? 0) || FEEDS.indexOf(a.feed as Feed) - FEEDS.indexOf(b.feed as Feed);

const previousDay = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/**
 * The units of a person feed's job, in the order they run: the feed's people by slug, each with the periods of the
 * job cut to the person's active window. A backfill job (`when` is its year) has the feed's periods of that year,
 * oldest first; a daily job (`when` is its day) has one period, the day before to the day itself. A unit's key is
 * `<slug>|<from>|<to>`.
 */
export function personUnits(feed: PersonFeed, when: number | string, people: PersonConfig[]): { key: string; person: PersonConfig; period: Period }[] {
  const periods = typeof when === 'number' ? PERSON_FEEDS[feed].periods(when) : [{ from: previousDay(when), to: when }];
  return people
    .filter((p) => p.group === feed)
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0))
    .flatMap((person) =>
      periods.flatMap((p) => {
        const from = p.from > person.active_from ? p.from : person.active_from;
        const to = person.active_to !== undefined && person.active_to < p.to ? person.active_to : p.to;
        return from <= to ? [{ key: `${person.slug}|${from}|${to}`, person, period: { from, to } }] : [];
      }),
    );
}

/**
 * Runs a job from its cursor until it is done, the budget is spent or something outside fails, and returns its status.
 *
 * A job that is `published` or `awaiting_review` is left alone. A `returned` job starts over with its mistakes in
 * the prompt (see startOver). Units run in a fixed order and each is finished before the next begins:
 * - A person feed's unit is one person and period. On its first visit discovery is asked for its pages, which are
 *   stored in job_page; from then on the stored list is what is read, in id order, in batches through extractCalls.
 *   After each batch its finished pages are marked done and the requests it made are added to cost_so_far; the
 *   cursor moves on in the same transaction as the unit's last page. A period that has not begun is passed over.
 *   When discovery fails for a source, the pages that did come back are read and the run stops there with the unit
 *   kept, to be searched again next time. When the search has failed on 3 different New York days in a row, the
 *   unit is skipped instead: recorded in job.skipped, and the job goes on with the next unit.
 * - A congress_scanned unit is one scanned filing of the job's year (the importer's notes say "filing year YYYY"),
 *   in draft id order, read by extractScannedFiling; a filing that is no longer pending is passed over.
 * A spent budget, a rate limit, a model or archive failure, or the time limit pause the job as `capped` with its
 * progress saved (a failure's message goes in the cursor's `note`). When every unit is finished the job becomes
 * `awaiting_review`, its sample is marked and finalizeJob runs at once: a job with nothing to review is published
 * here. A crash leaves the job `running`, and the next run resumes from what was saved.
 */
export async function runJob(db: Db, jobId: number, deps: RunDeps): Promise<JobStatus> {
  return (await collect(db, jobId, deps)).status;
}

async function collect(db: Db, jobId: number, given: RunDeps): Promise<JobRun> {
  const deps = withSharedPacing(given);
  const { budget, model } = deps;
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? (() => {});

  const [row] = await db.select().from(job).where(eq(job.id, jobId));
  if (!row) throw new Error(`Job ${jobId} not found`);
  if (row.status === 'published' || row.status === 'awaiting_review') return { status: row.status, drafts: 0, stopped: null, skipped: 0 };
  const feed = FEEDS.find((f) => f === row.feed);
  const when = row.year ?? row.day; // the year of a backfill job, the day of a daily one
  // A scanned-filing job is a backfill job: only the three person feeds have daily jobs.
  if (!feed || when === null || (feed === 'congress_scanned' && row.year === null)) throw new Error(`Job ${jobId} (${row.feed}) is not a backfill or daily job`);

  const returned = row.status === 'returned';
  const saved: Cursor = returned ? { unit: 0 } : ((row.cursor as Cursor | null) ?? { unit: 0 });
  await db.transaction(async (tx) => {
    if (returned) await startOver(tx, jobId, feed);
    await tx.update(job).set({ status: 'running', cursor: saved }).where(eq(job.id, jobId));
  });

  let drafts = 0;
  let skippedNow = 0;
  /** The cursor that points at unit `index`, with its key; set once the units are known. */
  let cursorAt: (index: number) => Cursor = (index) => ({ unit: index });
  const people = deps.people ?? loadPeopleConfig();
  /** Adds the requests a step used to the job's total and, when given, moves its cursor. */
  const setJob = (conn: Conn, used: number, cursor?: Cursor) =>
    conn
      .update(job)
      .set({ costSoFar: sql`${job.costSoFar} + ${used}`, ...(cursor ? { cursor } : {}) })
      .where(eq(job.id, jobId));

  /** Reads one person and period: finds its pages if that is still to do, then reads the ones not done. */
  async function readPersonUnit(unit: ReturnType<typeof personUnits>[number], index: number, prev: Cursor | undefined): Promise<UnitEnd> {
    const retry = prev?.retry === true;
    if (unit.period.from > now().toISOString().slice(0, 10)) return { stopped: null }; // the period has not begun
    const { spec } = PERSON_FEEDS[feed as PersonFeed];
    const stored = () => db.select().from(jobPage).where(and(eq(jobPage.jobId, jobId), eq(jobPage.unit, unit.key))).orderBy(asc(jobPage.id));
    /** A caption clip of a job that starts over: its text was given back when it was first finished. */
    const lostText = (p: typeof jobPage.$inferSelect) => !p.done && p.text === null && isArchiveOrg(p.url);

    let pages = await stored();
    let failed = false;
    let note: string | undefined;
    let tries = 0; // the days in a row the search failed at this unit, this run's included
    const today = nyDate(now());
    if (pages.length === 0 || retry || pages.some(lostText)) {
      const found = await (deps.discover ?? ((args) => discoverPages(args, { fetchImpl: deps.fetchImpl, sleep: deps.sleep, now: deps.now, log })))({
        feed: spec.feed,
        person: unit.person,
        period: unit.period,
      });
      failed = found.errors.length > 0;
      if (failed) tries = prev?.triedOn === today ? Math.max(prev.tries ?? 1, 1) : (prev?.tries ?? 0) + 1; // two runs on one day are one try
      if (failed) note = `Discovery failed for ${unit.key}: ${found.errors.map((e) => `${e.source}: ${e.message}`).join('; ')}`;
      if (note) log(note);
      if (found.truncated) log(`Discovery for ${unit.key} hit a source's record cap: some pages may be missing`);
      const lost = pages.filter(lostText).map((p) => p.id);
      let skipped = 0;
      await db.transaction(async (tx) => {
        for (let i = 0; i < found.pages.length; i += INSERT_CHUNK) {
          await tx
            .insert(jobPage)
            .values(found.pages.slice(i, i + INSERT_CHUNK).map((p) => ({ jobId, unit: unit.key, url: p.url, publishedAt: p.publishedAt, text: p.text, title: p.title, outlet: p.outlet })))
            .onConflictDoUpdate({
              target: [jobPage.jobId, jobPage.unit, jobPage.url],
              set: { text: sql`excluded.text` },
              setWhere: eq(jobPage.done, false), // a finished page stays as it is
            });
        }
        // A clip the search no longer returns has no text to read.
        if (lost.length > 0) await tx.delete(jobPage).where(and(inArray(jobPage.id, lost), isNull(jobPage.text)));
        skipped = await skipReadElsewhere(tx, jobId, unit.key);
        await setJob(tx, 0, { ...cursorAt(index), ...(failed ? { retry: true, note, tries, triedOn: today } : {}) });
      });
      if (skipped > 0) log(`${skipped} pages of ${unit.key} were already read under another job: not read again`);
      pages = await stored();
    }

    const todo = pages.filter((p) => !p.done);
    for (let i = 0; i < todo.length; i += PAGES_PER_BATCH) {
      const batch = todo.slice(i, i + PAGES_PER_BATCH);
      const before = budget.used;
      const summary = await (deps.extract ?? extractCalls)(
        { spec, person: unit.person, period: unit.period, jobId, pages: batch.map(toPageRef), model, budget, mistakes: row.mistakes ?? undefined, deps },
        db,
      );
      drafts += summary.drafts;
      const unitDone = !summary.stopped && !failed && i + PAGES_PER_BATCH >= todo.length;
      await db.transaction(async (tx) => {
        const finished = batch.slice(0, summary.nextPage).map((p) => p.id);
        if (finished.length > 0) await tx.update(jobPage).set({ done: true, text: null }).where(inArray(jobPage.id, finished));
        await setJob(tx, budget.used - before, unitDone ? cursorAt(index + 1) : undefined);
      });
      if (summary.stopped) return { stopped: summary.stopped, note: summary.message ?? note, retry: failed, ...(failed ? { tries, triedOn: today } : {}) };
    }
    if (todo.length === 0 && !failed) await setJob(db, 0, cursorAt(index + 1)); // nothing to read: the unit is finished
    if (!failed) return { stopped: null };
    if (tries < SKIP_AFTER_DAYS) return { stopped: 'discovery', note, retry: true, tries, triedOn: today };
    // The search has failed on three different days: what came back is read, the unit is set aside and the job goes on.
    const entry: SkippedUnit = { key: unit.key, note: note!, day: today };
    await db.transaction(async (tx) => {
      await tx.update(job).set({ skipped: sql`${job.skipped} || ${JSON.stringify([entry])}::jsonb` }).where(eq(job.id, jobId));
      await setJob(tx, 0, cursorAt(index + 1));
    });
    log(`Skipped ${unit.key}: the page search failed on ${SKIP_AFTER_DAYS} different days in a row`);
    return { stopped: null, skipped: true };
  }

  /** Reads one scanned filing, unless it has been read (or set aside) since the job began. */
  async function readFiling(filing: { id: number; status: string }, index: number): Promise<UnitEnd> {
    if (filing.status !== 'pending') return { stopped: null };
    const before = budget.used;
    const result = await (deps.readScanned ?? extractScannedFiling)(db, filing.id, { model, budget, now: deps.now, jobId });
    drafts += result.drafts;
    await setJob(db, budget.used - before, result.stopped ? undefined : cursorAt(index + 1));
    return { stopped: result.stopped, note: result.stopped === 'model_error' ? `The model failed on the scanned filing of draft ${filing.id}` : undefined };
  }

  const units: { key: string; read: (index: number, prev: Cursor | undefined) => Promise<UnitEnd> }[] =
    feed === 'congress_scanned'
      ? (await scannedFilings(db, row.year as number)).map((filing) => ({ key: `draft:${filing.id}`, read: (index: number) => readFiling(filing, index) }))
      : personUnits(feed, when, people).map((unit) => ({ key: unit.key, read: (index: number, prev: Cursor | undefined) => readPersonUnit(unit, index, prev) }));
  cursorAt = (index) => ({ unit: index, ...(units[index] ? { key: units[index].key } : {}) });

  // Resume at the saved unit. If the list has changed so that the saved key is not at the saved index, follow the
  // key; if it is gone, start from the first unit (a finished page is never read twice).
  let start = saved.unit;
  let resumed = true; // false when the saved unit is gone, so its retry mark means nothing
  if (saved.key !== undefined && units[saved.unit]?.key !== saved.key) {
    const found = units.findIndex((u) => u.key === saved.key);
    resumed = found >= 0;
    start = Math.max(0, found);
  }

  for (let at = Math.min(start, units.length); at < units.length; at++) {
    const prev = resumed && at === start ? saved : undefined; // what the last run left for this unit
    const end: UnitEnd =
      deps.stopAt && now() >= deps.stopAt
        ? { stopped: 'time', retry: prev?.retry === true, tries: prev?.tries, triedOn: prev?.triedOn }
        : await units[at].read(at, prev);
    if (end.skipped) skippedNow++;
    if (!end.stopped) continue;
    const cursor: Cursor = {
      ...cursorAt(at),
      ...(end.retry ? { retry: true } : {}),
      ...(end.tries !== undefined && end.triedOn !== undefined ? { tries: end.tries, triedOn: end.triedOn } : {}),
      ...(end.note ? { note: end.note } : {}),
    };
    await db.update(job).set({ status: 'capped', cursor }).where(eq(job.id, jobId));
    log(`Job ${jobId} (${feed} ${when}) paused at unit ${at + 1} of ${units.length}: ${end.stopped}`);
    return { status: 'capped', drafts, stopped: end.stopped, skipped: skippedNow };
  }

  // Every unit is finished. One transaction: a job is never left waiting for a review that has nothing to decide.
  const status = await db.transaction(async (tx) => {
    await tx.update(job).set({ status: 'awaiting_review', cursor: { unit: units.length } }).where(eq(job.id, jobId));
    await markSample(tx, jobId);
    const outcome = await finalizeJob(tx, jobId, people);
    return outcome === 'pending' ? 'awaiting_review' : outcome;
  });
  log(`Job ${jobId} (${feed} ${when}) finished its ${units.length} units: ${status}`);
  return { status, drafts, stopped: null, skipped: skippedNow };
}

/**
 * Lets a job try its skipped units again (npm run job:backfill -- --retry-skipped <id>): clears its skipped list and
 * moves its cursor back to the earliest skipped unit, marked to be searched again and without a count of failed days.
 * Pages already read stay read, so none is read twice. Only a job that is not finished can do this. Returns how many
 * skipped units it cleared.
 */
export async function retrySkipped(db: Db, jobId: number, people: PersonConfig[] = loadPeopleConfig()): Promise<number> {
  const [row] = await db.select().from(job).where(eq(job.id, jobId));
  if (!row) throw new Error(`There is no job ${jobId}`);
  if (!(['queued', 'running', 'capped', 'returned'] as JobStatus[]).includes(row.status)) {
    throw new Error(`Job ${jobId} is finished, so its skipped units can not be tried again: create its year again once the search works`);
  }
  if (row.skipped.length === 0) throw new Error(`Job ${jobId} has no skipped units`);
  const units = personUnits(row.feed as PersonFeed, (row.year ?? row.day)!, people);
  const found = row.skipped.map((s) => units.findIndex((u) => u.key === s.key)).filter((i) => i >= 0);
  const set: Partial<typeof job.$inferInsert> = { skipped: [] };
  if (found.length > 0) {
    const at = Math.min(...found);
    set.cursor = { unit: at, key: units[at].key, retry: true } satisfies Cursor;
  }
  await db.update(job).set(set).where(eq(job.id, jobId));
  return row.skipped.length;
}

/**
 * Prepares a returned job to be collected again from its first unit. What a person decided is not changed:
 * published and rejected drafts keep their content, status, external ids, `wrong` verdict, review log and calls.
 * - Its pages are marked not done (and not skipped), except those another job really read for the same person (see
 *   skipReadElsewhere): the model is never asked about a page twice. A caption clip whose text was given back is
 *   searched for again when its unit is visited.
 * - Drafts that were never reviewed (`discarded` by finalizeJob, or `auto_rejected`) give up their external ids, so
 *   their pages are read again and can store fresh drafts. The rows stay as a record of the first attempt.
 * - For a congress_scanned job, a filing whose row drafts from this job were all given up goes back to `pending`
 *   (the reader marked it `published` when it stored them), so it is read again; a filing with any kept row stays
 *   as it is, because reading it again would duplicate rows a person has seen.
 * - The `sampled` mark is cleared on every draft of the job, kept ones too, so the new attempt gets a spot-check of
 *   its own and the job's error rate is that of the new attempt. Only the mark changes, not the verdict.
 */
async function startOver(tx: Conn, jobId: number, feed: Feed): Promise<void> {
  // Skip marks are cleared too: a page another job really read is skipped again below, and one nobody really read
  // any more (the other job was sent back, or only skipped it) is read.
  await tx.update(jobPage).set({ done: false, skipped: false }).where(eq(jobPage.jobId, jobId));
  await skipReadElsewhere(tx, jobId);
  await tx.update(job).set({ skipped: [] }).where(eq(job.id, jobId)); // every unit is searched again
  if (feed === 'congress_scanned') await reopenFilings(tx, jobId);
  await tx
    .update(draft)
    .set({ externalId: null })
    .where(and(eq(draft.jobId, jobId), inArray(draft.status, ['discarded', 'auto_rejected'])));
  await tx.update(draft).set({ sampled: false }).where(and(eq(draft.jobId, jobId), eq(draft.sampled, true)));
}

/**
 * Marks as done and skipped (text given back) the job's pages that are not done but whose URL another job has really
 * read (done and not itself skipped) for the same person (the slug is the first part of a unit's key). Two daily jobs overlap by a day and the year's backfill job
 * covers the same days, so without this the model would be asked about the same page again. A job's own finished
 * pages are not touched. Limited to one unit when `unit` is given. Returns how many pages it marked.
 */
async function skipReadElsewhere(tx: Conn, jobId: number, unit?: string): Promise<number> {
  const other = alias(jobPage, 'read_elsewhere');
  const rows = await tx
    .update(jobPage)
    .set({ done: true, skipped: true, text: null })
    .where(
      and(
        eq(jobPage.jobId, jobId),
        unit === undefined ? undefined : eq(jobPage.unit, unit),
        eq(jobPage.done, false),
        exists(
          tx
            .select({ one: sql`1` })
            .from(other)
            // Only a page some job really read counts: a row that was itself skipped says nothing about it.
            .where(and(ne(other.jobId, jobId), eq(other.done, true), eq(other.skipped, false), eq(other.url, jobPage.url), sql`split_part(${other.unit}, '|', 1) = split_part(${jobPage.unit}, '|', 1)`)),
        ),
      ),
    )
    .returning({ id: jobPage.id });
  return rows.length;
}

/** Sends the filings whose rows from this job are all unreviewed-and-given-up back to `pending`. Runs before their ids are cleared. */
async function reopenFilings(tx: Conn, jobId: number): Promise<void> {
  const rows = await tx
    .select({ externalId: draft.externalId, status: draft.status })
    .from(draft)
    .where(and(eq(draft.jobId, jobId), like(draft.externalId, '%:scan:%')));
  const kept = new Map<string, boolean>(); // filing external id → has a row a person decided or is still to decide
  for (const r of rows) {
    const filingId = r.externalId!.replace(/:scan:\d+$/, '');
    kept.set(filingId, (kept.get(filingId) ?? false) || !['discarded', 'auto_rejected'].includes(r.status));
  }
  for (const [filingId, hasKept] of kept) {
    if (hasKept) continue;
    await tx
      .update(draft)
      .set({
        status: 'pending',
        agentNotes: sql`${draft.agentNotes} || E'\n' || ${"Sent back for another reading after the job's spot-check failed."}`,
      })
      .where(and(eq(draft.kind, 'unparsed_filing'), eq(draft.externalId, filingId), eq(draft.status, 'published')));
  }
}

/** The scanned filings the importer listed under a year, in draft id order, whatever has become of them since. */
function scannedFilings(db: Db, year: number): Promise<{ id: number; status: string }[]> {
  return db
    .select({ id: draft.id, status: draft.status })
    .from(draft)
    .where(and(eq(draft.kind, 'unparsed_filing'), eq(draft.reason, 'scanned'), like(draft.agentNotes, `%filing year ${year}.%`)))
    .orderBy(asc(draft.id));
}

const toPageRef = (p: typeof jobPage.$inferSelect): PageRef => ({
  url: p.url,
  ...(p.publishedAt === null ? {} : { publishedAt: p.publishedAt }),
  ...(p.text === null ? {} : { text: p.text }),
  ...(p.title === null ? {} : { title: p.title }),
  ...(p.outlet === null ? {} : { outlet: p.outlet }),
});

/** The deps with one archiver (captures at least 5 seconds apart) and one robots checker, unless they were given. */
function withSharedPacing<T extends ExtractDeps>(deps: T): T {
  if (deps.archive && deps.canRead) return deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => new Date());
  let lastCapture: number | null = null;
  const archive = async (url: string) => {
    const wait = lastCapture === null ? 0 : lastCapture + ARCHIVE_GAP_MS - now().getTime();
    if (wait > 0) await sleep(wait);
    try {
      return await archiveUrl(url, fetchImpl, sleep);
    } finally {
      lastCapture = now().getTime();
    }
  };
  return { ...deps, archive: deps.archive ?? archive, canRead: deps.canRead ?? createRobotsChecker({ fetchImpl }).canRead };
}

export type BackfillLimits = Pick<typeof MODELS, 'dailyRequests' | 'dailyReservedForUpdates' | 'requestsPerJobRun' | 'backfillMaxMinutes' | 'dailyMaxMinutes'>;
export type BackfillDeps = Omit<RunDeps, 'budget' | 'stopAt'> & {
  /** config/models.ts by default. */
  limits?: Partial<{ [K in keyof BackfillLimits]: number }>;
  /**
   * Whether the owner has approved config/people.yaml. Until he has, a run touches no tv, strategist or ceo job (see
   * runQueue). The job entry points pass peopleListApproved(); it has no default, so a caller can not forget it.
   */
  peopleApproved: boolean;
};

export type BackfillSummary =
  | { status: 'blocked_total_cap' | 'already_running' }
  | {
      status: 'ran';
      /** The jobs this run worked on, in order, with what each used and where it stands. A daily job has a day, a backfill job a year. */
      jobs: { id: number; feed: string; year: number | null; day?: string | null; status: JobStatus; requests: number; drafts: number; stopped: Stop | null; skipped?: number }[];
      requests: number;
      drafts: number;
      /** Why the run ended: nothing left to do, the day's allowance, the time limit, or a failure outside that would hit every job. */
      stoppedBy: 'no_jobs_left' | 'allowance' | 'time' | 'rate_limited' | 'model_error' | 'archive_down';
      /** Set when the people list is not approved and the run left tv, strategist or ceo jobs that were waiting alone. */
      peopleNotApproved?: true;
    };

/** A stop that would repeat for the next job too. */
const ENDS_THE_RUN = ['time', 'rate_limited', 'model_error', 'archive_down'] as const;

/**
 * What differs between the two daily entry points, the backfill and the daily collectors: the part of the day's
 * requests they may use, how long they run, which jobs they run in what order, and how much of what is left each
 * job gets (`remaining` counts the job about to run and the ones after it).
 */
export type QueuePlan = {
  /** The requests this queue may use on the day in all, before today's recorded ones are taken off. */
  allowed: number;
  maxMinutes: number;
  /** The jobs to run, in order. Called once the allowance is known to be there, so a queue can create its jobs first. */
  jobs: () => Promise<(typeof job.$inferSelect)[]>;
  budgetFor: (left: number, remaining: number) => number;
};

/**
 * Runs a queue of jobs one after another for `today` (the New York calendar day the requests are counted on), under
 * the session advisory lock that keeps a backfill and a daily run from overlapping: a second run returns
 * `already_running`. With nothing left of the day's allowance it returns `blocked_total_cap` without asking the queue
 * for its jobs. Each job gets the budget the plan gives it, and what it used is added to the ledger when it ends,
 * also when it threw. The run ends when the allowance is spent, after `maxMinutes`, when no job is left, or when
 * the model or the archive fails (those stops would repeat for the next job).
 *
 * This is the one place that gates people: while `deps.peopleApproved` is false the jobs of the three person feeds
 * are dropped from the queue, so they are left exactly as they were (status, cursor and budget untouched), and the
 * summary says so. A congress_scanned job reads no person from the list and is not affected.
 */
export async function runQueue(db: Db, today: string, deps: BackfillDeps, plan: QueuePlan): Promise<BackfillSummary> {
  const locked = await withAdvisoryLock(db, COLLECT_LOCK, async (): Promise<BackfillSummary> => {
    const now = deps.now ?? (() => new Date());
    const stopAt = new Date(now().getTime() + plan.maxMinutes * 60_000);
    let left = plan.allowed - (await usedOn(db, today));
    if (left <= 0) return { status: 'blocked_total_cap' };

    const queued = await plan.jobs();
    const waiting = deps.peopleApproved ? queued : queued.filter((j) => j.feed === 'congress_scanned');
    const shared = withSharedPacing(deps);
    const summary: Extract<BackfillSummary, { status: 'ran' }> = { status: 'ran', jobs: [], requests: 0, drafts: 0, stoppedBy: 'no_jobs_left' };
    if (waiting.length < queued.length) summary.peopleNotApproved = true;
    for (const [index, next] of waiting.entries()) {
      if (left <= 0) summary.stoppedBy = 'allowance';
      else if (now() >= stopAt) summary.stoppedBy = 'time';
      if (summary.stoppedBy !== 'no_jobs_left') break;

      const budget = new RequestBudget(plan.budgetFor(left, waiting.length - index), 0);
      let run: JobRun;
      try {
        run = await collect(db, next.id, { ...shared, budget, stopAt });
      } finally {
        await recordUsage(db, today, budget.used); // also when the job threw: the requests were made
      }
      left -= budget.used;
      summary.jobs.push({ id: next.id, feed: next.feed, year: next.year, day: next.day, status: run.status, requests: budget.used, drafts: run.drafts, stopped: run.stopped, skipped: run.skipped });
      summary.requests += budget.used;
      summary.drafts += run.drafts;
      const fatal = ENDS_THE_RUN.find((stop) => stop === run.stopped);
      if (fatal) {
        summary.stoppedBy = fatal;
        break;
      }
    }
    if (summary.stoppedBy === 'no_jobs_left' && left <= 0) summary.stoppedBy = 'allowance';
    return summary;
  });
  return locked.ran ? locked.result : { status: 'already_running' };
}

/**
 * The daily backfill run (see runQueue). The backfill may use what is left of `dailyRequests -
 * dailyReservedForUpdates` after today's recorded requests; the reserved part is the daily collectors'. Jobs with a
 * year run in this order: returned ones first, then interrupted or paused ones, then queued ones, each group newest
 * year first (tv, strategist, ceo, congress_scanned within a year). A job gets a budget of `requestsPerJobRun` or
 * what is left of the day, whichever is less, and the run lasts at most `backfillMaxMinutes`. Daily jobs are not its.
 */
export function runBackfill(db: Db, today: string, deps: BackfillDeps): Promise<BackfillSummary> {
  const limits = { ...MODELS, ...deps.limits };
  const order: Partial<Record<JobStatus, number>> = { returned: 0, running: 1, capped: 1, queued: 2 };
  return runQueue(db, today, deps, {
    allowed: limits.dailyRequests - limits.dailyReservedForUpdates,
    maxMinutes: limits.backfillMaxMinutes,
    budgetFor: (left) => Math.min(limits.requestsPerJobRun, left),
    jobs: async () =>
      (await db.select().from(job).where(and(inArray(job.status, ['returned', 'running', 'capped', 'queued']), inArray(job.feed, [...FEEDS]), isNotNull(job.year)))).sort(
        (a, b) => order[a.status]! - order[b.status]! || newestFirst(a, b),
      ),
  });
}
