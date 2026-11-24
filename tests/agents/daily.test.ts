import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { getOverview } from '../../src/admin/queries';
import { dailyCollect } from '../../src/agents/daily';
import { recordUsage, usedOn } from '../../src/agents/budget';
import { COLLECT_LOCK, createJobs, runBackfill, type BackfillDeps } from '../../src/agents/runner';
import type { PersonConfig } from '../../src/core/people';
import { withAdvisoryLock, type Db } from '../../src/db/client';
import { asset, assetTicker, draft, job, jobPage, person } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';
import { clip, fakeDiscover, fakeModel, person as config } from '../helpers/collect';

const TODAY = '2026-11-16';
const YESTERDAY = '2026-11-15';
const NOW = () => new Date(`${TODAY}T15:00:00Z`);

const ANN = config('ann-anchor', 'tv', '2024-01-01');
const OLD = config('old-oracle', 'tv', '2013-01-01', '2020-12-31'); // left the air: not in the window
const LATER = config('later-larry', 'tv', '2026-12-01'); // has not started yet
const SAM = config('sam-strategist', 'strategist', '2025-06-01');
const CAL = config('cal-chief', 'ceo', TODAY); // starts today: the window is cut to one day
const PEOPLE: PersonConfig[] = [ANN, OLD, LATER, SAM, CAL];

const ANN_NOW = `ann-anchor|${YESTERDAY}|${TODAY}`;
const SAM_NOW = `sam-strategist|${YESTERDAY}|${TODAY}`;
const CAL_NOW = `cal-chief|${TODAY}|${TODAY}`;

async function setup() {
  const db = await createTestDb();
  await db.insert(person).values(PEOPLE.map((p) => ({ slug: p.slug, name: p.name, group: p.group })));
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: aapl.id, ticker: 'AAPL' });
  return db;
}

/** Everything a run needs that is not under test; no test touches the network. */
const deps = (over: Partial<BackfillDeps> & Pick<BackfillDeps, 'model'>): BackfillDeps => ({
  peopleApproved: true,
  people: PEOPLE,
  now: NOW,
  sleep: async () => {},
  fetchImpl: async () => {
    throw new Error('a test must not use the network');
  },
  ...over,
});

const dailyJobs = (db: Db) => db.select().from(job).where(isNotNull(job.day)).orderBy(asc(job.day), asc(job.id));
const who = (slug: string) => slug.split('-').join(' ');
const pages = (slug: string, from: string, prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => clip(`${prefix}${i + 1}`, from, who(slug)));

it('creates one job per feed for the day, and a second run the same day creates none and asks the model about nothing finished', async () => {
  const db = await setup();
  const found = { [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 2), [SAM_NOW]: pages('sam-strategist', TODAY, 's', 1), [CAL_NOW]: pages('cal-chief', TODAY, 'c', 1) };
  const first = fakeDiscover(found);
  const m1 = fakeModel();
  const summary = await dailyCollect(db, TODAY, deps({ model: m1.model, discover: first.discover }));

  expect(summary).toMatchObject({ status: 'ran', requests: 4, drafts: 4, stoppedBy: 'no_jobs_left' });
  expect((await dailyJobs(db)).map((j) => [j.feed, j.day, j.year])).toEqual([
    ['tv', TODAY, null],
    ['strategist', TODAY, null],
    ['ceo', TODAY, null],
  ]);
  expect(first.calls).toEqual([ANN_NOW, SAM_NOW, CAL_NOW]);

  const second = fakeDiscover(found);
  const m2 = fakeModel();
  const again = await dailyCollect(db, TODAY, deps({ model: m2.model, discover: second.discover }));
  expect(again).toMatchObject({ status: 'ran', jobs: [], requests: 0 });
  expect(second.calls).toEqual([]);
  expect(m2.asked).toEqual([]);
  expect(await dailyJobs(db)).toHaveLength(3);
});

