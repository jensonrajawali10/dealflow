import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import { extractCalls, type FeedSpec, type PageRef } from '../../src/agents/extract';
import { RateLimitedError, type ExtractionModel } from '../../src/agents/model';
import type { PersonConfig } from '../../src/core/people';
import { asset, assetTicker, draft, job, person, source } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';
import { fixture, pagesFetch, type Answer } from '../helpers/agents';

const URL_A = 'https://wire.example.test/a';
const URL_B = 'https://wire.example.test/b';
const URL_C = 'https://wire.example.test/c';
const PERIOD = { from: '2024-01-01', to: '2024-12-31' };

const JANE: PersonConfig = {
  slug: 'jane-doe',
  name: 'Jane Doe',
  group: 'strategist',
  role: 'Chief equity strategist',
  organization: 'Example Securities',
  aliases: ['J. Doe'],
  active_from: '2012-01-01',
};

const QUOTE_SPX = "We're raising our S&P 500 target to 6,000 - earnings keep beating."; // straight marks; the page has curly ones
const QUOTE_AAPL = 'Doe also said she expected Apple shares to outperform over the next twelve months.';
const QUOTE_RATES = 'The Federal Reserve will cut rates twice before the year ends.';
const QUOTE_OIL = 'Oil will average above $90 next year.';

const spec: FeedSpec = {
  feed: 'strategist',
  system: 'You read articles and list the stock market calls a strategist made.',
  callSchema: {
    type: 'object',
    properties: {
      made_at: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      quote: { type: 'string', minLength: 1 },
      confidence: { type: 'string' },
      direction: { type: 'string', enum: ['bullish', 'bearish', 'hold'] },
      ticker: { type: ['string', 'null'] },
      asset_name: { type: ['string', 'null'] },
      not_scorable_reason: { type: ['string', 'null'] },
    },
    required: ['made_at', 'quote', 'confidence', 'direction'],
    additionalProperties: false,
  },
  toDraft(input) {
    const c = input as Record<string, string | null | undefined>;
    return {
      type: 'stance',
      direction: c.direction as 'bullish' | 'bearish' | 'hold',
      claimText: c.quote ?? undefined,
      notScorableReason: (c.not_scorable_reason ?? undefined) as 'vague' | undefined,
      ticker: c.ticker ?? undefined,
      assetName: c.asset_name ?? undefined,
    };
  },
};

const call = (over: Record<string, unknown> = {}) => ({
  made_at: '2024-06-14',
  quote: QUOTE_SPX,
  confidence: 'high',
  direction: 'bullish',
  asset_name: 'S&P 500',
  ...over,
});

type Scripted = { calls: unknown[] } | Error;
function fakeModel(...outputs: Scripted[]) {
  const requests: { system: string; user: string; schema: object }[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      requests.push(req);
      const out = outputs[requests.length - 1] ?? { calls: [] };
      if (out instanceof Error) throw out;
      return { json: out, usage: { inputTokens: 1000, outputTokens: 50 } };
    },
  };
  return { model, requests };
}

async function setup(pages: Record<string, Answer>, opts: { cap?: number; archiveFails?: (url: string, n: number) => boolean } = {}) {
  const db = await createTestDb();
  await db.insert(person).values({ slug: JANE.slug, name: JANE.name, group: 'strategist' });
  const [{ id: jobId }] = await db.insert(job).values({ feed: 'strategist', year: 2024 }).returning();
  const [spx] = await db.insert(asset).values({ name: 'S&P 500', type: 'index' }).returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: aapl.id, ticker: 'AAPL' });
  const web = pagesFetch(pages);
  const archived: string[] = [];
  const sleeps: number[] = [];
  const archive = async (url: string) => {
    archived.push(url);
    if (opts.archiveFails?.(url, archived.length)) throw new Error(`Save Page Now failed for ${url}`);
    return `https://web.archive.org/web/20240601000000/${url}`;
  };
  const deps = { fetchImpl: web.fetchImpl, archive, sleep: async (ms: number) => void sleeps.push(ms) };
  const budget = new RequestBudget(opts.cap ?? 100, 0);
  const run = (pagesToRead: (string | PageRef)[], model: ExtractionModel, extra: { mistakes?: unknown[]; budget?: RequestBudget } = {}) =>
    extractCalls(
      {
        spec,
        person: JANE,
        period: PERIOD,
        jobId,
        pages: pagesToRead.map((p) => (typeof p === 'string' ? { url: p } : p)),
        model,
        budget: extra.budget ?? budget,
        mistakes: extra.mistakes,
        deps,
      },
      db,
    );
  const rows = () =>
    db
      .select({ d: draft, s: source })
      .from(draft)
      .innerJoin(source, eq(source.id, draft.sourceId))
      .orderBy(asc(draft.id));
  return { db, run, rows, web, archived, sleeps, budget, jobId, spx, aapl };
}

