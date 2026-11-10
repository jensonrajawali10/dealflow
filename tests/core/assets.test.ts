import { expect, test } from 'vitest';
import { resolveAsset } from '../../src/core/assets';
import { asset, assetTicker } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [meta] = await db.insert(asset).values({ ticker: 'META', name: 'Meta Platforms', type: 'stock' }).returning();
  const [other] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values([
    { assetId: meta.id, ticker: 'FB', validFrom: '2012-05-18', validTo: '2022-06-08' },
    { assetId: meta.id, ticker: 'META', validFrom: '2022-06-09', validTo: null },
    { assetId: other.id, ticker: 'AAPL', validFrom: null, validTo: null },
  ]);
  return { db, meta, other };
}

test('FB and META resolve to the same asset on their valid dates', async () => {
  const { db, meta } = await setup();
  const fb = await resolveAsset(db, { ticker: 'FB', on: '2021-06-01' });
  const m = await resolveAsset(db, { ticker: 'META', on: '2023-01-03' });
  expect(fb?.id).toBe(meta.id);
  expect(m?.id).toBe(meta.id);
});

test('ticker is case-insensitive and ranges are inclusive', async () => {
  const { db, meta } = await setup();
  expect((await resolveAsset(db, { ticker: 'fb', on: '2012-05-18' }))?.id).toBe(meta.id);
  expect((await resolveAsset(db, { ticker: 'FB', on: '2022-06-08' }))?.id).toBe(meta.id);
  expect((await resolveAsset(db, { ticker: 'META', on: '2022-06-09' }))?.id).toBe(meta.id);
});

test('ticker outside its valid range does not match', async () => {
  const { db } = await setup();
  expect(await resolveAsset(db, { ticker: 'FB', on: '2022-06-09' })).toBeNull();
  expect(await resolveAsset(db, { ticker: 'FB', on: '2012-05-17' })).toBeNull();
  expect(await resolveAsset(db, { ticker: 'META', on: '2022-06-08' })).toBeNull();
});

test('null valid_from / valid_to are open-ended', async () => {
  const { db, other } = await setup();
  expect((await resolveAsset(db, { ticker: 'AAPL', on: '2013-01-02' }))?.id).toBe(other.id);
  expect((await resolveAsset(db, { ticker: 'AAPL', on: '2030-01-02' }))?.id).toBe(other.id);
});

test('falls back to an exact case-insensitive name match', async () => {
  const { db, other } = await setup();
  expect((await resolveAsset(db, { name: 'apple inc.', on: '2020-01-02' }))?.id).toBe(other.id);
  expect((await resolveAsset(db, { ticker: 'NOPE', name: 'Apple Inc.', on: '2020-01-02' }))?.id).toBe(other.id);
  expect(await resolveAsset(db, { name: 'Apple', on: '2020-01-02' })).toBeNull();
  expect(await resolveAsset(db, { on: '2020-01-02' })).toBeNull();
});

test('two assets sharing a ticker: the config asset wins, otherwise the lowest id', async () => {
  const db = await createTestDb();
  const add = async (name: string, slug: string | null) => {
    const [a] = await db.insert(asset).values({ slug, ticker: 'DUP', name, type: 'stock' }).returning();
    await db.insert(assetTicker).values({ assetId: a.id, ticker: 'DUP', validFrom: null, validTo: null });
    return a;
  };
  const first = await add('First', null);
  const second = await add('Second', null);
  expect((await resolveAsset(db, { ticker: 'DUP', on: '2024-01-02' }))?.id).toBe(first.id);
  const config = await add('Config', 'dup');
  expect((await resolveAsset(db, { ticker: 'DUP', on: '2024-01-02' }))?.id).toBe(config.id);
  expect(second.id).toBeGreaterThan(first.id);
});
