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

/** previous_call_id of each call in `ids`, in that order. */
async function previousIds(db: Db, ids: number[]) {
  const rows = await links(db);
  return ids.map((id) => rows.get(id)!.previousCallId);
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

it('stance, trade and target calls share the person and asset thread; a claim without a topic and a call without an asset get none', async () => {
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
    claimText: 'The index ends the year well above here.',
    notScorableReason: 'vague', // only a claim that is not scorable may have no topic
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
    // every word added after R5, each mid-sentence (not before " - ")
    ['Apollo Bros. Intl. Natl. Assn. Mtg. Hldgs. Pfd. Grp. Mfg. Svcs. Cos. Ph.D. ADR. Ord. Ser. Var. Nt. Gtd. Sub. Conv. Cv. Common Stock', 1],
    ['Acme Ind. - Common Stock (ACME)', 1], // a period before " - " never ends a sentence, listed or not
    ['MSFT [OP] P 10/01/2018 10/05/2018 $1,001 - $15,000 Call options, strike $110, Exp. 11/16/18', 1], // an option's expiry
    ['Stocks rose 3.5% today. I would buy more.', 2],
    ['Apple will hit $4T. Buy it. Sell Microsoft.', 3], // one letter after a digit or "$" is an amount, not an initial
    ['Revenue could reach $3B. Buy it.', 2],
    ['Nvidia could add 1.5T. Buy it.', 2],
    ['Apple reports at 4p.m. today. Buy it.', 2], // initials after a digit are a time
    ['Buy before 10a.m. tomorrow. Sell by 3p.m. Friday.', 2],
    ['Stocks open at 9:30a.m. sharp. Buy early.', 2],
    ['The market will rally ... maybe 10%.', 1],
    ['The market will rally… maybe 10%.', 1],
    ['The market will rally . . . maybe 10%.', 1],
    ['Apple is a buy . . . I would own it here.', 1],
    ['The market will rally .  .  . maybe 10%.', 1],
    ['Apple is a buy .  .  . I would own it here.', 1],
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

it('targets need a value and a deadline; claims need a claim, a resolution test, a deadline and a topic', async () => {
  const { db, p, sp500 } = await setup();
  const base = { personId: p.id, assetId: sp500.id, madeAt: new Date('2025-01-06T17:00:00Z'), source: src() };
  await expect(insertCall(db, { ...base, type: 'target', targetValue: 6500 })).rejects.toThrow('A target call needs deadline');
  await expect(insertCall(db, { ...base, type: 'target', deadline: '2025-12-31' })).rejects.toThrow(
    'A target call needs targetValue',
  );
  await expect(insertCall(db, { ...base, type: 'target', targetValue: NaN, deadline: '2025-12-31' })).rejects.toThrow(
    'A target call needs targetValue',
  );
  const robotaxis = {
    ...base,
    type: 'claim',
    claimText: 'Robotaxis by 2026.',
    resolutionTest: 'Paid driverless rides are offered in a US city by 2026-12-31.',
    deadline: '2026-12-31',
    claimTopic: 'robotaxis',
  } as const;
  await expect(insertCall(db, { ...robotaxis, resolutionTest: undefined })).rejects.toThrow('A claim call needs resolutionTest');
  await expect(insertCall(db, { ...base, type: 'claim', claimText: ' ' })).rejects.toThrow(
    'A claim call needs claimText, resolutionTest, deadline, claimTopic',
  );
  // A scorable claim without a topic could never be threaded with the statements that follow it up.
  await expect(insertCall(db, { ...robotaxis, claimTopic: undefined })).rejects.toThrow('A claim call needs claimTopic');
  await expect(insertCall(db, { ...robotaxis, claimTopic: ' \n ' })).rejects.toThrow('A claim call needs claimTopic');
  expect(await db.select().from(call)).toHaveLength(0);

  await insertCall(db, { ...base, type: 'target', targetValue: 6500, deadline: '2025-12-31' });
  await insertCall(db, robotaxis);
  expect(await db.select().from(call)).toHaveLength(2);
});

it('a not-scorable call may lack what its type needs, except a claim its text (ruling R3-31)', async () => {
  const { db, p, sp500 } = await setup();
  const base = { personId: p.id, assetId: sp500.id, madeAt: new Date('2025-01-06T17:00:00Z'), source: src() };
  const vague = await insertCall(db, { ...base, type: 'target', notScorableReason: 'vague' });
  const untestable = await insertCall(db, { ...base, type: 'claim', claimText: 'The sedan gets cheaper.', notScorableReason: 'untestable' });
  await expect(insertCall(db, { ...base, type: 'claim', notScorableReason: 'vague' })).rejects.toThrow('A claim call needs claimText');
  await expect(insertCall(db, { ...base, type: 'claim', claimText: ' ', notScorableReason: 'vague' })).rejects.toThrow(
    'A claim call needs claimText',
  );
  const saved = await db.select().from(call).orderBy(asc(call.id));
  expect(saved.map((c) => [c.id, c.type, c.targetValue, c.deadline, c.resolutionTest, c.notScorableReason])).toEqual([
    [vague, 'target', null, null, null, 'vague'],
    [untestable, 'claim', null, null, null, 'untestable'],
  ]);

  // updateCall follows the same rule: the reason can't be taken off a call that lacks its fields, and a call given one may lose them.
  await expect(updateCall(db, vague, { notScorableReason: null }, 'Scorable after all')).rejects.toThrow(
    'A target call needs targetValue, deadline',
  );
  await expect(updateCall(db, untestable, { notScorableReason: null }, 'Scorable after all')).rejects.toThrow(
    'A claim call needs resolutionTest, deadline, claimTopic',
  );
  await expect(updateCall(db, untestable, { claimText: null }, 'No text')).rejects.toThrow('A claim call needs claimText');
  const full = await insertCall(db, { ...base, type: 'target', targetValue: 6500, deadline: '2025-12-31' });
  await updateCall(db, full, { notScorableReason: 'conditional', targetValue: null }, 'Tied to a rate cut');
  const [row] = await db.select().from(call).where(eq(call.id, full));
  expect(row).toMatchObject({ targetValue: null, deadline: '2025-12-31', notScorableReason: 'conditional' });
});

it('only vague, conditional and untestable relax what a call needs; the reasons scoring writes do not', async () => {
  const { db, p, sp500 } = await setup();
  const base = { personId: p.id, assetId: sp500.id, madeAt: new Date('2025-01-06T17:00:00Z'), source: src() };
  for (const notScorableReason of ['vague', 'conditional', 'untestable'] as const) {
    await insertCall(db, { ...base, type: 'target', notScorableReason });
  }
  for (const notScorableReason of ['late_target', 'revision', 'split', 'no_price_data', 'withdrawn'] as const) {
    await expect(insertCall(db, { ...base, type: 'target', notScorableReason }), notScorableReason).rejects.toThrow(
      'A target call needs targetValue, deadline',
    );
    await expect(insertCall(db, { ...base, type: 'claim', claimText: 'It ships.', notScorableReason }), notScorableReason).rejects.toThrow(
      'A claim call needs resolutionTest, deadline, claimTopic',
    );
  }
  expect(await db.select().from(call)).toHaveLength(3);

  // The nightly job writes its reason on a complete target; that does not let a later correction empty it.
  const late = await insertCall(db, { ...base, type: 'target', targetValue: 6500, deadline: '2025-02-28' });
  await db.update(call).set({ notScorableReason: 'late_target' }).where(eq(call.id, late));
  await expect(updateCall(db, late, { targetValue: null }, 'No number')).rejects.toThrow('A target call needs targetValue');
});

it('insertCall needs a person, a type and a time, missing or null, in the words updateCall uses', async () => {
  const { db, p, aapl } = await setup();
  await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { madeAt: undefined }))).rejects.toThrow('A call needs madeAt');
  const blank = { personId: null, type: undefined } as unknown as Partial<NewCall>;
  await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', blank))).rejects.toThrow('A call needs personId, type');
  expect(await db.select().from(call)).toHaveLength(0);
  expect(await db.select().from(source)).toHaveLength(0);

  // deadlineMoved may be left out: it is stored as false
  const id = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const [row] = await db.select().from(call).where(eq(call.id, id));
  expect(row.deadlineMoved).toBe(false);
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

it('stores who held the asset, the disclosed range and a claim topic, and updateCall corrects and logs them', async () => {
  const { db, p, aapl } = await setup();
  const id = await insertCall(db, {
    personId: p.id,
    assetId: aapl.id,
    type: 'trade',
    direction: 'bullish',
    tradeDate: '2025-01-09',
    madeAt: new Date('2025-01-09T17:00:00Z'),
    owner: 'spouse',
    amountRange: '$1,001 - $15,000',
    claimTopic: 'iphone-sales',
    source: src(),
  });
  const saved = async () => (await db.select().from(call).where(eq(call.id, id)))[0];
  expect(await saved()).toMatchObject({ owner: 'spouse', amountRange: '$1,001 - $15,000', claimTopic: 'iphone-sales' });
  // left out, they are stored as null
  const plain = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const [bare] = await db.select().from(call).where(eq(call.id, plain));
  expect(bare).toMatchObject({ owner: null, amountRange: null, claimTopic: null });

  await updateCall(db, id, { owner: 'joint', amountRange: '$15,001 - $50,000', claimTopic: 'iphone-sales' }, 'Amended filing 20025300');
  expect(await saved()).toMatchObject({ owner: 'joint', amountRange: '$15,001 - $50,000', claimTopic: 'iphone-sales' });
  const log = await db
    .select({ field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue, reason: changeLog.reason })
    .from(changeLog)
    .orderBy(asc(changeLog.id));
  expect(log).toEqual([
    { field: 'owner', oldValue: 'spouse', newValue: 'joint', reason: 'Amended filing 20025300' },
    { field: 'amount_range', oldValue: '$1,001 - $15,000', newValue: '$15,001 - $50,000', reason: 'Amended filing 20025300' },
  ]);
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
  await expect(updateCall(db, target, { madeAt: null, personId: null }, 'Unknown')).rejects.toThrow('A call needs personId, madeAt');
  await expect(updateCall(db, target, { deadlineMoved: null }, 'Unknown')).rejects.toThrow('A call needs deadlineMoved');
  await expect(updateCall(db, target, { source: null }, 'No source')).rejects.toThrow("source can't be cleared");
  expect(await log()).toHaveLength(2);
  const [kept] = await db.select().from(call).where(eq(call.id, target));
  expect(kept).toMatchObject({ deadline: '2025-12-31', personId: p.id });
});

it('updateCall clearing assetId takes the call out of its thread and re-links the call after it', async () => {
  const { db, p, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));

  await updateCall(db, feb, { assetId: null }, 'Asset unclear');
  const rows = await links(db);
  expect(rows.get(feb)).toMatchObject({ threadId: null, previousCallId: null });
  expect(rows.get(mar)!.previousCallId).toBe(jan);
  expect(await db.select().from(thread)).toHaveLength(1);
  const [row] = await db.select().from(call).where(eq(call.id, feb));
  expect(row.assetId).toBeNull();
  const log = await db.select({ field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue }).from(changeLog);
  expect(log).toEqual([{ field: 'asset_id', oldValue: String(aapl.id), newValue: null }]);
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
    {
      type: 'claim',
      claimText: 'Apple doubles by June.',
      resolutionTest: 'AAPL closes at twice its price by 2025-06-30.',
      deadline: '2025-06-30',
      claimTopic: 'share price',
    },
    'It was a claim',
  );
  rows = await links(db);
  expect(rows.get(feb)!.previousCallId).toBeNull();
  expect(rows.get(feb)!.threadId).not.toBe(rows.get(jan)!.threadId); // out of the asset thread, into its topic's
  expect(rows.get(jan)!.previousCallId).toBeNull();
});

