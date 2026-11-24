import { eq } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { resolveAsset } from '../../src/core/assets';
import { asset, assetTicker, call, person, prices } from '../../src/db/schema';
import { assetIdsInUse, loadPrices, summarizePriceLoad, syncAssetsConfig } from '../../src/prices/load';
import { HttpError } from '../../src/prices/providers/http';
import type { PriceBar, PriceProvider } from '../../src/prices/providers/types';
import { createTestDb } from '../helpers/db';

function fake(bars: Record<string, PriceBar[]>) {
  const calls: { symbol: string; from: string; to: string }[] = [];
  const provider: PriceProvider = {
    async daily(symbol, from, to) {
      calls.push({ symbol, from, to });
      return (bars[symbol] ?? []).filter((b) => b.date >= from && b.date <= to);
    },
  };
  return { provider, calls };
}
const bar = (date: string, close: number, adjClose = close, adjusted = true): PriceBar => ({ date, close, adjClose, adjusted });
const unadjusted = (date: string, close: number): PriceBar => bar(date, close, close, false);

test('syncAssetsConfig upserts by slug, links proxies and adds SPY asset_ticker once', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  await syncAssetsConfig(db);
  const all = await db.select().from(asset);
  expect(all).toHaveLength(10);
  const sp = all.find((a) => a.slug === 'sp500')!;
  const spy = all.find((a) => a.slug === 'spy')!;
  expect(sp.levelSymbol).toBe('GSPC.INDX');
  expect(sp.returnProxyAssetId).toBe(spy.id);
  expect(spy.returnSymbol).toBe('SPY.US');
  expect(all.find((a) => a.slug === 'us-10y-yield')!.levelSymbol).toBe('FRED:DGS10');
  const tickers = await db.select().from(assetTicker);
  expect(tickers.filter((t) => t.ticker === 'SPY')).toHaveLength(1);
  expect(tickers).toHaveLength(4); // SPY, QQQ, DIA, USO
  expect((await resolveAsset(db, { ticker: 'SPY', on: '2024-01-02' }))?.id).toBe(spy.id);
});

test('loadPrices inserts bars for SPY, called assets and proxies; a second run inserts 0', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const all = await db.select().from(asset);
  const id = (slug: string) => all.find((a) => a.slug === slug)!.id;
  const [p] = await db.insert(person).values({ slug: 'p', name: 'P', group: 'tv' }).returning();
  const madeAt = new Date('2020-01-02T15:00:00Z');
  await db.insert(call).values({ personId: p.id, assetId: id('sp500'), madeAt, type: 'stance' });
  await db.insert(call).values({ personId: p.id, assetId: id('us-10y-yield'), madeAt, type: 'stance' });

  const main = fake({
    'SPY.US': [bar('2012-01-03', 127.5, 105.1), bar('2012-01-04', 127.7, 105.3)],
    'GSPC.INDX': [bar('2012-01-03', 1277), bar('2012-01-04', 1277.3)],
  });
  const fred = fake({ 'FRED:DGS10': [bar('2012-01-03', 1.97)] });
  const deps = { provider: main.provider, fred: fred.provider };
  const first = await loadPrices(db, deps, { until: '2012-01-10' });
  expect(first.inserted).toBe(5);
  expect(main.calls.map((c) => c.symbol)).toContain('GSPC.INDX');
  expect(main.calls.find((c) => c.symbol === 'SPY.US')!.from).toBe('2011-12-01');
  const spyRows = await db.select().from(prices).where(eq(prices.assetId, id('spy')));
  expect(spyRows).toHaveLength(2);
  expect(spyRows.find((r) => r.date === '2012-01-03')).toMatchObject({ close: 127.5, adjClose: 105.1 });

  const second = await loadPrices(db, deps, { until: '2012-01-10' });
  expect(second.inserted).toBe(0);
  expect(main.calls.filter((c) => c.symbol === 'SPY.US').at(-1)!.from).toBe('2012-01-04'); // one-day overlap
});

