import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { resolveAsset } from '../../src/core/assets';
import { asset, assetTicker, call, person, prices } from '../../src/db/schema';
import { loadPrices, syncAssetsConfig } from '../../src/prices/load';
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
const bar = (date: string, close: number, adjClose = close): PriceBar => ({ date, close, adjClose });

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
  expect(main.calls.map((c) => c.symbol).sort()).toEqual(['GSPC.INDX', 'SPY.US']);
  expect(main.calls[0].from).toBe('2011-12-01');
  const spyRows = await db.select().from(prices).where(eq(prices.assetId, id('spy')));
  expect(spyRows).toHaveLength(2);
  expect(spyRows.find((r) => r.date === '2012-01-03')).toMatchObject({ close: 127.5, adjClose: 105.1 });

  const second = await loadPrices(db, deps, { until: '2012-01-10' });
  expect(second.inserted).toBe(0);
  expect(main.calls.filter((c) => c.symbol === 'SPY.US').at(-1)!.from).toBe('2012-01-05');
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
