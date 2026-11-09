import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  countSentences,
  findPreviousCall,
  insertCall,
  updateCall,
  type NewCall,
  type NewSource,
} from '../../src/core/calls';
import type { Db } from '../../src/db/client';
import { asset, call, changeLog, person, source, thread } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [p, other] = await db
    .insert(person)
    .values([
      { slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' },
      { slug: 'other-pundit', name: 'Other pundit', group: 'tv' },
    ])
    .returning();
  const [aapl, msft, sp500] = await db
    .insert(asset)
    .values([
      { ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' },
      { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
      { slug: 'sp500', name: 'S&P 500', type: 'index' },
    ])
    .returning();
  return { db, p, other, aapl, msft, sp500 };
}

const src = (over: Partial<NewSource> = {}): NewSource => ({
  url: 'https://example.com/recap',
  archivedUrl: 'https://web.archive.org/web/20250110160000/https://example.com/recap',
  outlet: 'Example News',
  publishedAt: new Date('2025-01-10T16:00:00Z'),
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

/** thread_id and previous_call_id of every call, by call id. */
async function links(db: Db) {
  const rows = await db
    .select({ id: call.id, threadId: call.threadId, previousCallId: call.previousCallId })
    .from(call)
    .orderBy(asc(call.id));
  return new Map(rows.map((r) => [r.id, r]));
}

it("links a new call to the same person's previous call on the asset", async () => {
  const { db, p, other, aapl, msft } = await setup();
  const buy = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  await insertCall(db, stance(p.id, msft.id, '2025-01-20')); // same person, other asset
  await insertCall(db, stance(other.id, aapl.id, '2025-01-27')); // same asset, other person
  const sell = await insertCall(db, stance(p.id, aapl.id, '2025-02-12', { direction: 'bearish' }));

  const rows = await links(db);
  expect(rows.get(buy)!.previousCallId).toBeNull();
  expect(rows.get(sell)!.previousCallId).toBe(buy);
  expect(rows.get(sell)!.threadId).toBe(rows.get(buy)!.threadId);
  expect(await db.select().from(thread)).toHaveLength(3); // one per person per asset
  expect(await findPreviousCall(db, p.id, aapl.id, new Date('2025-02-12T17:00:00Z'))).toBe(buy);
  expect(await findPreviousCall(db, p.id, aapl.id, new Date('2025-01-10T17:00:00Z'))).toBeNull(); // strictly before

  const [saved] = await db.select().from(call).innerJoin(source, eq(source.id, call.sourceId)).where(eq(call.id, sell));
  expect(saved.call).toMatchObject({ personId: p.id, assetId: aapl.id, type: 'stance', direction: 'bearish', status: 'open' });
  expect(saved.source).toMatchObject({
    url: 'https://example.com/recap',
    archivedUrl: 'https://web.archive.org/web/20250110160000/https://example.com/recap',
    outlet: 'Example News',
    excerpt: 'Apple is a buy. I would own it here.',
    linkOk: true,
    checkedAt: null,
  });
});

it('stance, trade and target calls share the person and asset thread; claims and calls without an asset get none', async () => {
  const { db, p, sp500 } = await setup();
  const base = { personId: p.id, assetId: sp500.id, source: src() };
  const view = await insertCall(db, stance(p.id, sp500.id, '2025-01-06'));
  const target = await insertCall(db, {
    ...base,
    type: 'target',
    targetValue: 6500,
    deadline: '2025-12-31',
    madeAt: new Date('2025-01-08T17:00:00Z'),
  });
  const trade = await insertCall(db, {
    ...base,
    type: 'trade',
    direction: 'bullish',
    tradeDate: '2025-01-09',
    madeAt: new Date('2025-01-15T17:00:00Z'),
  });
  const claim = await insertCall(db, {
    ...base,
    type: 'claim',
    claimText: 'The index ends the year above 6,500.',
    resolutionTest: 'The S&P 500 closes above 6,500 on 2025-12-31.',
    deadline: '2025-12-31',
    madeAt: new Date('2025-01-20T17:00:00Z'),
  });
  const vague = await insertCall(db, {
    personId: p.id,
    type: 'stance',
    direction: 'bullish',
    notScorableReason: 'vague',
    madeAt: new Date('2025-01-21T17:00:00Z'),
    source: src(),
  });

  const threads = await db.select().from(thread);
  expect(threads).toHaveLength(1);
  expect(threads[0]).toMatchObject({ personId: p.id, assetId: sp500.id, topic: null });
  const rows = await links(db);
  expect([view, target, trade].map((id) => rows.get(id)!.threadId)).toEqual([threads[0].id, threads[0].id, threads[0].id]);
  expect([view, target, trade].map((id) => rows.get(id)!.previousCallId)).toEqual([null, view, target]);
  expect(rows.get(claim)).toMatchObject({ threadId: null, previousCallId: null });
  expect(rows.get(vague)).toMatchObject({ threadId: null, previousCallId: null });
});

it('re-points the next later call when an earlier call arrives late', async () => {
  const { db, p, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10', { direction: 'bearish' }));
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10')); // backfilled between them
  const dec = await insertCall(db, stance(p.id, aapl.id, '2024-12-10')); // before all of them

  const rows = await links(db);
  expect([dec, jan, feb, mar].map((id) => rows.get(id)!.previousCallId)).toEqual([null, dec, jan, feb]);
});

it('calls made at the same moment chain in id order, the order scoring uses (ruling R9e)', async () => {
  const { db, p, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));
  const lot1 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const lot2 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));

  const rows = await links(db);
  expect([jan, lot1, lot2, mar].map((id) => rows.get(id)!.previousCallId)).toEqual([null, jan, lot1, lot2]);
  // findPreviousCall still takes a moment: the latest call strictly before it, the higher id among ties
  expect(await findPreviousCall(db, p.id, aapl.id, new Date('2025-03-10T17:00:00Z'))).toBe(lot2);
  expect(await findPreviousCall(db, p.id, aapl.id, new Date('2025-02-10T17:00:00Z'))).toBe(jan);
});

it('a late call before calls made at the same moment re-points only the first of them', async () => {
  const { db, p, aapl } = await setup();
  const lot1 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const lot2 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10')); // arrives late

  const rows = await links(db);
  expect([jan, lot1, lot2, mar].map((id) => rows.get(id)!.previousCallId)).toEqual([null, jan, lot1, lot2]);
});

it('rejects a three-sentence excerpt and a missing archived URL', async () => {
  const { db, p, aapl } = await setup();
  const threeSentences = src({ excerpt: 'Apple is a buy. Microsoft is a sell. I would own both anyway.' });
  await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: threeSentences }))).rejects.toThrow(
    'The excerpt has 3 sentences; at most 2 are allowed',
  );
  for (const archivedUrl of ['', '  ', undefined as unknown as string]) {
    await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: src({ archivedUrl }) }))).rejects.toThrow(
      'A call needs an archived URL of its source',
    );
  }
  for (const url of ['', '  ']) {
    await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: src({ url }) }))).rejects.toThrow(
      'A call needs the URL of its source',
    );
  }
  expect(await db.select().from(call)).toHaveLength(0);
  expect(await db.select().from(source)).toHaveLength(0);

  // Abbreviations and decimals don't end a sentence (ruling R5).
  await insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: src({ excerpt: 'Apple Inc. - Common Stock (AAPL)' }) }));
  const twoSentences = 'U.S. stocks rose 3.5% vs. bonds. Apple Inc. and Microsoft Corp. led, e.g. on earnings.';
  await insertCall(db, stance(p.id, aapl.id, '2025-01-13', { source: src({ excerpt: twoSentences }) }));
  expect(await db.select().from(call)).toHaveLength(2);
});

