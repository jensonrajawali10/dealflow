import { readFileSync } from 'node:fs';
import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import { extractCalls } from '../../src/agents/extract';
import type { ExtractionModel } from '../../src/agents/model';
import type { PersonConfig } from '../../src/core/people';
import { call, changeLog, draft, job, person, source, thread } from '../../src/db/schema';
import { ceoPeriods, ceoSpec } from '../../src/feeds/ceo';
import { publishDraft } from '../../src/review/publish';
import { reviewDraft } from '../../src/review/review';
import { createTestDb } from '../helpers/db';
import { pagesFetch } from '../helpers/agents';

const page = (name: string) => readFileSync(`tests/fixtures/feeds/ceo/${name}`, 'utf8');
const pageUrl = (name: string) => `https://business.example.com/${name}`;

const PAT: PersonConfig = {
  slug: 'pat-quill',
  name: 'Pat Quill',
  group: 'ceo',
  role: 'Chief executive',
  organization: 'Example Motors',
  aliases: [],
  active_from: '2012-01-01',
};

const PAGES = Object.fromEntries(['launch-2019', 'moved-2020', 'vague'].map((n) => [pageUrl(n), { body: page(`${n}.html`) }]));

/** What the model returns for the 2019 investor-day page. */
const promised = (over: Record<string, unknown> = {}) => ({
  made_at: '2019-04-22',
  quote: 'We’ll launch the Orbit robotaxi service next year.',
  confidence: 'high',
  claim_text: 'Example Motors launches the Orbit robotaxi service.',
  claim_topic: 'robotaxi launch',
  resolution_test: 'The Orbit robotaxi service carries paying passengers by 2020-12-31.',
  deadline: '2020-12-31',
  deadline_moved: false,
  ...over,
});

/** What the model returns for the 2020 results page, where the launch date is pushed back. */
const moved = (over: Record<string, unknown> = {}) =>
  promised({
    made_at: '2020-04-29',
    quote: 'We now expect to launch the Orbit robotaxi service by the end of 2021.',
    resolution_test: 'The Orbit robotaxi service carries paying passengers by 2021-12-31.',
    deadline: '2021-12-31',
    deadline_moved: true,
    ...over,
  });

const cheaper = (over: Record<string, unknown> = {}) => ({
  made_at: '2019-07-24',
  quote: 'The Orbit sedan will get a lot cheaper in the coming months.',
  confidence: 'medium',
  claim_text: 'Example Motors cuts the price of the Orbit sedan.',
  claim_topic: 'sedan price cut',
  deadline_moved: false,
  ...over,
});

const Q2_2019 = ceoPeriods(2019)[1];
const Q3_2019 = ceoPeriods(2019)[2];
const Q2_2020 = ceoPeriods(2020)[1];

async function world() {
  const db = await createTestDb();
  await db.insert(person).values({ slug: PAT.slug, name: PAT.name, group: 'ceo' });
  const [{ id: jobId }] = await db.insert(job).values({ feed: 'ceo', year: 2019 }).returning();
  return { db, jobId };
}
type World = Awaited<ReturnType<typeof world>>;