test('with no calls, loadPrices requests every config asset', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const main = fake({});
  const fred = fake({});
  await loadPrices(db, { provider: main.provider, fred: fred.provider }, { until: '2012-01-10' });
  expect(main.calls.map((c) => c.symbol).sort()).toEqual(
    ['GSPC.INDX', 'NDX.INDX', 'DJI.INDX', 'BTC-USD.CC', 'SPY.US', 'QQQ.US', 'DIA.US', 'USO.US'].sort(),
  );
  expect(fred.calls.map((c) => c.symbol).sort()).toEqual(['FRED:DCOILWTICO', 'FRED:DGS10']);
  expect([...main.calls, ...fred.calls].every((c) => c.from === '2011-12-01')).toBe(true);
});

test('an unchanged overlap day fetches only new rows and rewrites nothing', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const all = await db.select().from(asset);
  const spyId = all.find((a) => a.slug === 'spy')!.id;
  const day1 = [bar('2012-01-03', 127.5, 105.1), bar('2012-01-04', 127.7, 105.3)];
  await loadPrices(db, { provider: fake({ 'SPY.US': day1 }).provider, fred: fake({}).provider }, { until: '2012-01-04' });
  const main = fake({ 'SPY.US': [...day1, bar('2012-01-05', 128, 105.6)] });
  const r = await loadPrices(db, { provider: main.provider, fred: fake({}).provider }, { until: '2012-01-05' });
  expect(r.inserted).toBe(1);
  const spyCalls = main.calls.filter((c) => c.symbol === 'SPY.US');
  expect(spyCalls.map((c) => c.from)).toEqual(['2012-01-04']);
  expect(await db.select().from(prices).where(eq(prices.assetId, spyId))).toHaveLength(3);
});

test('a changed overlap adjClose triggers a full refetch that updates old rows', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const all = await db.select().from(asset);
  const spyId = all.find((a) => a.slug === 'spy')!.id;
  const old = [bar('2012-01-03', 127.5, 105.1), bar('2012-01-04', 127.7, 105.3)];
  await loadPrices(db, { provider: fake({ 'SPY.US': old }).provider, fred: fake({}).provider }, { until: '2012-01-04' });
  // A dividend re-adjusts the whole history, and one new day arrives.
  const main = fake({
    'SPY.US': [bar('2012-01-03', 127.5, 104.0), bar('2012-01-04', 127.7, 104.2), bar('2012-01-05', 128, 104.5)],
  });
  const r = await loadPrices(db, { provider: main.provider, fred: fake({}).provider }, { until: '2012-01-05' });
  expect(r.inserted).toBe(1);
  expect(main.calls.filter((c) => c.symbol === 'SPY.US').map((c) => c.from)).toEqual(['2012-01-04', '2011-12-01']);
  const rows = await db.select().from(prices).where(eq(prices.assetId, spyId));
  const byDate = Object.fromEntries(rows.map((x) => [x.date, x.adjClose]));
  expect(byDate).toEqual({ '2012-01-03': 104.0, '2012-01-04': 104.2, '2012-01-05': 104.5 });
});

test('loadPrices uses ticker + .US for stocks and honours assetIds', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const [aapl] = await db.insert(asset).values({ slug: 'aapl', ticker: 'AAPL', name: 'Apple', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: aapl.id, ticker: 'AAPL', validFrom: null, validTo: null });
  const main = fake({ 'AAPL.US': [bar('2012-01-03', 411.2, 12.3)] });
  const r = await loadPrices(db, { provider: main.provider, fred: fake({}).provider }, { until: '2012-01-10', assetIds: [aapl.id] });
  expect(r.inserted).toBe(1);
  expect(main.calls.map((c) => c.symbol).sort()).toEqual(['AAPL.US', 'SPY.US']);
});

test('loadPrices inserts large histories in chunks', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const bars: PriceBar[] = [];
  for (let i = 0; i < 4500; i++) {
    const date = new Date(Date.UTC(2012, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);
    bars.push(bar(date, 100 + i));
  }
  const main = fake({ 'SPY.US': bars });
  const r = await loadPrices(db, { provider: main.provider, fred: fake({}).provider }, { until: '2030-01-01' });
  expect(r.inserted).toBe(4500);
});

