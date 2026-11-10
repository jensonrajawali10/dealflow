import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { resolveAsset } from '../../src/core/assets';
import { selectSecurities, syncSecurities } from '../../src/core/securities';
import { asset, assetTicker } from '../../src/db/schema';
import { runSyncSecurities } from '../../src/jobs/sync-securities';
import { syncAssetsConfig } from '../../src/prices/load';
import { createTestDb } from '../helpers/db';

const NASDAQ = readFileSync('tests/fixtures/securities/nasdaqlisted-sample.txt', 'utf8');
const OTHER = readFileSync('tests/fixtures/securities/otherlisted-sample.txt', 'utf8');

/** A fetch that serves the two fixtures and records what was asked. */
function fakeFetch() {
  const requests: { url: string; userAgent: string | undefined }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({ url, userAgent: (init?.headers as Record<string, string> | undefined)?.['User-Agent'] });
    return new Response(url.endsWith('nasdaqlisted.txt') ? NASDAQ : OTHER);
  }) as unknown as typeof fetch;
  return { fetchFn, requests, sleep: async () => {} };
}

it('keeps common stock, class shares, ADRs and ETFs; ETF flag sets the type', () => {
  const { securities } = selectSecurities(NASDAQ, OTHER);
  const type = (t: string) => securities.find((s) => s.ticker === t)?.type;
  for (const t of ['AAPL', 'MSFT', 'A', 'JPM', 'TSM', 'ACV']) expect(type(t), t).toBe('stock'); // TSM: no type word in its name
  for (const t of ['GOOGL', 'BF.B', 'BRK.B', 'DOO']) expect(type(t), t).toBe('stock'); // class and voting shares
  for (const t of ['AAPG', 'AGMB', 'ABEV', 'BABA', 'ASML', 'CRON']) expect(type(t), t).toBe('stock'); // ADRs, ADSs, registry shares
  for (const t of ['SPY', 'QQQ', 'AADR', 'CSPF']) expect(type(t), t).toBe('etf'); // CSPF has "Preferred" in its name
  expect(securities).toHaveLength(31);
  expect(securities.find((s) => s.ticker === 'BRK.B')?.name).toBe('Berkshire Hathaway Inc. New Common Stock');
});

it('keeps BDCs and partnership common units, and still drops SPAC units', () => {
  const { securities, dropped } = selectSecurities(NASDAQ, OTHER);
  const type = (t: string) => securities.find((s) => s.ticker === t)?.type;
  for (const t of ['ARCC', 'MAIN', 'ARLP', 'ET', 'CAPL', 'BEP']) expect(type(t), t).toBe('stock'); // BDC, BDC, then common units
  expect(type('AACIU')).toBeUndefined(); // "Units" of a SPAC
  expect(type('AAC.U')).toBeUndefined();
  expect(dropped.unit).toBe(2);
});

it('drops test issues, NextShares, preferreds, units, warrants, rights and notes, counting each reason', () => {
  const { securities, dropped } = selectSecurities(NASDAQ, OTHER);
  expect(dropped).toEqual({
    test_issue: 2, // ZVZZT, ZZZTX
    nextshares: 1, // NXSHR
    preferred: 4, // ADAML, BANFP (name), ABR$D, ADC$A (symbol)
    unit: 2, // AACIU (name), AAC.U (suffix)
    warrant: 3, // AACIW (name), AAC.W and XYZ.WS (suffix)
    right: 2, // AACPR (name), AIIA.R (suffix)
    note: 3, // ADAMG, ABXL, AIQD (an ETN, although its ETF flag is Y)
    debenture: 1, // BHFAL
  });
  const tickers = new Set(securities.map((s) => s.ticker));
  for (const t of ['ZVZZT', 'ZZZTX', 'NXSHR', 'ABR$D', 'AAC.U', 'AAC.W', 'AIIA.R', 'ADAMG', 'AIQD', 'BHFAL']) {
    expect(tickers.has(t), t).toBe(false);
  }
});

it('rejects a file with a wrong header or no trailer line', () => {
  expect(() => selectSecurities(NASDAQ.replace('Symbol|Security Name', 'Ticker|Security Name'), OTHER)).toThrow(/nasdaqlisted\.txt: unexpected header/);
  expect(() => selectSecurities(NASDAQ, OTHER.replace('ACT Symbol|', 'Symbol|'))).toThrow(/otherlisted\.txt: unexpected header/);
  expect(() => selectSecurities(NASDAQ.replace(/File Creation Time.*/, ''), OTHER)).toThrow(/nasdaqlisted\.txt: no "File Creation Time:" trailer/);
  expect(() => selectSecurities(NASDAQ, OTHER.replace('JPM|JP Morgan Chase & Co. Common Stock|N|JPM|N|40|N', 'JPM|cut'))).toThrow(/otherlisted\.txt: row \d+ has 3 columns/);
});

