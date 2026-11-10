import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { insertCall, type NewSource } from '../../src/core/calls';
import type { Group } from '../../src/core/types';
import type { Db } from '../../src/db/client';
import { asset, call, flag, outcome, person, personStats, portfolioDaily } from '../../src/db/schema';
import {
  BOARDS,
  getAssetPage,
  getCompare,
  getLatestCalls,
  getLeaderboard,
  isBoard,
  listPeople,
} from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

type Stats = Partial<typeof personStats.$inferInsert>;

async function addPerson(db: Db, slug: string, group: Group, stats: Stats | null) {
  const [p] = await db.insert(person).values({ slug, name: slug.replace('-', ' '), group }).returning();
  if (stats) await db.insert(personStats).values({ personId: p.id, group, ...stats });
  return p;
}

/** A portfolio of two days: enough for the headline rule, which reads the first and last day. */
async function addPortfolio(db: Db, personId: number, from: string, to: string) {
  await db.insert(portfolioDaily).values([
    { personId, date: from, value: 10000, benchmarkValue: 10000, inverseValue: 10000 },
    { personId, date: to, value: 12000, benchmarkValue: 11000, inverseValue: 9000 },
  ]);
}

const src = (n: number): NewSource => ({
  url: `https://example.com/call-${n}`,
  archivedUrl: `https://web.archive.org/web/20240110170000/https://example.com/call-${n}`,
  outlet: 'Example News',
  publishedAt: new Date('2024-01-10T17:00:00Z'),
  excerpt: 'Apple is a buy.',
});

const eligible = { eligible: true, scorableCalls: 25, closedScored: 20, hitRate: 0.6, spanDays: 900 };

it('overall board excludes CEOs, ineligible people and people with no gap, sorted by gap', async () => {
  const db = await createTestDb();
  await addPerson(db, 'low-tv', 'tv', { ...eligible, gap: 0.01, cagr: 0.11, benchmarkCagr: 0.1 });
  await addPerson(db, 'high-strat', 'strategist', { ...eligible, gap: 0.05, cagr: 0.15, benchmarkCagr: 0.1 });
  await addPerson(db, 'mid-congress', 'congress', { ...eligible, gap: 0.03, cagr: 0.13, benchmarkCagr: 0.1 });
  await addPerson(db, 'no-gap-tv', 'tv', { ...eligible, gap: null });
  await addPerson(db, 'big-gap-newbie', 'tv', { ...eligible, eligible: false, gap: 0.5 });
  await addPerson(db, 'the-ceo', 'ceo', { eligible: true, gap: 0.9, resolvedClaims: 25, claimWilson: 0.7 });
  await addPerson(db, 'no-stats-yet', 'tv', null);

  const rows = await getLeaderboard(db, 'overall');
  expect(rows.map((r) => r.person.slug)).toEqual(['high-strat', 'mid-congress', 'low-tv']);
  expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
  expect(rows[0].stats.gap).toBe(0.05);
});

it('a group board holds only that group; the CEO board ranks by the Wilson lower bound', async () => {
  const db = await createTestDb();
  await addPerson(db, 'a-tv', 'tv', { ...eligible, gap: 0.02 });
  await addPerson(db, 'a-strat', 'strategist', { ...eligible, gap: 0.04 });
  await addPerson(db, 'ceo-lucky', 'ceo', { eligible: true, resolvedClaims: 20, hitRate: 0.9, claimWilson: 0.7 });
  await addPerson(db, 'ceo-steady', 'ceo', { eligible: true, resolvedClaims: 80, hitRate: 0.85, claimWilson: 0.75 });
  await addPerson(db, 'ceo-few', 'ceo', { eligible: false, resolvedClaims: 5, hitRate: 1, claimWilson: 0.9 });

  expect((await getLeaderboard(db, 'tv')).map((r) => r.person.slug)).toEqual(['a-tv']);
  expect((await getLeaderboard(db, 'strategist')).map((r) => r.person.slug)).toEqual(['a-strat']);
  expect((await getLeaderboard(db, 'ceo')).map((r) => r.person.slug)).toEqual(['ceo-steady', 'ceo-lucky']);
  expect(await getLeaderboard(db, 'congress')).toEqual([]);
});

it('a leaderboard row carries the headline stats, with a yearly rate only after a year of calls (R7a)', async () => {
  const db = await createTestDb();
  const long = await addPerson(db, 'long-run', 'tv', { ...eligible, scorableCalls: 30, gap: 0.04, cagr: 0.14, benchmarkCagr: 0.1 });
  const short = await addPerson(db, 'short-run', 'tv', { ...eligible, gap: 0.03, cagr: 4, benchmarkCagr: 0.1 });
  await addPortfolio(db, long.id, '2023-01-02', '2025-06-02');
  await addPortfolio(db, short.id, '2025-01-02', '2025-06-02');

  const rows = await getLeaderboard(db, 'tv');
  const bySlug = Object.fromEntries(rows.map((r) => [r.person.slug, r.headline]));
  expect(bySlug['long-run']).toMatchObject({ kind: 'cagr', cagr: 0.14, gap: 0.04 });
  expect(bySlug['short-run']).toMatchObject({ kind: 'total', reason: 'short', total: 0.2, benchmarkTotal: 0.1 });
});

it('isBoard accepts the five boards and nothing else', () => {
  expect([...BOARDS]).toEqual(['overall', 'tv', 'strategist', 'congress', 'ceo']);
  for (const b of BOARDS) expect(isBoard(b)).toBe(true);
  for (const bad of ['', 'TV', 'all', 'constructor', '__proto__', 'tv ']) expect(isBoard(bad)).toBe(false);
});