it('covers yesterday and today, and only people active in that window', async () => {
  const db = await setup();
  const { calls, discover } = fakeDiscover({});
  await dailyCollect(db, TODAY, deps({ model: fakeModel().model, discover }));
  // Old and later are left out; the CEO who starts today is read for today only.
  expect(calls).toEqual([ANN_NOW, SAM_NOW, CAL_NOW]);
});

it('runs a day that was cut short before the next day, tv then strategist then ceo', async () => {
  const db = await setup();
  const yesterdayFound = {
    [`ann-anchor|2026-11-14|${YESTERDAY}`]: pages('ann-anchor', YESTERDAY, 'y', 3),
    [`sam-strategist|2026-11-14|${YESTERDAY}`]: pages('sam-strategist', YESTERDAY, 'ys', 1),
  };
  const spent = fakeModel();
  const cut = await dailyCollect(db, YESTERDAY, deps({ model: spent.model, discover: fakeDiscover(yesterdayFound).discover, limits: { dailyRequests: 1 }, now: () => new Date(`${YESTERDAY}T15:00:00Z`) }));
  expect(cut).toMatchObject({ status: 'ran', requests: 1, stoppedBy: 'allowance' });
  const [tvYesterday] = await dailyJobs(db);
  expect(tvYesterday).toMatchObject({ feed: 'tv', day: YESTERDAY, status: 'capped' });

  const { calls, discover } = fakeDiscover({ ...yesterdayFound, [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 1) });
  const summary = await dailyCollect(db, TODAY, deps({ model: fakeModel().model, discover }));
  if (summary.status !== 'ran') throw new Error('expected a run');
  expect(summary.jobs.map((j) => [j.feed, j.day])).toEqual([
    ['tv', YESTERDAY],
    ['strategist', YESTERDAY],
    ['ceo', YESTERDAY],
    ['tv', TODAY],
    ['strategist', TODAY],
    ['ceo', TODAY],
  ]);
  expect(summary.jobs[0].id).toBe(tvYesterday.id);
  // The cut-short tv job resumes from the pages it stored (its unit is not searched again); the ceo who had not
  // started yesterday has no unit in that job.
  expect(calls).toEqual([`sam-strategist|2026-11-14|${YESTERDAY}`, ANN_NOW, SAM_NOW, CAL_NOW]);
});

it('shares the allowance between the jobs of the day and records what was used', async () => {
  const db = await setup();
  const found = {
    [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 1),
    [SAM_NOW]: pages('sam-strategist', TODAY, 's', 20),
    [CAL_NOW]: pages('cal-chief', TODAY, 'c', 20),
  };
  const model = fakeModel();
  // 9 requests over 3 jobs: tv needs 1 of its 3, so strategist gets ceil(8 / 2) = 4 and ceo what is left, 4.
  const summary = await dailyCollect(db, TODAY, deps({ model: model.model, discover: fakeDiscover(found).discover, limits: { dailyRequests: 9 } }));
  if (summary.status !== 'ran') throw new Error('expected a run');
  expect(summary.jobs.map((j) => [j.feed, j.requests, j.status])).toEqual([
    ['tv', 1, 'awaiting_review'],
    ['strategist', 4, 'capped'],
    ['ceo', 4, 'capped'],
  ]);
  expect(summary).toMatchObject({ requests: 9, stoppedBy: 'allowance' });
  expect(await usedOn(db, TODAY)).toBe(9);
});

it('uses what the backfill had left of the day too: the daily collectors come first', async () => {
  const db = await setup();
  await recordUsage(db, TODAY, 350); // above what the backfill may use (300), below the whole day (400)
  const model = fakeModel();
  const found = {
    [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 60),
    [SAM_NOW]: pages('sam-strategist', TODAY, 's', 60),
    [CAL_NOW]: pages('cal-chief', TODAY, 'c', 60),
  };
  const summary = await dailyCollect(db, TODAY, deps({ model: model.model, discover: fakeDiscover(found).discover }));
  if (summary.status !== 'ran') throw new Error('expected a run');
  expect(summary.jobs.map((j) => j.requests)).toEqual([17, 17, 16]); // ceil(50 / 3), ceil(33 / 2), the rest
  expect(summary.requests).toBe(50);
  expect(await usedOn(db, TODAY)).toBe(400);
});

