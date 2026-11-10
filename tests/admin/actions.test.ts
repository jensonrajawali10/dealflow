import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertDraft } from '../../src/core/drafts';
import { draft, person, reviewLog } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

// The actions' own session check, with the proxy out of the picture: no cookie at all, as when the gate is bypassed.
const held = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, getAll: () => [], set: () => undefined }),
}));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`REDIRECT ${to}`);
  },
  notFound: () => {
    throw new Error('NOT_FOUND');
  },
}));
vi.mock('@/site/db', () => ({ siteDb: () => held.db }));

const { decideDraft, logout } = await import('../../src/app/admin/review/actions');

beforeEach(() => {
  vi.stubEnv('ADMIN_PASSWORD', 'open sesame');
  vi.stubEnv('SESSION_SECRET', 'unit-test-secret-that-is-at-least-32-chars-long');
});
afterEach(() => vi.unstubAllEnvs());

async function waitingDraft() {
  const db = await createTestDb();
  held.db = db;
  const [p] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
  const id = await insertDraft(db, {
    feed: 'congress',
    kind: 'call',
    sourceUrl: 'https://example.com/a',
    confidence: 'low',
    personId: p.id,
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date('2025-01-10T16:00:00Z'),
    source: { archivedUrl: 'https://example.com/archive/a', outlet: 'Example', publishedAt: new Date('2025-01-10T16:00:00Z'), excerpt: 'Buy.' },
  });
  return { db, id };
}

const form = (decision: string) => {
  const f = new FormData();
  f.set('decision', decision);
  return f;
};

describe('the server actions check the session themselves', () => {
  it.each(['approve', 'reject', 'fix'])('decideDraft (%s) without a session redirects to the login and changes nothing', async (decision) => {
    const { db, id } = await waitingDraft();
    await expect(decideDraft(id, null, form(decision))).rejects.toThrow('REDIRECT /admin/login');
    const [row] = await db.select().from(draft).where(eq(draft.id, id));
    expect(row).toMatchObject({ status: 'pending', wrong: null, callId: null });
    expect(await db.select().from(reviewLog)).toHaveLength(0);
  });

  it('decideDraft answers 404 while the admin area is closed', async () => {
    const { id } = await waitingDraft();
    vi.stubEnv('ADMIN_PASSWORD', '');
    await expect(decideDraft(id, null, form('reject'))).rejects.toThrow('NOT_FOUND');
  });

  it('logout without a session redirects to the login', async () => {
    await expect(logout()).rejects.toThrow('REDIRECT /admin/login');
  });
});