describe('countSentences', () => {
  it.each([
    ['Apple Inc. - Common Stock (AAPL)', 1],
    ['Berkshire Hathaway Inc. Cl. B - Common Stock (BRK.B)', 1],
    ['J.M. Smucker Co. - Common Stock (SJM)', 1],
    ['Blackstone L.P. and Brookfield Ltd. look cheap, i.e. buys.', 1],
    ['Mr. Smith, Mrs. Jones, Ms. Lee and Dr. Patel of St. Louis hold No. 2 notes vs. Jr. and Sr. debt, etc. today.', 1],
    ['Federal Natl. Mtg. Assn. - Pfd. Series S', 1],
    ['Warner Bros. Discovery, Inc. - Series A Common Stock (WBD) [ST]', 1],
    ['He holds a Ph.D. in economics. Buy it.', 2],
    ['Acme Ind. - Common Stock (ACME)', 1], // a period before " - " never ends a sentence, listed or not
    ['Stocks rose 3.5% today. I would buy more.', 2],
    ['Apple will hit $4T. Buy it. Sell Microsoft.', 3], // a letter after a digit or "$" is an amount, not an initial
    ['Revenue could reach $3B. Buy it.', 2],
    ['Nvidia could add 1.5T. Buy it.', 2],
    ['The market will rally ... maybe 10%.', 1],
    ['The market will rally… maybe 10%.', 1],
    ['The market will rally . . . maybe 10%.', 1],
    ['Apple is a buy . . . I would own it here.', 1],
    ['He said "sell." Then he bought.', 2],
    ['Buy Apple. Sell Microsoft. Hold the rest.', 3],
    ['Is it a buy? Yes! Buy it.', 3],
    ['', 0],
    ['   ', 0],
  ])('%j has %i sentences', (text, n) => {
    expect(countSentences(text)).toBe(n);
  });

  it('counts very long input in linear time', () => {
    expect(countSentences(`${'a'.repeat(200_000)} bb. ${'.'.repeat(200_000)}c`)).toBe(2);
    expect(countSentences(`${'. '.repeat(200_000)}x`)).toBe(1);
  });
});

