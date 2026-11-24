import { expect, it } from 'vitest';
import { insertCall, restoreCall, takeDownCall } from '../../src/core/calls';
import { asset, call, flag, person } from '../../src/db/schema';
import { getAssetPage, getCallPage, getCoverage, getLatestCalls, getPersonPage, getPublicCall, submitFlag } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [ann] = await db.insert(person).values({ slug: 'ann-a', name: 'Ann Alder', group: 'tv' }).returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  const make = (day: string, direction: 'bullish' | 'bearish') =>
    insertCall(db, {
      personId: ann.id,
      assetId: aapl.id,
      type: 'stance',
      direction,
      madeAt: new Date(`${day}T17:00:00Z`),
      source: {
        url: `https://example.com/${day}`,
        archivedUrl: `https://web.archive.org/web/2024/https://example.com/${day}`,
        outlet: 'Example News',
        publishedAt: new Date(`${day}T17:00:00Z`),
        excerpt: `Secret quote of ${day}.`,
      },
    });
  const a = await make('2024-01-10', 'bullish');
  const b = await make('2024-02-12', 'bearish');
  const c = await make('2024-03-11', 'bullish');
  return { db, ann, aapl, a, b, c };
}

it('person, asset and home lists leave a taken-down call out; its neighbours link past it', async () => {
  const { db, aapl, a, b, c } = await setup();
  await takeDownCall(db, b, 'Misattributed.');

  const person = await getPersonPage(db, 'ann-a');
  expect(person?.latestCalls.map((v) => v.call.id)).toEqual([c, a]);
  expect(person?.threads).toHaveLength(1);
  expect(person?.threads[0].calls.map((v) => v.call.id)).toEqual([c, a]);
  expect(person?.threads[0].calls[0].before?.id).toBe(a);
  expect(person?.threads[0].calls[1].after?.id).toBe(c);

  expect((await getAssetPage(db, aapl.id))?.calls.map((v) => v.call.id)).toEqual([c, a]);
  expect((await getLatestCalls(db, 10)).map((v) => v.call.id)).toEqual([c, a]);

  const first = await getCallPage(db, a);
  const last = await getCallPage(db, c);
  expect(first?.after?.id).toBe(c);
  expect(last?.before?.id).toBe(a);
  expect(first?.thread.map((l) => l.id)).toEqual([a, c]); // oldest first

  // Put back, it is in every list again, in its place.
  await restoreCall(db, b, 'It was right.');
  expect((await getPersonPage(db, 'ann-a'))?.latestCalls.map((v) => v.call.id)).toEqual([c, b, a]);
  expect((await getCallPage(db, c))?.before?.id).toBe(b);
});

it('the coverage years do not count a taken-down call', async () => {
  const { db, b, a, c } = await setup();
  expect((await getCoverage(db)).tv).toEqual([2024]);
  for (const id of [a, b, c]) await takeDownCall(db, id, 'Misattributed.');
  expect((await getCoverage(db)).tv).toEqual([]);
});

it('the call page data for a taken-down call carries only the date and the reason', async () => {
  const { db, b } = await setup();
  await takeDownCall(db, b, 'Misattributed to the wrong host.');
  const page = await getPublicCall(db, b);
  expect(await getCallPage(db, b)).toBeNull();
  expect(page).toEqual({ takenDown: { at: expect.any(Date), reason: 'Misattributed to the wrong host.' } });
  const text = JSON.stringify(page);
  for (const secret of ['Secret quote', 'Ann Alder', 'ann-a', 'Apple', 'AAPL', 'example.com', 'bearish']) expect(text).not.toContain(secret);
});

it('a reader can not flag a taken-down call', async () => {
  const { db, b } = await setup();
  await takeDownCall(db, b, 'Misattributed.');
  const result = await submitFlag(db, { callId: b, email: 'reader@example.com', reason: 'This is still wrong somehow.' });
  expect(result).toMatchObject({ ok: false, field: 'call' });
  expect(await db.select().from(flag)).toHaveLength(0);
  expect((await db.select().from(call)).length).toBe(3);
});
