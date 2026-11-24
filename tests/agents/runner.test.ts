import { and, asc, eq, inArray, isNull, like } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { getOverview } from '../../src/admin/queries';
import { RequestBudget, recordUsage, usedOn } from '../../src/agents/budget';
import type { PageRef } from '../../src/agents/extract';
import { ModelAuthError, type ExtractionModel } from '../../src/agents/model';
import { createJobs, PAGES_PER_BATCH, retrySkipped, runBackfill, runJob, type RunDeps } from '../../src/agents/runner';
import { HOUSE_OUTLET } from '../../src/congress/normalize';
import { insertDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import type { JobStatus } from '../../src/core/types';
import type { Db } from '../../src/db/client';
import { asset, assetTicker, call, draft, job, jobPage, person, source } from '../../src/db/schema';
import type { DiscoverArgs, DiscoveryResult } from '../../src/discovery';
import { extractScannedFiling } from '../../src/feeds/congress-scanned';
import { nyDate } from '../../src/prices/calendar';
import { reviewDraft } from '../../src/review/review';
import { finalizeJob } from '../../src/review/sampling';
import { createTestDb } from '../helpers/db';

const TODAY = '2026-11-15';
const NOW = () => new Date(`${TODAY}T15:00:00Z`);
const QUOTE = 'i would buy apple here it is a great stock to own';

/** A television host whose active window covers the first three months of 2020: a tv job for 2020 has three units. */
const PAT: PersonConfig = {
  slug: 'pat-pundit',
  name: 'Pat Pundit',
  group: 'tv',
  role: 'Host',
  organization: 'Example TV',
  aliases: [],
  active_from: '2020-01-01',
  active_to: '2020-03-31',
};
const JAN = 'pat-pundit|2020-01-01|2020-01-31';
const FEB = 'pat-pundit|2020-02-01|2020-02-29';
const MAR = 'pat-pundit|2020-03-01|2020-03-31';

/** A caption clip as discovery returns it: on archive.org with its text, so nothing is fetched or archived. */
const clip = (id: string, day: string, who = 'pat pundit'): PageRef => ({
  url: `https://archive.org/details/CNBC_${id}`,
  publishedAt: day,
  text: `${id} now ${who} says ${QUOTE} for years`,
  outlet: 'CNBC',
  title: 'Example Show',
});
const clips = (prefix: string, day: string, n: number) => Array.from({ length: n }, (_, i) => clip(`${prefix}${i + 1}`, day));

type Found = PageRef[] | Pick<DiscoveryResult, 'pages' | 'errors'>;
/** A discovery that returns the pages listed for a unit (none for any other) and records the units asked for. */
function fakeDiscover(byUnit: Record<string, Found>, onCall: () => void = () => {}) {
  const calls: string[] = [];
  const discover = async (a: DiscoverArgs): Promise<DiscoveryResult> => {
    calls.push(`${a.person.slug}|${a.period.from}|${a.period.to}`);
    onCall();
    const found = byUnit[calls[calls.length - 1]] ?? [];
    return { sources: {}, truncated: false, ...(Array.isArray(found) ? { pages: found, errors: [] } : found) };
  };
  return { calls, discover };
}

type Answer = { confidence?: string; nothing?: true } | Error;
/** A model that finds one bullish Apple call on every page, unless `answer` says otherwise for the page's URL. */
function fakeModel(answer: (url: string) => Answer = () => ({})) {
  const asked: string[] = [];
  const systems: string[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      const url = /^Page URL: (.+)$/m.exec(req.user)![1];
      const date = /^Page date: (.+)$/m.exec(req.user)![1];
      asked.push(url);
      systems.push(req.system);
      const a = answer(url);
      if (a instanceof Error) throw a;
      const calls = a.nothing ? [] : [{ made_at: date, quote: QUOTE, confidence: a.confidence ?? 'high', direction: 'bullish', ticker: 'AAPL' }];
      return { json: { calls }, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  return { model, asked, systems };
}

async function setup(people: PersonConfig[] = [PAT]) {
  const db = await createTestDb();
  if (people.length > 0) await db.insert(person).values(people.map((p) => ({ slug: p.slug, name: p.name, group: p.group })));
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: aapl.id, ticker: 'AAPL' });
  return db;
}

/** Everything a run needs that is not under test; no test touches the network. */
const deps = (over: Partial<RunDeps> & Pick<RunDeps, 'model'>): RunDeps => ({
  people: [PAT],
  now: NOW,
  sleep: async () => {},
  fetchImpl: async () => {
    throw new Error('a test must not use the network');
  },
  budget: new RequestBudget(1000, 0),
  ...over,
});

const jobRow = async (db: Db, id: number) => (await db.select().from(job).where(eq(job.id, id)))[0];
const pagesOf = (db: Db, jobId: number) => db.select().from(jobPage).where(eq(jobPage.jobId, jobId)).orderBy(asc(jobPage.id));
const draftsOf = (db: Db, jobId: number) => db.select().from(draft).where(eq(draft.jobId, jobId)).orderBy(asc(draft.id));
const urls = (pages: PageRef[]) => pages.map((p) => p.url);

it('resumes from the saved cursor and pages after a crash, without duplicate drafts or a second request for a finished page', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 2);
  const feb = clips('b', '2020-02-10', 3);
  const mar = clips('c', '2020-03-10', 1);
  const found = { [JAN]: jan, [FEB]: feb, [MAR]: mar };

  const first = fakeDiscover(found);
  const crashing = fakeModel((url) => (url === feb[1].url ? new ModelAuthError('the process died here') : {}));
  await expect(runJob(db, jobId, deps({ model: crashing.model, discover: first.discover }))).rejects.toThrow('the process died here');

  expect(await jobRow(db, jobId)).toMatchObject({ status: 'running', cursor: { unit: 1 }, costSoFar: 2 });
  expect((await pagesOf(db, jobId)).map((p) => [p.url, p.done])).toEqual([
    [jan[0].url, true],
    [jan[1].url, true],
    [feb[0].url, false], // its draft is stored, but the crash came before its batch was saved
    [feb[1].url, false],
    [feb[2].url, false],
  ]);
  expect(await draftsOf(db, jobId)).toHaveLength(3);

  const second = fakeDiscover(found);
  const fine = fakeModel();
  expect(await runJob(db, jobId, deps({ model: fine.model, discover: second.discover }))).toBe('awaiting_review');

  expect(second.calls).toEqual([MAR]); // January and February are read from job_page, not searched for again
  expect(fine.asked).toEqual([feb[1].url, feb[2].url, mar[0].url]); // not feb[0]: it already has its draft
  const stored = await draftsOf(db, jobId);
  expect(stored).toHaveLength(6);
  expect(new Set(stored.map((d) => d.externalId)).size).toBe(6);
  expect(new Set(stored.map((d) => d.sourceId)).size).toBe(6);
  const pages = await pagesOf(db, jobId);
  expect(pages.every((p) => p.done && p.text === null)).toBe(true); // a finished page gives its text back
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'awaiting_review', cursor: { unit: 3 } });
});