it('targets need a value and a deadline; claims need a claim, a resolution test and a deadline', async () => {
  const { db, p, sp500 } = await setup();
  const base = { personId: p.id, assetId: sp500.id, madeAt: new Date('2025-01-06T17:00:00Z'), source: src() };
  await expect(insertCall(db, { ...base, type: 'target', targetValue: 6500 })).rejects.toThrow('A target call needs deadline');
  await expect(insertCall(db, { ...base, type: 'target', deadline: '2025-12-31' })).rejects.toThrow(
    'A target call needs targetValue',
  );
  await expect(insertCall(db, { ...base, type: 'target', targetValue: NaN, deadline: '2025-12-31' })).rejects.toThrow(
    'A target call needs targetValue',
  );
  await expect(insertCall(db, { ...base, type: 'claim', claimText: 'Robotaxis by 2026.', deadline: '2026-12-31' })).rejects.toThrow(
    'A claim call needs resolutionTest',
  );
  await expect(insertCall(db, { ...base, type: 'claim', claimText: ' ' })).rejects.toThrow(
    'A claim call needs claimText, resolutionTest, deadline',
  );
  expect(await db.select().from(call)).toHaveLength(0);

  await insertCall(db, { ...base, type: 'target', targetValue: 6500, deadline: '2025-12-31' });
  await insertCall(db, {
    ...base,
    type: 'claim',
    claimText: 'Robotaxis by 2026.',
    resolutionTest: 'Paid driverless rides are offered in a US city by 2026-12-31.',
    deadline: '2026-12-31',
  });
  expect(await db.select().from(call)).toHaveLength(2);
});

it('rejects a duplicate externalId, and a failed insert writes nothing', async () => {
  const { db, p, aapl } = await setup();
  const first = await insertCall(db, stance(p.id, aapl.id, '2025-01-10', { externalId: 'house:20025207:0' }));
  await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-13', { externalId: 'house:20025207:0' }))).rejects.toThrow(
    `externalId "house:20025207:0" is already used by call ${first}`,
  );
  // An unknown person fails at the thread insert, after the source row was written: that row must be rolled back.
  await expect(insertCall(db, stance(9999, aapl.id, '2025-01-13'))).rejects.toMatchObject({
    cause: { message: expect.stringContaining('violates foreign key constraint "thread_person_id_person_id_fk"') },
  });
  expect(await db.select().from(call)).toHaveLength(1);
  expect(await db.select().from(source)).toHaveLength(1);
  expect(await db.select().from(thread)).toHaveLength(1);
});