it('does not start, and creates no job, once the day is spent', async () => {
  const db = await setup();
  await recordUsage(db, TODAY, 400);
  const model = fakeModel();
  expect(await dailyCollect(db, TODAY, deps({ model: model.model }))).toEqual({ status: 'blocked_total_cap' });
  expect(await dailyJobs(db)).toEqual([]);
  expect(model.asked).toEqual([]);
});

it('says already_running while the lock the backfill takes is held', async () => {
  const db = await setup();
  const held = await withAdvisoryLock(db, COLLECT_LOCK, () => dailyCollect(db, TODAY, deps({ model: fakeModel().model })));
  expect(held).toEqual({ ran: true, result: { status: 'already_running' } });
  expect(await dailyJobs(db)).toEqual([]);
});

it('stops the run after the daily time limit', async () => {
  const db = await setup();
  let clock = NOW().getTime();
  const { calls, discover } = fakeDiscover({});
  const summary = await dailyCollect(
    db,
    TODAY,
    deps({
      model: fakeModel().model,
      discover: async (a) => {
        clock += 61 * 60_000; // the first unit takes longer than the hour
        return discover(a);
      },
      now: () => new Date(clock),
    }),
  );
  expect(summary).toMatchObject({ status: 'ran', stoppedBy: 'time' });
  expect(calls).toEqual([ANN_NOW]);
});

it('samples and finalizes a finished daily job: low drafts wait for review, a job with nothing to review is published', async () => {
  const db = await setup();
  const found = { [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 2), [SAM_NOW]: pages('sam-strategist', TODAY, 's', 1) };
  const model = fakeModel((url) => (url.includes('CNBC_a') ? 'low' : 'nothing'));
  await dailyCollect(db, TODAY, deps({ model: model.model, discover: fakeDiscover(found).discover }));

  const [tv, strategist, ceo] = await dailyJobs(db);
  expect(tv.status).toBe('awaiting_review');
  const drafts = await db.select().from(draft).where(eq(draft.jobId, tv.id));
  expect(drafts).toHaveLength(2);
  expect(drafts.every((d) => d.sampled)).toBe(true); // every low draft is in the spot-check
  expect([strategist.status, ceo.status]).toEqual(['published', 'published']); // nothing to review
  expect((await getOverview(db)).jobs.find((j) => j.jobId === tv.id)).toMatchObject({ day: TODAY, year: null });
});

it('stores a page read under another job for the same person as done, and never asks the model about it', async () => {
  const db = await setup();
  const x = clip('x1', YESTERDAY, 'ann anchor');
  const y = clip('y1', TODAY, 'ann anchor');
  const tomorrow = '2026-11-17';
  const m1 = fakeModel();
  await dailyCollect(db, TODAY, deps({ model: m1.model, discover: fakeDiscover({ [ANN_NOW]: [x] }).discover }));
  expect(m1.asked).toEqual([x.url]);

  // Tomorrow's job covers today and tomorrow, so discovery returns the page read today again.
  const m2 = fakeModel();
  const next = deps({ model: m2.model, discover: fakeDiscover({ [`ann-anchor|${TODAY}|${tomorrow}`]: [x, y] }).discover, now: () => new Date(`${tomorrow}T15:00:00Z`) });
  await dailyCollect(db, tomorrow, next);
  expect(m2.asked).toEqual([y.url]);
  const [, tomorrowTv] = (await dailyJobs(db)).filter((j) => j.feed === 'tv');
  const rows = await db.select().from(jobPage).where(eq(jobPage.jobId, tomorrowTv.id)).orderBy(asc(jobPage.id));
  expect(rows.map((r) => [r.url, r.done, r.text])).toEqual([
    [x.url, true, null],
    [y.url, true, null],
  ]);
  expect(await db.select().from(draft).where(and(eq(draft.jobId, tomorrowTv.id)))).toHaveLength(1);
});