it('after a crash, does not ask the model again about pages of a saved batch, even those it found nothing on', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', PAGES_PER_BATCH + 3);
  const { discover } = fakeDiscover({ [JAN]: jan });
  const crashAt = jan[PAGES_PER_BATCH + 1].url;
  const crashing = fakeModel((url) => (url === crashAt ? new ModelAuthError('the process died here') : { nothing: true }));
  await expect(runJob(db, jobId, deps({ model: crashing.model, discover }))).rejects.toThrow('the process died here');
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'running', cursor: { unit: 0 }, costSoFar: PAGES_PER_BATCH });

  const fine = fakeModel(() => ({ nothing: true }));
  expect(await runJob(db, jobId, deps({ model: fine.model, discover }))).toBe('published');
  expect(fine.asked).toEqual(urls(jan.slice(PAGES_PER_BATCH))); // only the batch the crash interrupted
});

it('stops at the request budget with status capped and its progress saved, and goes on from there', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 5);
  const { discover } = fakeDiscover({ [JAN]: jan });

  const short = fakeModel();
  expect(await runJob(db, jobId, deps({ model: short.model, discover, budget: new RequestBudget(3, 0) }))).toBe('capped');
  expect(short.asked).toEqual(urls(jan.slice(0, 3)));
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'capped', cursor: { unit: 0 }, costSoFar: 3, costCap: null });
  expect((await pagesOf(db, jobId)).map((p) => p.done)).toEqual([true, true, true, false, false]);
  expect(await draftsOf(db, jobId)).toHaveLength(3);

  const rest = fakeModel();
  expect(await runJob(db, jobId, deps({ model: rest.model, discover }))).toBe('awaiting_review');
  expect(rest.asked).toEqual(urls(jan.slice(3)));
  expect(await jobRow(db, jobId)).toMatchObject({ costSoFar: 5 });
  expect(await draftsOf(db, jobId)).toHaveLength(5);
});

it('saves a model failure as a paused job with the message in its cursor', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 3);
  const { discover } = fakeDiscover({ [JAN]: jan });
  const failing = fakeModel((url) => (url === jan[1].url ? new Error('example (model-x) request failed: HTTP 500') : {}));

  expect(await runJob(db, jobId, deps({ model: failing.model, discover }))).toBe('capped');
  expect(await jobRow(db, jobId)).toMatchObject({
    status: 'capped',
    cursor: { unit: 0, note: 'example (model-x) request failed: HTTP 500' },
    costSoFar: 1,
  });
  expect((await pagesOf(db, jobId)).map((p) => p.done)).toEqual([true, false, false]);
  expect((await getOverview(db)).jobs[0]).toMatchObject({ jobId, status: 'capped', note: 'example (model-x) request failed: HTTP 500' }); // the admin page shows it
});

it('marks the sample and waits for review when a job completes with drafts', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 3);
  const { discover } = fakeDiscover({ [JAN]: jan });
  const { model } = fakeModel((url) => (url === jan[0].url ? { confidence: 'low' } : {}));

  expect(await runJob(db, jobId, deps({ model, discover }))).toBe('awaiting_review');
  const stored = await draftsOf(db, jobId);
  expect(stored[0]).toMatchObject({ confidence: 'low', sampled: true, status: 'sampled' }); // every low draft is checked
  expect(stored.filter((d) => d.sampled)).toHaveLength(2); // and one of the two high ones (10%, rounded up)
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'awaiting_review', cursor: { unit: 3 } });

  // A job that is waiting for its review is left alone.
  const again = fakeModel();
  expect(await runJob(db, jobId, deps({ model: again.model, discover }))).toBe('awaiting_review');
  expect(again.asked).toEqual([]);
});

it('publishes a job at once when it completes with nothing to review', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const { discover } = fakeDiscover({ [JAN]: clips('a', '2020-01-10', 2) });
  const { model, asked } = fakeModel(() => ({ nothing: true }));

  expect(await runJob(db, jobId, deps({ model, discover }))).toBe('published');
  expect(asked).toHaveLength(2);
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'published', errorRate: 0, costSoFar: 2 });
});

