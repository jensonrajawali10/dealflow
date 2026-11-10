import { asc, eq, inArray, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { insertDraft, type NewDraft } from '../../src/core/drafts';
import type { PersonConfig } from '../../src/core/people';
import type { Confidence, DraftStatus } from '../../src/core/types';
import { asset, call, draft, job, person, reviewLog } from '../../src/db/schema';
import { reviewDraft } from '../../src/review/review';
import { finalizeJob, markSample, selectSample } from '../../src/review/sampling';
import { createTestDb } from '../helpers/db';

const DAY = 24 * 3_600_000;
const START = Date.parse('2020-01-06T16:00:00Z');

const listed = (slug: string, name: string): PersonConfig => ({
  slug,
  name,
  group: 'tv',
  role: 'Host',
  organization: 'Example TV',
  aliases: [],
  active_from: '2012-01-01',
});
const PEOPLE = [listed('sample-pundit', 'Sample Pundit')];

async function setup() {
  const db = await createTestDb();
  const [member, pundit, stranger] = await db
    .insert(person)
    .values([
      { slug: 'sample-member', name: 'Sample Member', group: 'congress' },
      { slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv' },
      { slug: 'not-on-the-list', name: 'Not On The List', group: 'tv' },
    ])
    .returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  const [theJob] = await db.insert(job).values({ feed: 'tv', year: 2020, status: 'queued' }).returning();
  return { db, member, pundit, stranger, aapl, jobId: theJob.id };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

let seq = 0;
/** A complete stance draft in the job, a week after the one before so no two are the same call found twice. */
function addDraft(c: Ctx, confidence: Confidence, over: Partial<NewDraft> = {}): Promise<number> {
  seq++;
  return insertDraft(c.db, {
    feed: 'congress',
    kind: 'call',
    jobId: c.jobId,
    sourceUrl: `https://example.com/sampling/${seq}`,
    confidence,
    personId: c.member.id,
    assetId: c.aapl.id,
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date(START + seq * 7 * DAY),
    source: {
      archivedUrl: `https://web.archive.org/web/20200106160000/https://example.com/sampling/${seq}`,
      outlet: 'Example News',
      publishedAt: new Date(START + seq * 7 * DAY),
      excerpt: 'Apple is a buy.',
    },
    ...over,
  });
}
async function addMany(c: Ctx, low: number, medium: number, high: number): Promise<void> {
  for (const [n, confidence] of [[low, 'low'], [medium, 'medium'], [high, 'high']] as const) {
    for (let i = 0; i < n; i++) await addDraft(c, confidence);
  }
}

const drafts = (c: Ctx) => c.db.select().from(draft).where(eq(draft.jobId, c.jobId)).orderBy(asc(draft.id));
const sampledIds = async (c: Ctx) => (await drafts(c)).filter((d) => d.sampled).map((d) => d.id);
const theJob = async (c: Ctx) => (await c.db.select().from(job).where(eq(job.id, c.jobId)))[0];
const callCount = async (c: Ctx) => (await c.db.select().from(call)).length;
const byStatus = async (c: Ctx, status: DraftStatus) => (await drafts(c)).filter((d) => d.status === status);
const decide = (c: Ctx, id: number, decision: 'approve' | 'reject') => reviewDraft(c.db, id, decision);

/** Judges every sampled draft: the first `wrong` are rejected, the others approved. */
async function judgeSample(c: Ctx, wrong: number): Promise<void> {
  const ids = await sampledIds(c);
  for (const [i, id] of ids.entries()) await decide(c, id, i < wrong ? 'reject' : 'approve');
}

describe('selectSample', () => {
  const lows = (n: number, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i, confidence: 'low' }));
  const highs = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ id: from + i, confidence: i % 2 ? 'high' : 'medium' }));

  it('samples every low draft plus ceil(10%) of the rest, the same way every time for a job', () => {
    const input = [...lows(10), ...highs(30, 11)];
    const picked = selectSample(input, '7');
    expect(picked).toHaveLength(13); // 10 low + ceil(3.0)
    for (const l of lows(10)) expect(picked).toContain(l.id);
    expect(selectSample(input, '7')).toEqual(picked);
    expect(selectSample(highs(31, 11), '7')).toHaveLength(4); // 10% of 31 rounds up
  });

  it('ignores input order and never samples more than exist; 0 medium/high gives only the low ones', () => {
    const input = [...lows(4), ...highs(25, 5)];
    const reversed = [...input].reverse();
    const shuffled = [...input].sort((a, b) => ((a.id * 7919) % 13) - ((b.id * 7919) % 13));
    const picked = selectSample(input, '42');
    expect(selectSample(reversed, '42')).toEqual(picked);
    expect(selectSample(shuffled, '42')).toEqual(picked);
    expect(picked).toEqual([...picked].sort((a, b) => a - b));
    expect(new Set(picked).size).toBe(picked.length);

    expect(selectSample(lows(3), '1')).toEqual([1, 2, 3]);
    expect(selectSample([{ id: 9, confidence: 'high' }], '1')).toEqual([9]); // ceil(0.1) = 1, and no more than exist
    expect(selectSample([], '1')).toEqual([]);
    expect(selectSample(highs(10, 1), '1')).toHaveLength(1);
    expect(selectSample(highs(11, 1), '1')).toHaveLength(2);
  });

  it('a different seed can pick different drafts', () => {
    const input = highs(60, 1);
    const seeds = ['1', '2', '3', '4'].map((s) => selectSample(input, s).join(','));
    expect(new Set(seeds).size).toBeGreaterThan(1);
  });
});

