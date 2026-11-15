import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { AdminActionError, dismissFlag, resolveClaim, upholdFlag } from '../../src/admin/actions';
import { listOpenClaims, listOpenFlags } from '../../src/admin/queries';
import { insertCall, updateCall, type NewCall } from '../../src/core/calls';
import { asset, assetTicker, call, changeLog, flag, person } from '../../src/db/schema';
import { getCallPage, submitFlag } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

const TODAY = '2026-11-16';

const SOURCE = { url: 'https://example.com/a', archivedUrl: 'https://web.archive.org/web/2026/https://example.com/a', outlet: 'Example', publishedAt: new Date('2026-01-10T16:00:00Z'), excerpt: 'Robotaxis will be in ten cities.' };

async function setup() {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sam-ceo', name: 'Sam CEO', group: 'ceo' }).returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  await db.insert(assetTicker).values({ assetId: aapl.id, ticker: 'AAPL' });
  const base = { personId: p.id, madeAt: new Date('2026-01-10T16:00:00Z'), source: SOURCE };
  const claim = (over: Partial<NewCall> = {}) =>
    insertCall(db, {
      ...base,
      type: 'claim',
      claimText: 'Robotaxis will run in ten cities.',
      resolutionTest: 'Ten cities have a paid service open to the public.',
      deadline: '2026-06-30',
      claimTopic: 'robotaxis',
      ...over,
    });
  const stance = (over: Partial<NewCall> = {}) => insertCall(db, { ...base, type: 'stance', assetId: aapl.id, direction: 'bullish', ...over });
  return { db, p, aapl, claim, stance };
}

const log = (db: Awaited<ReturnType<typeof setup>>['db'], callId: number) => db.select().from(changeLog).where(eq(changeLog.callId, callId)).orderBy(asc(changeLog.id));

it('lists a claim past its deadline, and resolving it writes a change-log row with the note', async () => {
  const { db, claim } = await setup();
  const id = await claim();
  const [row] = await listOpenClaims(db, TODAY);
  expect(row).toMatchObject({
    callId: id,
    personName: 'Sam CEO',
    claimText: 'Robotaxis will run in ten cities.',
    deadline: '2026-06-30',
    resolutionTest: 'Ten cities have a paid service open to the public.',
    sourceUrl: 'https://example.com/a',
  });

  await resolveClaim(db, id, 'true', ' Eleven cities were open by June. ', TODAY);

  expect((await db.select().from(call).where(eq(call.id, id)))[0].resolution).toBe(true);
  expect(await log(db, id)).toMatchObject([{ field: 'resolution', oldValue: null, newValue: 'true', reason: 'Eleven cities were open by June.' }]);
  expect(await listOpenClaims(db, TODAY)).toEqual([]);
});

it('does not list claims with a resolution, claims that are not scorable, or claims whose deadline is today or later', async () => {
  const { db, claim } = await setup();
  const open = await claim({ claimTopic: 'a', deadline: '2026-11-15' });
  const resolved = await claim({ claimTopic: 'b', deadline: '2026-05-01' });
  await resolveClaim(db, resolved, 'false', 'It did not happen.', TODAY);
  await claim({ claimTopic: undefined, resolutionTest: undefined, deadline: undefined, notScorableReason: 'vague' });
  await claim({ claimTopic: 'c', deadline: TODAY });
  await claim({ claimTopic: 'd', deadline: '2027-01-01' });
  expect((await listOpenClaims(db, TODAY)).map((r) => r.callId)).toEqual([open]);
});

it('lists the oldest deadline first', async () => {
  const { db, claim } = await setup();
  const later = await claim({ claimTopic: 'a', deadline: '2026-09-01' });
  const earlier = await claim({ claimTopic: 'b', deadline: '2026-03-01' });
  expect((await listOpenClaims(db, TODAY)).map((r) => r.callId)).toEqual([earlier, later]);
});