it('reruns a returned job with its mistakes in the prompt and stores fresh drafts where the earlier ones were discarded', async () => {
  const pat = { ...PAT, active_to: '2020-01-31' }; // one unit
  const db = await setup([pat]);
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 12);
  const firstDiscover = fakeDiscover({ [JAN]: jan });
  expect(await runJob(db, jobId, deps({ model: fakeModel().model, discover: firstDiscover.discover, people: [pat] }))).toBe('awaiting_review');

  // The reviewer approves one sampled draft and rejects the other: half the sample is wrong, so the job comes back.
  const [approved, rejected] = (await draftsOf(db, jobId)).filter((d) => d.sampled);
  await reviewDraft(db, approved.id, 'approve', undefined, undefined, 'admin', [pat]);
  await reviewDraft(db, rejected.id, 'reject', undefined, 'Pat was quoting a guest', 'admin', [pat]);
  expect(await finalizeJob(db, jobId, [pat])).toBe('returned');
  const before = await draftsOf(db, jobId);
  expect(before.filter((d) => d.status === 'discarded')).toHaveLength(10);
  const kept = before.filter((d) => d.id === approved.id || d.id === rejected.id);
  const callsBefore = await db.select().from(call);
  expect(callsBefore).toHaveLength(1);

  const secondDiscover = fakeDiscover({ [JAN]: jan });
  const again = fakeModel();
  expect(await runJob(db, jobId, deps({ model: again.model, discover: secondDiscover.discover, people: [pat] }))).toBe('awaiting_review');

  // The clips' text was given back when they were finished, so the unit is searched for again.
  expect(secondDiscover.calls).toEqual([JAN]);
  // The two pages a person judged keep their drafts; the ten whose drafts were discarded are read again.
  const judged = await db.select({ url: source.url }).from(source).where(inArray(source.id, [approved.sourceId!, rejected.sourceId!]));
  expect([...again.asked].sort()).toEqual(urls(jan).filter((url) => !judged.some((j) => j.url === url)).sort());
  for (const system of again.systems) {
    expect(system).toContain('A reviewer corrected these answers from an earlier attempt');
    expect(system).toContain('Pat was quoting a guest');
  }

  const after = await draftsOf(db, jobId);
  const fresh = after.filter((d) => !before.some((b) => b.id === d.id));
  expect(fresh).toHaveLength(10);
  expect(fresh.every((d) => d.externalId !== null && (d.status === 'pending' || d.status === 'sampled'))).toBe(true);
  expect(fresh.filter((d) => d.sampled)).toHaveLength(1); // a new spot-check of the new drafts: 10% of 10
  // What a person decided is untouched: the published draft, the rejected one and the call.
  for (const was of kept) {
    const now = after.find((d) => d.id === was.id)!;
    expect(now).toMatchObject({ status: was.status, externalId: was.externalId, callId: was.callId, wrong: was.wrong });
    expect(was.sampled).toBe(true);
    expect(now.sampled).toBe(false); // the spot-check of the new attempt is a fresh one
  }
  expect(await db.select().from(call)).toEqual(callsBefore);
  // The discarded drafts stay as a record, without the external ids the fresh drafts now carry.
  expect(await db.select().from(draft).where(and(eq(draft.jobId, jobId), eq(draft.status, 'discarded'), isNull(draft.externalId)))).toHaveLength(10);
  const row = await jobRow(db, jobId);
  expect(row).toMatchObject({ status: 'awaiting_review', cursor: { unit: 1 } });
  expect(row.mistakes).toHaveLength(1);
});

it('keeps a unit for the next run when discovery fails for a source, and still reads the pages that came back', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 3);
  const broken = fakeDiscover({ [JAN]: { pages: jan.slice(0, 2), errors: [{ source: 'gdelt_tv:BLOOMBERG', message: 'GDELT answered 503' }] } });
  const first = fakeModel();
  const logged: string[] = [];

  expect(await runJob(db, jobId, deps({ model: first.model, discover: broken.discover, log: (m) => logged.push(m) }))).toBe('capped');
  expect(first.asked).toEqual(urls(jan.slice(0, 2)));
  expect(broken.calls).toEqual([JAN]); // the run stops at the unit it could not search fully
  const paused = await jobRow(db, jobId);
  expect(paused).toMatchObject({ status: 'capped', cursor: { unit: 0, retry: true }, costSoFar: 2 });
  expect((paused.cursor as { note: string }).note).toContain('gdelt_tv:BLOOMBERG: GDELT answered 503');
  expect(logged.join('\n')).toContain('GDELT answered 503');

  // A run that is out of time before it starts keeps the unit marked for another search.
  expect(await runJob(db, jobId, deps({ model: first.model, discover: broken.discover, stopAt: new Date(0) }))).toBe('capped');
  expect(await jobRow(db, jobId)).toMatchObject({ cursor: { unit: 0, retry: true } });
  expect(broken.calls).toEqual([JAN]);

  const mended = fakeDiscover({ [JAN]: jan });
  const second = fakeModel();
  expect(await runJob(db, jobId, deps({ model: second.model, discover: mended.discover }))).toBe('awaiting_review');
  expect(mended.calls).toEqual([JAN, FEB, MAR]); // January is searched again
  expect(second.asked).toEqual([jan[2].url]); // and only its new page is read
  expect(await draftsOf(db, jobId)).toHaveLength(3);
  expect((await jobRow(db, jobId)).cursor).toEqual({ unit: 3 });
});

