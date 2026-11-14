import { asc, eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertDraft, type NewDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import { asset, call, draft, person, reviewLog, source } from '../../src/db/schema';
import { IncompleteDraftError, UnknownPersonError } from '../../src/review/publish';
import { CallValidationError } from '../../src/core/calls';
import { DraftNotReviewableError, InvalidReviewError, reviewDraft } from '../../src/review/review';
import { createTestDb } from '../helpers/db';

const T0 = new Date('2025-01-10T16:00:00Z');

const listed = (slug: string, name: string): PersonConfig => ({
  slug,
  name,
  group: 'tv',
  role: 'Host',
  organization: 'Example TV',
  aliases: [],
  active_from: '2012-01-01',
});
const PEOPLE = [listed('sample-pundit', 'Sample Pundit'), listed('other-pundit', 'Other Pundit')];

async function setup() {
  const db = await createTestDb();
  const [p, other, stranger] = await db
    .insert(person)
    .values([
      { slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv' },
      { slug: 'other-pundit', name: 'Other Pundit', group: 'tv' },
      { slug: 'not-on-the-list', name: 'Not On The List', group: 'tv' },
    ])
    .returning();
  const [aapl, msft] = await db
    .insert(asset)
    .values([
      { ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' },
      { ticker: 'MSFT', name: 'Microsoft Corp.', type: 'stock' },
    ])
    .returning();
  return { db, p, other, stranger, aapl, msft };
}
type Ctx = Awaited<ReturnType<typeof setup>>;
type Patch = Parameters<typeof reviewDraft>[3];

let seq = 0;
/** A complete stance draft of the sample pundit on Apple, waiting for review (status sampled). */
async function waiting(c: Ctx, over: Partial<NewDraft> = {}, status: 'pending' | 'sampled' = 'sampled'): Promise<number> {
  seq++;
  const id = await insertDraft(c.db, {
    feed: 'tv',
    kind: 'call',
    sourceUrl: `https://example.com/review/${seq}`,
    confidence: 'low',
    personId: c.p.id,
    assetId: c.aapl.id,
    type: 'stance',
    direction: 'bullish',
    madeAt: T0,
    source: {
      archivedUrl: `https://web.archive.org/web/20250110160000/https://example.com/review/${seq}`,
      outlet: 'Example News',
      publishedAt: T0,
      excerpt: 'Apple is a buy.',
    },
    ...over,
  });
  await c.db.update(draft).set({ status, sampled: status === 'sampled' }).where(eq(draft.id, id));
  return id;
}

const draftOf = async (c: Ctx, id: number) => (await c.db.select().from(draft).where(eq(draft.id, id)))[0];
const logOf = (c: Ctx, id: number) => c.db.select().from(reviewLog).where(eq(reviewLog.draftId, id)).orderBy(asc(reviewLog.id));
const calls = (c: Ctx) => c.db.select().from(call);
const review = (c: Ctx, id: number, decision: 'approve' | 'fix' | 'reject', patch?: Patch, note?: string) =>
  reviewDraft(c.db, id, decision, patch, note, 'admin', PEOPLE);

describe('reviewDraft', () => {
  it('reject marks wrong = true; fixing the direction marks wrong = true; fixing only the outlet name does not', async () => {
    const c = await setup();
    const rejected = await waiting(c);
    await review(c, rejected, 'reject');
    expect(await draftOf(c, rejected)).toMatchObject({ status: 'rejected', wrong: true });

    const redirected = await waiting(c);
    await review(c, redirected, 'fix', { direction: 'bearish' });
    expect(await draftOf(c, redirected)).toMatchObject({ status: 'published', wrong: true });

    const renamed = await waiting(c, { personId: c.other.id });
    await review(c, renamed, 'fix', { source: { outlet: 'Example News Network' } });
    expect(await draftOf(c, renamed)).toMatchObject({ status: 'published', wrong: false });
  });

  it('approve publishes the draft as a call and logs the decision with the note', async () => {
    const c = await setup();
    const id = await waiting(c);
    await review(c, id, 'approve', undefined, 'Checked the video.');

    const [published] = await calls(c);
    expect(published).toMatchObject({ personId: c.p.id, assetId: c.aapl.id, direction: 'bullish' });
    expect(await draftOf(c, id)).toMatchObject({ status: 'published', wrong: false, callId: published.id });
    const [entry] = await logOf(c, id);
    expect(entry).toMatchObject({ reviewer: 'admin', decision: 'approve' });
    expect(entry.changedFields).toEqual({ note: 'Checked the video.' });
  });

  it('approving a pending draft works too, and the reviewer name is recorded', async () => {
    const c = await setup();
    const id = await waiting(c, {}, 'pending');
    await reviewDraft(c.db, id, 'approve', undefined, undefined, 'someone', PEOPLE);
    expect(await draftOf(c, id)).toMatchObject({ status: 'published', wrong: false });
    const [entry] = await logOf(c, id);
    expect(entry).toMatchObject({ reviewer: 'someone', decision: 'approve', changedFields: null });
  });

  it('reject publishes nothing and logs the decision', async () => {
    const c = await setup();
    const id = await waiting(c);
    await review(c, id, 'reject', undefined, 'Not what they said.');
    expect(await calls(c)).toHaveLength(0);
    const [entry] = await logOf(c, id);
    expect(entry).toMatchObject({ decision: 'reject', changedFields: { note: 'Not what they said.' } });
  });

  it('a fix logs each changed field as { from, to } and publishes the corrected call and source', async () => {
    const c = await setup();
    const id = await waiting(c);
    const later = new Date('2025-01-11T16:00:00Z');
    await review(
      c,
      id,
      'fix',
      { direction: 'bearish', madeAt: later, source: { outlet: 'Example Network', excerpt: 'Apple is a sell.' } },
      'Said sell.',
    );

    const [published] = await calls(c);
    expect(published).toMatchObject({ direction: 'bearish', madeAt: later });
    const [src] = await c.db.select().from(source).where(eq(source.id, published.sourceId!));
    expect(src).toMatchObject({ outlet: 'Example Network', excerpt: 'Apple is a sell.' });
    const [entry] = await logOf(c, id);
    expect(entry.decision).toBe('fix');
    expect(entry.changedFields).toEqual({
      direction: { from: 'bullish', to: 'bearish' },
      madeAt: { from: T0.toISOString(), to: later.toISOString() },
      'source.outlet': { from: 'Example News', to: 'Example Network' },
      'source.excerpt': { from: 'Apple is a buy.', to: 'Apple is a sell.' },
      note: 'Said sell.',
    });
  });

  it('a fix to each scored field marks wrong = true', async () => {
    const c = await setup();
    const target = { type: 'target', targetValue: 250, deadline: '2026-01-01' } as const;
    const claim = {
      type: 'claim',
      claimText: 'X ships',
      resolutionTest: 'X is shipping by the deadline',
      deadline: '2026-01-01',
      claimTopic: 'x',
    } as const;
    const cases: [Partial<NewDraft>, NonNullable<Patch>][] = [
      [{}, { personId: c.other.id }],
      [{}, { assetId: c.msft.id }],
      [{}, { madeAt: new Date('2025-01-12T16:00:00Z') }],
      [{}, { direction: 'bearish' }],
      [target, { type: 'stance' }], // a target turned into a stance is scored differently
      [target, { targetValue: 260 }],
      [target, { deadline: '2026-06-30' }],
      [claim, { resolutionTest: 'X has shipped to customers by the deadline' }],
      [claim, { deadlineMoved: true }], // it decides how the earlier claims on the topic are resolved
    ];
    for (const [over, patch] of cases) {
      const id = await waiting(c, over);
      await review(c, id, 'fix', patch);
      expect(await draftOf(c, id), JSON.stringify(patch)).toMatchObject({ status: 'published', wrong: true });
    }
  });

  it('a reviewer can set and clear deadlineMoved: it is stored, logged, published and counted as a scored change', async () => {
    const c = await setup();
    const claim = {
      type: 'claim',
      assetId: undefined,
      direction: undefined,
      claimText: 'X ships',
      resolutionTest: 'X is shipping by the deadline',
      claimTopic: 'x launch',
    } as const;
    const earlier = await waiting(c, { ...claim, deadline: '2025-12-31' });
    await review(c, earlier, 'approve');
    const later = await waiting(c, { ...claim, deadline: '2026-12-31', madeAt: new Date('2025-09-01T16:00:00Z') });

    await review(c, later, 'fix', { deadlineMoved: true });

    expect(await draftOf(c, later)).toMatchObject({ status: 'published', deadlineMoved: true, wrong: true });
    expect((await logOf(c, later))[0].changedFields).toEqual({ deadlineMoved: { from: false, to: true } });
    const published = await c.db.select().from(call).orderBy(asc(call.id));
    expect(published.map((p) => [p.deadlineMoved, p.resolution])).toEqual([
      [false, false], // the earlier claim on the topic is marked false by the deadline rule
      [true, null],
    ]);

    const flagged = await waiting(c, { ...claim, claimTopic: 'y launch', deadline: '2026-12-31', deadlineMoved: true });
    await review(c, flagged, 'fix', { deadlineMoved: false });
    expect(await draftOf(c, flagged)).toMatchObject({ status: 'published', deadlineMoved: false, wrong: true });
    expect((await c.db.select().from(call).orderBy(asc(call.id)))[2].deadlineMoved).toBe(false);
  });

  it('a fix to a field that is not scored (confidence, source links) is wrong = false', async () => {
    const c = await setup();
    const id = await waiting(c);
    await review(c, id, 'fix', { confidence: 'high', source: { archivedUrl: 'https://archive.example.org/copy' } });
    expect(await draftOf(c, id)).toMatchObject({ status: 'published', wrong: false, confidence: 'high' });
  });

  it('a fix the publish refuses (incomplete target, three-sentence quote) gives a typed error and writes nothing', async () => {
    const c = await setup();
    const id = await waiting(c);
    await expect(review(c, id, 'fix', { type: 'target' })).rejects.toBeInstanceOf(IncompleteDraftError);
    const long = 'Apple is a buy. Apple is cheap. Apple will rise.';
    const error = await review(c, id, 'fix', { source: { excerpt: long } }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CallValidationError);
    expect((error as Error).message).toBe('The excerpt has 3 sentences; at most 2 are allowed');
    expect(await draftOf(c, id)).toMatchObject({ status: 'sampled', wrong: null, type: 'stance' });
    expect(await logOf(c, id)).toHaveLength(0);
    expect(await calls(c)).toHaveLength(0);
    const [src] = await c.db.select().from(source).where(eq(source.id, (await draftOf(c, id)).sourceId!));
    expect(src.excerpt).toBe('Apple is a buy.');
  });

  it('a stored value with stray spaces is not a change: approving with it sent back is not logged as a fix', async () => {
    const c = await setup();
    const id = await waiting(c);
    const sourceId = (await draftOf(c, id)).sourceId!;
    await c.db.update(source).set({ excerpt: 'Apple is a buy. ', outlet: ' Example News' }).where(eq(source.id, sourceId));
    await expect(review(c, id, 'fix', { source: { excerpt: 'Apple is a buy.', outlet: 'Example News' } })).rejects.toBeInstanceOf(
      InvalidReviewError,
    );
    await review(c, id, 'fix', { direction: 'bearish', source: { excerpt: 'Apple is a buy.' } });
    const [entry] = await logOf(c, id);
    expect(Object.keys(entry.changedFields as object)).toEqual(['direction']);
  });

  it('a failing publish (person not on the list) rolls back the patch, the status, wrong and the log', async () => {
    const c = await setup();
    const id = await waiting(c);
    await expect(review(c, id, 'fix', { personId: c.stranger.id, direction: 'bearish' })).rejects.toBeInstanceOf(
      UnknownPersonError,
    );

    expect(await draftOf(c, id)).toMatchObject({
      status: 'sampled',
      wrong: null,
      personId: c.p.id,
      direction: 'bullish',
      callId: null,
    });
    expect(await logOf(c, id)).toHaveLength(0);
    expect(await calls(c)).toHaveLength(0);
    await expect(review(c, id, 'approve')).resolves.toBeUndefined(); // still reviewable afterwards
  });

  it('a fix with a no-op patch throws, and so does one with nothing in it', async () => {
    const c = await setup();
    const id = await waiting(c);
    await expect(review(c, id, 'fix')).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', {})).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(
      review(c, id, 'fix', { direction: 'bullish', source: { outlet: 'Example News' }, madeAt: new Date(T0) }),
    ).rejects.toBeInstanceOf(InvalidReviewError);
    expect(await draftOf(c, id)).toMatchObject({ status: 'sampled', wrong: null });
  });

  it('refuses a patch that names a person or asset that does not exist, or a source link that is not http(s)', async () => {
    const c = await setup();
    const id = await waiting(c);
    await expect(review(c, id, 'fix', { personId: 99999 })).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', { assetId: 99999 })).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', { source: { url: 'javascript:alert(1)' } })).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', { source: { archivedUrl: 'ftp://example.com/x' } })).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', { source: { url: '' } })).rejects.toBeInstanceOf(InvalidReviewError);
    await expect(review(c, id, 'fix', { status: 'published' } as never)).rejects.toBeInstanceOf(InvalidReviewError);
    expect(await draftOf(c, id)).toMatchObject({ status: 'sampled', wrong: null });
  });

  it('refuses drafts that are not waiting for review, and filings that could not be read', async () => {
    const c = await setup();
    for (const status of ['approved', 'fixed', 'rejected', 'auto_rejected', 'published', 'discarded'] as const) {
      const id = await waiting(c);
      await c.db.update(draft).set({ status }).where(eq(draft.id, id));
      await expect(review(c, id, 'approve'), status).rejects.toBeInstanceOf(DraftNotReviewableError);
      await expect(review(c, id, 'reject'), status).rejects.toBeInstanceOf(DraftNotReviewableError);
    }
    const filing = await waiting(c, { kind: 'unparsed_filing', reason: 'scan' });
    await expect(review(c, filing, 'reject')).rejects.toBeInstanceOf(DraftNotReviewableError);
    await expect(review(c, 424242, 'approve')).rejects.toBeInstanceOf(DraftNotReviewableError);
    expect(await c.db.select().from(reviewLog)).toHaveLength(0);
    expect(await calls(c)).toHaveLength(0);
  });

  it('a draft reviewed once can not be reviewed again', async () => {
    const c = await setup();
    const id = await waiting(c);
    await review(c, id, 'approve');
    await expect(review(c, id, 'reject')).rejects.toBeInstanceOf(DraftNotReviewableError);
    expect(await logOf(c, id)).toHaveLength(1);
  });
});