it('refuses to resolve a claim as false before its deadline, but lets a kept promise be marked true early', async () => {
  const { db, claim } = await setup();
  const id = await claim({ deadline: '2026-12-31' });
  await expect(resolveClaim(db, id, 'false', 'Not by now.', TODAY)).rejects.toThrow(AdminActionError);
  await expect(resolveClaim(db, id, 'false', 'Not by now.', '2026-12-31')).rejects.toThrow('deadline'); // the day itself is not past
  expect((await db.select().from(call).where(eq(call.id, id)))[0].resolution).toBeNull();
  await resolveClaim(db, id, 'true', 'Done early.', TODAY);
  expect((await db.select().from(call).where(eq(call.id, id)))[0].resolution).toBe(true);
});

it('refuses an empty or too long note, a call that is not a claim, a claim not scorable, and one already resolved', async () => {
  const { db, claim, stance } = await setup();
  const id = await claim();
  await expect(resolveClaim(db, id, 'true', '   ', TODAY)).rejects.toThrow('note');
  await expect(resolveClaim(db, id, 'true', 'x'.repeat(2001), TODAY)).rejects.toThrow('2,000');
  await expect(resolveClaim(db, await stance(), 'true', 'Because.', TODAY)).rejects.toThrow('not a claim');
  const vague = await claim({ claimTopic: undefined, resolutionTest: undefined, deadline: undefined, notScorableReason: 'vague' });
  await expect(resolveClaim(db, vague, 'true', 'Because.', TODAY)).rejects.toThrow('not scorable');
  await expect(resolveClaim(db, 9999, 'true', 'Because.', TODAY)).rejects.toThrow('not found');
  await resolveClaim(db, id, 'true', 'First.', TODAY);
  await expect(resolveClaim(db, id, 'false', 'Second.', TODAY)).rejects.toThrow('already');
  expect((await db.select().from(call).where(eq(call.id, id)))[0].resolution).toBe(true);
  expect(await log(db, id)).toHaveLength(1);
});

async function flagged(over: { stance?: Partial<NewCall> } = {}) {
  const s = await setup();
  const callId = await s.stance(over.stance);
  const open = async (email = 'reader@example.com') => {
    expect(await submitFlag(s.db, { callId, email, reason: 'This direction is wrong.' })).toEqual({ ok: true });
    const rows = await s.db.select().from(flag).where(eq(flag.callId, callId)).orderBy(asc(flag.id));
    return rows[rows.length - 1].id;
  };
  return { ...s, callId, open };
}

it('upholding a flag edits the call, logs the reason and closes the flag in one step', async () => {
  const { db, callId, open } = await flagged();
  const flagId = await open();
  await upholdFlag(db, flagId, { direction: 'bearish' }, 'The quote says sell.');

  expect((await db.select().from(call).where(eq(call.id, callId)))[0].direction).toBe('bearish');
  expect(await log(db, callId)).toMatchObject([{ field: 'direction', oldValue: 'bullish', newValue: 'bearish', reason: 'The quote says sell.' }]);
  const [f] = await db.select().from(flag).where(eq(flag.id, flagId));
  expect(f).toMatchObject({ status: 'upheld', decisionNote: 'The quote says sell.' });
  expect(f.decidedAt).toBeInstanceOf(Date);
  expect((await getCallPage(db, callId))?.openFlag).toBe(false);
});

it('refuses an invalid, an empty and a no-change patch, stores nothing and leaves the flag open', async () => {
  const { db, callId, open } = await flagged();
  const flagId = await open();
  await expect(upholdFlag(db, flagId, { type: 'target' }, 'A target needs a value.')).rejects.toThrow(AdminActionError);
  await expect(upholdFlag(db, flagId, {}, 'Nothing to change.')).rejects.toThrow('correct');
  await expect(upholdFlag(db, flagId, { direction: 'bullish', targetValue: null }, 'Same as before.')).rejects.toThrow('correct');
  await expect(upholdFlag(db, flagId, { direction: 'bearish' }, '  ')).rejects.toThrow('reason');
  await expect(upholdFlag(db, flagId, { direction: 'bearish' }, 'y'.repeat(2001))).rejects.toThrow('2,000');
  expect((await db.select().from(call).where(eq(call.id, callId)))[0]).toMatchObject({ type: 'stance', direction: 'bullish' });
  expect(await log(db, callId)).toEqual([]);
  expect((await db.select().from(flag).where(eq(flag.id, flagId)))[0]).toMatchObject({ status: 'open', decidedAt: null, decisionNote: null });
});