it("builds a job's units from its feed's people by slug, inside their active window, and skips periods still to come", async () => {
  const person = (slug: string, group: PersonConfig['group'], active_from: string, active_to?: string): PersonConfig => ({
    slug,
    name: slug.replace('-', ' '),
    group,
    role: 'Host',
    organization: 'Example TV',
    aliases: [],
    active_from,
    ...(active_to ? { active_to } : {}),
  });
  const people = [
    person('zed-late', 'tv', '2026-10-15'),
    person('cal-ceo', 'ceo', '2012-01-01'),
    person('amy-early', 'tv', '2012-01-01', '2026-02-10'),
  ];
  const db = await setup(people);
  const [jobId] = await createJobs(db, ['tv'], [2026]);
  const { discover, calls } = fakeDiscover({});

  expect(await runJob(db, jobId, deps({ model: fakeModel().model, discover, people }))).toBe('published');
  expect(calls).toEqual([
    'amy-early|2026-01-01|2026-01-31',
    'amy-early|2026-02-01|2026-02-10',
    'zed-late|2026-10-15|2026-10-31',
    'zed-late|2026-11-01|2026-11-30', // today is 2026-11-15; December has not begun and is not searched
  ]);
});

/** A scanned filing as the Congress importer leaves it: an unparsed_filing draft with the listing year in its notes. */
async function scannedFiling(db: Db, docId: string, year: number, memberId: number) {
  const url = `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/${year}/${docId}.pdf`;
  return insertDraft(db, {
    feed: 'congress',
    kind: 'unparsed_filing',
    reason: 'scanned',
    sourceUrl: url,
    confidence: 'low',
    externalId: `house:${docId}`,
    personId: memberId,
    agentNotes: `Listed filer: Sample, Dana (CA12), filing year ${year}.`,
    source: { archivedUrl: `https://web.archive.org/web/20260101000000/${url}`, outlet: HOUSE_OUTLET, publishedAt: new Date(`${year}-03-10T16:00:00Z`) },
  });
}

const scannedRow = (year: number) => ({
  page: 1,
  owner_code: '',
  asset_name: 'Apple Inc. (AAPL)',
  ticker: 'AAPL',
  asset_type_code: 'ST',
  kind: 'P',
  trade_date: `${year}-02-12`,
  notified_date: '',
  amount_range: '$1,001 - $15,000',
  row_text: `Apple Inc. (AAPL) [ST] P 02/12/${year} $1,001 - $15,000`,
  unclear: false,
});

/** The real scanned-filing reader, with the PDF download and the page rendering replaced. */
const readScannedWith =
  (pages: number): NonNullable<RunDeps['readScanned']> =>
  (db, draftId, d) =>
    extractScannedFiling(db, draftId, {
      ...d,
      fetchPdf: async () => new Uint8Array([1]),
      render: async () => ({ pages: Array.from({ length: pages }, (_, i) => `data:image/png;base64,PAGE${i + 1}`), totalPages: pages }),
    });