const ARTICLES: Record<string, Answer> = {
  [URL_A]: { body: fixture('article-a.html') },
  [URL_B]: { body: fixture('article-b.html') },
  [URL_C]: { body: fixture('article-c.html') },
};

it('stores quotes found on the page as pending drafts, with their source, snippet and asset', async () => {
  const t = await setup(ARTICLES);
  const { model, requests } = fakeModel({
    calls: [call(), call({ quote: QUOTE_AAPL, asset_name: null, ticker: 'AAPL', confidence: 'medium' })],
  });
  const result = await t.run([{ url: URL_A, publishedAt: '2024-06-14' }], model);

  expect(result).toEqual({
    pagesRead: 1,
    pagesSkipped: {},
    drafts: 2,
    autoRejected: 0,
    invalid: 0,
    stopped: null,
    nextPage: 1,
  });
  expect(requests).toHaveLength(1);
  expect(t.budget.used).toBe(1);
  expect(t.budget.tokens).toEqual({ input: 1000, output: 50 });

  const [personRow] = await t.db.select().from(person);
  const rows = await t.rows();
  expect(rows).toHaveLength(2);
  const [first, second] = rows;
  expect(first.d).toMatchObject({
    feed: 'strategist',
    kind: 'call',
    status: 'pending',
    jobId: t.jobId,
    personId: personRow.id,
    assetId: t.spx.id,
    type: 'stance',
    direction: 'bullish',
    confidence: 'high',
    reason: null,
    externalId: expect.stringMatching(/^ai:strategist:jane-doe:[0-9a-f]{16}:0$/),
  });
  expect(first.d.madeAt?.toISOString().slice(0, 10)).toBe('2024-06-14');
  expect(first.d.fetchedTextSnippet).toContain('S&P 500 target to 6,000');
  expect(first.s).toMatchObject({
    url: URL_A,
    archivedUrl: `https://web.archive.org/web/20240601000000/${URL_A}`,
    outlet: 'wire.example.test',
    excerpt: QUOTE_SPX,
  });
  expect(first.s.publishedAt?.toISOString().slice(0, 10)).toBe('2024-06-14');
  expect(second.d).toMatchObject({ status: 'pending', assetId: t.aapl.id, confidence: 'medium' });
  expect(second.d.externalId).toMatch(/:1$/);
  expect(second.d.externalId!.split(':')[3]).toBe(first.d.externalId!.split(':')[3]); // same page, same hash
});

it('a quote that is not on the page is stored auto_rejected and counted', async () => {
  const t = await setup(ARTICLES);
  const wrongWord = QUOTE_SPX.replace('beating', 'falling');
  const { model } = fakeModel({
    calls: [call({ quote: wrongWord }), call({ quote: 'Doe predicted a crash that the page never mentions.' }), call()],
  });
  const result = await t.run([URL_A], model);

  expect(result).toMatchObject({ drafts: 3, autoRejected: 2, invalid: 0 });
  const rows = await t.rows();
  expect(rows.map((r) => r.d.status)).toEqual(['auto_rejected', 'auto_rejected', 'pending']);
  expect(rows[0].d.fetchedTextSnippet).toBeNull();
  expect(rows[0].s.excerpt).toBe(wrongWord);
  expect(rows[2].d.fetchedTextSnippet).not.toBeNull();
});

it('an unreadable page (403, too short, not HTML) is skipped with its reason and costs no model request', async () => {
  const t = await setup({
    'https://wire.example.test/403': { status: 403, body: 'Forbidden' },
    'https://wire.example.test/short': { body: fixture('short.html') },
    'https://wire.example.test/pdf': { body: '%PDF-1.7 Jane Doe', type: 'application/pdf' },
    'https://wire.example.test/gone': new Error('connection reset'),
  });
  const { model, requests } = fakeModel();
  const result = await t.run(
    ['403', 'short', 'pdf', 'gone'].map((p) => `https://wire.example.test/${p}`),
    model,
  );

  expect(result.pagesSkipped).toEqual({ http_403: 1, too_short: 1, not_html: 1, network: 1 });
  expect(result).toMatchObject({ pagesRead: 0, drafts: 0, stopped: null, nextPage: 4 });
  expect(requests).toHaveLength(0);
  expect(t.budget.used).toBe(0);
  expect(await t.rows()).toHaveLength(0);
  expect(t.archived).toHaveLength(0);
});

it('a page that never mentions the person costs no model request', async () => {
  const t = await setup({ 'https://wire.example.test/h': { body: fixture('no-mention.html') } });
  const { model, requests } = fakeModel();
  const result = await t.run(['https://wire.example.test/h'], model);
  expect(result.pagesSkipped).toEqual({ no_mention: 1 });
  expect(requests).toHaveLength(0);
  expect(t.budget.used).toBe(0);
});