it("updateCall re-links the calls after a moved call's old and new places, in (made_at, id) order", async () => {
  const { db, p, other, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));
  const apr = await insertCall(db, stance(p.id, aapl.id, '2025-04-10'));

  // mar moves before jan, past two calls: jan now follows mar, and apr follows feb
  await updateCall(db, mar, { madeAt: new Date('2025-01-05T17:00:00Z') }, 'Wrong date');
  expect(await previousIds(db, [mar, jan, feb, apr])).toEqual([null, mar, jan, feb]);

  // mar moves to feb's moment; its higher id puts it after feb
  await updateCall(db, mar, { madeAt: new Date('2025-02-10T17:00:00Z') }, 'Wrong date');
  expect(await previousIds(db, [jan, feb, mar, apr])).toEqual([null, jan, feb, mar]);

  // feb belongs to another person: it starts that person's thread, and mar now follows jan
  await updateCall(db, feb, { personId: other.id }, 'Wrong person');
  expect(await previousIds(db, [jan, mar, apr, feb])).toEqual([null, jan, mar, null]);
  const rows = await links(db);
  const [moved] = await db.select().from(thread).where(eq(thread.id, rows.get(feb)!.threadId!));
  expect(moved).toMatchObject({ personId: other.id, assetId: aapl.id });
  expect(rows.get(mar)!.threadId).toBe(rows.get(jan)!.threadId);
});

