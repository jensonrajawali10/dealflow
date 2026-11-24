import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { insertCall, updateCall, type NewCall, type NewSource } from '../../src/core/calls';
import { asset, call, flag, outcome, person, personStats, portfolioDaily, prices, source } from '../../src/db/schema';
import { getCallPage, getPersonPage, submitFlag } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' }).returning();
  const [aapl, msft] = await db
    .insert(asset)
    .values([
      { ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' },
      { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
    ])
    .returning();
  return { db, p, aapl, msft };
}

const src = (over: Partial<NewSource> = {}): NewSource => ({
  url: 'https://example.com/recap',
  archivedUrl: 'https://web.archive.org/web/20240110170000/https://example.com/recap',
  outlet: 'Example News',
  publishedAt: new Date('2024-01-10T17:00:00Z'),
  excerpt: 'Apple is a buy. I would own it here.',
  ...over,
});

/** A bullish stance call made at noon New York time on `day`. */
const stance = (personId: number, assetId: number, day: string, over: Partial<NewCall> = {}): NewCall => ({
  personId,
  assetId,
  type: 'stance',
  direction: 'bullish',
  madeAt: new Date(`${day}T17:00:00Z`),
  source: src(),
  ...over,
});

const closed = { entryDate: '2024-06-04', entryPrice: 190, exitDate: '2025-06-04', exitPrice: 230 };

it('getPersonPage returns stats, portfolio days and threads ordered newest first', async () => {
  const { db, p, aapl, msft } = await setup();
  const buy = await insertCall(db, stance(p.id, aapl.id, '2024-01-10'));
  const sell = await insertCall(
    db,
    stance(p.id, aapl.id, '2024-06-03', { direction: 'bearish', source: src({ url: 'https://example.com/sell' }) }),
  );
  const msftBuy = await insertCall(db, stance(p.id, msft.id, '2025-02-03'));
  await db.update(call).set({ status: 'wrong' }).where(eq(call.id, sell));
  await db.insert(outcome).values({
    callId: sell,
    rule: 1,
    verdict: 'wrong',
    ...closed,
    assetReturn: 0.2105,
    benchmarkReturn: 0.12,
    excessReturn: 0.0905,
  });
  await db.insert(prices).values([
    { assetId: aapl.id, date: '2023-12-08', close: 180, adjClose: 179 }, // more than a month before the first call
    { assetId: aapl.id, date: '2024-01-11', close: 186, adjClose: 185 },
    { assetId: aapl.id, date: '2023-12-15', close: 185, adjClose: 184 },
    { assetId: msft.id, date: '2025-02-04', close: 400, adjClose: 399 },
  ]);
  await db.insert(portfolioDaily).values([
    { personId: p.id, date: '2024-01-12', value: 10100, benchmarkValue: 10050, inverseValue: 9900 },
    { personId: p.id, date: '2024-01-11', value: 10000, benchmarkValue: 10000, inverseValue: 10000 },
  ]);
  await db.insert(personStats).values({
    personId: p.id,
    group: 'tv',
    cagr: 0.12,
    benchmarkCagr: 0.1,
    gap: 0.02,
    inverseGap: -0.03,
    hitRate: 0.5,
    closedScored: 2,
    scorableCalls: 3,
    allCalls: 3,
  });
  await db.insert(flag).values([
    { callId: msftBuy, email: 'reader@example.com', reason: 'The ticker in the quote is wrong.' },
    { callId: buy, email: 'other@example.com', reason: 'Settled long ago, dismissed.', status: 'dismissed' },
  ]);

  const page = await getPersonPage(db, 'sample-pundit');
  expect(page?.person).toMatchObject({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' });
  expect(page?.stats).toMatchObject({ cagr: 0.12, benchmarkCagr: 0.1, gap: 0.02, inverseGap: -0.03, hitRate: 0.5 });
  expect(page?.portfolio).toEqual([
    { date: '2024-01-11', value: 10000, benchmarkValue: 10000, inverseValue: 10000 },
    { date: '2024-01-12', value: 10100, benchmarkValue: 10050, inverseValue: 9900 },
  ]);
  expect(page?.latestCalls.map((c) => c.call.id)).toEqual([msftBuy, sell, buy]);
  expect(page?.threads.map((t) => t.asset?.ticker)).toEqual(['MSFT', 'AAPL']);

  const aaplThread = page!.threads[1];
  expect(aaplThread.asset).toEqual({ id: aapl.id, name: 'Apple Inc.', ticker: 'AAPL', type: 'stock' });
  expect(aaplThread.calls.map((c) => c.call.id)).toEqual([sell, buy]);
  // Raw closes for the chart, from a month before the thread's first call.
  expect(aaplThread.prices).toEqual([
    { date: '2023-12-15', close: 185 },
    { date: '2024-01-11', close: 186 },
  ]);

  const [sellView, buyView] = aaplThread.calls;
  expect(sellView.verdict).toEqual({ verdict: 'wrong', rule: 1, reason: null });
  expect(sellView.outcome).toMatchObject({ ...closed, assetReturn: 0.2105, excessReturn: 0.0905 });
  expect(sellView.source).toEqual({
    url: 'https://example.com/sell',
    archivedUrl: 'https://web.archive.org/web/20240110170000/https://example.com/recap',
    outlet: 'Example News',
    publishedAt: new Date('2024-01-10T17:00:00Z'),
    excerpt: 'Apple is a buy. I would own it here.',
    linkOk: true,
  });
  expect(sellView.before).toMatchObject({ id: buy, direction: 'bullish' });
  expect(sellView.after).toBeNull();
  expect(buyView.before).toBeNull();
  expect(buyView.after).toMatchObject({ id: sell, verdict: { verdict: 'wrong', rule: 1, reason: null } });
  expect(buyView.verdict).toEqual({ verdict: 'open', rule: null, reason: null }); // not scored yet

  expect(page?.latestCalls[0].openFlag).toBe(true);
  expect(buyView.openFlag).toBe(false); // a dismissed flag is not under review
  expect(JSON.stringify(page)).not.toContain('reader@example.com');
});

it('latest calls are the five newest', async () => {
  const { db, p, aapl } = await setup();
  const ids: number[] = [];
  for (const day of ['2024-01-08', '2024-01-09', '2024-01-10', '2024-01-11', '2024-01-12', '2024-01-16']) {
    ids.push(await insertCall(db, stance(p.id, aapl.id, day)));
  }
  const page = await getPersonPage(db, 'sample-pundit');
  expect(page?.latestCalls.map((c) => c.call.id)).toEqual(ids.slice(1).reverse());
  expect(page?.threads[0].calls).toHaveLength(6);
});

it('person with no scorable calls returns stats with null CAGR and hitRate', async () => {
  const { db, p, aapl } = await setup();
  await insertCall(db, stance(p.id, aapl.id, '2025-01-10', { notScorableReason: 'vague' }));

  // Before the scorer has run there is no person_stats row: no stats at all, rather than made-up zeros.
  const before = await getPersonPage(db, 'sample-pundit');
  expect(before?.stats).toBeNull();
  expect(before?.threads[0].calls[0].verdict).toEqual({ verdict: 'not_scorable', rule: null, reason: 'vague' });

  // The scorer's row for such a person (Review Focus 3).
  await db.insert(personStats).values({ personId: p.id, group: 'tv', allCalls: 1, scorableShare: 0 });
  const after = await getPersonPage(db, 'sample-pundit');
  expect(after?.stats).toMatchObject({ cagr: null, benchmarkCagr: null, gap: null, hitRate: null, scorableCalls: 0 });
  expect(after?.portfolio).toEqual([]);
});

it('getPersonPage returns null for an unknown person', async () => {
  const { db } = await setup();
  expect(await getPersonPage(db, 'nobody')).toBeNull();
});

it('getCallPage returns the receipt with its source, outcome, thread, change log and open flag', async () => {
  const { db, p, aapl, msft } = await setup();
  const buy = await insertCall(db, stance(p.id, aapl.id, '2024-01-10'));
  const reaffirm = await insertCall(db, stance(p.id, aapl.id, '2024-03-01'));
  const sell = await insertCall(db, stance(p.id, aapl.id, '2024-06-03', { direction: 'bearish' }));
  await insertCall(db, stance(p.id, msft.id, '2024-06-03')); // another thread
  // What the scorer writes: the reaffirm mirrors the call it reaffirms (ruling R5d).
  await db.update(call).set({ status: 'right' }).where(eq(call.id, buy));
  await db
    .update(call)
    .set({ status: 'right', tradeRole: 'reaffirms', reaffirmsCallId: buy })
    .where(eq(call.id, reaffirm));
  await db.update(call).set({ status: 'wrong' }).where(eq(call.id, sell));
  await db.insert(outcome).values([
    { callId: buy, rule: 1, verdict: 'right', entryDate: '2024-01-11', entryPrice: 186, exitDate: '2024-06-04', exitPrice: 190 },
    { callId: reaffirm, rule: 1, verdict: 'right', entryDate: '2024-01-11', entryPrice: 186, exitDate: '2024-06-04', exitPrice: 190 },
    { callId: sell, rule: 1, verdict: 'wrong', ...closed, ret1m: 0.031, ret3m: 0.082, benchmark1m: 0.01, benchmark3m: 0.025 },
  ]);
  await updateCall(db, sell, { source: src({ excerpt: 'Sell Apple before earnings.' }) }, 'Matched the quote to the transcript.');
  const [{ sourceId }] = await db.select({ sourceId: call.sourceId }).from(call).where(eq(call.id, buy));
  await db.update(source).set({ linkOk: false }).where(eq(source.id, sourceId!));
  await db.insert(flag).values([
    { callId: sell, email: 'reader@example.com', reason: 'The quote is from another show.' },
    { callId: buy, email: 'other@example.com', reason: 'Checked and upheld last year.', status: 'upheld' },
  ]);

  const page = await getCallPage(db, sell);
  expect(page?.call).toMatchObject({ id: sell, direction: 'bearish', status: 'wrong' });
  expect(page?.person).toMatchObject({ slug: 'sample-pundit', name: 'Sample pundit' });
  expect(page?.asset).toMatchObject({ ticker: 'AAPL' });
  expect(page?.source).toMatchObject({ excerpt: 'Sell Apple before earnings.', linkOk: true });
  expect(page?.outcome).toMatchObject({ rule: 1, verdict: 'wrong', ret1m: 0.031, ret3m: 0.082, benchmark1m: 0.01 });
  expect(page?.verdict).toEqual({ verdict: 'wrong', rule: 1, reason: null });
  expect(page?.thread.map((c) => c.id)).toEqual([buy, reaffirm, sell]); // oldest first
  expect(page?.before).toMatchObject({ id: reaffirm });
  expect(page?.after).toBeNull();
  expect(page?.reaffirms).toBeNull();
  expect(page?.changeLog).toEqual([
    {
      changedAt: expect.any(Date),
      field: 'source.excerpt',
      oldValue: 'Apple is a buy. I would own it here.',
      newValue: 'Sell Apple before earnings.',
      reason: 'Matched the quote to the transcript.',
    },
  ]);
  expect(page?.openFlag).toBe(true);
  expect(JSON.stringify(page)).not.toContain('reader@example.com');

  const reaffirmPage = await getCallPage(db, reaffirm);
  expect(reaffirmPage?.reaffirms).toMatchObject({ id: buy, madeAt: new Date('2024-01-10T17:00:00Z') });
  expect(reaffirmPage?.reaffirms?.verdict).toEqual({ verdict: 'right', rule: 1, reason: null });
  expect(reaffirmPage?.before).toMatchObject({ id: buy });
  expect(reaffirmPage?.after).toMatchObject({ id: sell });
  expect(reaffirmPage?.changeLog).toEqual([]);
  expect(reaffirmPage?.openFlag).toBe(false);

  const buyPage = await getCallPage(db, buy);
  expect(buyPage?.source?.linkOk).toBe(false); // the page then shows only the archived copy
  expect(buyPage?.openFlag).toBe(false); // an upheld flag is decided, not under review

  expect(await getCallPage(db, 9999)).toBeNull();
});

it('submitFlag stores an open flag only for a valid email and a reason of at least 10 characters', async () => {
  const { db, p, aapl } = await setup();
  const id = await insertCall(db, stance(p.id, aapl.id, '2024-01-10'));
  const reason = 'The quote is from another show.';

  expect(await submitFlag(db, { callId: id, email: 'not-an-email', reason })).toMatchObject({ ok: false, field: 'email' });
  expect(await submitFlag(db, { callId: id, email: 'a@b', reason })).toMatchObject({ ok: false, field: 'email' });
  expect(await submitFlag(db, { callId: id, email: 'reader@example.com', reason: '  123456789  ' })).toMatchObject({
    ok: false,
    field: 'reason',
  });
  expect(await submitFlag(db, { callId: 9999, email: 'reader@example.com', reason })).toMatchObject({ ok: false });
  // Ids a client could bind into the server action that no call can have, kept away from the database.
  for (const callId of [0, -1, 1.5, 3_000_000_000, Number.NaN]) {
    expect(await submitFlag(db, { callId, email: 'reader@example.com', reason })).toMatchObject({ ok: false, field: 'call' });
  }
  expect(await db.select().from(flag)).toEqual([]);
  expect((await getCallPage(db, id))?.openFlag).toBe(false);

  expect(await submitFlag(db, { callId: id, email: ' reader@example.com ', reason: ' 1234567890 ' })).toEqual({ ok: true });
  expect(await db.select().from(flag)).toEqual([
    { id: expect.any(Number), callId: id, email: 'reader@example.com', reason: '1234567890', status: 'open', decidedAt: null, decisionNote: null, visitor: null, createdAt: expect.any(Date) },
  ]);
  expect((await getCallPage(db, id))?.openFlag).toBe(true);
});
