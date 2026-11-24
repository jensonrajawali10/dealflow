import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertCall, restoreCall, takeDownCall, TakeDownError, type NewCall } from '../../src/core/calls';
import { insertDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import type { Db } from '../../src/db/client';
import { asset, call, changeLog, flag, person, source } from '../../src/db/schema';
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

  it('a draft matching a taken-down call merges into it instead of publishing a new call', async () => {
    const { db, p, aapl, call1 } = await setup();
    await takeDownCall(db, call1, 'Misattributed.');
    const id = await insertDraft(db, {
      feed: 'tv',
      kind: 'call',
      confidence: 'high',
      sourceUrl: 'https://example.com/again',
      personId: p.id,
      assetId: aapl.id,
      type: 'stance',
      direction: 'bullish',
      madeAt: new Date('2025-01-11T17:00:00Z'),
      source: {
        archivedUrl: 'https://web.archive.org/web/2025/https://example.com/again',
        outlet: 'Example News',
        publishedAt: new Date('2025-01-11T17:00:00Z'),
        excerpt: 'Apple is a buy.',
      },
    });
    expect(await publishDraft(db, id, PEOPLE)).toEqual({ callId: call1, merged: true });
    expect(await db.select().from(call)).toHaveLength(1);
    expect((await stored(db, call1)).call.takenDownAt).not.toBeNull();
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