it("updateCall puts a call moved to another call's moment before it when its id is lower (ruling R9e)", async () => {
  const { db, p, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const x = await insertCall(db, stance(p.id, aapl.id, '2025-03-10')); // a lower id than feb
  const feb = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  expect(await previousIds(db, [jan, feb, x])).toEqual([null, jan, feb]);

  await updateCall(db, x, { madeAt: new Date('2025-02-10T17:00:00Z') }, 'Wrong date');
  expect(await previousIds(db, [jan, x, feb])).toEqual([null, jan, x]);
});

it('updateCall lands a lower-id call before the higher ids at its new moment and re-points only the first', async () => {
  const { db, p, aapl } = await setup();
  const x = await insertCall(db, stance(p.id, aapl.id, '2025-01-05'));
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const lot1 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const lot2 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  expect(await previousIds(db, [x, jan, lot1, lot2])).toEqual([null, x, jan, lot1]);

  await updateCall(db, x, { madeAt: new Date('2025-02-10T17:00:00Z') }, 'Wrong date');
  expect(await previousIds(db, [jan, x, lot1, lot2])).toEqual([null, jan, x, lot1]);
});

it('updateCall moving the middle of three same-moment calls away re-links the third to the first', async () => {
  const { db, p, aapl } = await setup();
  const jan = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  const lot1 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const lot2 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const lot3 = await insertCall(db, stance(p.id, aapl.id, '2025-02-10'));
  const mar = await insertCall(db, stance(p.id, aapl.id, '2025-03-10'));
  expect(await previousIds(db, [jan, lot1, lot2, lot3, mar])).toEqual([null, jan, lot1, lot2, lot3]);

  await updateCall(db, lot2, { madeAt: new Date('2025-01-05T17:00:00Z') }, 'Wrong date');
  expect(await previousIds(db, [lot2, jan, lot1, lot3, mar])).toEqual([null, lot2, jan, lot1, lot3]);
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

it('insertCall and updateCall accept only http(s) source and archive URLs', async () => {
  const { db, p, aapl } = await setup();
  for (const url of ['javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com/a', 'example.com/recap', 'not a url']) {
    await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: src({ url }) }))).rejects.toThrow(
      /source URL must be an http or https link/,
    );
    await expect(insertCall(db, stance(p.id, aapl.id, '2025-01-10', { source: src({ archivedUrl: url }) }))).rejects.toThrow(
      /archived URL must be an http or https link/,
    );
  }
  expect(await db.select().from(call)).toHaveLength(0);

  const id = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  await expect(updateCall(db, id, { source: src({ url: 'javascript:alert(1)' }) }, 'Fixing the link')).rejects.toThrow(
    /source URL must be an http or https link/,
  );
  await expect(updateCall(db, id, { source: src({ archivedUrl: 'data:text/html,hi' }) }, 'Fixing the link')).rejects.toThrow(
    /archived URL must be an http or https link/,
  );
  expect(await db.select().from(changeLog)).toHaveLength(0);
});