describe('markSample', () => {
  it('marks every low draft plus 10% of the rest, and the job waits for review', async () => {
    const c = await setup();
    await addMany(c, 10, 10, 20);
    expect(await markSample(c.db, c.jobId)).toBe(13);
    const rows = await drafts(c);
    const sampled = rows.filter((d) => d.sampled);
    expect(sampled).toHaveLength(13);
    expect(sampled.every((d) => d.status === 'sampled')).toBe(true);
    expect(sampled.filter((d) => d.confidence === 'low')).toHaveLength(10);
    expect(rows.filter((d) => !d.sampled).every((d) => d.status === 'pending')).toBe(true);
    expect((await theJob(c)).status).toBe('awaiting_review');
  });

  it('is idempotent and skips auto_rejected, rejected, discarded, published and unparsed_filing drafts', async () => {
    const c = await setup();
    const lowId = await addDraft(c, 'low');
    for (const status of ['auto_rejected', 'rejected', 'discarded', 'published'] as const) {
      const id = await addDraft(c, 'low');
      await c.db.update(draft).set({ status }).where(eq(draft.id, id));
    }
    const filing = await insertDraft(c.db, { feed: 'congress', kind: 'unparsed_filing', confidence: 'low', sourceUrl: 'https://example.com/scan', jobId: c.jobId });

    expect(await markSample(c.db, c.jobId)).toBe(1);
    expect(await sampledIds(c)).toEqual([lowId]);
    const filingRow = (await drafts(c)).find((d) => d.id === filing)!;
    expect(filingRow).toMatchObject({ sampled: false, status: 'pending' });

    // A rerun picks no second sample, even though more drafts have since arrived.
    await addMany(c, 0, 0, 20);
    expect(await markSample(c.db, c.jobId)).toBe(1);
    expect(await sampledIds(c)).toEqual([lowId]);
    expect((await theJob(c)).status).toBe('awaiting_review');
  });

  it('a job with nothing to sample goes to review with 0 sampled; a decided job is left alone', async () => {
    const c = await setup();
    expect(await markSample(c.db, c.jobId)).toBe(0);
    expect((await theJob(c)).status).toBe('awaiting_review');

    await c.db.update(job).set({ status: 'published' }).where(eq(job.id, c.jobId));
    expect(await markSample(c.db, c.jobId)).toBe(0);
    expect((await theJob(c)).status).toBe('published');
  });

  it('throws for a job that does not exist', async () => {
    const c = await setup();
    await expect(markSample(c.db, 9999)).rejects.toThrow('Job 9999 not found');
  });
});

