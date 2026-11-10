import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { asset, person, portfolioDaily, prices } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

test('migrates and round-trips a person', async () => {
  const db = await createTestDb();
  await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' });
  expect((await db.select().from(person))[0].name).toBe('Sample pundit');
});

test('prices are unique per asset and date', async () => {
  const db = await createTestDb();
  const [a] = await db.insert(asset).values({ name: 'SPDR S&P 500', type: 'etf' }).returning();
  const row = { assetId: a.id, date: '2025-01-06', close: 100, adjClose: 100 };
  await db.insert(prices).values(row);
  await expect(db.insert(prices).values(row)).rejects.toThrow();
});

test('portfolio_daily is keyed by person and date: no id of its own, one index, one row per pair', async () => {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' }).returning();
  // The migrated table's indexes, each with its columns in key order.
  const result = await db.execute(sql`
    select i.indisprimary as "primary",
      array_agg(a.attname::text order by array_position(i.indkey::int2[], a.attnum)) as columns
    from pg_index i
    join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
    where i.indrelid = 'portfolio_daily'::regclass
    group by i.indexrelid, i.indisprimary`);
  expect(Array.isArray(result) ? result : result.rows).toEqual([{ primary: true, columns: ['person_id', 'date'] }]);

  const row = { personId: p.id, date: '2025-01-06', value: 10000, benchmarkValue: 10000, inverseValue: 10000 };
  await db.insert(portfolioDaily).values(row);
  await expect(db.insert(portfolioDaily).values({ ...row, value: 10100 })).rejects.toThrow();
  expect(await db.select().from(portfolioDaily)).toEqual([row]);
});