it('does not let the year backfill read what a daily job already read, and a returned job reads only its own pages again', async () => {
  const db = await setup();
  const x = clip('x1', YESTERDAY, 'ann anchor');
  const y = clip('y1', TODAY, 'ann anchor');
  await dailyCollect(db, TODAY, deps({ model: fakeModel().model, discover: fakeDiscover({ [ANN_NOW]: [x] }).discover }));

  // The 2026 backfill job meets the same page in its November period.
  const [backfill] = await createJobs(db, ['tv'], [2026]);
  const m = fakeModel();
  const found = { 'ann-anchor|2026-11-01|2026-11-30': [x, y] };
  const result = await runBackfill(db, TODAY, deps({ model: m.model, discover: fakeDiscover(found).discover }));
  expect(result).toMatchObject({ status: 'ran' });
  expect(m.asked).toEqual([y.url]);

  // The backfill job is sent back (finalizeJob discarded its drafts): its own page is read again, the one a daily job read stays read.
  await db.update(draft).set({ status: 'discarded' }).where(eq(draft.jobId, backfill));
  await db.update(job).set({ status: 'returned', mistakes: [] }).where(eq(job.id, backfill));
  const again = fakeModel();
  await runBackfill(db, TODAY, deps({ model: again.model, discover: fakeDiscover(found).discover }));
  expect(again.asked).toEqual([y.url]);
});

it('leaves daily jobs to the daily collectors: runBackfill never picks one up', async () => {
  const db = await setup();
  const [daily] = await db.insert(job).values({ feed: 'tv', day: TODAY }).returning();
  const [year] = await createJobs(db, ['tv'], [2026]);
  const { calls, discover } = fakeDiscover({});
  const summary = await runBackfill(db, TODAY, deps({ model: fakeModel().model, discover }));
  if (summary.status !== 'ran') throw new Error('expected a run');
  expect(summary.jobs.map((j) => j.id)).toEqual([year]);
  expect(calls.some((k) => k.includes(`|${YESTERDAY}|${TODAY}`))).toBe(false);
  expect((await db.select().from(job).where(eq(job.id, daily.id)))[0]).toMatchObject({ status: 'queued', costSoFar: 0 });
});

/** The backfill job reads `x` for real, then the next daily job skips it; returns what the later tests need. */
async function backfillReadsThenDailySkips() {
  const db = await setup();
  const x = clip('x1', YESTERDAY, 'ann anchor');
  const found = { 'ann-anchor|2026-11-01|2026-11-30': [x] };
  const [backfill] = await createJobs(db, ['tv'], [2026]);
  const first = fakeModel();
  await runBackfill(db, TODAY, deps({ model: first.model, discover: fakeDiscover(found).discover }));
  expect(first.asked).toEqual([x.url]);
  const second = fakeModel();
  await dailyCollect(db, TODAY, deps({ model: second.model, discover: fakeDiscover({ [ANN_NOW]: [x] }).discover }));
  expect(second.asked).toEqual([]); // skipped: the backfill job read it
  const [daily] = (await dailyJobs(db)).filter((j) => j.feed === 'tv');
  expect((await db.select().from(jobPage).where(eq(jobPage.jobId, daily.id))).map((p) => [p.done, p.skipped])).toEqual([[true, true]]);
  return { db, x, found, backfill, daily };
}

/** What finalizeJob does to a job sent back: its unreviewed drafts are discarded. */
const sendBack = async (db: Db, jobId: number) => {
  await db.update(draft).set({ status: 'discarded' }).where(eq(draft.jobId, jobId));
  await db.update(job).set({ status: 'returned', mistakes: [] }).where(eq(job.id, jobId));
};
const live = (db: Db, jobId: number) => db.select().from(draft).where(and(eq(draft.jobId, jobId), isNotNull(draft.externalId)));