it('inserts new securities with their asset_ticker row and price symbols (BRK.B → BRK-B.US)', async () => {
  const db = await createTestDb();
  const { fetchFn, requests, sleep } = fakeFetch();
  const summary = await syncSecurities(db, { fetchFn, sleep, minSecurities: 1 });
  expect(summary).toMatchObject({ inserted: 31, renamed: 0, unchanged: 0 });
  expect(requests.map((r) => r.url)).toEqual([
    'https://www.nasdaqtrader.com/dynamic/symdir/nasdaqlisted.txt',
    'https://www.nasdaqtrader.com/dynamic/symdir/otherlisted.txt',
  ]);
  expect(requests.every((r) => r.userAgent === 'dealflow-research/0.1')).toBe(true);

  const brk = await resolveAsset(db, { ticker: 'BRK.B', on: '2024-01-02' });
  expect(brk).toMatchObject({ slug: null, ticker: 'BRK.B', type: 'stock', levelSymbol: 'BRK-B.US', returnSymbol: 'BRK-B.US' });
  const [link] = await db.select().from(assetTicker).where(eq(assetTicker.assetId, brk!.id));
  expect(link).toMatchObject({ ticker: 'BRK.B', validFrom: null, validTo: null });
  expect(await resolveAsset(db, { ticker: 'qqq', on: '2024-01-02' })).toMatchObject({ type: 'etf', returnSymbol: 'QQQ.US' });
  expect(await db.select().from(asset)).toHaveLength(31);
});

it('leaves config assets untouched and renames a non-config asset whose name changed', async () => {
  const db = await createTestDb();
  await syncAssetsConfig(db); // SPY and QQQ are config assets with their own names
  const [old] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Computer', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: old.id, ticker: 'AAPL', validFrom: null, validTo: null });
  const before = (await db.select().from(asset)).length;

  const { fetchFn, sleep } = fakeFetch();
  const summary = await syncSecurities(db, { fetchFn, sleep, minSecurities: 1 });
  expect(summary).toMatchObject({ inserted: 31 - 3, renamed: 1, unchanged: 2 }); // AAPL renamed; SPY, QQQ left alone

  expect((await db.select().from(asset).where(eq(asset.id, old.id)))[0]).toMatchObject({
    name: 'Apple Inc. - Common Stock',
    levelSymbol: null, // nothing but the name changes
  });
  const spy = (await resolveAsset(db, { ticker: 'SPY', on: '2024-01-02' }))!;
  expect(spy).toMatchObject({ slug: 'spy', name: 'SPDR S&P 500 ETF Trust', levelSymbol: 'SPY.US' });
  expect(spy.name).not.toBe('State Street SPDR S&P 500 ETF Trust');
  expect(await db.select().from(asset)).toHaveLength(before + 28);
});

it('a second run changes nothing; a ticker missing from the files is left alone', async () => {
  const db = await createTestDb();
  const { fetchFn, sleep } = fakeFetch();
  const [gone] = await db.insert(asset).values({ ticker: 'TWTR', name: 'Twitter, Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: gone.id, ticker: 'TWTR', validFrom: null, validTo: null });

  await syncSecurities(db, { fetchFn, sleep, minSecurities: 1 });
  const snapshot = async () => ({
    assets: await db.select().from(asset).orderBy(asset.id),
    tickers: await db.select().from(assetTicker).orderBy(assetTicker.id),
  });
  const first = await snapshot();
  const second = await syncSecurities(db, { fetchFn, sleep, minSecurities: 1 });
  expect(second).toMatchObject({ inserted: 0, renamed: 0, unchanged: 31 });
  expect(await snapshot()).toEqual(first);
  expect(first.assets.find((a) => a.id === gone.id)).toMatchObject({ ticker: 'TWTR', name: 'Twitter, Inc.', delistedOn: null });
});

it('refuses to run when fewer than 3,000 securities survive the filter', async () => {
  const db = await createTestDb();
  const { fetchFn, sleep } = fakeFetch();
  await expect(syncSecurities(db, { fetchFn, sleep })).rejects.toThrow(/only 31 securities survived the filter \(need 3000\)/);
  expect(await db.select().from(asset)).toHaveLength(0);
  expect(await db.select().from(assetTicker)).toHaveLength(0);
});

it('on an empty database the job creates the config assets first, so SPY is one asset and the config one', async () => {
  const db = await createTestDb();
  const { fetchFn, sleep } = fakeFetch();
  await runSyncSecurities(db, { fetchFn, sleep, minSecurities: 1 });
  await syncAssetsConfig(db); // what the nightly price job does later
  const spy = await db.select({ id: asset.id, slug: asset.slug }).from(assetTicker).innerJoin(asset, eq(asset.id, assetTicker.assetId)).where(eq(assetTicker.ticker, 'SPY'));
  expect(spy).toHaveLength(1);
  expect(spy[0].slug).toBe('spy');
  expect((await db.select().from(asset).where(eq(asset.ticker, 'SPY')))).toHaveLength(1);
});