it('a decided flag can not be decided again', async () => {
  const { db, callId, open } = await flagged();
  const upheld = await open();
  await upholdFlag(db, upheld, { direction: 'hold' }, 'Fixed.');
  await expect(upholdFlag(db, upheld, { direction: 'bearish' }, 'Again.')).rejects.toThrow('already');
  await expect(dismissFlag(db, upheld, 'Again.')).rejects.toThrow('already');
  const dismissed = await open();
  await dismissFlag(db, dismissed, 'The call is right.');
  await expect(dismissFlag(db, dismissed, 'Again.')).rejects.toThrow('already');
  await expect(upholdFlag(db, dismissed, { direction: 'bearish' }, 'Again.')).rejects.toThrow('already');
  await expect(dismissFlag(db, 9999, 'No such flag.')).rejects.toThrow('not found');
  expect((await db.select().from(call).where(eq(call.id, callId)))[0].direction).toBe('hold');
  expect(await log(db, callId)).toHaveLength(1);
});

it('dismissing a flag removes "Under review" from the call page and leaves the call alone', async () => {
  const { db, callId, open } = await flagged();
  const flagId = await open();
  expect((await getCallPage(db, callId))?.openFlag).toBe(true);
  await expect(dismissFlag(db, flagId, '   ')).rejects.toThrow('reason');
  await dismissFlag(db, flagId, ' The quote does say buy. ');

  expect((await getCallPage(db, callId))?.openFlag).toBe(false);
  const [f] = await db.select().from(flag).where(eq(flag.id, flagId));
  expect(f).toMatchObject({ status: 'dismissed', decisionNote: 'The quote does say buy.' });
  expect(f.decidedAt).toBeInstanceOf(Date);
  expect(await log(db, callId)).toEqual([]);
  expect((await db.select().from(call).where(eq(call.id, callId)))[0].direction).toBe('bullish');
});

it('a call with two open flags stays under review after one is dismissed', async () => {
  const { db, callId, open } = await flagged();
  const first = await open('a@example.com');
  await open('b@example.com');
  await dismissFlag(db, first, 'Not a problem.');
  expect((await getCallPage(db, callId))?.openFlag).toBe(true);
});

it('lists open flags oldest first with the call, the reason and the reporter email', async () => {
  const { db, callId, open } = await flagged();
  const first = await open('a@example.com');
  const second = await open('b@example.com');
  await dismissFlag(db, first, 'Not a problem.');
  const third = await open('c@example.com');
  const rows = await listOpenFlags(db);
  expect(rows.map((r) => r.flagId)).toEqual([second, third]);
  expect(rows[0]).toMatchObject({ callId, email: 'b@example.com', reason: 'This direction is wrong.', personName: 'Sam CEO', type: 'stance' });
  expect(rows[0].summary).toContain('bullish');
  expect(rows[0].summary).toContain('Apple');
});

it('updateCall says how many fields it changed: 0 for a patch that changes nothing', async () => {
  const { db, stance } = await setup();
  const id = await stance({ targetValue: 100 });
  expect(await updateCall(db, id, { direction: 'bullish', targetValue: 100 }, 'Same.')).toBe(0);
  expect(await updateCall(db, id, { direction: 'bearish' }, 'One.')).toBe(1);
  expect(await updateCall(db, id, { direction: 'hold', targetValue: 120 }, 'Two.')).toBe(2);
  expect(await log(db, id)).toHaveLength(3);
});
