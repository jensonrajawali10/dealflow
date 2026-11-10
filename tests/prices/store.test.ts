import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { asset, priceGapLog, prices } from '../../src/db/schema';
import { loadPriceLookup } from '../../src/prices/store';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [a] = await db.insert(asset).values({ name: 'A', type: 'stock' }).returning();
  await db.insert(prices).values([
    { assetId: a.id, date: '2025-01-10', close: 100, adjClose: 90 },
    { assetId: a.id, date: '2025-01-14', close: 110, adjClose: 99 },
  ]);
  return { db, a };
}

test('exact date returns the price and logs nothing', async () => {
  const { db, a } = await setup();
  const lookup = await loadPriceLookup(db, [a.id]);
  expect(lookup(a.id, '2025-01-10', 'close')).toEqual({ date: '2025-01-10', value: 100 });
  expect(lookup(a.id, '2025-01-14', 'adj_close')).toEqual({ date: '2025-01-14', value: 99 });
  await lookup.flush();
  expect(await db.select().from(priceGapLog)).toHaveLength(0);
});

test('missing date falls back to the nearest earlier price and logs one gap row', async () => {
  const { db, a } = await setup();
  const lookup = await loadPriceLookup(db, [a.id]);
  expect(lookup(a.id, '2025-01-13', 'adj_close')).toEqual({ date: '2025-01-10', value: 90 });
  expect(lookup(a.id, '2025-01-13', 'close')).toEqual({ date: '2025-01-10', value: 100 }); // same gap, not logged twice
  expect(lookup(a.id, '2025-01-13', 'adj_close')).toEqual({ date: '2025-01-10', value: 90 });
  await lookup.flush();
  const rows = await db.select().from(priceGapLog);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ assetId: a.id, date: '2025-01-13', usedDate: '2025-01-10' });
});

test('null when no price on or before the date, or asset not loaded', async () => {
  const { db, a } = await setup();
  const lookup = await loadPriceLookup(db, [a.id]);
  expect(lookup(a.id, '2025-01-09', 'close')).toBeNull();
  expect(lookup(9999, '2025-01-10', 'close')).toBeNull();
  await lookup.flush();
  expect(await db.select().from(priceGapLog)).toHaveLength(0);
});

test('a gap logged by an earlier run is not logged again', async () => {
  const { db, a } = await setup();
  for (const run of [1, 2]) {
    const lookup = await loadPriceLookup(db, [a.id]); // each nightly run builds its own lookup
    expect(lookup(a.id, '2025-01-13', 'close'), `run ${run}`).toEqual({ date: '2025-01-10', value: 100 });
    await lookup.flush();
  }
  const rows = await db.select().from(priceGapLog);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ assetId: a.id, date: '2025-01-13', usedDate: '2025-01-10' });
});

test('flush writes more gap rows than one insert can bind', async () => {
  const { db, a } = await setup();
  const lookup = await loadPriceLookup(db, [a.id]);
  // 25,000 rows of 3 values each is 75,000 bind parameters: above Postgres's limit of 65,535 for one statement.
  const start = Date.parse('2025-01-15T00:00:00Z');
  for (let i = 0; i < 25_000; i++) lookup(a.id, new Date(start + i * 86_400_000).toISOString().slice(0, 10), 'close');
  await lookup.flush();
  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(priceGapLog);
  expect(count).toBe(25_000);
});

test('empty asset list is fine', async () => {
  const lookup = await loadPriceLookup(await createTestDb(), []);
  expect(lookup(1, '2025-01-10', 'close')).toBeNull();
});