test('the price job asks for prices only for config assets and assets with a call', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  const listed = async (ticker: string) => {
    const [a] = await db
      .insert(asset)
      .values({ ticker, name: `${ticker} Inc.`, type: 'stock', levelSymbol: `${ticker}.US`, returnSymbol: `${ticker}.US` })
      .returning();
    await db.insert(assetTicker).values({ assetId: a.id, ticker, validFrom: null, validTo: null });
    return a;
  };
  const idle = await listed('IDLE');
  const traded = await listed('TRADE');
  const config = (await db.select().from(asset)).filter((a) => a.slug !== null).map((a) => a.id);
  const run = async () => {
    const main = fake({});
    await loadPrices(db, { provider: main.provider, fred: fake({}).provider }, { until: '2024-01-10', assetIds: await assetIdsInUse(db) });
    return main.calls.map((c) => c.symbol);
  };

  expect(new Set(await assetIdsInUse(db))).toEqual(new Set(config));
  const before = await run();
  expect(before).toContain('SPY.US');
  expect(before).not.toContain('IDLE.US');
  expect(before).not.toContain('TRADE.US');

  const [p] = await db.insert(person).values({ slug: 'p', name: 'P', group: 'congress' }).returning();
  const madeAt = new Date('2024-01-02T17:00:00Z');
  await db.insert(call).values({ personId: p.id, assetId: traded.id, madeAt, type: 'trade' });
  await db.insert(call).values({ personId: p.id, assetId: traded.id, madeAt, type: 'trade' }); // two calls, one asset
  const after = await run();
  expect(after).toContain('TRADE.US');
  expect(after).not.toContain('IDLE.US');
  expect(new Set(await assetIdsInUse(db))).toEqual(new Set([...config, traded.id]));
  expect(idle.id).not.toBe(traded.id);
});

async function threeStocks(db: Awaited<ReturnType<typeof createTestDb>>) {
  const ids: Record<string, number> = {};
  for (const t of ['AAA', 'BAD', 'CCC']) {
    const [a] = await db.insert(asset).values({ ticker: t, name: `${t} Inc.`, type: 'stock' }).returning();
    await db.insert(assetTicker).values({ assetId: a.id, ticker: t, validFrom: null, validTo: null });
    ids[t] = a.id;
  }
  return ids;
}
const throwing = (failing: Record<string, Error>, bars: Record<string, PriceBar[]> = {}): PriceProvider => ({
  async daily(symbol, from, to) {
    if (failing[symbol]) throw failing[symbol];
    return (bars[symbol] ?? []).filter((b) => b.date >= from && b.date <= to);
  },
});

test('one failing symbol is reported and the other assets are still stored', async () => {
  const db = await createTestDb();
  const ids = await threeStocks(db);
  const provider = throwing(
    { 'BAD.US': new HttpError('EODHD request for BAD.US failed: HTTP 404 Not Found', 404) },
    { 'AAA.US': [bar('2024-01-02', 10)], 'CCC.US': [bar('2024-01-02', 30)] },
  );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const r = await loadPrices(db, { provider, fred: fake({}).provider }, { until: '2024-01-10', assetIds: Object.values(ids) });
  expect(r.inserted).toBe(2);
  expect(r.failed).toEqual([{ symbol: 'BAD.US', message: 'EODHD request for BAD.US failed: HTTP 404 Not Found' }]);
  expect(r.attempted).toBe(3);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('BAD.US'));
  warn.mockRestore();
  expect(await db.select().from(prices).where(eq(prices.assetId, ids.AAA))).toHaveLength(1);
  expect(await db.select().from(prices).where(eq(prices.assetId, ids.CCC))).toHaveLength(1);
});