it('an alias counts as a mention', async () => {
  const body = fixture('article-a.html').replace(/Jane Doe/g, 'J. Doe');
  const t = await setup({ [URL_A]: { body } });
  const { model, requests } = fakeModel({ calls: [] });
  await t.run([URL_A], model);
  expect(requests).toHaveLength(1);
});

it('made_at outside the period, a schema violation and a 3-sentence quote are counted invalid and not stored', async () => {
  const t = await setup(ARTICLES);
  const { model } = fakeModel({
    calls: [
      call({ made_at: '2019-03-01' }), // outside the period
      call({ made_at: '2025-01-02' }), // outside the period
      { made_at: '2024-06-14', confidence: 'high', direction: 'bullish' }, // no quote
      call({ direction: 'sideways' }), // not in the enum
      call({ quote: 'Doe liked stocks. She liked bonds. She liked gold too.' }), // 3 sentences
      call(), // the one good call
    ],
  });
  const result = await t.run([URL_A], model);

  expect(result).toMatchObject({ invalid: 5, drafts: 1, autoRejected: 0 });
  const rows = await t.rows();
  expect(rows).toHaveLength(1);
  expect(rows[0].d.externalId).toMatch(/:5$/); // the index in the model's own list
});

it('a model answer that is not { calls: [...] } skips the page but still counts the request', async () => {
  const t = await setup(ARTICLES);
  const bad = fakeModel({ nope: true } as unknown as { calls: unknown[] });
  const result = await t.run([URL_A], bad.model);
  expect(result.pagesSkipped).toEqual({ bad_model_output: 1 });
  expect(t.budget.used).toBe(1);
  expect(await t.rows()).toHaveLength(0);
});

it('the budget stops the run before the next page and reports where to resume', async () => {
  const t = await setup(ARTICLES, { cap: 2 });
  const { model, requests } = fakeModel(
    { calls: [call()] },
    { calls: [call({ quote: QUOTE_RATES, asset_name: null, ticker: null })] },
    { calls: [call({ quote: QUOTE_OIL })] },
  );
  const first = await t.run([URL_A, URL_B, URL_C], model);
  expect(first).toMatchObject({ stopped: 'budget', nextPage: 2, drafts: 2, pagesRead: 2 });
  expect(requests).toHaveLength(2);
  expect(t.budget.exhausted).toBe(true);
  expect(await t.rows()).toHaveLength(2);

  // tomorrow: a fresh allowance, resuming from nextPage
  const next = await t.run([URL_C], model, { budget: new RequestBudget(2, 0) });
  expect(next).toMatchObject({ stopped: null, nextPage: 1, drafts: 1 });
  expect(await t.rows()).toHaveLength(3);
});

it('a RateLimitedError stops the run with nothing half-written and the same resume point', async () => {
  const t = await setup(ARTICLES);
  const { model } = fakeModel({ calls: [call()] }, new RateLimitedError('daily allowance spent'));
  const result = await t.run([URL_A, URL_B, URL_C], model);

  expect(result).toMatchObject({ stopped: 'rate_limited', nextPage: 1, drafts: 1, pagesRead: 2 });
  const rows = await t.rows();
  expect(rows).toHaveLength(1);
  expect(rows[0].s.url).toBe(URL_A);
  expect(t.archived).toEqual([URL_A]); // nothing archived for the page that was cut off
  expect(t.budget.used).toBe(1); // the failed request is not counted as a used request
});

it('rerunning the same pages adds no drafts', async () => {
  const t = await setup(ARTICLES);
  const script = [{ calls: [call()] }, { calls: [call({ quote: QUOTE_RATES, asset_name: null })] }];
  const first = await t.run([URL_A, URL_B], fakeModel(...script).model);
  expect(first.drafts).toBe(2);

  const again = fakeModel(...script);
  const second = await t.run([URL_A, URL_B], again.model);
  expect(second).toMatchObject({ drafts: 0, pagesRead: 0, pagesSkipped: { already_done: 2 } });
  expect(again.requests).toHaveLength(0);
  expect(await t.rows()).toHaveLength(2);
  expect(t.archived).toHaveLength(2);
});

it('mistakes from a returned job are in the system prompt', async () => {
  const t = await setup(ARTICLES);
  const mistakes = Array.from({ length: 12 }, (_, i) => ({ field: 'direction', was: 'bullish', now: 'bearish', note: `mistake-number-${i}` }));
  const { model, requests } = fakeModel({ calls: [] });
  await t.run([URL_A], model, { mistakes });

  const { system, user, schema } = requests[0];
  expect(system).toContain(spec.system);
  expect(system).toContain('mistake-number-0');
  expect(system).toContain('mistake-number-9');
  expect(system).not.toContain('mistake-number-10'); // up to 10
  expect(system).toMatch(/exact quote/i);
  expect(user).toContain('Jane Doe');
  expect(user).toContain('J. Doe');
  expect(user).toContain('2024-01-01');
  expect(user).toContain('2024-12-31');
  expect(user).toContain(URL_A);
  expect(user).toContain('Jane Doe, chief equity strategist');
  expect(schema).toMatchObject({ type: 'object', properties: { calls: { type: 'array', items: spec.callSchema } } });
});