it("reads a year's scanned filings through the scanned-filing reader and stamps the job on their drafts", async () => {
  const db = await setup([]);
  const [member] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
  const a = await scannedFiling(db, '8216001', 2014, member.id);
  const other = await scannedFiling(db, '8216002', 2015, member.id);
  const done = await scannedFiling(db, '8216003', 2014, member.id);
  await db.update(draft).set({ status: 'published' }).where(eq(draft.id, done));
  const d = await scannedFiling(db, '8216004', 2014, member.id);
  const [jobId] = await createJobs(db, ['congress_scanned'], [2014]);

  let requests = 0;
  const model: ExtractionModel = {
    async extract(req) {
      requests++;
      expect(req.images).toHaveLength(1);
      return { json: { rows: [scannedRow(2014)] }, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  expect(await runJob(db, jobId, deps({ model, readScanned: readScannedWith(1), people: [] }))).toBe('awaiting_review');

  expect(requests).toBe(2);
  const rows = await db.select().from(draft).where(like(draft.externalId, 'house:%:scan:%')).orderBy(asc(draft.id));
  expect(rows.map((r) => [r.externalId, r.jobId, r.status])).toEqual([
    ['house:8216001:scan:0', jobId, 'sampled'], // a scanned row is always low confidence, so always checked
    ['house:8216004:scan:0', jobId, 'sampled'],
  ]);
  const status = async (id: number) => (await db.select().from(draft).where(eq(draft.id, id)))[0].status;
  expect([await status(a), await status(d), await status(other)]).toEqual(['published', 'published', 'pending']);
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'awaiting_review', cursor: { unit: 3 }, costSoFar: 2 });
});

it('creates one job per feed and year, once', async () => {
  const db = await setup();
  const first = await createJobs(db, ['tv', 'ceo'], [2025, 2026]);
  expect(first).toHaveLength(4);
  expect(await createJobs(db, ['tv', 'ceo'], [2025, 2026])).toEqual(first);
  const more = await createJobs(db, ['tv', 'congress_scanned'], [2026]);
  expect(more).toHaveLength(2);
  expect(first).toContain(more[0]);
  const rows = await db.select().from(job);
  expect(rows).toHaveLength(5);
  expect(rows.every((r) => r.status === 'queued' && r.costCap === null)).toBe(true);
});

const setStatus = (db: Db, id: number, status: JobStatus) => db.update(job).set({ status }).where(eq(job.id, id));

it('runs returned jobs first, then paused ones, then queued ones, each newest year first', async () => {
  const db = await setup([]);
  const [tv21, st21, sc21, tv20, st20, sc20, ceo19, st15] = [
    ...(await createJobs(db, ['tv', 'strategist', 'congress_scanned'], [2021, 2020])),
    ...(await createJobs(db, ['ceo'], [2019])),
    ...(await createJobs(db, ['strategist'], [2015])),
  ];
  await setStatus(db, st15, 'returned');
  await setStatus(db, ceo19, 'capped');
  await setStatus(db, st20, 'running'); // a run that was cut off
  const [waiting] = await createJobs(db, ['ceo'], [2026]);
  await setStatus(db, waiting, 'awaiting_review'); // not the runner's to touch

  const summary = await runBackfill(db, TODAY, { model: fakeModel().model, peopleApproved: true, people: [], now: NOW });
  if (summary.status !== 'ran') throw new Error(`expected a run, got ${summary.status}`);
  expect(summary.jobs.map((j) => j.id)).toEqual([st15, st20, ceo19, tv21, st21, sc21, tv20, sc20]);
  expect(summary.jobs.every((j) => j.status === 'published')).toBe(true); // nobody is listed, so every job has nothing to do
  expect(summary).toMatchObject({ requests: 0, drafts: 0, stoppedBy: 'no_jobs_left' });
  expect((await jobRow(db, waiting)).status).toBe('awaiting_review');
});

const wholeYear = { ...PAT, active_from: '2012-01-01', active_to: undefined };

it("does not start once today's allowance is spent, and leaves the part reserved for the daily updates alone", async () => {
  const db = await setup([wholeYear]);
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const { discover, calls } = fakeDiscover({ [JAN]: clips('a', '2020-01-10', 8) });
  const { model, asked } = fakeModel();
  const run = () => runBackfill(db, TODAY, { model, discover, peopleApproved: true, people: [wholeYear], now: NOW });

  // The provisional limits: 400 a day, 100 of them kept for the daily collectors, so the backfill has 300.
  await recordUsage(db, TODAY, 295);
  const summary = await run();
  expect(summary).toMatchObject({ status: 'ran', requests: 5, drafts: 5, stoppedBy: 'allowance' });
  expect(asked).toHaveLength(5);
  expect(await usedOn(db, TODAY)).toBe(300);
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'capped', cursor: { unit: 0 }, costSoFar: 5 });

  expect(await run()).toEqual({ status: 'blocked_total_cap' });
  expect(asked).toHaveLength(5);
  expect(calls).toEqual([JAN]);
  expect(await usedOn(db, TODAY)).toBe(300);
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'capped', cursor: { unit: 0 }, costSoFar: 5 }); // untouched
});

it('caps what one job may use in a run, so a second job runs the same day', async () => {
  const db = await setup([wholeYear]);
  const ids = await createJobs(db, ['tv'], [2021, 2020, 2019]);
  const { discover } = fakeDiscover({
    'pat-pundit|2021-01-01|2021-01-31': clips('x', '2021-01-10', 5),
    [JAN]: clips('y', '2020-01-10', 5),
    'pat-pundit|2019-01-01|2019-01-31': clips('z', '2019-01-10', 5),
  });
  const summary = await runBackfill(db, TODAY, {
    model: fakeModel().model,
    discover,
    peopleApproved: true,
    people: [wholeYear],
    now: NOW,
    limits: { dailyRequests: 10, dailyReservedForUpdates: 2, requestsPerJobRun: 3 },
  });

  if (summary.status !== 'ran') throw new Error(`expected a run, got ${summary.status}`);
  expect(summary.jobs.map((j) => [j.id, j.requests, j.status, j.stopped])).toEqual([
    [ids[0], 3, 'capped', 'budget'],
    [ids[1], 3, 'capped', 'budget'],
    [ids[2], 2, 'capped', 'budget'], // what was left of the day: 8 - 3 - 3
  ]);
  expect(summary).toMatchObject({ requests: 8, drafts: 8, stoppedBy: 'allowance' });
  expect(await usedOn(db, TODAY)).toBe(8);
});

it('stops starting new units once the run has lasted its time', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  let clock = NOW().getTime();
  const { discover, calls } = fakeDiscover({}, () => (clock += 40_000)); // every search takes 40 seconds
  const summary = await runBackfill(db, TODAY, {
    model: fakeModel().model,
    discover,
    peopleApproved: true,
    people: [PAT],
    now: () => new Date(clock),
    limits: { backfillMaxMinutes: 1 },
  });

  expect(summary).toMatchObject({ status: 'ran', stoppedBy: 'time' });
  expect(calls).toEqual([JAN, FEB]);
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'capped', cursor: { unit: 2 } });
});

it('lets only one backfill run at a time', async () => {
  const db = await setup();
  await createJobs(db, ['tv'], [2020]);
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  let entered!: () => void;
  const started = new Promise<void>((resolve) => (entered = resolve));
  const slow = fakeDiscover({});
  const run = (discover: RunDeps['discover']) => runBackfill(db, TODAY, { model: fakeModel().model, discover, peopleApproved: true, people: [PAT], now: NOW });

  const first = run(async (a) => {
    entered();
    await gate;
    return slow.discover(a);
  });
  await started;
  expect(await run(slow.discover)).toEqual({ status: 'already_running' });
  expect(slow.calls).toEqual([]);

  open();
  expect(await first).toMatchObject({ status: 'ran', stoppedBy: 'no_jobs_left' });
  expect(await run(slow.discover)).toMatchObject({ status: 'ran' }); // the lock was given back
});