it('updateCall writes one change_log row per changed field with the reason', async () => {
  const { db, p, sp500 } = await setup();
  const id = await insertCall(db, {
    personId: p.id,
    assetId: sp500.id,
    type: 'target',
    direction: 'bullish',
    targetValue: 6000,
    deadline: '2025-12-31',
    madeAt: new Date('2025-01-06T17:00:00Z'),
    source: src(),
  });
  const log = () =>
    db
      .select({ callId: changeLog.callId, field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue, reason: changeLog.reason })
      .from(changeLog)
      .orderBy(asc(changeLog.id));

  // deadline and direction are unchanged, so they get no rows
  await updateCall(db, id, { targetValue: 6500, deadline: '2025-12-31', direction: 'bullish', deadlineMoved: true }, 'Misread the transcript');
  expect(await log()).toEqual([
    { callId: id, field: 'target_value', oldValue: '6000', newValue: '6500', reason: 'Misread the transcript' },
    { callId: id, field: 'deadline_moved', oldValue: 'false', newValue: 'true', reason: 'Misread the transcript' },
  ]);
  const [row] = await db.select().from(call).where(eq(call.id, id));
  expect(row).toMatchObject({ targetValue: 6500, deadline: '2025-12-31', direction: 'bullish', deadlineMoved: true });

  // a patch that changes nothing, or only passes undefined, writes nothing
  await updateCall(db, id, { targetValue: 6500, notScorableReason: undefined }, 'Nothing changes');
  expect(await log()).toHaveLength(2);

  await updateCall(db, id, { madeAt: new Date('2025-01-07T15:00:00Z'), notScorableReason: 'conditional' }, 'Corrected date');
  expect((await log()).slice(2)).toEqual([
    { callId: id, field: 'made_at', oldValue: '2025-01-06T17:00:00.000Z', newValue: '2025-01-07T15:00:00.000Z', reason: 'Corrected date' },
    { callId: id, field: 'not_scorable_reason', oldValue: null, newValue: 'conditional', reason: 'Corrected date' },
  ]);
  const changedAt = await db.select({ at: changeLog.changedAt }).from(changeLog);
  expect(changedAt.every((r) => r.at instanceof Date)).toBe(true);
});

it('updateCall swaps in a new source and logs each changed source field', async () => {
  const { db, p, aapl } = await setup();
  const id = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  await db.update(source).set({ linkOk: false, checkedAt: new Date('2025-02-01T06:00:00Z') });
  const earlier = src({
    url: 'https://example.com/first-report',
    archivedUrl: 'https://web.archive.org/web/20250109120000/https://example.com/first-report',
    publishedAt: new Date('2025-01-09T12:00:00Z'),
  });
  await updateCall(db, id, { source: earlier }, 'Earlier source found');

  const log = await db
    .select({ field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue, reason: changeLog.reason })
    .from(changeLog)
    .orderBy(asc(changeLog.id));
  expect(log).toEqual([
    { field: 'source.url', oldValue: 'https://example.com/recap', newValue: 'https://example.com/first-report', reason: 'Earlier source found' },
    {
      field: 'source.archived_url',
      oldValue: 'https://web.archive.org/web/20250110160000/https://example.com/recap',
      newValue: 'https://web.archive.org/web/20250109120000/https://example.com/first-report',
      reason: 'Earlier source found',
    },
    { field: 'source.published_at', oldValue: '2025-01-10T16:00:00.000Z', newValue: '2025-01-09T12:00:00.000Z', reason: 'Earlier source found' },
  ]);
  const [saved] = await db.select().from(call).innerJoin(source, eq(source.id, call.sourceId)).where(eq(call.id, id));
  expect(saved.source).toMatchObject({ url: earlier.url, archivedUrl: earlier.archivedUrl, linkOk: true, checkedAt: null }); // new URL, unchecked
  expect(await db.select().from(source)).toHaveLength(1);
});