it('getCompare returns both people with their headline stats; an unknown slug is null', async () => {
  const db = await createTestDb();
  const a = await addPerson(db, 'ann-a', 'tv', { ...eligible, gap: 0.04, cagr: 0.14, benchmarkCagr: 0.1, hitRate: 0.6 });
  await addPerson(db, 'bob-b', 'strategist', { ...eligible, gap: -0.02, cagr: 0.08, benchmarkCagr: 0.1, hitRate: 0.5 });
  await addPortfolio(db, a.id, '2023-01-02', '2025-06-02');

  const both = await getCompare(db, 'ann-a', 'bob-b');
  expect(both.a?.person.slug).toBe('ann-a');
  expect(both.a?.headline).toMatchObject({ kind: 'cagr', gap: 0.04 });
  expect(both.a?.stats?.hitRate).toBe(0.6);
  expect(both.b?.person.slug).toBe('bob-b');
  expect(both.b?.headline).toEqual({ kind: 'hitRate' }); // no portfolio stored

  const half = await getCompare(db, 'ann-a', 'nobody');
  expect(half.a?.person.slug).toBe('ann-a');
  expect(half.b).toBeNull();
  expect(await getCompare(db, 'x', 'y')).toEqual({ a: null, b: null });
});

it('listPeople gives every person by name, for the compare picker', async () => {
  const db = await createTestDb();
  await addPerson(db, 'zed', 'tv', null);
  await addPerson(db, 'amy', 'ceo', null);
  expect((await listPeople(db)).map((p) => p.slug)).toEqual(['amy', 'zed']);
});

it('getAssetPage lists every call on the asset, newest first, with person, verdict and returns', async () => {
  const db = await createTestDb();
  const ann = await addPerson(db, 'ann-a', 'tv', null);
  const bob = await addPerson(db, 'bob-b', 'strategist', null);
  const [aapl, msft] = await db
    .insert(asset)
    .values([
      { ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' },
      { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
    ])
    .returning();
  const stance = (n: number, personId: number, assetId: number, day: string, direction: 'bullish' | 'bearish') =>
    insertCall(db, { personId, assetId, type: 'stance', direction, madeAt: new Date(`${day}T17:00:00Z`), source: src(n) });
  const first = await stance(1, ann.id, aapl.id, '2024-01-10', 'bullish');
  const again = await stance(2, ann.id, aapl.id, '2024-03-11', 'bullish');
  const other = await stance(3, bob.id, aapl.id, '2025-02-03', 'bearish');
  await stance(4, bob.id, msft.id, '2025-03-03', 'bullish');
  await db.update(call).set({ status: 'right' }).where(eq(call.id, first));
  await db.update(call).set({ reaffirmsCallId: first, tradeRole: 'reaffirms' }).where(eq(call.id, again));
  await db.update(call).set({ status: 'wrong' }).where(eq(call.id, other));
  await db.insert(outcome).values([
    { callId: first, rule: 1, verdict: 'right', entryDate: '2024-01-11', entryPrice: 100, exitDate: '2025-01-10', exitPrice: 130, assetReturn: 0.3, benchmarkReturn: 0.1, excessReturn: 0.2 },
    { callId: again, rule: 1, verdict: 'right', entryDate: '2024-01-11', entryPrice: 100, exitDate: '2025-01-10', exitPrice: 130, assetReturn: 0.3, benchmarkReturn: 0.1, excessReturn: 0.2 },
    { callId: other, rule: 1, verdict: 'wrong', entryDate: '2025-02-04', entryPrice: 140, exitDate: '2026-02-03', exitPrice: 170, assetReturn: 0.21, benchmarkReturn: 0.05, excessReturn: 0.16 },
  ]);
  await db.insert(flag).values({ callId: other, email: 'secret@example.com', reason: 'The quote is wrong here.' });

  const page = await getAssetPage(db, aapl.id);
  expect(page?.asset).toMatchObject({ id: aapl.id, name: 'Apple Inc.', ticker: 'AAPL' });
  expect(page?.calls.map((c) => c.call.id)).toEqual([other, again, first]);
  expect(page?.calls.map((c) => c.person.slug)).toEqual(['bob-b', 'ann-a', 'ann-a']);
  expect(page?.calls[0].verdict).toMatchObject({ verdict: 'wrong', rule: 1 });
  expect(page?.calls[0].outcome?.assetReturn).toBe(0.21);
  expect(page?.calls[0].openFlag).toBe(true);
  expect(page?.calls[1].reaffirms?.verdict).toMatchObject({ verdict: 'right', rule: 1 });
  expect(JSON.stringify(page)).not.toContain('secret@example.com');

  expect(await getAssetPage(db, 999999)).toBeNull();
  expect((await getAssetPage(db, msft.id))?.calls).toHaveLength(1);
});

it('getLatestCalls gives the newest calls with their people, up to the limit', async () => {
  const db = await createTestDb();
  const ann = await addPerson(db, 'ann-a', 'tv', null);
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  const days = ['2024-01-10', '2024-02-12', '2024-03-11'];
  for (const [i, day] of days.entries()) {
    await insertCall(db, {
      personId: ann.id,
      assetId: aapl.id,
      type: 'stance',
      direction: i % 2 === 0 ? 'bullish' : 'bearish',
      madeAt: new Date(`${day}T17:00:00Z`),
      source: src(i),
    });
  }
  const latest = await getLatestCalls(db, 2);
  expect(latest.map((c) => c.call.madeAt.toISOString().slice(0, 10))).toEqual(['2024-03-11', '2024-02-12']);
  expect(latest[0].person).toMatchObject({ slug: 'ann-a', name: 'ann a' });
});