it('keeps the request ledger per New York day', async () => {
  const db = await setup();
  const lateEvening = nyDate(new Date('2026-11-15T03:30:00Z')); // 22:30 on the 14th in New York
  const nextMorning = nyDate(new Date('2026-11-15T13:30:00Z'));
  expect([lateEvening, nextMorning]).toEqual(['2026-11-14', '2026-11-15']);

  expect(await usedOn(db, lateEvening)).toBe(0);
  await recordUsage(db, lateEvening, 5);
  await recordUsage(db, lateEvening, 2);
  await recordUsage(db, nextMorning, 1);
  expect(await usedOn(db, lateEvening)).toBe(7);
  expect(await usedOn(db, nextMorning)).toBe(1);
});

const MEMBER: PersonConfig = {
  slug: 'sample-member',
  name: 'Sample Member',
  group: 'tv',
  role: 'Representative',
  organization: 'US House',
  aliases: [],
  active_from: '2012-01-01',
};

it('reads a filing again when a returned scanned job discarded all its rows, and leaves a filing with a kept row alone', async () => {
  const db = await setup([]);
  const [member] = await db.insert(person).values({ slug: MEMBER.slug, name: MEMBER.name, group: 'congress' }).returning();
  const a = await scannedFiling(db, '8216001', 2014, member.id);
  const b = await scannedFiling(db, '8216002', 2014, member.id);
  const [jobId] = await createJobs(db, ['congress_scanned'], [2014]);
  const model: ExtractionModel = {
    async extract() {
      return { json: { rows: [scannedRow(2014), scannedRow(2014)] }, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  const first = deps({ model, readScanned: readScannedWith(1), people: [MEMBER] });
  expect(await runJob(db, jobId, first)).toBe('awaiting_review');

  // The reviewer approves one row of filing B and rejects the other; filing A's rows were never sampled.
  const rowsOf = (prefix: string) => db.select().from(draft).where(like(draft.externalId, `${prefix}:scan:%`)).orderBy(asc(draft.id));
  const [b0, b1] = await rowsOf('house:8216002');
  await db.update(draft).set({ sampled: false, status: 'pending' }).where(like(draft.externalId, 'house:8216001:scan:%'));
  await reviewDraft(db, b0.id, 'approve', undefined, undefined, 'admin', [MEMBER]);
  await reviewDraft(db, b1.id, 'reject', undefined, 'Not a trade', 'admin', [MEMBER]);
  expect(await finalizeJob(db, jobId, [MEMBER])).toBe('returned');
  const aRows = await db.select().from(draft).where(and(eq(draft.jobId, jobId), eq(draft.status, 'discarded')));
  expect(aRows).toHaveLength(2);
  const bBefore = await rowsOf('house:8216002');
  const callsBefore = await db.select().from(call);
  expect(callsBefore).toHaveLength(1);

  const read: number[] = [];
  const readScanned: NonNullable<RunDeps['readScanned']> = (d, id, x) => {
    read.push(id);
    return readScannedWith(1)(d, id, x);
  };
  expect(await runJob(db, jobId, deps({ model, readScanned, people: [MEMBER] }))).toBe('awaiting_review');

  expect(read).toEqual([a]); // B has a decided row, so it is not read again
  const aNow = await rowsOf('house:8216001');
  expect(aNow.map((r) => [r.externalId, r.jobId, r.status])).toEqual([
    ['house:8216001:scan:0', jobId, 'sampled'],
    ['house:8216001:scan:1', jobId, 'sampled'],
  ]);
  const filing = async (id: number) => (await db.select().from(draft).where(eq(draft.id, id)))[0];
  const aFiling = await filing(a);
  expect(aFiling.status).toBe('published');
  expect(aFiling.agentNotes).toContain("Sent back for another reading after the job's spot-check failed.");
  expect(aFiling.agentNotes).toContain('Rows drafted by the scanned-filing reader: 2.'); // the history stays
  const bAfter = await rowsOf('house:8216002');
  expect(bAfter.map((r) => [r.id, r.status, r.externalId, r.callId, r.wrong])).toEqual(bBefore.map((r) => [r.id, r.status, r.externalId, r.callId, r.wrong]));
  expect((await filing(b)).agentNotes).not.toContain('Sent back');
  expect(await db.select().from(call)).toEqual(callsBefore);
  // the two discarded rows of the first attempt stay as a record, without their ids
  expect(await db.select().from(draft).where(and(eq(draft.jobId, jobId), eq(draft.status, 'discarded'), isNull(draft.externalId)))).toHaveLength(2);
});

/** A tv person with one unit (January 2020). */
const oneUnit = (slug: string): PersonConfig => ({ ...PAT, slug, name: slug, active_to: '2020-01-31' });

it('resumes at a saved unit by its key when a person before it has been removed from the list', async () => {
  const amy = oneUnit('amy-early');
  const pat = oneUnit('pat-pundit');
  const db = await setup([amy, pat]);
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const amyUnit = 'amy-early|2020-01-01|2020-01-31';
  const patUnit = 'pat-pundit|2020-01-01|2020-01-31';
  const found = { [amyUnit]: [clip('a1', '2020-01-10', 'amy-early')], [patUnit]: [clip('p1', '2020-01-10', 'pat-pundit')] };

  const first = deps({ model: fakeModel().model, discover: fakeDiscover(found).discover, people: [amy, pat], budget: new RequestBudget(1, 0) });
  expect(await runJob(db, jobId, first)).toBe('capped');
  expect((await jobRow(db, jobId)).cursor).toMatchObject({ unit: 1, key: patUnit });

  // Amy is removed: Pat is now unit 0, and index 1 points at nothing.
  const second = fakeDiscover(found);
  const model = fakeModel();
  expect(await runJob(db, jobId, deps({ model: model.model, discover: second.discover, people: [pat] }))).toBe('awaiting_review');
  expect(second.calls).toEqual([]); // Pat's pages were stored before the budget ran out
  expect(model.asked).toEqual(urls(found[patUnit]));
});

it('starts from the first unit when the saved unit key is no longer in the list', async () => {
  const amy = oneUnit('amy-early');
  const pat = oneUnit('pat-pundit');
  const db = await setup([amy, pat]);
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  await db.update(job).set({ status: 'capped', cursor: { unit: 1, key: 'ghost|2020-01-01|2020-01-31' } }).where(eq(job.id, jobId));
  const { discover, calls } = fakeDiscover({});
  expect(await runJob(db, jobId, deps({ model: fakeModel().model, discover, people: [amy, pat] }))).toBe('published');
  expect(calls).toEqual(['amy-early|2020-01-01|2020-01-31', 'pat-pundit|2020-01-01|2020-01-31']);
});

it('with the list unapproved the backfill run touches no tv, strategist or ceo job and still runs a congress_scanned job', async () => {
  const db = await setup();
  const ids = await createJobs(db, ['tv', 'strategist', 'ceo', 'congress_scanned'], [2020]);
  const [scanned] = await db.select().from(job).where(eq(job.feed, 'congress_scanned'));
  const before = await db.select().from(job).where(inArray(job.feed, ['tv', 'strategist', 'ceo']));
  const { discover, calls } = fakeDiscover({ [JAN]: clips('a', '2020-01-10', 3) });
  const { model, asked } = fakeModel();

  const summary = await runBackfill(db, TODAY, { model, discover, peopleApproved: false, people: [PAT], now: NOW });
  if (summary.status !== 'ran') throw new Error(`expected a run, got ${summary.status}`);
  expect(summary.jobs.map((j) => j.id)).toEqual([scanned.id]); // the scanned job had no filings, so it finished
  expect(summary.jobs[0].status).toBe('published');
  expect(summary.peopleNotApproved).toBe(true);
  expect(calls).toEqual([]);
  expect(asked).toEqual([]);
  expect(await db.select().from(job).where(inArray(job.feed, ['tv', 'strategist', 'ceo']))).toEqual(before); // status, cursor, budget as they were
  expect(ids).toHaveLength(4);
});

it('with the list approved the backfill runs the person jobs as before, and says nothing about an approval', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const { discover } = fakeDiscover({ [JAN]: clips('a', '2020-01-10', 2) });
  const summary = await runBackfill(db, TODAY, { model: fakeModel().model, discover, peopleApproved: true, people: [PAT], now: NOW });
  if (summary.status !== 'ran') throw new Error(`expected a run, got ${summary.status}`);
  expect(summary.jobs.map((j) => j.id)).toEqual([jobId]);
  expect(summary.requests).toBe(2);
  expect(summary.peopleNotApproved).toBeUndefined();
});

// A search that keeps failing: skipped after three different days.
const DAY = (n: number) => () => new Date(`2026-11-${String(n).padStart(2, '0')}T15:00:00Z`);
const failing = (pages: PageRef[] = []) => ({ pages, errors: [{ source: 'gdelt_tv:CNBC', message: 'GDELT answered 429' }] });
const cursorOf = async (db: Db, id: number) => (await jobRow(db, id)).cursor as Record<string, unknown>;

it('a unit whose search fails is retried on the next day, with tries 1 then 2', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const d = fakeDiscover({ [JAN]: failing() });
  expect(await runJob(db, jobId, deps({ model: fakeModel().model, discover: d.discover, now: DAY(10) }))).toBe('capped');
  expect(await cursorOf(db, jobId)).toMatchObject({ unit: 0, retry: true, tries: 1 });
  expect(await runJob(db, jobId, deps({ model: fakeModel().model, discover: d.discover, now: DAY(11) }))).toBe('capped');
  expect(await cursorOf(db, jobId)).toMatchObject({ unit: 0, retry: true, tries: 2 });
  expect(d.calls).toEqual([JAN, JAN]);
  expect((await jobRow(db, jobId)).skipped).toEqual([]);
});

it('two failing runs on the same New York day count as one try', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const d = fakeDiscover({ [JAN]: failing() });
  // 03:00 UTC on the 12th is still the 11th in New York, so these three runs are one day.
  for (const at of ['2026-11-11T15:00:00Z', '2026-11-11T20:00:00Z', '2026-11-12T03:00:00Z']) {
    await runJob(db, jobId, deps({ model: fakeModel().model, discover: d.discover, now: () => new Date(at) }));
  }
  expect(d.calls).toHaveLength(3);
  expect(await cursorOf(db, jobId)).toMatchObject({ unit: 0, retry: true, tries: 1 });
  expect((await jobRow(db, jobId)).skipped).toEqual([]);
});

