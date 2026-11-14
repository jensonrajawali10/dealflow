import { asc, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertCall } from '../../src/core/calls';
import { insertDraft, type NewDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import { asset, call, changeLog, draft, person, source } from '../../src/db/schema';
import {
  DraftNotPublishableError,
  IncompleteDraftError,
  publishDraft,
  UnknownPersonError,
} from '../../src/review/publish';
import { createTestDb } from '../helpers/db';

const HOUR = 3_600_000;
const T0 = new Date('2025-01-10T16:00:00Z');
const at = (offsetHours: number) => new Date(T0.getTime() + offsetHours * HOUR);

const listed = (slug: string, name: string, aliases: string[] = []): PersonConfig => ({
  slug,
  name,
  group: 'tv',
  role: 'Host',
  organization: 'Example TV',
  aliases,
  active_from: '2012-01-01',
});
const PEOPLE: PersonConfig[] = [
  listed('sample-pundit', 'Sample Pundit', ['Sam Pundit']),
  listed('other-pundit', 'Other Pundit'),
];

async function setup() {
  const db = await createTestDb();
  const [p, other, stranger, member] = await db
    .insert(person)
    .values([
      { slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv' },
      { slug: 'other-pundit', name: 'Other Pundit', group: 'tv' },
      { slug: 'not-on-the-list', name: 'Not On The List', group: 'tv' },
      { slug: 'sample-member', name: 'Sample Member', group: 'congress' },
    ])
    .returning();
  const [aapl, msft] = await db
    .insert(asset)
    .values([
      { ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' },
      { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
    ])
    .returning();
  return { db, p, other, stranger, member, aapl, msft };
}

type TestDb = Awaited<ReturnType<typeof setup>>['db'];

let seq = 0;
/** A complete stance draft; `over` changes it. Its source is published at the moment the call was made. */
function stanceDraft(
  personId: number | undefined,
  assetId: number | undefined,
  over: Partial<NewDraft> = {},
  sourceAt?: Date,
): NewDraft {
  seq++;
  const madeAt = over.madeAt ?? T0;
  return {
    feed: 'tv',
    kind: 'call',
    confidence: 'high',
    sourceUrl: `https://example.com/recap-${seq}`,
    personId,
    assetId,
    type: 'stance',
    direction: 'bullish',
    madeAt,
    source: {
      archivedUrl: `https://web.archive.org/web/2025/https://example.com/recap-${seq}`,
      outlet: 'Example News',
      publishedAt: sourceAt ?? madeAt,
      excerpt: 'Apple is a buy. I would own it here.',
    },
    ...over,
  };
}

const callsOf = (db: TestDb) => db.select().from(call).orderBy(asc(call.id));
const draftOf = async (db: TestDb, id: number) => (await db.select().from(draft).where(eq(draft.id, id)))[0];

describe('publishDraft', () => {
  it('publishes a new call and marks the draft published', async () => {
    const { db, p, aapl } = await setup();
    const id = await insertDraft(db, stanceDraft(p.id, aapl.id));

    const result = await publishDraft(db, id, PEOPLE);

    const calls = await callsOf(db);
    expect(calls).toHaveLength(1);
    expect(result).toEqual({ callId: calls[0].id, merged: false });
    expect(calls[0]).toMatchObject({ personId: p.id, assetId: aapl.id, type: 'stance', direction: 'bullish', madeAt: T0 });
    const [src] = await db.select().from(source).where(eq(source.id, calls[0].sourceId!));
    expect(src).toMatchObject({ outlet: 'Example News', excerpt: 'Apple is a buy. I would own it here.' });
    expect(await draftOf(db, id)).toMatchObject({ status: 'published', callId: calls[0].id });
  });

  it('same call found again 2 days later (another job) merges instead of inserting', async () => {
    const { db, p, aapl } = await setup();
    const first = await insertDraft(db, stanceDraft(p.id, aapl.id));
    const second = await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(48) }));

    const a = await publishDraft(db, first, PEOPLE);
    const b = await publishDraft(db, second, PEOPLE);

    expect(b).toEqual({ callId: a.callId, merged: true });
    expect(await callsOf(db)).toHaveLength(1);
    expect(await draftOf(db, second)).toMatchObject({ status: 'published', callId: a.callId });
  });

  it("a draft with an earlier source replaces the existing call's source via updateCall", async () => {
    const { db, p, aapl } = await setup();
    const later = await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(24), sourceUrl: 'https://example.com/later' }));
    const earlier = await insertDraft(db, stanceDraft(p.id, aapl.id, { sourceUrl: 'https://example.com/earlier' }));
    const a = await publishDraft(db, later, PEOPLE);
    const b = await publishDraft(db, earlier, PEOPLE);

    expect(b).toEqual({ callId: a.callId, merged: true });
    const [row] = await db.select().from(call).where(eq(call.id, a.callId));
    const [src] = await db.select().from(source).where(eq(source.id, row.sourceId!));
    expect(src.url).toBe('https://example.com/earlier');
  });

  it('a draft naming a person outside the list throws UnknownPersonError', async () => {
    const { db, stranger, aapl } = await setup();
    const id = await insertDraft(db, stanceDraft(stranger.id, aapl.id));

    const err = await publishDraft(db, id, PEOPLE).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnknownPersonError);
    expect((err as Error).message).toContain('Not On The List');
    expect((err as Error).message).toContain(`Draft ${id}`);
    expect(await callsOf(db)).toEqual([]);
    expect(await draftOf(db, id)).toMatchObject({ status: 'pending', callId: null });
  });

  it('a draft with no person throws UnknownPersonError', async () => {
    const { db, aapl } = await setup();
    const id = await insertDraft(db, stanceDraft(undefined, aapl.id));
    await expect(publishDraft(db, id, PEOPLE)).rejects.toThrow(UnknownPersonError);
  });

  it('matches the people list by alias, ignoring case and accents', async () => {
    const { db, aapl } = await setup();
    const [alias] = await db.insert(person).values({ slug: 'sam', name: 'SAM Pündit', group: 'tv' }).returning();
    const id = await insertDraft(db, stanceDraft(alias.id, aapl.id));
    await expect(publishDraft(db, id, PEOPLE)).resolves.toMatchObject({ merged: false });
  });

  it('3 days apart merges, 4 days apart inserts; a different direction, asset or person inserts', async () => {
    const { db, p, other, aapl, msft } = await setup();
    const base = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id)), PEOPLE);
    const later = (over: Partial<NewDraft>) => stanceDraft(p.id, aapl.id, over, at(1000)); // a source later than the call's: no move

    for (const hours of [72, -72, 0]) {
      const r = await publishDraft(db, await insertDraft(db, later({ madeAt: at(hours) })), PEOPLE);
      expect(r).toEqual({ callId: base.callId, merged: true }); // exactly 72 hours either side still matches
    }
    const apart: Partial<NewDraft>[] = [
      { madeAt: new Date(at(72).getTime() + 60_000) }, // one minute past 3 days
      { madeAt: at(96) },
      { madeAt: at(-96) },
      { direction: 'bearish' },
      { assetId: msft.id },
      { personId: other.id },
    ];
    let n = 0;
    for (const over of apart) {
      // Each case gets its own asset, so it is matched only against its own single call.
      const [x, y] = await db
        .insert(asset)
        .values([
          { ticker: 'X' + n, name: 'Case asset ' + n, type: 'stock' },
          { ticker: 'Y' + n++, name: 'Other case asset', type: 'stock' },
        ])
        .returning();
      const first = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, x.id)), PEOPLE);
      const d = later({ ...over, assetId: over.assetId === undefined ? x.id : y.id, personId: over.personId ?? p.id });
      const r = await publishDraft(db, await insertDraft(db, d), PEOPLE);
      expect(r.merged).toBe(false);
      expect(r.callId).not.toBe(first.callId);
      expect(await db.select().from(call).where(eq(call.assetId, x.id))).toHaveLength(1 + (over.assetId === undefined ? 1 : 0));
    }
    expect(await db.select().from(call).where(eq(call.assetId, aapl.id))).toHaveLength(1);
  });

  it('several matches: the closest in time wins, then the lowest id', async () => {
    const { db, p, aapl } = await setup();
    // Two calls 5 days apart cannot merge with each other, but a call between them is within 3 days of both.
    const a = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(-60) }, at(1000))), PEOPLE);
    const b = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(60) }, at(1000))), PEOPLE);
    expect(b.merged).toBe(false);
    const nearB = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(30) }, at(1000))), PEOPLE);
    expect(nearB.callId).toBe(b.callId); // 30 h from b, 90 h from a
    const mid = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(0) }, at(1000))), PEOPLE);
    expect(mid.callId).toBe(a.callId); // 60 h from both: the lower id wins
  });

  it('targets match on value and deadline, claims on topic and deadline', async () => {
    const { db, p, aapl } = await setup();
    const target = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, aapl.id, { type: 'target', direction: undefined, targetValue: 250, deadline: '2025-12-31', ...over });
    const merges = async (d: NewDraft) => (await publishDraft(db, await insertDraft(db, d), PEOPLE)).merged;

    const t1 = await publishDraft(db, await insertDraft(db, target()), PEOPLE);
    expect(await publishDraft(db, await insertDraft(db, target({ madeAt: at(24) })), PEOPLE)).toEqual({ callId: t1.callId, merged: true });
    expect(await merges(target({ madeAt: at(24), targetValue: 260 }))).toBe(false);
    expect(await merges(target({ madeAt: at(24), deadline: '2026-06-30' }))).toBe(false);
    expect(await merges(stanceDraft(p.id, aapl.id, { madeAt: at(24) }))).toBe(false); // a stance is not a target

    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, {
        type: 'claim',
        direction: undefined,
        claimText: 'We will deliver 2 million cars',
        resolutionTest: 'Reported deliveries are at least 2 million',
        claimTopic: 'deliveries',
        deadline: '2025-12-31',
        ...over,
      });
    const c1 = await publishDraft(db, await insertDraft(db, claim()), PEOPLE);
    expect(await publishDraft(db, await insertDraft(db, claim({ madeAt: at(24) })), PEOPLE)).toEqual({ callId: c1.callId, merged: true });
    expect(await merges(claim({ madeAt: at(24), claimTopic: 'margins' }))).toBe(false);
    expect(await merges(claim({ madeAt: at(24), deadline: '2026-06-30' }))).toBe(false);
    // The topic is matched as the core stores it: lowercase, single spaces.
    expect(await publishDraft(db, await insertDraft(db, claim({ madeAt: at(48), claimTopic: '  Deliveries ' })), PEOPLE)).toEqual({
      callId: c1.callId,
      merged: true,
    });
    // A scorable claim without a topic could never be threaded: it is refused, not published loose.
    await expect(publishDraft(db, await insertDraft(db, claim({ madeAt: at(24), claimTopic: undefined })), PEOPLE)).rejects.toThrow(
      /missing: claimTopic$/,
    );
    const [stored] = await db.select().from(call).where(eq(call.id, c1.callId));
    expect(stored.claimTopic).toBe('deliveries');
  });

  it('a draft or call without the fields its match needs never matches: two vague statements stay two calls', async () => {
    const { db, p, aapl } = await setup();
    const publish = async (d: NewDraft) => publishDraft(db, await insertDraft(db, d), PEOPLE);
    const target = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, aapl.id, { type: 'target', direction: undefined, notScorableReason: 'vague', ...over });
    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, { type: 'claim', direction: undefined, claimText: 'Things get better', notScorableReason: 'vague', ...over });

    // Targets: no value and no deadline, only a value, only a deadline.
    const t1 = await publish(target());
    expect(await publish(target({ madeAt: at(24) }))).toMatchObject({ merged: false });
    expect(await publish(target({ madeAt: at(24), targetValue: 250 }))).toMatchObject({ merged: false });
    expect(await publish(target({ madeAt: at(48), targetValue: 250 }))).toMatchObject({ merged: false });
    expect(await publish(target({ madeAt: at(24), deadline: '2025-12-31' }))).toMatchObject({ merged: false });
    expect(await publish(target({ madeAt: at(48), deadline: '2025-12-31' }))).toMatchObject({ merged: false });
    // Claims: no topic and no deadline, only a topic, only a deadline.
    expect(await publish(claim())).toMatchObject({ merged: false });
    expect(await publish(claim({ madeAt: at(24) }))).toMatchObject({ merged: false });
    expect(await publish(claim({ madeAt: at(24), claimTopic: 'outlook' }))).toMatchObject({ merged: false });
    expect(await publish(claim({ madeAt: at(48), claimTopic: 'outlook' }))).toMatchObject({ merged: false });
    expect(await publish(claim({ madeAt: at(24), deadline: '2025-12-31' }))).toMatchObject({ merged: false });
    expect(await publish(claim({ madeAt: at(48), deadline: '2025-12-31' }))).toMatchObject({ merged: false });
    expect(await callsOf(db)).toHaveLength(12);
    expect(t1.merged).toBe(false);

    // With the whole key, not-scorable statements still merge like any other.
    const full = await publish(target({ madeAt: at(24 * 30), targetValue: 300, deadline: '2026-12-31' }));
    expect(await publish(target({ madeAt: at(24 * 31), targetValue: 300, deadline: '2026-12-31' }))).toEqual({ callId: full.callId, merged: true });
    const said = await publish(claim({ madeAt: at(24 * 30), claimTopic: 'outlook', deadline: '2026-12-31' }));
    expect(await publish(claim({ madeAt: at(24 * 31), claimTopic: 'outlook', deadline: '2026-12-31' }))).toEqual({ callId: said.callId, merged: true });
  });

  it('a merged claim draft that moved the deadline flags the call, and the earlier claims on the topic are marked false (ruling R3-32)', async () => {
    const { db, p } = await setup();
    const publish = async (d: NewDraft) => publishDraft(db, await insertDraft(db, d), PEOPLE);
    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, {
        type: 'claim',
        direction: undefined,
        claimText: 'We will deliver 2 million cars',
        resolutionTest: 'Reported deliveries are at least 2 million',
        claimTopic: 'deliveries',
        deadline: '2025-12-31',
        ...over,
      });
    const promised = await publish(claim());
    const restated = await publish(claim({ madeAt: at(24 * 200), deadline: '2026-12-31' })); // read without the flag
    expect((await callsOf(db)).map((c) => [c.deadlineMoved, c.resolution])).toEqual([
      [false, null],
      [false, null],
    ]);

    // The same statement from a second page, a day later, where the model saw that the date was new.
    const merged = await publish(claim({ madeAt: at(24 * 201), deadline: '2026-12-31', deadlineMoved: true }));

    expect(merged).toEqual({ callId: restated.callId, merged: true });
    expect((await callsOf(db)).map((c) => [c.id, c.deadlineMoved, c.resolution])).toEqual([
      [promised.callId, false, false],
      [restated.callId, true, null],
    ]);
    const log = await db
      .select({ callId: changeLog.callId, field: changeLog.field, newValue: changeLog.newValue, reason: changeLog.reason })
      .from(changeLog)
      .orderBy(asc(changeLog.id));
    expect(log).toEqual([
      { callId: restated.callId, field: 'deadline_moved', newValue: 'true', reason: 'Deadline moved by a later statement (merged source)' },
      { callId: promised.callId, field: 'resolution', newValue: 'false', reason: 'Deadline moved by a later statement' },
    ]);

    // A merged draft without the flag never takes it off the call.
    await publish(claim({ madeAt: at(24 * 202), deadline: '2026-12-31' }));
    expect((await callsOf(db))[1].deadlineMoved).toBe(true);
    expect(await db.select().from(changeLog)).toHaveLength(2);
  });

  it('a merge that moves a claim to an earlier date runs the deadline rule for its new place (ruling R3-32)', async () => {
    const { db, p } = await setup();
    const publish = async (d: NewDraft) => publishDraft(db, await insertDraft(db, d), PEOPLE);
    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, {
        type: 'claim',
        direction: undefined,
        claimText: 'We will deliver 2 million cars',
        resolutionTest: 'Reported deliveries are at least 2 million',
        claimTopic: 'deliveries',
        deadline: '2026-12-31',
        ...over,
      });
    const moved = await publish(claim({ madeAt: at(24), deadlineMoved: true }));
    const after = await publish(claim({ madeAt: at(48), deadline: '2027-06-30' })); // made after the moved claim: untouched
    expect((await callsOf(db)).map((c) => c.resolution)).toEqual([null, null]);

    // An earlier source for the second claim puts it before the claim that moved the deadline.
    const earlier = await publish(claim({ madeAt: at(0), deadline: '2027-06-30' }));

    expect(earlier).toEqual({ callId: after.callId, merged: true });
    const calls = await callsOf(db);
    expect(calls.map((c) => [c.id, c.madeAt, c.resolution, c.previousCallId])).toEqual([
      [moved.callId, at(24), null, after.callId],
      [after.callId, at(0), false, null],
    ]);
    const reasons = await db.select({ field: changeLog.field, reason: changeLog.reason }).from(changeLog).orderBy(asc(changeLog.id));
    expect(reasons.filter((r) => !r.field.startsWith('source.'))).toEqual([
      { field: 'made_at', reason: 'Earlier source found' },
      { field: 'resolution', reason: 'Deadline moved by a later statement' },
    ]);
  });

  it('an earlier draft source moves the call to the earlier date, with one change-log reason "Earlier source found"', async () => {
    const { db, p, aapl } = await setup();
    const a = await publishDraft(
      db,
      await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(24), sourceUrl: 'https://example.com/later' })),
      PEOPLE,
    );
    await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { sourceUrl: 'https://example.com/earlier' })), PEOPLE);

    const [row] = await db.select().from(call).where(eq(call.id, a.callId));
    expect(row.madeAt).toEqual(T0);
    const [src] = await db.select().from(source).where(eq(source.id, row.sourceId!));
    expect(src).toMatchObject({ url: 'https://example.com/earlier', publishedAt: T0 });
    const log = await db.select().from(changeLog).where(eq(changeLog.callId, a.callId));
    expect(new Set(log.map((l) => l.reason))).toEqual(new Set(['Earlier source found']));
    expect(log.map((l) => l.field)).toEqual(expect.arrayContaining(['made_at', 'source.url']));
    expect(log.find((l) => l.field === 'made_at')).toMatchObject({ oldValue: at(24).toISOString(), newValue: T0.toISOString() });
  });

  it('a later or equal draft source changes nothing on the call', async () => {
    const { db, p, aapl } = await setup();
    const a = await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { sourceUrl: 'https://example.com/first' })), PEOPLE);
    const callsBefore = await callsOf(db);
    const sourceBefore = await db.select().from(source).where(eq(source.url, 'https://example.com/first'));

    await publishDraft(db, await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(24) })), PEOPLE); // later
    const same = await insertDraft(db, stanceDraft(p.id, aapl.id, { sourceUrl: 'https://example.com/same-moment' })); // equal
    expect((await publishDraft(db, same, PEOPLE)).merged).toBe(true);

    expect(await callsOf(db)).toEqual(callsBefore);
    expect(await db.select().from(source).where(eq(source.url, 'https://example.com/first'))).toEqual(sourceBefore);
    expect(await db.select().from(changeLog).where(eq(changeLog.callId, a.callId))).toEqual([]);
  });

  it('trade drafts are never merged; a trade draft whose externalId is already a call returns it', async () => {
    const { db, member, aapl } = await setup();
    const trade = (n: number): NewDraft =>
      stanceDraft(member.id, aapl.id, {
        feed: 'congress',
        type: 'trade',
        tradeDate: '2025-01-09',
        owner: 'spouse',
        amountRange: '$1,001 - $15,000',
        externalId: `house:1:${n}`,
      });
    const a = await publishDraft(db, await insertDraft(db, trade(1)), PEOPLE);
    const b = await publishDraft(db, await insertDraft(db, trade(2)), PEOPLE); // an identical trade, the next row
    expect(a.merged).toBe(false);
    expect(b.merged).toBe(false);
    expect(b.callId).not.toBe(a.callId);
    const [row] = await db.select().from(call).where(eq(call.id, b.callId));
    expect(row).toMatchObject({ externalId: 'house:1:2', owner: 'spouse', amountRange: '$1,001 - $15,000', tradeDate: '2025-01-09' });

    // A call that already carries the externalId, imported earlier by other means. The draft table has its own unique
    // key, so the draft takes the id after the call exists.
    const dup = await insertDraft(db, trade(3));
    await db.update(draft).set({ externalId: 'house:9:1' }).where(eq(draft.id, dup));
    const existing = await insertCall(db, {
      personId: member.id,
      assetId: aapl.id,
      type: 'trade',
      direction: 'bullish',
      madeAt: T0,
      externalId: 'house:9:1',
      source: { url: 'https://example.com/x', archivedUrl: 'https://web.archive.org/web/2025/https://example.com/x', outlet: 'o', publishedAt: T0, excerpt: 'row' },
    });
    const count = (await callsOf(db)).length;
    expect(await publishDraft(db, dup, PEOPLE)).toEqual({ callId: existing, merged: true });
    expect(await callsOf(db)).toHaveLength(count);
    expect(await draftOf(db, dup)).toMatchObject({ status: 'published', callId: existing });
  });

  it('a Congress member passes the people check; someone only in the person table does not', async () => {
    const { db, member, stranger, aapl } = await setup();
    const ok = await insertDraft(
      db,
      stanceDraft(member.id, aapl.id, { feed: 'congress', type: 'trade', tradeDate: '2025-01-09', externalId: 'house:2:1' }),
    );
    await expect(publishDraft(db, ok, PEOPLE)).resolves.toMatchObject({ merged: false });
    const no = await insertDraft(db, stanceDraft(stranger.id, aapl.id));
    await expect(publishDraft(db, no, PEOPLE)).rejects.toThrow(UnknownPersonError);
  });

  it('publishes a not-scorable draft with its reason', async () => {
    const { db, p, aapl } = await setup();
    const id = await insertDraft(db, stanceDraft(p.id, aapl.id, { notScorableReason: 'vague' }));
    const r = await publishDraft(db, id, PEOPLE);
    expect((await db.select().from(call).where(eq(call.id, r.callId)))[0].notScorableReason).toBe('vague');
  });

  it('a vague target with no number publishes; a target with no reason and no number is still refused (ruling R3-31)', async () => {
    const { db, p, aapl } = await setup();
    const target = (over: Partial<NewDraft> = {}) => stanceDraft(p.id, aapl.id, { type: 'target', direction: undefined, ...over });

    const vague = await publishDraft(db, await insertDraft(db, target({ notScorableReason: 'vague' })), PEOPLE);
    expect(vague.merged).toBe(false);
    const [stored] = await callsOf(db);
    expect(stored).toMatchObject({ id: vague.callId, type: 'target', targetValue: null, deadline: null, notScorableReason: 'vague' });

    const bare = await insertDraft(db, target({ madeAt: at(24 * 30) }));
    const err = await publishDraft(db, bare, PEOPLE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteDraftError);
    expect((err as IncompleteDraftError).missing).toEqual(['targetValue', 'deadline']);
    const noNumber = await insertDraft(db, target({ madeAt: at(24 * 30), deadline: '2025-12-31' }));
    await expect(publishDraft(db, noNumber, PEOPLE)).rejects.toThrow(/missing: targetValue$/);
    // A reason that scoring writes relaxes nothing: only vague, conditional and untestable do.
    const late = await insertDraft(db, target({ madeAt: at(24 * 30), notScorableReason: 'late_target' }));
    await expect(publishDraft(db, late, PEOPLE)).rejects.toThrow(/missing: targetValue, deadline$/);
    expect(await callsOf(db)).toHaveLength(1);
  });

  it('an untestable claim with no deadline publishes; a claim with no text does not, whatever its reason (ruling R3-31)', async () => {
    const { db, p } = await setup();
    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, {
        type: 'claim',
        direction: undefined,
        claimText: 'The sedan gets cheaper',
        claimTopic: 'sedan price cut',
        notScorableReason: 'untestable',
        ...over,
      });

    const first = await publishDraft(db, await insertDraft(db, claim()), PEOPLE);
    const [stored] = await callsOf(db);
    expect(stored).toMatchObject({
      id: first.callId,
      type: 'claim',
      claimText: 'The sedan gets cheaper',
      deadline: null,
      resolutionTest: null,
      notScorableReason: 'untestable',
    });
    expect(stored.threadId).not.toBeNull(); // it still joins its topic's thread

    const noText = await insertDraft(db, claim({ claimText: undefined, madeAt: at(24 * 30) }));
    await expect(publishDraft(db, noText, PEOPLE)).rejects.toThrow(/missing: claimText$/);
    const scorable = await insertDraft(db, claim({ notScorableReason: undefined, madeAt: at(24 * 30) }));
    await expect(publishDraft(db, scorable, PEOPLE)).rejects.toThrow(/missing: resolutionTest, deadline$/);
    expect(await callsOf(db)).toHaveLength(1);
  });

  it('refuses unparsed_filing, rejected, discarded and already-published drafts, and incomplete drafts by naming the missing fields', async () => {
    const { db, p, aapl } = await setup();
    const scan = await insertDraft(db, { feed: 'congress', kind: 'unparsed_filing', sourceUrl: 'https://example.com/scan.pdf', confidence: 'low' });
    await expect(publishDraft(db, scan, PEOPLE)).rejects.toThrow(DraftNotPublishableError);

    for (const status of ['rejected', 'auto_rejected', 'discarded'] as const) {
      const id = await insertDraft(db, stanceDraft(p.id, aapl.id));
      await db.update(draft).set({ status }).where(eq(draft.id, id));
      await expect(publishDraft(db, id, PEOPLE)).rejects.toThrow(DraftNotPublishableError);
    }

    const once = await insertDraft(db, stanceDraft(p.id, aapl.id, { madeAt: at(500) }));
    await publishDraft(db, once, PEOPLE);
    await expect(publishDraft(db, once, PEOPLE)).rejects.toThrow(DraftNotPublishableError);
    await expect(publishDraft(db, 987654, PEOPLE)).rejects.toThrow(/987654/);

    const bare = await insertDraft(db, { feed: 'tv', kind: 'call', confidence: 'low', sourceUrl: 'https://example.com/bare', personId: p.id });
    const err = await publishDraft(db, bare, PEOPLE).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(IncompleteDraftError);
    expect((err as IncompleteDraftError).missing).toEqual(
      expect.arrayContaining(['type', 'madeAt', 'source.archivedUrl', 'source.excerpt', 'source.publishedAt']),
    );
    expect((err as Error).message).toContain('madeAt');

    const noDeadline = await insertDraft(db, stanceDraft(p.id, aapl.id, { type: 'target', targetValue: 100 }));
    await expect(publishDraft(db, noDeadline, PEOPLE)).rejects.toThrow(/deadline/);

    // No refusal wrote anything: one call, from the one good draft.
    expect(await callsOf(db)).toHaveLength(1);
    const statuses = await db.select({ status: draft.status }).from(draft).orderBy(asc(draft.id));
    expect(statuses.map((s) => s.status)).toEqual(['pending', 'rejected', 'auto_rejected', 'discarded', 'published', 'pending', 'pending']);
  });

  it('carries deadlineMoved into the call; a claim that moved the deadline marks the earlier claim on its topic false', async () => {
    const { db, p } = await setup();
    const claim = (over: Partial<NewDraft> = {}) =>
      stanceDraft(p.id, undefined, {
        type: 'claim',
        direction: undefined,
        claimText: 'We will deliver 2 million cars',
        resolutionTest: 'Reported deliveries are at least 2 million',
        claimTopic: 'deliveries',
        deadline: '2025-12-31',
        ...over,
      });
    const first = await publishDraft(db, await insertDraft(db, claim()), PEOPLE);
    const later = await publishDraft(
      db,
      await insertDraft(db, claim({ madeAt: at(24 * 200), deadline: '2026-12-31', deadlineMoved: true })),
      PEOPLE,
    );

    expect((await callsOf(db)).map((c) => [c.id, c.deadlineMoved, c.resolution, c.previousCallId])).toEqual([
      [first.callId, false, false, null],
      [later.callId, true, null, first.callId],
    ]);
    const log = await db.select().from(changeLog);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      callId: first.callId,
      field: 'resolution',
      oldValue: null,
      newValue: 'false',
      reason: 'Deadline moved by a later statement',
    });
  });

  it('a failure after the call insert rolls everything back (draft still pending, no call)', async () => {
    const { db, p, aapl } = await setup();
    const id = await insertDraft(db, stanceDraft(p.id, aapl.id));
    // The draft update that marks it published fails, after the call and its source were written.
    await db.execute(sql`
      create function fail_published() returns trigger as $$ begin
        if new.status = 'published' then raise exception 'boom'; end if; return new; end $$ language plpgsql`);
    await db.execute(sql`create trigger fail_published before update on draft for each row execute function fail_published()`);

    await expect(publishDraft(db, id, PEOPLE)).rejects.toThrow();

    expect(await callsOf(db)).toEqual([]);
    expect(await db.select().from(source)).toHaveLength(1); // only the draft's own source
    expect(await draftOf(db, id)).toMatchObject({ status: 'pending', callId: null });
  });

  it('works inside a caller transaction, so a review pass can publish many drafts atomically', async () => {
    const { db, p, aapl, msft } = await setup();
    const a = await insertDraft(db, stanceDraft(p.id, aapl.id));
    const b = await insertDraft(db, stanceDraft(p.id, msft.id));
    await expect(
      db.transaction(async (tx) => {
        await publishDraft(tx, a, PEOPLE);
        await publishDraft(tx, b, PEOPLE);
        throw new Error('abort');
      }),
    ).rejects.toThrow('abort');
    expect(await callsOf(db)).toEqual([]);
    await db.transaction(async (tx) => {
      await publishDraft(tx, a, PEOPLE);
      await publishDraft(tx, b, PEOPLE);
    });
    expect(await callsOf(db)).toHaveLength(2);
  });
});
