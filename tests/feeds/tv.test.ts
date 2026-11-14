import { readFileSync } from 'node:fs';
import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import { extractCalls } from '../../src/agents/extract';
import type { ExtractionModel } from '../../src/agents/model';
import type { PersonConfig } from '../../src/core/people';
import { asset, assetTicker, draft, job, person, source } from '../../src/db/schema';
import { tvPeriods, tvSpec } from '../../src/feeds/tv';
import { createTestDb } from '../helpers/db';
import { pagesFetch } from '../helpers/agents';

const page = (name: string) => readFileSync(`tests/fixtures/feeds/tv/${name}`, 'utf8');
const pageUrl = (n: string) => `https://network.example.com/${n}`;

const MAX: PersonConfig = {
  slug: 'max-roe',
  name: 'Max Roe',
  group: 'tv',
  role: 'Market commentator',
  organization: 'Example Network',
  aliases: [],
  active_from: '2012-01-01',
};

const PAGES = Object.fromEntries(
  ['recap', 'general', 'company', 'conditional'].map((n) => [pageUrl(n), { body: page(`${n}.html`) }]),
);

const call = (over: Record<string, unknown> = {}) => ({
  made_at: '2025-03-11',
  quote: 'I still like it here, the order book keeps growing.',
  confidence: 'high',
  ticker: 'ACME',
  direction: 'bullish',
  ...over,
});

const RECAP_CALLS = [
  call(),
  call({ quote: 'I’d stay away from GLBX until margins stabilise.', ticker: 'GLBX', direction: 'bearish' }),
  call({ quote: 'I’m not adding here, the stock has run too far.', ticker: 'INTC1', direction: 'hold', confidence: 'medium' }),
];

async function run(pageName: string, calls: unknown[], period = tvPeriods(2025)[2]) {
  const db = await createTestDb();
  await db.insert(person).values({ slug: MAX.slug, name: MAX.name, group: 'tv' });
  const [{ id: jobId }] = await db.insert(job).values({ feed: 'tv', year: 2025 }).returning();
  const ids: Record<string, number> = {};
  for (const [ticker, name] of [
    ['ACME', 'Acme Robotics'],
    ['GLBX', 'Globex Foods'],
    ['INTC1', 'Initech Software'],
  ]) {
    const [a] = await db.insert(asset).values({ ticker, name, type: 'stock' }).returning();
    await db.insert(assetTicker).values({ assetId: a.id, ticker });
    ids[ticker] = a.id;
  }
  const [umbrella] = await db.insert(asset).values({ name: 'Umbrella Motors', type: 'stock' }).returning();
  ids.UMBRELLA = umbrella.id;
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
      spec: tvSpec,
      person: MAX,
      period,
      jobId,
      pages: [{ url: pageUrl(pageName) }],
      model,
      budget: new RequestBudget(10, 0),
      deps: { fetchImpl: web.fetchImpl, archive: async (u) => `https://web.archive.org/web/2025/${u}`, sleep: async () => {} },
    },
    db,
  );
  const rows = await db
    .select({ d: draft, s: source })
    .from(draft)
    .innerJoin(source, eq(source.id, draft.sourceId))
    .orderBy(asc(draft.id));
  return { summary, rows, ids, requests };
}

it('a recap with three calls gives three drafts with the right tickers and directions', async () => {
  const { summary, rows, ids } = await run('recap', RECAP_CALLS);
  expect(summary).toMatchObject({ drafts: 3, autoRejected: 0, invalid: 0, stopped: null });
  expect(rows.map((r) => [r.d.assetId, r.d.direction, r.d.type, r.d.status])).toEqual([
    [ids.ACME, 'bullish', 'stance', 'pending'],
    [ids.GLBX, 'bearish', 'stance', 'pending'],
    [ids.INTC1, 'hold', 'stance', 'pending'],
  ]);
  expect(rows.map((r) => r.d.confidence)).toEqual(['high', 'high', 'medium']);
  expect(rows.map((r) => r.d.feed)).toEqual(['tv', 'tv', 'tv']);
  expect(rows[0].d.madeAt?.toISOString().slice(0, 10)).toBe('2025-03-11');
  expect(rows[1].s.excerpt).toBe('I’d stay away from GLBX until margins stabilise.');
});