it('on the third failing day the unit is skipped, recorded on the job with its key, note and day, and the job reads the next unit in the same run', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const feb = clips('b', '2020-02-10', 2);
  const d = fakeDiscover({ [JAN]: failing(), [FEB]: feb });
  for (const n of [10, 11]) await runJob(db, jobId, deps({ model: fakeModel().model, discover: d.discover, now: DAY(n) }));
  const m = fakeModel();
  expect(await runJob(db, jobId, deps({ model: m.model, discover: d.discover, now: DAY(12) }))).toBe('awaiting_review');
  expect(d.calls).toEqual([JAN, JAN, JAN, FEB, MAR]);
  expect(m.asked).toEqual(urls(feb));
  const row = await jobRow(db, jobId);
  expect(row.skipped).toEqual([{ key: JAN, note: expect.stringContaining('gdelt_tv:CNBC: GDELT answered 429'), day: '2026-11-12' }]);
  expect(row.cursor).toEqual({ unit: 3 });
});

it('a success resets tries; a failure at another unit starts its own count', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 1);
  await runJob(db, jobId, deps({ model: fakeModel().model, discover: fakeDiscover({ [JAN]: failing() }).discover, now: DAY(10) }));
  await runJob(db, jobId, deps({ model: fakeModel().model, discover: fakeDiscover({ [JAN]: failing() }).discover, now: DAY(11) }));
  expect(await cursorOf(db, jobId)).toMatchObject({ tries: 2 });
  // January now works; February fails: its count starts at one, not three.
  await runJob(db, jobId, deps({ model: fakeModel().model, discover: fakeDiscover({ [JAN]: jan, [FEB]: failing() }).discover, now: DAY(12) }));
  expect(await cursorOf(db, jobId)).toEqual({ unit: 1, key: FEB, retry: true, tries: 1, triedOn: '2026-11-12', note: expect.any(String) });
  expect((await jobRow(db, jobId)).skipped).toEqual([]);
});

