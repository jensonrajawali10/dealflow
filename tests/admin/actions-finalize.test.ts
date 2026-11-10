import { eq } from 'drizzle-orm';
import { expect, it, vi } from 'vitest';
import { insertDraft } from '../../src/core/drafts';
import { draft, job, person, reviewLog } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

// A logged-in reviewer judging the last sampled draft of a job: the decision and the job's close-out are one step.
const held = vi.hoisted(() => ({ db: null as unknown, failClosing: false }));
vi.mock('@/admin/session', () => ({ requireAdmin: async () => undefined, logOut: async () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
}));
vi.mock('@/site/db', () => ({ siteDb: () => held.db }));
vi.mock('@/review/sampling', async (original) => {
  const real = await original<typeof import('../../src/review/sampling')>();
  return {
    ...real,
    finalizeJob: (...args: Parameters<typeof real.finalizeJob>) => {
      if (held.failClosing) throw new Error('closing the job failed');
      return real.finalizeJob(...args);
    },
  };
});

const { decideDraft } = await import('../../src/app/admin/review/actions');

async function lastSampledDraft() {
  const db = await createTestDb();
  held.db = db;
  const [p] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
  const [j] = await db.insert(job).values({ feed: 'tv', year: 2020, status: 'awaiting_review' }).returning();
  const id = await insertDraft(db, {
    feed: 'tv',
    kind: 'call',
    jobId: j.id,
    sourceUrl: 'https://example.com/a',
    confidence: 'low',
    personId: p.id,
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date('2025-01-10T16:00:00Z'),
    source: { archivedUrl: 'https://example.com/archive/a', outlet: 'Example', publishedAt: new Date('2025-01-10T16:00:00Z'), excerpt: 'Buy.' },
  });
  await db.update(draft).set({ sampled: true, status: 'sampled' }).where(eq(draft.id, id));
  return { db, id, jobId: j.id };
}

const reject = () => {
  const f = new FormData();
  f.set('decision', 'reject');
  return f;
};

it('a failure while closing the job undoes the decision, so the job is not left stuck', async () => {
  const { db, id, jobId } = await lastSampledDraft();
  held.failClosing = true;
  await expect(decideDraft(id, null, reject())).rejects.toThrow('closing the job failed');
  const [row] = await db.select().from(draft).where(eq(draft.id, id));
  expect(row).toMatchObject({ status: 'sampled', wrong: null });
  expect(await db.select().from(reviewLog)).toHaveLength(0);
  expect((await db.select().from(job).where(eq(job.id, jobId)))[0].status).toBe('awaiting_review');

  // The reviewer decides again and it goes through: the only sampled draft was wrong, so the job is sent back.
  held.failClosing = false;
  await expect(decideDraft(id, null, reject())).rejects.toThrow('REDIRECT /admin/review');
  expect((await db.select().from(draft).where(eq(draft.id, id)))[0]).toMatchObject({ status: 'rejected', wrong: true });
  expect((await db.select().from(job).where(eq(job.id, jobId)))[0]).toMatchObject({ status: 'returned', errorRate: 1 });
});