it('a returned backfill job reads a page again when the only other row for it was skipped, and stores it once', async () => {
  const { db, found, backfill } = await backfillReadsThenDailySkips();
  await sendBack(db, backfill);
  const again = fakeModel();
  await runBackfill(db, TODAY, deps({ model: again.model, discover: fakeDiscover(found).discover }));
  expect(again.asked).toHaveLength(1);
  expect(await live(db, backfill)).toHaveLength(1);
});

it('two returned jobs that both read a page: it is read again by exactly one of them, with no duplicate drafts', async () => {
  const { db, x, found, backfill, daily } = await backfillReadsThenDailySkips();
  // Both really read it (as when two jobs ran before either knew of the other).
  await db.update(jobPage).set({ skipped: false }).where(eq(jobPage.jobId, daily.id));
  await sendBack(db, backfill);
  await db.update(job).set({ status: 'returned' }).where(eq(job.id, daily.id));

  const viaDaily = fakeModel();
  await dailyCollect(db, TODAY, deps({ model: viaDaily.model, discover: fakeDiscover({ [ANN_NOW]: [x] }).discover }));
  expect(viaDaily.asked).toEqual([]); // starts over first: the backfill job's row counts as read, so it skips
  const viaBackfill = fakeModel();
  await runBackfill(db, TODAY, deps({ model: viaBackfill.model, discover: fakeDiscover(found).discover }));
  expect(viaBackfill.asked).toEqual([x.url]); // starts over second: the daily row is only a skip, so it reads
  expect(await live(db, backfill)).toHaveLength(1);
  expect(await live(db, daily.id)).toHaveLength(0);
});

it('a skipped row never makes a third job skip the page', async () => {
  const { db, x, backfill } = await backfillReadsThenDailySkips();
  await db.update(jobPage).set({ done: false }).where(eq(jobPage.jobId, backfill)); // nobody really read it any more
  await db.update(draft).set({ status: 'discarded', externalId: null }).where(eq(draft.jobId, backfill)); // and its drafts are gone
  const tomorrow = '2026-11-17';
  const third = fakeModel();
  await dailyCollect(db, tomorrow, deps({ model: third.model, discover: fakeDiscover({ [`ann-anchor|${TODAY}|${tomorrow}`]: [x] }).discover, now: () => new Date(`${tomorrow}T15:00:00Z`) }));
  expect(third.asked).toEqual([x.url]);
});

it('a job has a year or a day, never both', async () => {
  const db = await setup();
  await expect(db.insert(job).values({ feed: 'tv', year: 2026, day: TODAY })).rejects.toThrow();
});

it('with the list unapproved the daily collector touches no person job', async () => {
  const db = await setup();
  const { calls, discover } = fakeDiscover({ [ANN_NOW]: pages('ann-anchor', TODAY, 'a', 2) });
  const { model, asked } = fakeModel();
  const summary = await dailyCollect(db, TODAY, deps({ model, discover, peopleApproved: false }));
  expect(summary).toMatchObject({ status: 'ran', jobs: [], requests: 0, drafts: 0, peopleNotApproved: true });
  expect(calls).toEqual([]);
  expect(asked).toEqual([]);
  // The day's jobs exist (creating them is harmless) and are exactly as created.
  expect((await dailyJobs(db)).map((j) => [j.feed, j.status, j.cursor, j.costSoFar])).toEqual([
    ['tv', 'queued', null, 0],
    ['strategist', 'queued', null, 0],
    ['ceo', 'queued', null, 0],
  ]);
  expect(await usedOn(db, TODAY)).toBe(0);
});

it('with the list unapproved the backfill run through the same gate leaves a person job alone too', async () => {
  const db = await setup();
  const [year] = await createJobs(db, ['tv'], [2026]);
  const { calls, discover } = fakeDiscover({});
  const summary = await runBackfill(db, TODAY, deps({ model: fakeModel().model, discover, peopleApproved: false }));
  expect(summary).toMatchObject({ status: 'ran', jobs: [], peopleNotApproved: true });
  expect(calls).toEqual([]);
  expect((await db.select().from(job).where(eq(job.id, year)))[0]).toMatchObject({ status: 'queued', cursor: null, costSoFar: 0 });
});