it('pages that came back before the failure are still read on the skipping run', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 3);
  const first = fakeModel();
  const d = fakeDiscover({ [JAN]: failing(jan) });
  await runJob(db, jobId, deps({ model: first.model, discover: d.discover, now: DAY(10) }));
  await runJob(db, jobId, deps({ model: first.model, discover: d.discover, now: DAY(11) }));
  expect(first.asked).toEqual(urls(jan)); // read once, on the first day
  const third = fakeDiscover({ [JAN]: failing([...jan, clip('a4', '2020-01-12')]) });
  const m = fakeModel();
  await runJob(db, jobId, deps({ model: m.model, discover: third.discover, now: DAY(12) }));
  expect(m.asked).toEqual(['https://archive.org/details/CNBC_a4']);
  expect((await jobRow(db, jobId)).skipped).toHaveLength(1);
  expect((await pagesOf(db, jobId)).every((p) => p.done)).toBe(true);
});

it('a job with skipped units still finishes and is sampled and finalized as before', async () => {
  const pat = { ...PAT, active_to: '2020-01-31' };
  const db = await setup([pat]);
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const d = fakeDiscover({ [JAN]: failing(clips('a', '2020-01-10', 12)) });
  let status: JobStatus = 'queued';
  for (const n of [10, 11, 12]) status = await runJob(db, jobId, deps({ model: fakeModel().model, discover: d.discover, now: DAY(n), people: [pat] }));
  expect(status).toBe('awaiting_review');
  expect((await jobRow(db, jobId)).skipped).toHaveLength(1);
  expect((await draftsOf(db, jobId)).filter((x) => x.sampled).length).toBeGreaterThan(0);
});

it('a returned job that starts over clears its skipped list', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  await db.update(job).set({ status: 'returned', skipped: [{ key: JAN, note: 'x', day: '2026-11-12' }] }).where(eq(job.id, jobId));
  await runJob(db, jobId, deps({ model: fakeModel().model, discover: fakeDiscover({}).discover }));
  expect((await jobRow(db, jobId)).skipped).toEqual([]);
});

it('the admin queue row carries the skipped units', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  await db.update(job).set({ skipped: [{ key: JAN, note: 'x', day: '2026-11-12' }] }).where(eq(job.id, jobId));
  expect((await getOverview(db)).jobs[0].skipped).toEqual([{ key: JAN, note: 'x', day: '2026-11-12' }]);
});

it('--retry-skipped moves an unfinished job back to its earliest skipped unit and reads no page twice; a finished job is refused', async () => {
  const db = await setup();
  const [jobId] = await createJobs(db, ['tv'], [2020]);
  const jan = clips('a', '2020-01-10', 2);
  const feb = clips('b', '2020-02-10', 1);
  // January keeps failing (skipped on day 12) and March fails once, so the job is still paused at March.
  const bad = fakeDiscover({ [JAN]: failing(jan), [FEB]: feb, [MAR]: failing() });
  const first = fakeModel();
  for (const n of [10, 11, 12]) await runJob(db, jobId, deps({ model: first.model, discover: bad.discover, now: DAY(n) }));
  expect(await jobRow(db, jobId)).toMatchObject({ status: 'capped', skipped: [{ key: JAN }] });

  await expect(retrySkipped(db, 99999, [PAT])).rejects.toThrow('no job');
  const [done] = await createJobs(db, ['ceo'], [2020]);
  await db.update(job).set({ status: 'published' }).where(eq(job.id, done));
  await expect(retrySkipped(db, done, [PAT])).rejects.toThrow('create its year again');

  await retrySkipped(db, jobId, [PAT]);
  expect(await jobRow(db, jobId)).toMatchObject({ skipped: [], cursor: { unit: 0, key: JAN, retry: true } });
  const second = fakeModel();
  const good = fakeDiscover({ [JAN]: jan, [FEB]: feb, [MAR]: [] });
  expect(await runJob(db, jobId, deps({ model: second.model, discover: good.discover, now: DAY(13) }))).toBe('awaiting_review');
  expect(good.calls[0]).toBe(JAN); // January is searched again
  expect(second.asked).toEqual([]); // and no page is read twice
});