test('when every symbol fails the summary says so', async () => {
  const db = await createTestDb();
  const ids = await threeStocks(db);
  const provider = throwing({
    'AAA.US': new HttpError('timed out', undefined),
    'BAD.US': new HttpError('HTTP 404', 404),
    'CCC.US': new HttpError('HTTP 500', 500),
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const r = await loadPrices(db, { provider, fred: throwing({ 'FRED:DGS10': new Error('x') }) }, { until: '2024-01-10', assetIds: Object.values(ids) });
  vi.restoreAllMocks();
  // SPY (added by the config sync) is not part of this database, so only the three stocks are tried
  expect(r.attempted).toBe(3);
  expect(r.failed.map((f) => f.symbol)).toEqual(['AAA.US', 'BAD.US', 'CCC.US']);
  const s = summarizePriceLoad(r);
  expect(s.allFailed).toBe(true);
  expect(s.lines.join('\n')).toContain('Failed symbols (3 of 3)');
  expect(s.lines.join('\n')).toContain('BAD.US: HTTP 404');
});

test('a partial failure is a summary but not an all-failed outcome', () => {
  const s = summarizePriceLoad({ inserted: 5, attempted: 3, failed: [{ symbol: 'BAD.US', message: 'HTTP 404' }], withoutAdjusted: [] });
  expect(s.allFailed).toBe(false);
  expect(s.lines[0]).toBe('Inserted 5 price rows');
  expect(summarizePriceLoad({ inserted: 5, attempted: 3, failed: [], withoutAdjusted: [] }).lines).toEqual(['Inserted 5 price rows']);
  expect(summarizePriceLoad({ inserted: 0, attempted: 0, failed: [], withoutAdjusted: [] }).allFailed).toBe(false);
});

test.each([401, 402, 403])('an HTTP %i from the provider (a bad key or plan) aborts the whole load', async (status) => {
  const db = await createTestDb();
  const ids = await threeStocks(db);
  const provider = throwing({ 'AAA.US': new HttpError(`HTTP ${status}`, status) });
  await expect(
    loadPrices(db, { provider, fred: fake({}).provider }, { until: '2024-01-10', assetIds: Object.values(ids) }),
  ).rejects.toThrow(`HTTP ${status}`);
});

test('rows without an adjusted price are stored with the plain close, counted per symbol and reported', async () => {
  const db = await createTestDb();
  const ids = await threeStocks(db);
  const provider = fake({
    'AAA.US': [unadjusted('2024-01-02', 10), unadjusted('2024-01-03', 11), bar('2024-01-04', 12)],
    'BAD.US': [bar('2024-01-02', 20, 19)],
    'CCC.US': [unadjusted('2024-01-02', 30)],
  }).provider;
  const r = await loadPrices(db, { provider, fred: fake({}).provider }, { until: '2024-01-10', assetIds: Object.values(ids) });
  expect(r.inserted).toBe(5);
  expect(r.withoutAdjusted).toEqual([
    { symbol: 'AAA.US', rows: 2 },
    { symbol: 'CCC.US', rows: 1 },
  ]);
  const stored = await db.select().from(prices).where(eq(prices.assetId, ids.AAA));
  expect(stored.map((x) => [x.close, x.adjClose])).toEqual(expect.arrayContaining([[10, 10], [11, 11]]));
  const lines = summarizePriceLoad(r).lines;
  expect(lines).toContain('AAA.US: 2 rows came without an adjusted price; the plain close was stored');
  expect(lines).toContain('CCC.US: 1 rows came without an adjusted price; the plain close was stored');
  expect(lines.at(-1)).toBe('3 rows in total came without an adjusted price');
});

test('a run where every row has an adjusted price prints nothing extra', async () => {
  const db = await createTestDb();
  const ids = await threeStocks(db);
  const provider = fake({ 'AAA.US': [bar('2024-01-02', 10, 9)] }).provider;
  const r = await loadPrices(db, { provider, fred: fake({}).provider }, { until: '2024-01-10', assetIds: Object.values(ids) });
  expect(r.withoutAdjusted).toEqual([]);
  expect(summarizePriceLoad(r).lines).toEqual(['Inserted 1 price rows']);
});
