import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { listOpenClaims } from '../../src/admin/queries';
import { insertCall, restoreCall, takeDownCall, TakeDownError, updateCall, type NewCall } from '../../src/core/calls';
import { insertDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import type { Db } from '../../src/db/client';
import { asset, call, changeLog, draft, flag, person, source } from '../../src/db/schema';
import { publishDraft } from '../../src/review/publish';
import { submitFlag } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

async function setup() {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv' }).returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  const call1 = await insertCall(db, stance(p.id, aapl.id, '2025-01-10'));
  return { db, p, aapl, call1 };
}

const stance = (personId: number, assetId: number, day: string, over: Partial<NewCall> = {}): NewCall => ({
  personId,
  assetId,
  type: 'stance',
  direction: 'bullish',
  madeAt: new Date(`${day}T17:00:00Z`),
  source: {
    url: `https://example.com/${day}`,
    archivedUrl: `https://web.archive.org/web/2025/https://example.com/${day}`,
    outlet: 'Example News',
    publishedAt: new Date(`${day}T17:00:00Z`),
    excerpt: 'Apple is a buy.',
  },
  ...over,
});

/** The call row and its source row, as stored. */
async function stored(db: Db, id: number) {
  const [c] = await db.select().from(call).where(eq(call.id, id));
  const [s] = await db.select().from(source).where(eq(source.id, c.sourceId!));
  return { call: c, source: s };
}
const logOf = (db: Db, id: number) => db.select().from(changeLog).where(eq(changeLog.callId, id)).orderBy(asc(changeLog.id));
/** The row without its take-down columns, to compare everything else. */
const upOnly = (row: typeof call.$inferSelect) => ({ ...row, takenDownAt: null, takenDownReason: null });

describe('takeDownCall and restoreCall', () => {
  it('takeDownCall sets the date and reason, logs one change with the reason, and leaves every other field of the call and its source untouched', async () => {
    const { db, call1 } = await setup();
    const before = await stored(db, call1);
    await takeDownCall(db, call1, '  The quote is from another host.  ');
    const after = await stored(db, call1);

    expect(after.call.takenDownAt).toBeInstanceOf(Date);
    expect(after.call.takenDownReason).toBe('The quote is from another host.');
    expect(upOnly(after.call)).toEqual(upOnly(before.call));
    expect(after.source).toEqual(before.source);
    expect(await logOf(db, call1)).toMatchObject([
      { field: 'taken_down', oldValue: 'no', newValue: 'yes', reason: 'The quote is from another host.' },
    ]);
  });

  it('restoreCall clears them and logs one change; the call is exactly as before the take-down', async () => {
    const { db, call1 } = await setup();
    const before = await stored(db, call1);
    await takeDownCall(db, call1, 'Misattributed.');
    await restoreCall(db, call1, 'It was right after all.');
    expect(await stored(db, call1)).toEqual(before);
    expect(await logOf(db, call1)).toMatchObject([
      { field: 'taken_down', oldValue: 'no', newValue: 'yes', reason: 'Misattributed.' },
      { field: 'taken_down', oldValue: 'yes', newValue: 'no', reason: 'It was right after all.' },
    ]);
  });

  it('taking down twice, restoring a call that is up, and an empty or over-long reason are refused and write nothing', async () => {
    const { db, call1 } = await setup();
    await expect(restoreCall(db, call1, 'Not down.')).rejects.toBeInstanceOf(TakeDownError);
    await expect(takeDownCall(db, call1, '   ')).rejects.toBeInstanceOf(TakeDownError);
    await expect(takeDownCall(db, call1, 'x'.repeat(2001))).rejects.toBeInstanceOf(TakeDownError);
    await expect(takeDownCall(db, 999_999, 'No such call.')).rejects.toBeInstanceOf(TakeDownError);
    expect((await stored(db, call1)).call.takenDownAt).toBeNull();
    expect(await logOf(db, call1)).toHaveLength(0);

    await takeDownCall(db, call1, 'First.');
    await expect(takeDownCall(db, call1, 'Second.')).rejects.toBeInstanceOf(TakeDownError);
    await expect(restoreCall(db, call1, '')).rejects.toBeInstanceOf(TakeDownError);
    expect((await stored(db, call1)).call.takenDownReason).toBe('First.');
    expect(await logOf(db, call1)).toHaveLength(1);
  });

  it("takeDownCall closes the call's open flags as upheld with the reason, and leaves decided flags alone", async () => {
    const { db, call1 } = await setup();
    await submitFlag(db, { callId: call1, email: 'a@example.com', reason: 'The quote is misattributed.' });
    await submitFlag(db, { callId: call1, email: 'b@example.com', reason: 'The date is wrong, too.' });
    await db.insert(flag).values({ callId: call1, reason: 'Dismissed long ago.', status: 'dismissed', decisionNote: 'Fine.' });
    await takeDownCall(db, call1, 'Misattributed.');

    const flags = await db.select().from(flag).orderBy(asc(flag.id));
    expect(flags.map((f) => f.status)).toEqual(['upheld', 'upheld', 'dismissed']);
    expect(flags.slice(0, 2).every((f) => f.decisionNote === 'Misattributed.' && f.decidedAt !== null)).toBe(true);
    expect(flags[2]).toMatchObject({ decisionNote: 'Fine.', decidedAt: null });
  });
});

describe('collectors cannot bring a taken-down call back', () => {
  const PEOPLE: PersonConfig[] = [
    { slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv', role: 'Host', organization: 'Example TV', aliases: [], active_from: '2012-01-01' },
  ];

  const draftFor = (db: Db, p: number, a: number, over: Partial<Parameters<typeof insertDraft>[1]> = {}, publishedAt = new Date('2025-01-11T17:00:00Z')) =>
    insertDraft(db, {
      feed: 'tv',
      kind: 'call',
      confidence: 'high',
      sourceUrl: 'https://example.com/again',
      personId: p,
      assetId: a,
      type: 'stance',
      direction: 'bullish',
      madeAt: new Date('2025-01-11T17:00:00Z'),
      source: { archivedUrl: 'https://web.archive.org/web/2025/https://example.com/again', outlet: 'Example News', publishedAt, excerpt: 'Apple is a buy.' },
      ...over,
    });

  it('a draft matching a taken-down call is discarded and writes nothing into the call, even with an earlier source', async () => {
    const { db, p, aapl, call1 } = await setup();
    await takeDownCall(db, call1, 'Misattributed.');
    const before = await stored(db, call1);
    const logBefore = await logOf(db, call1);
    for (const publishedAt of [new Date('2025-01-11T17:00:00Z'), new Date('2025-01-09T17:00:00Z')]) {
      const id = await draftFor(db, p.id, aapl.id, { agentNotes: 'Found by the collector.' }, publishedAt);
      expect(await publishDraft(db, id, PEOPLE)).toEqual({ callId: call1, merged: true, intoTakenDown: true });
      const [d] = await db.select().from(draft).where(eq(draft.id, id));
      expect(d).toMatchObject({ status: 'discarded', callId: call1 });
      expect(d.agentNotes).toBe('Found by the collector. Matches a call that was taken down; not published');
    }
    expect(await db.select().from(call)).toHaveLength(1);
    expect(await stored(db, call1)).toEqual(before);
    expect(await logOf(db, call1)).toEqual(logBefore);
  });

  it('a trade draft whose external id is a taken-down call is discarded too', async () => {
    const { db, p, aapl } = await setup();
    const id = await insertCall(db, stance(p.id, aapl.id, '2025-02-03', { type: 'trade', tradeDate: '2025-02-03', externalId: 'house:1:0' }));
    await takeDownCall(db, id, 'Wrong filer.');
    const draftId = await draftFor(db, p.id, aapl.id, { type: 'trade', tradeDate: '2025-02-03', externalId: 'house:1:0', madeAt: new Date('2025-02-03T17:00:00Z') });
    expect(await publishDraft(db, draftId, PEOPLE)).toEqual({ callId: id, merged: true, intoTakenDown: true });
    expect((await db.select().from(draft).where(eq(draft.id, draftId)))[0].status).toBe('discarded');
  });

  it('a call with the external id of a taken-down call is refused', async () => {
    const { db, p, aapl } = await setup();
    const id = await insertCall(
      db,
      stance(p.id, aapl.id, '2025-02-03', { type: 'trade', tradeDate: '2025-02-03', externalId: 'house:1:0' }),
    );
    await takeDownCall(db, id, 'Wrong filer.');
    await expect(
      insertCall(db, stance(p.id, aapl.id, '2025-02-03', { type: 'trade', tradeDate: '2025-02-03', externalId: 'house:1:0' })),
    ).rejects.toThrow('already used');
    expect(await db.select().from(call)).toHaveLength(2);
  });
});

describe('the deadline rule and a taken-down claim', () => {
  const claim = (db: Db, personId: number, day: string, over: Partial<NewCall> = {}) =>
    insertCall(db, {
      personId,
      type: 'claim',
      madeAt: new Date(`${day}T17:00:00Z`),
      claimText: `Claim of ${day}.`,
      resolutionTest: 'It happened.',
      deadline: '2025-06-30',
      claimTopic: 'plant',
      source: {
        url: `https://example.com/${day}`,
        archivedUrl: `https://web.archive.org/web/2025/https://example.com/${day}`,
        outlet: 'Example News',
        publishedAt: new Date(`${day}T17:00:00Z`),
        excerpt: 'It will open.',
      },
      ...over,
    });
  const resolutionOf = async (db: Db, id: number) => (await stored(db, id)).call.resolution;
  const resolutionLog = async (db: Db, id: number) => (await logOf(db, id)).filter((c) => c.field === 'resolution');
  const MOVED = { deadline: '2025-12-31', deadlineMoved: true };
  const RESET = 'The later statement that moved the deadline was taken down';

  it('taking down the claim that moved a deadline makes the earlier claim unresolved again, with one change-log row, and it is waiting for a result', async () => {
    const { db, p } = await setup();
    const earlier = await claim(db, p.id, '2025-01-10');
    const moved = await claim(db, p.id, '2025-03-10', MOVED);
    expect(await resolutionOf(db, earlier)).toBe(false);
    const logged = (await logOf(db, earlier)).length;

    await takeDownCall(db, moved, 'Misattributed.');
    expect(await resolutionOf(db, earlier)).toBeNull();
    const log = await logOf(db, earlier);
    expect(log).toHaveLength(logged + 1);
    expect(log.at(-1)).toMatchObject({ field: 'resolution', oldValue: 'false', newValue: null, reason: RESET });
    expect((await listOpenClaims(db, '2026-01-01')).map((c) => c.callId)).toEqual([earlier]);
  });

  it('a resolution a reviewer set by hand survives', async () => {
    const { db, p } = await setup();
    const kept = await claim(db, p.id, '2025-01-10');
    await updateCall(db, kept, { resolution: true }, 'Kept, per the filing.');
    const missed = await claim(db, p.id, '2025-02-10');
    await updateCall(db, missed, { resolution: false }, 'Missed, per the filing.');
    const moved = await claim(db, p.id, '2025-03-10', MOVED);
    await takeDownCall(db, moved, 'Misattributed.');
    expect(await resolutionOf(db, kept)).toBe(true);
    expect(await resolutionOf(db, missed)).toBe(false);
    expect((await resolutionLog(db, missed)).map((c) => c.reason)).toEqual(['Missed, per the filing.']);
  });

  it('with two claims that moved the deadline, taking one down leaves the earlier claim missed; putting it back restores the rest', async () => {
    const { db, p } = await setup();
    const earliest = await claim(db, p.id, '2025-01-10');
    const middle = await claim(db, p.id, '2025-03-10', MOVED);
    const latest = await claim(db, p.id, '2025-05-10', { deadline: '2026-06-30', deadlineMoved: true });
    expect([await resolutionOf(db, earliest), await resolutionOf(db, middle)]).toEqual([false, false]);
    const logged = (await resolutionLog(db, earliest)).length;

    await takeDownCall(db, latest, 'Misattributed.');
    expect(await resolutionOf(db, middle)).toBeNull(); // missed only because of the claim that is down
    expect(await resolutionOf(db, earliest)).toBe(false); // the middle claim still moved the deadline
    expect(await resolutionLog(db, earliest)).toHaveLength(logged);

    await restoreCall(db, latest, 'It was right.');
    expect(await resolutionOf(db, middle)).toBe(false);
    expect(await resolutionOf(db, earliest)).toBe(false);
  });

  it('putting the claim back brings its effect back', async () => {
    const { db, p } = await setup();
    const earlier = await claim(db, p.id, '2025-01-10');
    const moved = await claim(db, p.id, '2025-03-10', MOVED);
    await takeDownCall(db, moved, 'Misattributed.');
    await restoreCall(db, moved, 'It was right.');
    expect(await resolutionOf(db, earlier)).toBe(false);
    expect((await resolutionLog(db, earlier)).at(-1)).toMatchObject({ newValue: 'false', reason: 'Deadline moved by a later statement' });
  });

  it('a claim inserted into the thread while one is down ignores the down claim', async () => {
    const { db, p } = await setup();
    const earlier = await claim(db, p.id, '2025-01-10');
    const moved = await claim(db, p.id, '2025-03-10', MOVED);
    await takeDownCall(db, moved, 'Misattributed.');
    await claim(db, p.id, '2025-04-10', { deadline: '2025-09-30' });
    expect(await resolutionOf(db, earlier)).toBeNull();
    expect(await resolutionOf(db, moved)).toBeNull();
  });

  it('updateCall refuses a taken-down call and writes nothing', async () => {
    const { db, call1 } = await setup();
    await takeDownCall(db, call1, 'Misattributed.');
    const before = await stored(db, call1);
    await expect(updateCall(db, call1, { direction: 'bearish' }, 'Fix.')).rejects.toThrow('taken down');
    expect(await stored(db, call1)).toEqual(before);
  });
});