it('page text over the limit is cut around the mentions of the person', async () => {
  const filler = Array.from({ length: 900 }, (_, i) => `<p>Paragraph ${i}: markets moved sideways today as traders waited for the next batch of economic data and company results.</p>`).join('\n');
  const body = `<html><head><title>Long</title></head><body><article>${filler}<p>Late in the day Jane Doe said something about the market that matters here.</p>${filler}</article></body></html>`;
  const t = await setup({ [URL_A]: { body } });
  const { model, requests } = fakeModel({ calls: [] });
  await t.run([URL_A], model);

  expect(requests[0].user).toContain('Jane Doe said something about the market');
  expect(requests[0].user.length).toBeLessThan(40_000 + 3_000);
});

it('an unresolved asset keeps the draft with confidence low and reason unresolved_asset', async () => {
  const t = await setup(ARTICLES);
  const { model } = fakeModel({ calls: [call({ asset_name: null, ticker: 'ZZZZ', confidence: 'high' })] });
  const result = await t.run([URL_A], model);

  expect(result.drafts).toBe(1);
  const [row] = await t.rows();
  expect(row.d).toMatchObject({ assetId: null, reason: 'unresolved_asset', confidence: 'low', status: 'pending' });
});

it('a confidence other than high, medium or low is stored as low', async () => {
  const t = await setup(ARTICLES);
  const { model } = fakeModel({ calls: [call({ confidence: 'very sure' })] });
  await t.run([URL_A], model);
  expect((await t.rows())[0].d.confidence).toBe('low');
});

it('a not-scorable statement is kept as a draft with its reason', async () => {
  const t = await setup(ARTICLES);
  const { model } = fakeModel({ calls: [call({ quote: QUOTE_AAPL, asset_name: null, not_scorable_reason: 'vague' })] });
  await t.run([URL_A], model);
  const [row] = await t.rows();
  expect(row.d).toMatchObject({ notScorableReason: 'vague', status: 'pending', reason: null });
});

it('a listed person with no row in the person table is an error that points to the people sync', async () => {
  const t = await setup(ARTICLES);
  await t.db.delete(person);
  await expect(t.run([URL_A], fakeModel({ calls: [call()] }).model)).rejects.toThrow(/people sync/i);
});

it('the archive is called once per page that stored a draft, 5 s apart; a failed archive skips the page; three in a row stop the run', async () => {
  // once per page, 5 s apart, and not for a page that stored nothing
  const t = await setup(ARTICLES);
  const { model } = fakeModel(
    { calls: [call(), call({ quote: QUOTE_AAPL, asset_name: null, ticker: 'AAPL' })] },
    { calls: [] },
    { calls: [call({ quote: QUOTE_OIL })] },
  );
  await t.run([URL_A, URL_B, URL_C], model);
  expect(t.archived).toEqual([URL_A, URL_C]); // one call for page A's two drafts; none for B
  expect(t.sleeps.filter((ms) => ms === 5000)).toHaveLength(1);

  // a failed archive skips the page and stores nothing for it; the run goes on
  const f = await setup(ARTICLES, { archiveFails: (url) => url === URL_B });
  const fm = fakeModel(
    { calls: [call()] },
    { calls: [call({ quote: QUOTE_RATES })] },
    { calls: [call({ quote: QUOTE_OIL })] },
  );
  const result = await f.run([URL_A, URL_B, URL_C], fm.model);
  expect(result).toMatchObject({ drafts: 2, pagesSkipped: { archive_failed: 1 }, stopped: null });
  expect((await f.rows()).map((r) => r.s.url)).toEqual([URL_A, URL_C]);
  expect(f.sleeps.filter((ms) => ms === 5000)).toHaveLength(2);

  // three failures in a row stop the run with a clear error; nothing of those pages is stored
  const g = await setup({ ...ARTICLES, 'https://wire.example.test/d': { body: fixture('article-a.html') } }, { archiveFails: () => true });
  const gm = fakeModel(
    { calls: [call()] },
    { calls: [call({ quote: QUOTE_RATES })] },
    { calls: [call({ quote: QUOTE_OIL })] },
    { calls: [call()] },
  );
  await expect(g.run([URL_A, URL_B, URL_C, 'https://wire.example.test/d'], gm.model)).rejects.toThrow(/Save Page Now.*3 pages in a row/);
  expect(await g.rows()).toHaveLength(0);
  expect(g.archived).toHaveLength(3);
});
