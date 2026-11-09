import { expect, test } from 'vitest';
import { asset, person, prices } from '../../src/db/schema';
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