/** A scorable claim on the robotaxi topic, made at noon New York time on `day`, due at the end of the next year. */
const claim = (personId: number, day: string, over: Partial<NewCall> = {}): NewCall => ({
  personId,
  type: 'claim',
  claimText: 'The robotaxi service opens to the public.',
  resolutionTest: 'A paid driverless service is open to the public by the deadline.',
  claimTopic: 'robotaxi launch',
  deadline: `${Number(day.slice(0, 4)) + 1}-12-31`,
  madeAt: new Date(`${day}T17:00:00Z`),
  source: src(),
  ...over,
});
const MOVED = 'Deadline moved by a later statement';

async function resolutions(db: Db, ids: number[]) {
  const rows = await db.select({ id: call.id, resolution: call.resolution }).from(call);
  return ids.map((id) => rows.find((r) => r.id === id)!.resolution);
}

const changes = (db: Db) =>
  db
    .select({ callId: changeLog.callId, field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue, reason: changeLog.reason })
    .from(changeLog)
    .orderBy(asc(changeLog.id));

describe('claim threads', () => {
  it('claims with a topic thread per person and topic in (made_at, id) order; a late claim re-points the claim after it', async () => {
    const { db, p } = await setup();
    const first = await insertCall(db, claim(p.id, '2019-04-22'));
    const third = await insertCall(db, claim(p.id, '2021-01-27'));
    const second = await insertCall(db, claim(p.id, '2020-04-29'));

    const threads = await db.select().from(thread);
    expect(threads).toEqual([{ id: threads[0].id, personId: p.id, assetId: null, topic: 'robotaxi launch' }]);
    const rows = await links(db);
    expect([first, second, third].map((id) => rows.get(id)!.threadId)).toEqual([threads[0].id, threads[0].id, threads[0].id]);
    expect(await previousIds(db, [first, second, third])).toEqual([null, first, second]);
    expect(await resolutions(db, [first, second, third])).toEqual([null, null, null]);
    expect(await changes(db)).toEqual([]);
  });

  it('two people with the same topic stay in separate threads, and so do two topics of one person', async () => {
    const { db, p, other } = await setup();
    const mine = await insertCall(db, claim(p.id, '2019-04-22'));
    const theirs = await insertCall(db, claim(other.id, '2019-06-10', { deadlineMoved: true }));
    const otherTopic = await insertCall(db, claim(p.id, '2019-07-24', { claimTopic: 'battery cost', deadlineMoved: true }));

    const rows = await links(db);
    expect(new Set([mine, theirs, otherTopic].map((id) => rows.get(id)!.threadId)).size).toBe(3);
    expect(await previousIds(db, [mine, theirs, otherTopic])).toEqual([null, null, null]);
    expect(await db.select().from(thread)).toHaveLength(3);
    // A moved deadline in another person's thread, or on another topic, says nothing about this claim.
    expect(await resolutions(db, [mine, theirs, otherTopic])).toEqual([null, null, null]);
  });

  it('a claim that is not scorable may have no topic and then gets no thread; a claim on an asset threads by its topic, not the asset', async () => {
    const { db, p, aapl } = await setup();
    const bare = await insertCall(db, claim(p.id, '2019-04-22', { claimTopic: undefined, notScorableReason: 'untestable' }));
    const blank = await insertCall(db, claim(p.id, '2019-05-22', { claimTopic: '  ', notScorableReason: 'vague' }));
    const view = await insertCall(db, stance(p.id, aapl.id, '2019-06-03'));
    const onAsset = await insertCall(db, claim(p.id, '2019-07-01', { assetId: aapl.id }));

    const rows = await links(db);
    expect(rows.get(bare)).toMatchObject({ threadId: null, previousCallId: null });
    expect(rows.get(blank)).toMatchObject({ threadId: null, previousCallId: null });
    const [stored] = await db.select({ claimTopic: call.claimTopic }).from(call).where(eq(call.id, blank));
    expect(stored.claimTopic).toBeNull(); // a topic of spaces is no topic
    expect(rows.get(onAsset)!.previousCallId).toBeNull();
    expect(rows.get(onAsset)!.threadId).not.toBe(rows.get(view)!.threadId);
    expect((await db.select().from(thread).orderBy(asc(thread.id))).map((t) => [t.assetId, t.topic])).toEqual([
      [aapl.id, null],
      [null, 'robotaxi launch'],
    ]);
  });

  it('a topic is stored lowercase, with single spaces and at most 60 characters, so the same promise finds its thread', async () => {
    const { db, p } = await setup();
    const first = await insertCall(db, claim(p.id, '2019-04-22'));
    const second = await insertCall(db, claim(p.id, '2020-04-29', { claimTopic: '  Robotaxi \n LAUNCH ' }));
    const long = await insertCall(db, claim(p.id, '2020-05-01', { claimTopic: `${'y'.repeat(59)} launch` }));
    const topicOf = async (id: number) => (await db.select({ claimTopic: call.claimTopic }).from(call).where(eq(call.id, id)))[0].claimTopic;

    expect([await topicOf(first), await topicOf(second), await topicOf(long)]).toEqual(['robotaxi launch', 'robotaxi launch', 'y'.repeat(59)]);
    expect(await previousIds(db, [first, second, long])).toEqual([null, first, null]);

    // updateCall normalizes too: the same topic in other letters is no change, and a scorable claim can't lose its topic.
    await updateCall(db, second, { claimTopic: 'ROBOTAXI  launch' }, 'Same topic');
    expect(await changes(db)).toEqual([]);
    await updateCall(db, long, { claimTopic: ' Battery   Cost ' }, 'Wrong topic');
    expect(await topicOf(long)).toBe('battery cost');
    expect(await changes(db)).toEqual([
      { callId: long, field: 'claim_topic', oldValue: 'y'.repeat(59), newValue: 'battery cost', reason: 'Wrong topic' },
    ]);
    await expect(updateCall(db, second, { claimTopic: '   ' }, 'No topic')).rejects.toThrow('A claim call needs claimTopic');
    await expect(updateCall(db, second, { claimTopic: null }, 'No topic')).rejects.toThrow('A claim call needs claimTopic');
    expect(await topicOf(second)).toBe('robotaxi launch');
  });

  it('a claim that moved the deadline marks every unresolved claim before it false, each with a change-log row', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    const repeated = await insertCall(db, claim(p.id, '2019-10-23'));
    const moved = await insertCall(db, claim(p.id, '2020-04-29', { deadlineMoved: true }));

    expect(await previousIds(db, [promised, repeated, moved])).toEqual([null, promised, repeated]);
    expect(await resolutions(db, [promised, repeated, moved])).toEqual([false, false, null]);
    expect(await changes(db)).toEqual([
      { callId: repeated, field: 'resolution', oldValue: null, newValue: 'false', reason: MOVED },
      { callId: promised, field: 'resolution', oldValue: null, newValue: 'false', reason: MOVED },
    ]);
  });

  it('a claim that arrives before a later claim that moved the deadline is stored false, with a change-log row', async () => {
    const { db, p } = await setup();
    const moved = await insertCall(db, claim(p.id, '2020-04-29', { deadlineMoved: true }));
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));

    expect(await previousIds(db, [promised, moved])).toEqual([null, promised]);
    expect(await resolutions(db, [promised, moved])).toEqual([false, null]);
    expect(await changes(db)).toEqual([{ callId: promised, field: 'resolution', oldValue: null, newValue: 'false', reason: MOVED }]);
  });

  it('whatever order a promise, its repeat and the moved deadline arrive in, the first two end false and the third is untouched', async () => {
    const { db, p } = await setup();
    const make = {
      A: (claimTopic: string) => claim(p.id, '2019-04-22', { claimTopic }),
      B: (claimTopic: string) => claim(p.id, '2019-10-23', { claimTopic }),
      C: (claimTopic: string) => claim(p.id, '2020-04-29', { claimTopic, deadlineMoved: true }),
    };
    const orders = ['ABC', 'ACB', 'BAC', 'BCA', 'CAB', 'CBA'];
    for (const [i, order] of orders.entries()) {
      const ids: Record<string, number> = {};
      for (const k of order as Iterable<keyof typeof make>) ids[k] = await insertCall(db, make[k](`robotaxi launch ${i}`));

      expect(await resolutions(db, [ids.A, ids.B, ids.C]), order).toEqual([false, false, null]);
      expect(await previousIds(db, [ids.A, ids.B, ids.C]), order).toEqual([null, ids.A, ids.B]);
      const logged = (await changes(db)).filter((c) => Object.values(ids).includes(c.callId));
      expect(logged.map((c) => c.callId).sort((x, y) => x - y), order).toEqual([ids.A, ids.B].sort((x, y) => x - y));
      expect(logged.every((c) => c.field === 'resolution' && c.oldValue === null && c.newValue === 'false' && c.reason === MOVED), order).toBe(true);
    }
  });

  it('a claim that is not scorable is never marked, and does not shield the promise before it', async () => {
    const { db, p } = await setup();
    const make = {
      A: (claimTopic: string) => claim(p.id, '2019-04-22', { claimTopic }),
      U: (claimTopic: string) =>
        claim(p.id, '2019-10-23', { claimTopic, deadline: undefined, resolutionTest: undefined, notScorableReason: 'untestable' }),
      C: (claimTopic: string) => claim(p.id, '2020-04-29', { claimTopic, deadlineMoved: true }),
    };
    for (const [i, order] of ['AUC', 'CUA', 'UCA', 'CAU'].entries()) {
      const ids: Record<string, number> = {};
      for (const k of order as Iterable<keyof typeof make>) ids[k] = await insertCall(db, make[k](`robotaxi launch ${i}`));

      expect(await resolutions(db, [ids.A, ids.U, ids.C]), order).toEqual([false, null, null]);
      expect(await previousIds(db, [ids.A, ids.U, ids.C]), order).toEqual([null, ids.A, ids.U]);
      const logged = (await changes(db)).filter((c) => Object.values(ids).includes(c.callId));
      expect(logged.map((c) => c.callId), order).toEqual([ids.A]);
    }
  });

  it('a later claim that moved the deadline counts even when it is not scorable itself', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    const moved = await insertCall(db, claim(p.id, '2020-04-29', { deadlineMoved: true, notScorableReason: 'conditional' }));
    expect(await resolutions(db, [promised, moved])).toEqual([false, null]);
  });

  it('claims made at the same moment are ordered by id: only the one stored first is before the other', async () => {
    const { db, p } = await setup();
    const first = await insertCall(db, claim(p.id, '2019-04-22'));
    const second = await insertCall(db, claim(p.id, '2019-04-22', { deadlineMoved: true }));
    expect(await previousIds(db, [first, second])).toEqual([null, first]);
    expect(await resolutions(db, [first, second])).toEqual([false, null]);

    // The other way round the moved claim is the earlier one, so no later claim moves a deadline.
    const movedFirst = await insertCall(db, claim(p.id, '2019-04-22', { claimTopic: 'battery cost', deadlineMoved: true }));
    const after = await insertCall(db, claim(p.id, '2019-04-22', { claimTopic: 'battery cost' }));
    expect(await previousIds(db, [movedFirst, after])).toEqual([null, movedFirst]);
    expect(await resolutions(db, [movedFirst, after])).toEqual([null, null]);
    expect((await changes(db)).map((c) => c.callId)).toEqual([first]);
  });

  it('a claim that is already resolved, true or false, is left alone by the rule', async () => {
    const { db, p } = await setup();
    const kept = await insertCall(db, claim(p.id, '2019-04-22'));
    await updateCall(db, kept, { resolution: true }, 'The service opened in March 2020');
    const failed = await insertCall(db, claim(p.id, '2019-04-22', { claimTopic: 'battery cost' }));
    await updateCall(db, failed, { resolution: false }, 'The cost target was missed');
    await insertCall(db, claim(p.id, '2020-04-29', { deadlineMoved: true }));
    await insertCall(db, claim(p.id, '2020-04-29', { claimTopic: 'battery cost', deadlineMoved: true }));
    // A claim stored with its resolution, before a later claim that moved the deadline.
    const early = await insertCall(db, claim(p.id, '2019-10-23', { resolution: true }));

    expect(await resolutions(db, [kept, failed, early])).toEqual([true, false, true]);
    expect(await changes(db)).toEqual([
      { callId: kept, field: 'resolution', oldValue: null, newValue: 'true', reason: 'The service opened in March 2020' },
      { callId: failed, field: 'resolution', oldValue: null, newValue: 'false', reason: 'The cost target was missed' },
    ]);
  });

  it('the deadline rule is part of the insert: when the transaction fails, the earlier claim stays unresolved', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    await expect(
      db.transaction(async (tx) => {
        await insertCall(tx, claim(p.id, '2020-04-29', { deadlineMoved: true }));
        throw new Error('later step failed');
      }),
    ).rejects.toThrow('later step failed');

    expect(await db.select().from(call)).toHaveLength(1);
    expect(await resolutions(db, [promised])).toEqual([null]);
    expect(await changes(db)).toEqual([]);
  });

  it('only claims follow the deadline rule: a moved-deadline flag on a stance changes nothing', async () => {
    const { db, p, aapl } = await setup();
    const view = await insertCall(db, stance(p.id, aapl.id, '2019-04-22'));
    const flagged = await insertCall(db, stance(p.id, aapl.id, '2020-04-29', { deadlineMoved: true }));
    await updateCall(db, flagged, { madeAt: new Date('2020-05-01T17:00:00Z') }, 'Wrong date');
    expect(await resolutions(db, [view, flagged])).toEqual([null, null]);
    expect((await changes(db)).map((c) => c.field)).toEqual(['made_at']);
  });

  it('updateCall moving a claim to another topic re-threads it, and the rule then holds in its new thread', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    const moved = await insertCall(db, claim(p.id, '2020-04-29', { claimTopic: 'robotaxi', deadlineMoved: true }));
    const later = await insertCall(db, claim(p.id, '2021-01-27', { claimTopic: 'robotaxi' }));
    expect(await previousIds(db, [promised, moved, later])).toEqual([null, null, moved]);
    expect(await resolutions(db, [promised, moved, later])).toEqual([null, null, null]);

    await updateCall(db, moved, { claimTopic: 'Robotaxi Launch' }, 'Same promise, other wording');

    const rows = await links(db);
    expect(rows.get(moved)).toMatchObject({ threadId: rows.get(promised)!.threadId, previousCallId: promised });
    expect(rows.get(later)!.previousCallId).toBeNull(); // re-linked in the thread the claim left
    expect(await resolutions(db, [promised, moved, later])).toEqual([false, null, null]);
    expect(await changes(db)).toEqual([
      { callId: moved, field: 'claim_topic', oldValue: 'robotaxi', newValue: 'robotaxi launch', reason: 'Same promise, other wording' },
      { callId: promised, field: 'resolution', oldValue: null, newValue: 'false', reason: MOVED },
    ]);
  });

  it('updateCall applies the rule when a reviewer flags a moved deadline, changes a date or makes a claim scorable', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    const restated = await insertCall(db, claim(p.id, '2020-04-29'));
    await updateCall(db, restated, { deadlineMoved: true }, 'The page gives a new date');
    expect(await resolutions(db, [promised, restated])).toEqual([false, null]);

    const misdated = await insertCall(db, claim(p.id, '2021-01-27')); // after the moved claim: untouched
    expect(await resolutions(db, [misdated])).toEqual([null]);
    await updateCall(db, misdated, { madeAt: new Date('2019-10-23T17:00:00Z') }, 'Wrong date');
    expect(await resolutions(db, [misdated])).toEqual([false]);

    const iffy = await insertCall(db, claim(p.id, '2019-07-24', { notScorableReason: 'conditional' }));
    expect(await resolutions(db, [iffy])).toEqual([null]);
    await updateCall(db, iffy, { notScorableReason: null }, 'No condition after all');
    expect(await resolutions(db, [iffy])).toEqual([false]);

    expect((await changes(db)).filter((c) => c.reason === MOVED).map((c) => [c.callId, c.field, c.newValue])).toEqual([
      [promised, 'resolution', 'false'],
      [misdated, 'resolution', 'false'],
      [iffy, 'resolution', 'false'],
    ]);
  });

  it('taking the moved-deadline flag off un-resolves nothing: the resolutions it caused are reset by hand', async () => {
    const { db, p } = await setup();
    const promised = await insertCall(db, claim(p.id, '2019-04-22'));
    const moved = await insertCall(db, claim(p.id, '2020-04-29', { deadlineMoved: true }));
    expect(await resolutions(db, [promised])).toEqual([false]);

    await updateCall(db, moved, { deadlineMoved: false }, 'Not a new date after all');
    expect(await resolutions(db, [promised, moved])).toEqual([false, null]);
    await updateCall(db, promised, { resolution: null }, 'Reset: the deadline was not moved');
    expect(await resolutions(db, [promised, moved])).toEqual([null, null]);
  });

  it('updateCall sets and clears a resolution, logging each change', async () => {
    const { db, p } = await setup();
    const id = await insertCall(db, claim(p.id, '2019-04-22'));
    await updateCall(db, id, { resolution: false }, 'Not open by the deadline');
    expect(await resolutions(db, [id])).toEqual([false]);
    await updateCall(db, id, { resolution: null }, 'Resolved by mistake');
    expect(await resolutions(db, [id])).toEqual([null]);
    expect((await changes(db)).map((c) => [c.field, c.oldValue, c.newValue])).toEqual([
      ['resolution', null, 'false'],
      ['resolution', 'false', null],
    ]);
  });

  it('a person has one thread per asset and one per topic: the database refuses a second', async () => {
    const { db, p, aapl } = await setup();
    await insertCall(db, stance(p.id, aapl.id, '2019-04-22'));
    await insertCall(db, claim(p.id, '2019-04-22'));
    await expect(db.insert(thread).values({ personId: p.id, assetId: aapl.id })).rejects.toThrow();
    await expect(db.insert(thread).values({ personId: p.id, topic: 'robotaxi launch' })).rejects.toThrow();
    await db.insert(thread).values({ personId: p.id, topic: 'battery cost' });
    expect(await db.select().from(thread)).toHaveLength(3);
  });
});