it('updateCall keeps the link check of a source whose URL stays the same', async () => {
  const { db, p, aapl } = await setup();
  const id = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const checkedAt = new Date('2025-02-01T06:00:00Z');
  await db.update(source).set({ linkOk: false, checkedAt });
  await updateCall(db, id, { source: src({ excerpt: 'Apple is a buy.' }) }, 'Typo in the quote');

  const log = await db.select({ field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue }).from(changeLog);
  expect(log).toEqual([{ field: 'source.excerpt', oldValue: 'Apple is a buy. I would own it here.', newValue: 'Apple is a buy.' }]);
  const [saved] = await db.select().from(source);
  expect(saved).toMatchObject({ excerpt: 'Apple is a buy.', linkOk: false, checkedAt }); // still known broken
});

it('updateCall clears a field patched to null and logs it with new_value null; required fields cannot be cleared', async () => {
  const { db, p, sp500 } = await setup();
  const id = await insertCall(db, stance(p.id, sp500.id, '2025-01-06', { notScorableReason: 'vague', deadline: '2025-12-31' }));
  const log = () =>
    db
      .select({ field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue })
      .from(changeLog)
      .orderBy(asc(changeLog.id));

  await updateCall(db, id, { notScorableReason: null, deadline: null }, 'Scorable after all');
  expect(await log()).toEqual([
    { field: 'deadline', oldValue: '2025-12-31', newValue: null },
    { field: 'not_scorable_reason', oldValue: 'vague', newValue: null },
  ]);
  const [row] = await db.select().from(call).where(eq(call.id, id));
  expect(row).toMatchObject({ notScorableReason: null, deadline: null });

  await updateCall(db, id, { deadline: null, notScorableReason: undefined }, 'Already empty'); // nothing changes
  expect(await log()).toHaveLength(2);

  const target = await insertCall(db, {
    personId: p.id,
    assetId: sp500.id,
    type: 'target',
    targetValue: 6500,
    deadline: '2025-12-31',
    madeAt: new Date('2025-01-08T17:00:00Z'),
    source: src(),
  });
  await expect(updateCall(db, target, { deadline: null }, 'No deadline')).rejects.toThrow('A target call needs deadline');
  await expect(updateCall(db, target, { madeAt: null, personId: null }, 'Unknown')).rejects.toThrow(
    "personId, madeAt can't be cleared",
  );
  await expect(updateCall(db, target, { source: null }, 'No source')).rejects.toThrow("source can't be cleared");
  expect(await log()).toHaveLength(2);
  const [kept] = await db.select().from(call).where(eq(call.id, target));
  expect(kept).toMatchObject({ deadline: '2025-12-31', personId: p.id });
});

it('updateCall gives a call stored without a source (e.g. seeded directly) its first source', async () => {
  const { db, p, aapl } = await setup();
  const [bare] = await db
    .insert(call)
    .values({ personId: p.id, assetId: aapl.id, type: 'stance', direction: 'bullish', madeAt: new Date('2025-03-03T17:00:00Z') })
    .returning();
  await updateCall(db, bare.id, { source: src() }, 'Source added');

  const [saved] = await db.select().from(call).innerJoin(source, eq(source.id, call.sourceId)).where(eq(call.id, bare.id));
  expect(saved.source).toMatchObject({ url: src().url, archivedUrl: src().archivedUrl, excerpt: src().excerpt });
  const log = await db.select({ field: changeLog.field, oldValue: changeLog.oldValue }).from(changeLog).orderBy(asc(changeLog.id));
  expect(log).toEqual(
    ['source.url', 'source.archived_url', 'source.outlet', 'source.published_at', 'source.excerpt'].map((field) => ({ field, oldValue: null })),
  );
});