/** Runs the real extractCalls on one saved page with a scripted model answer. */
async function collect(w: World, pageName: string, calls: unknown[], period: { from: string; to: string }) {
  const requests: { system: string }[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      requests.push(req);
      return { json: { calls }, usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  const web = pagesFetch(PAGES);
  const summary = await extractCalls(
    {
      spec: ceoSpec,
      person: PAT,
      period,
      jobId: w.jobId,
      pages: [{ url: pageUrl(pageName) }],
      model,
      budget: new RequestBudget(10, 0),
      deps: { fetchImpl: web.fetchImpl, archive: async (u) => `https://web.archive.org/web/2020/${u}`, sleep: async () => {} },
    },
    w.db,
  );
  return { summary, requests };
}

const drafts = (w: World) =>
  w.db.select({ d: draft, s: source }).from(draft).innerJoin(source, eq(source.id, draft.sourceId)).orderBy(asc(draft.id));
const calls = (w: World) => w.db.select().from(call).orderBy(asc(call.madeAt));
const day = (d: Date | null) => d?.toISOString().slice(0, 10);

/** Collects the 2019 promise and the 2020 statement that moves its date; returns the two draft ids. */
async function bothDrafts(w: World) {
  await collect(w, 'launch-2019', [promised()], Q2_2019);
  await collect(w, 'moved-2020', [moved()], Q2_2020);
  const [first, second] = await drafts(w);
  return { promisedDraft: first.d.id, movedDraft: second.d.id };
}

it('"we\'ll launch X next year" said 2019-04-22 → claim with deadline 2020-12-31 and a resolution test', async () => {
  const w = await world();
  const { summary, requests } = await collect(w, 'launch-2019', [promised({ claim_topic: '  Robotaxi   Launch ', outlet: 'Example Business Daily' })], Q2_2019);

  expect(summary).toMatchObject({ drafts: 1, autoRejected: 0, invalid: 0, stopped: null });
  const rows = await drafts(w);
  expect(rows).toHaveLength(1);
  expect(rows[0].d).toMatchObject({
    feed: 'ceo',
    kind: 'call',
    status: 'pending',
    type: 'claim',
    claimText: 'Example Motors launches the Orbit robotaxi service.',
    claimTopic: 'robotaxi launch',
    resolutionTest: 'The Orbit robotaxi service carries paying passengers by 2020-12-31.',
    deadline: '2020-12-31',
    deadlineMoved: false,
    notScorableReason: null,
    assetId: null,
    direction: null,
    reason: null,
    confidence: 'high',
  });
  expect(day(rows[0].d.madeAt)).toBe('2019-04-22');
  expect(rows[0].s).toMatchObject({ excerpt: 'We’ll launch the Orbit robotaxi service next year.', outlet: 'Example Business Daily' });
  expect(requests[0].system).toContain('"next year" means December 31 of the following year');
});

it('a vague claim with no deadline → not_scorable: untestable', async () => {
  const w = await world();
  // Once as the model should answer, once with the reason left out: a claim without a deadline can't be tested either way.
  await collect(w, 'vague', [cheaper({ not_scorable_reason: 'untestable' })], Q3_2019);
  const second = await world();
  await collect(second, 'vague', [cheaper()], Q3_2019);

  for (const rows of [await drafts(w), await drafts(second)]) {
    expect(rows).toHaveLength(1);
    expect(rows[0].d).toMatchObject({
      status: 'pending',
      type: 'claim',
      claimText: 'Example Motors cuts the price of the Orbit sedan.',
      claimTopic: 'sedan price cut',
      deadline: null,
      resolutionTest: null,
      notScorableReason: 'untestable',
      reason: null,
      confidence: 'medium',
    });
  }
});

it('a later claim moving the deadline marks the earlier claim false and links them', async () => {
  const w = await world();
  const { promisedDraft, movedDraft } = await bothDrafts(w);

  const first = await publishDraft(w.db, promisedDraft, [PAT]);
  const later = await publishDraft(w.db, movedDraft, [PAT]);

  const [a, b] = await calls(w);
  expect(a).toMatchObject({ id: first.callId, deadline: '2020-12-31', deadlineMoved: false, resolution: false, previousCallId: null });
  expect(b).toMatchObject({ id: later.callId, deadline: '2021-12-31', deadlineMoved: true, resolution: null, previousCallId: a.id });
  expect(b.threadId).toBe(a.threadId);
  expect(await w.db.select().from(thread)).toMatchObject([{ id: a.threadId, assetId: null, topic: 'robotaxi launch' }]);
  expect(await w.db.select().from(changeLog)).toMatchObject([
    { callId: a.id, field: 'resolution', oldValue: null, newValue: 'false', reason: 'Deadline moved by a later statement' },
  ]);
});

it('the same holds when the later claim is published first, as the backfill does', async () => {
  const w = await world();
  const { promisedDraft, movedDraft } = await bothDrafts(w);

  const later = await publishDraft(w.db, movedDraft, [PAT]);
  expect((await calls(w))[0]).toMatchObject({ id: later.callId, resolution: null, previousCallId: null });
  const first = await publishDraft(w.db, promisedDraft, [PAT]);

  const [a, b] = await calls(w);
  expect(a).toMatchObject({ id: first.callId, deadlineMoved: false, resolution: false, previousCallId: null });
  expect(b).toMatchObject({ id: later.callId, deadlineMoved: true, resolution: null, previousCallId: a.id });
  expect(await w.db.select().from(changeLog)).toMatchObject([
    { callId: a.id, field: 'resolution', oldValue: null, newValue: 'false', reason: 'Deadline moved by a later statement' },
  ]);
});

it('deadlineMoved survives the draft, a reviewer fix and the publish', async () => {
  const w = await world();
  await collect(w, 'moved-2020', [moved()], Q2_2020);
  const [{ d }] = await drafts(w);
  expect(d.deadlineMoved).toBe(true);

  await reviewDraft(w.db, d.id, 'fix', { resolutionTest: 'Paying passengers ride in an Orbit robotaxi by 2021-12-31.' }, undefined, 'admin', [PAT]);

  expect((await drafts(w))[0].d).toMatchObject({ status: 'published', deadlineMoved: true });
  expect(await calls(w)).toMatchObject([
    { deadlineMoved: true, resolutionTest: 'Paying passengers ride in an Orbit robotaxi by 2021-12-31.', claimTopic: 'robotaxi launch' },
  ]);
});

it('a claim with no text or topic, or a deadline that is not a date, is invalid', async () => {
  const w = await world();
  const { summary } = await collect(
    w,
    'launch-2019',
    [promised({ claim_text: undefined }), promised({ claim_topic: undefined }), promised({ deadline: 'next year' }), promised({ deadline_moved: 'no' })],
    Q2_2019,
  );
  expect(summary).toMatchObject({ drafts: 0, invalid: 4 });
  expect(await drafts(w)).toHaveLength(0);
});

it('toDraft gives a claim with a normalized topic of at most 60 characters and no asset', () => {
  const fields = ceoSpec.toDraft(moved({ claim_topic: `  Robotaxi\n LAUNCH  ${'x'.repeat(80)}`, outlet: ' Example Business Daily ' }), PAT);
  expect(fields).toEqual({
    type: 'claim',
    claimText: 'Example Motors launches the Orbit robotaxi service.',
    claimTopic: `robotaxi launch ${'x'.repeat(44)}`,
    resolutionTest: 'The Orbit robotaxi service carries paying passengers by 2021-12-31.',
    deadline: '2021-12-31',
    deadlineMoved: true,
    source: { outlet: 'Example Business Daily' },
  });
  expect(fields.claimTopic).toHaveLength(60);
  // A cut that lands on a space leaves no trailing space.
  expect(ceoSpec.toDraft(promised({ claim_topic: `${'y'.repeat(59)} launch` }), PAT).claimTopic).toBe('y'.repeat(59));
});

it('toDraft keeps the reason the model gave, and calls a claim without a deadline untestable', () => {
  expect(ceoSpec.toDraft(promised({ not_scorable_reason: 'conditional' }), PAT)).toMatchObject({
    notScorableReason: 'conditional',
    deadline: '2020-12-31',
  });
  expect(ceoSpec.toDraft(cheaper({ not_scorable_reason: 'vague' }), PAT).notScorableReason).toBe('vague');
  expect(ceoSpec.toDraft(cheaper(), PAT).notScorableReason).toBe('untestable');
  expect(ceoSpec.toDraft(promised(), PAT).notScorableReason).toBeUndefined();
  expect(ceoSpec.toDraft(promised({ deadline_moved: undefined }), PAT).deadlineMoved).toBe(false);
});

it('ceoPeriods gives the 4 calendar quarters', () => {
  expect(ceoPeriods(2019)).toEqual([
    { from: '2019-01-01', to: '2019-03-31' },
    { from: '2019-04-01', to: '2019-06-30' },
    { from: '2019-07-01', to: '2019-09-30' },
    { from: '2019-10-01', to: '2019-12-31' },
  ]);
  expect(ceoPeriods(2024)[0]).toEqual({ from: '2024-01-01', to: '2024-03-31' });
});