it('"still like it" is stored bullish and "stay away" bearish', async () => {
  const { rows } = await run('recap', RECAP_CALLS.slice(0, 2));
  expect(rows[0].s.excerpt).toContain('still like it');
  expect(rows[0].d.direction).toBe('bullish');
  expect(rows[1].s.excerpt).toContain('stay away');
  expect(rows[1].d.direction).toBe('bearish');
});

it('a segment with no specific stock gives no drafts', async () => {
  const { summary, rows, requests } = await run('general', []);
  expect(summary).toMatchObject({ pagesRead: 1, drafts: 0, invalid: 0 });
  expect(rows).toHaveLength(0);
  expect(requests).toHaveLength(1);
});

it('a company with no ticker is resolved by name', async () => {
  const { rows, ids } = await run('company', [
    call({
      made_at: '2025-03-12',
      quote: 'I would be a buyer of Umbrella Motors on any weakness from here.',
      ticker: undefined,
      company: 'Umbrella Motors',
    }),
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0].d).toMatchObject({ assetId: ids.UMBRELLA, direction: 'bullish', status: 'pending', reason: null, confidence: 'high' });
});

it('a call with neither ticker nor company keeps the draft as unresolved_asset, confidence low', async () => {
  const { rows } = await run('company', [
    call({ made_at: '2025-03-12', quote: 'I would be a buyer of Umbrella Motors on any weakness from here.', ticker: undefined }),
  ]);
  expect(rows[0].d).toMatchObject({ assetId: null, reason: 'unresolved_asset', confidence: 'low', direction: 'bullish' });
});

it('a conditional view is stored not_scorable: conditional', async () => {
  const { rows, ids } = await run('conditional', [
    call({
      made_at: '2025-03-13',
      quote: 'If ACME breaks above 150 I would buy it, but not before.',
      not_scorable_reason: 'conditional',
    }),
  ]);
  expect(rows[0].d).toMatchObject({ assetId: ids.ACME, notScorableReason: 'conditional', direction: 'bullish', status: 'pending' });
});

it('a malformed ticker or direction makes the call invalid', async () => {
  const { summary, rows } = await run('recap', [call({ ticker: 'acme corp' }), call({ direction: 'buy' })]);
  expect(summary).toMatchObject({ drafts: 0, invalid: 2 });
  expect(rows).toHaveLength(0);
});

it('the system prompt maps the usual phrases to sides', async () => {
  const { requests } = await run('general', []);
  expect(requests[0].system).toContain('still like it');
  expect(requests[0].system).toContain('stay away');
});

it('toDraft maps ticker, company and outlet', () => {
  expect(tvSpec.toDraft(call({ company: 'Acme Robotics', outlet: 'Example Network' }), MAX)).toMatchObject({
    type: 'stance',
    direction: 'bullish',
    ticker: 'ACME',
    assetName: 'Acme Robotics',
    source: { outlet: 'Example Network' },
  });
  expect(tvSpec.toDraft(call({ ticker: undefined }), MAX)).toMatchObject({ type: 'stance', direction: 'bullish' });
});

it('tvPeriods gives the 12 calendar months, leap years included', () => {
  const p = tvPeriods(2025);
  expect(p).toHaveLength(12);
  expect(p[0]).toEqual({ from: '2025-01-01', to: '2025-01-31' });
  expect(p[1]).toEqual({ from: '2025-02-01', to: '2025-02-28' });
  expect(p[11]).toEqual({ from: '2025-12-01', to: '2025-12-31' });
  expect(tvPeriods(2024)[1].to).toBe('2024-02-29');
  expect(tvPeriods(2000)[1].to).toBe('2000-02-29');
  expect(tvPeriods(2100)[1].to).toBe('2100-02-28');
});