it('updateCall moves a call to its new place when its date, asset or type changes', async () => {
  const { db, p, aapl, msft } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));

  await updateCall(db, jan, { madeAt: new Date('2025-04-10T17:00:00Z') }, 'Wrong date');
  let rows = await links(db);
  expect([feb, mar, jan].map((id) => rows.get(id)!.previousCallId)).toEqual([null, feb, mar]);

  await updateCall(db, mar, { assetId: msft.id }, 'Wrong ticker');
  rows = await links(db);
  expect(rows.get(mar)!.previousCallId).toBeNull();
  expect(rows.get(mar)!.threadId).not.toBe(rows.get(feb)!.threadId);
  expect(rows.get(jan)!.previousCallId).toBe(feb);

  await updateCall(
    db,
    feb,
    { type: 'claim', claimText: 'Apple doubles by June.', resolutionTest: 'AAPL closes at twice its price by 2025-06-30.', deadline: '2025-06-30' },
    'It was a claim',
  );
  rows = await links(db);
  expect(rows.get(feb)).toMatchObject({ threadId: null, previousCallId: null });
  expect(rows.get(jan)!.previousCallId).toBeNull();
});

it("updateCall re-links the calls after a moved call's old and new places, in (made_at, id) order", async () => {
  const { db, p, other, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));
  const apr = await insertCall(db, stance(p.id, aapl.id, '2025-04-10'));
  const order = async (ids: number[]) => {
    const rows = await links(db);
    return ids.map((id) => rows.get(id)!.previousCallId);
  };

  // mar moves before jan, past two calls: jan now follows mar, and apr follows feb
  await updateCall(db, mar, { madeAt: new Date('2025-01-05T17:00:00Z') }, 'Wrong date');
  expect(await order([mar, jan, feb, apr])).toEqual([null, mar, jan, feb]);

  // mar moves to feb's moment; its higher id puts it after feb
  await updateCall(db, mar, { madeAt: new Date('2025-02-10T17:00:00Z') }, 'Wrong date');
  expect(await order([jan, feb, mar, apr])).toEqual([null, jan, feb, mar]);

  // feb belongs to another person: it starts that person's thread, and mar now follows jan
  await updateCall(db, feb, { personId: other.id }, 'Wrong person');
  expect(await order([jan, mar, apr, feb])).toEqual([null, jan, mar, null]);
  const rows = await links(db);
  const [moved] = await db.select().from(thread).where(eq(thread.id, rows.get(feb)!.threadId!));
  expect(moved).toMatchObject({ personId: other.id, assetId: aapl.id });
  expect(rows.get(mar)!.threadId).toBe(rows.get(jan)!.threadId);
});

it('updateCall validates the result and writes nothing when it fails', async () => {
  const { db, p, aapl } = await setup();
  const id = await insertCall(db, stance(p.id, aapl.id, '2025-01-10', { externalId: 'a' }));
  await insertCall(db, stance(p.id, aapl.id, '2025-01-13', { externalId: 'b' }));

  await expect(updateCall(db, id, { type: 'target' }, 'Was a target')).rejects.toThrow('A target call needs targetValue, deadline');
  await expect(updateCall(db, id, { source: src({ excerpt: 'One. Two. Three.' }) }, 'New quote')).rejects.toThrow('3 sentences');
  await expect(updateCall(db, id, { externalId: 'b' }, 'Renumbered')).rejects.toThrow('externalId "b" is already used');
  await expect(updateCall(db, id, { direction: 'bearish' }, ' ')).rejects.toThrow('updateCall needs a reason');
  await expect(updateCall(db, 9999, { direction: 'bearish' }, 'Typo')).rejects.toThrow('Call 9999 not found');

  expect(await db.select().from(changeLog)).toHaveLength(0);
  const [row] = await db.select().from(call).where(eq(call.id, id));
  expect(row).toMatchObject({ type: 'stance', direction: 'bullish', externalId: 'a' });
});