describe('finalizeJob', () => {
  it('is pending while any sampled draft is unreviewed, and writes nothing', async () => {
    const c = await setup();
    await addMany(c, 3, 0, 10);
    await markSample(c.db, c.jobId); // 4 sampled
    const [first] = await sampledIds(c);
    await decide(c, first, 'approve');
    expect(await finalizeJob(c.db, c.jobId)).toBe('pending');
    expect(await callCount(c)).toBe(1);
    expect(await byStatus(c, 'pending')).toHaveLength(9);
    expect(await byStatus(c, 'sampled')).toHaveLength(3);
    expect(await theJob(c)).toMatchObject({ status: 'awaiting_review', errorRate: null });
  });

  it('0 wrong of 13 publishes the 27 unsampled drafts', async () => {
    const c = await setup();
    await addMany(c, 10, 0, 30);
    expect(await markSample(c.db, c.jobId)).toBe(13);
    await judgeSample(c, 0);
    expect(await callCount(c)).toBe(13); // the sample was published by its approvals

    expect(await finalizeJob(c.db, c.jobId)).toBe('published');
    expect(await callCount(c)).toBe(40);
    const rows = await drafts(c);
    expect(rows.every((d) => d.status === 'published' && d.callId !== null)).toBe(true);
    expect(await theJob(c)).toMatchObject({ status: 'published', errorRate: 0 });
  });

  it('1 wrong of 13 (7.7%) returns the job and publishes nothing else', async () => {
    const c = await setup();
    await addMany(c, 10, 0, 30);
    await markSample(c.db, c.jobId);
    await judgeSample(c, 1);
    expect(await callCount(c)).toBe(12);

    expect(await finalizeJob(c.db, c.jobId)).toBe('returned');
    expect(await callCount(c)).toBe(12); // only what review published
    expect(await byStatus(c, 'discarded')).toHaveLength(27);
    expect(await byStatus(c, 'published')).toHaveLength(12);
    expect(await byStatus(c, 'rejected')).toHaveLength(1);
    const stored = await theJob(c);
    expect(stored.status).toBe('returned');
    expect(stored.errorRate).toBeCloseTo(1 / 13, 10);
    expect(stored.mistakes).toHaveLength(1);
  });

  it('auto_rejected drafts are never sampled or published', async () => {
    const c = await setup();
    await addMany(c, 2, 0, 10);
    const autoIds: number[] = [];
    for (const confidence of ['low', 'high', 'high'] as const) autoIds.push(await addDraft(c, confidence));
    await c.db.update(draft).set({ status: 'auto_rejected' }).where(inArray(draft.id, autoIds));

    expect(await markSample(c.db, c.jobId)).toBe(3); // 2 low + ceil(10%) of 10
    await judgeSample(c, 0);
    expect(await finalizeJob(c.db, c.jobId)).toBe('published');
    const rows = await drafts(c);
    for (const id of autoIds) expect(rows.find((d) => d.id === id)).toMatchObject({ status: 'auto_rejected', sampled: false, callId: null });
    expect(await callCount(c)).toBe(12);
  });

  it('exactly 5% wrong (1 of 20) publishes; just above (2 of 20) returns', async () => {
    const at = await setup();
    await addMany(at, 19, 0, 10);
    expect(await markSample(at.db, at.jobId)).toBe(20);
    await judgeSample(at, 1);
    expect(await finalizeJob(at.db, at.jobId)).toBe('published');
    expect(await theJob(at)).toMatchObject({ status: 'published', errorRate: 0.05 });
    expect(await callCount(at)).toBe(19 + 9);

    const above = await setup();
    await addMany(above, 19, 0, 10);
    await markSample(above.db, above.jobId);
    await judgeSample(above, 2);
    expect(await finalizeJob(above.db, above.jobId)).toBe('returned');
    expect(await theJob(above)).toMatchObject({ status: 'returned', errorRate: 0.1 });
    expect(await callCount(above)).toBe(18);
  });

  it('a returned job stores its mistakes with decision, changed fields and quote, and discards pending and sampled drafts but keeps published ones', async () => {
    const c = await setup();
    await addMany(c, 5, 0, 10); // 6 sampled, 9 unsampled
    await markSample(c.db, c.jobId);
    const [a, b, d, e, f, g] = await sampledIds(c);
    await reviewDraft(c.db, a, 'fix', { direction: 'bearish', source: { excerpt: 'Apple is a sell.' } }, 'Heard it wrong');
    await reviewDraft(c.db, b, 'reject', undefined, 'Not said by him');
    await decide(c, d, 'approve');
    await reviewDraft(c.db, e, 'fix', { source: { outlet: 'Example News Network' } }); // not a scored field: not a mistake
    await decide(c, f, 'approve');
    await decide(c, g, 'approve');
    // A judged draft that was left in status sampled is still unpublished.
    const [left] = await byStatus(c, 'pending');
    await c.db.update(draft).set({ status: 'sampled', sampled: true, wrong: false }).where(eq(draft.id, left.id));

    expect(await finalizeJob(c.db, c.jobId)).toBe('returned'); // 2 of 7
    const stored = await theJob(c);
    expect(stored.mistakes).toHaveLength(2);
    expect(stored.errorRate).toBeCloseTo(2 / 7, 10);
    const fixed = stored.mistakes!.find((m) => m.draftId === a)!;
    expect(fixed).toMatchObject({
      decision: 'fix',
      note: 'Heard it wrong',
      // The quote and fields as collected, not as the reviewer fixed them.
      quote: 'Apple is a buy.',
      changedFields: { direction: { from: 'bullish', to: 'bearish' }, 'source.excerpt': { from: 'Apple is a buy.', to: 'Apple is a sell.' } },
      collected: { direction: 'bullish', type: 'stance', confidence: 'low' },
    });
    expect(fixed.changedFields).not.toHaveProperty('note');
    expect(stored.mistakes!.find((m) => m.draftId === b)).toMatchObject({ decision: 'reject', note: 'Not said by him', changedFields: {}, quote: 'Apple is a buy.' });

    const [log] = await c.db.select().from(reviewLog).where(eq(reviewLog.draftId, a));
    expect(log.decision).toBe('fix'); // the log itself is untouched
    expect(await byStatus(c, 'published')).toHaveLength(5); // a, d, e, f and g stay published
    expect(await byStatus(c, 'rejected')).toHaveLength(1);
    expect(await byStatus(c, 'discarded')).toHaveLength(9); // every unsampled draft, including the one left in status sampled
    expect(await callCount(c)).toBe(5);
  });

  it('an unsampled draft that cannot be published goes to the manual queue with the reason; the rest publish; the error rate is unchanged', async () => {
    const c = await setup();
    await addMany(c, 1, 0, 9); // 2 sampled
    await markSample(c.db, c.jobId);
    await judgeSample(c, 0);
    const unsampled = (await drafts(c)).filter((d) => !d.sampled);
    expect(unsampled).toHaveLength(8);
    const [stuck, ...rest] = unsampled;
    await c.db.update(draft).set({ personId: c.stranger.id, agentNotes: 'Collector note.' }).where(eq(draft.id, stuck.id));

    expect(await finalizeJob(c.db, c.jobId, PEOPLE)).toBe('published');
    const rows = await drafts(c);
    const held = rows.find((d) => d.id === stuck.id)!;
    expect(held).toMatchObject({ sampled: true, status: 'sampled', wrong: null, callId: null });
    expect(held.agentNotes).toMatch(/^Collector note\.\nCould not be published automatically: .*Not On The List/);
    for (const r of rest) expect(rows.find((d) => d.id === r.id)).toMatchObject({ status: 'published', sampled: false });
    expect(await callCount(c)).toBe(2 + 7);
    expect(await theJob(c)).toMatchObject({ status: 'published', errorRate: 0 });
  });

  it('a database error during finalization rolls everything back', async () => {
    const c = await setup();
    await addMany(c, 1, 0, 9);
    await markSample(c.db, c.jobId);
    await judgeSample(c, 0);
    const callsBefore = await callCount(c);
    await c.db.execute(
      sql`create function fail_job_publish() returns trigger language plpgsql as $$ begin if new.status = 'published' then raise exception 'disk full'; end if; return new; end $$`,
    );
    await c.db.execute(sql`create trigger fail_job_publish before update on job for each row execute function fail_job_publish()`);

    const failure = await finalizeJob(c.db, c.jobId).then(
      () => null,
      (err: Error & { cause?: Error }) => err,
    );
    expect(failure).not.toBeNull();
    expect(failure?.cause?.message ?? failure?.message).toMatch(/disk full/);
    expect(await callCount(c)).toBe(callsBefore); // the publishes before the failing step are undone
    expect(await byStatus(c, 'pending')).toHaveLength(8);
    expect(await theJob(c)).toMatchObject({ status: 'awaiting_review', errorRate: null });
  });

  it('on a published or returned job returns its status and changes nothing; on a queued job it throws', async () => {
    const c = await setup();
    await addMany(c, 0, 0, 3);
    for (const status of ['published', 'returned'] as const) {
      await c.db.update(job).set({ status, errorRate: 0.5 }).where(eq(job.id, c.jobId));
      expect(await finalizeJob(c.db, c.jobId)).toBe(status);
      expect(await theJob(c)).toMatchObject({ status, errorRate: 0.5 });
      expect(await byStatus(c, 'pending')).toHaveLength(3);
      expect(await callCount(c)).toBe(0);
    }
    await c.db.update(job).set({ status: 'queued' }).where(eq(job.id, c.jobId));
    await expect(finalizeJob(c.db, c.jobId)).rejects.toThrow(/queued/);
    await expect(finalizeJob(c.db, 9999)).rejects.toThrow('Job 9999 not found');
    expect(await callCount(c)).toBe(0);
  });

  it('a job with an empty sample has a 0 error rate and publishes', async () => {
    const c = await setup();
    expect(await markSample(c.db, c.jobId)).toBe(0);
    expect(await finalizeJob(c.db, c.jobId)).toBe('published');
    expect(await theJob(c)).toMatchObject({ status: 'published', errorRate: 0 });
  });
});
