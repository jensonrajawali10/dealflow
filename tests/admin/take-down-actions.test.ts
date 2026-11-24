import { eq } from 'drizzle-orm';
import { sealData } from 'iron-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseCallRef } from '../../src/admin/call-ref';
import { putBack, resolveClaim, takeDown, upholdFlag } from '../../src/admin/actions';
import { getAdminCall, listOpenClaims, listOpenFlags, listTakenDown } from '../../src/admin/queries';
import { insertCall } from '../../src/core/calls';
import { asset, call, changeLog, flag, person } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars-long';
const held = vi.hoisted(() => ({ db: null as unknown, jar: {} as Record<string, string> }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name in held.jar ? { name, value: held.jar[name] } : undefined),
    getAll: () => [],
    set: () => undefined,
  }),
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

const { findCallAction, putBackAction, takeDownAction } = await import('../../src/app/admin/calls/actions');

beforeEach(() => {
  held.jar = {};
  vi.stubEnv('ADMIN_PASSWORD', 'open sesame');
  vi.stubEnv('SESSION_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());

async function world() {
  const db = await createTestDb();
  held.db = db;
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample Pundit', group: 'tv' }).returning();
  const callId = await insertCall(db, {
    personId: p.id,
    type: 'claim',
    madeAt: new Date('2026-01-10T16:00:00Z'),
    claimText: 'Robotaxis will run in ten cities.',
    resolutionTest: 'Ten cities have a paid service.',
    deadline: '2026-06-30',
    claimTopic: 'robotaxis',
    source: { url: 'https://example.com/a', archivedUrl: 'https://web.archive.org/web/2026/https://example.com/a', outlet: 'Example', publishedAt: new Date('2026-01-10T16:00:00Z'), excerpt: 'Robotaxis.' },
  });
  return { db, callId };
}
const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe('the take-down actions check the session themselves', () => {
  it('without a session they redirect to the login and change nothing', async () => {
    const { db, callId } = await world();
    await expect(findCallAction(null, form({ call: String(callId) }))).rejects.toThrow('REDIRECT /admin/login');
    await expect(takeDownAction(callId, null, form({ reason: 'Misattributed.' }))).rejects.toThrow('REDIRECT /admin/login');
    await expect(putBackAction(callId, null, form({ reason: 'Back.' }))).rejects.toThrow('REDIRECT /admin/login');
    expect((await db.select().from(call))[0].takenDownAt).toBeNull();
    expect(await db.select().from(changeLog)).toHaveLength(0);
  });

  it('answer 404 while the admin area is closed', async () => {
    const { callId } = await world();
    vi.stubEnv('ADMIN_PASSWORD', '');
    await expect(takeDownAction(callId, null, form({ reason: 'Misattributed.' }))).rejects.toThrow('NOT_FOUND');
  });
});

describe('with an admin session', () => {
  beforeEach(async () => {
    held.jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
  });

  it('findCallAction goes to the call page, or sends back a message', async () => {
    const { callId } = await world();
    await expect(findCallAction(null, form({ call: `https://receipts.example/calls/${callId}` }))).rejects.toThrow(`REDIRECT /admin/calls/${callId}`);
    expect(await findCallAction(null, form({ call: 'the one about cars' }))).toMatchObject({ error: expect.stringContaining('call number') });
    expect(await findCallAction(null, form({ call: '999999' }))).toMatchObject({ error: 'There is no call 999999.', value: '999999' });
  });

  it('takeDownAction needs a reason, takes the call down and stays on its page; putBackAction undoes it', async () => {
    const { db, callId } = await world();
    expect(await takeDownAction(callId, null, form({ reason: ' ' }))).toMatchObject({ error: expect.stringContaining('reason'), value: ' ' });
    expect((await db.select().from(call))[0].takenDownAt).toBeNull();

    await expect(takeDownAction(callId, null, form({ reason: 'Misattributed.' }))).rejects.toThrow(`REDIRECT /admin/calls/${callId}?result=down`);
    expect((await db.select().from(call))[0]).toMatchObject({ takenDownReason: 'Misattributed.' });
    expect(await takeDownAction(callId, null, form({ reason: 'Again.' }))).toMatchObject({ error: expect.stringContaining('already') });
    expect((await getAdminCall(db, callId))?.call.takenDownAt).not.toBeNull();
    expect(await listTakenDown(db)).toMatchObject([{ callId, reason: 'Misattributed.', personName: 'Sample Pundit' }]);

    expect(await putBackAction(callId, null, form({ reason: '' }))).toMatchObject({ error: expect.stringContaining('reason') });
    await expect(putBackAction(callId, null, form({ reason: 'It was right.' }))).rejects.toThrow(`REDIRECT /admin/calls/${callId}?result=up`);
    expect((await db.select().from(call).where(eq(call.id, callId)))[0].takenDownAt).toBeNull();
    expect(await putBackAction(callId, null, form({ reason: 'Again.' }))).toMatchObject({ error: expect.stringContaining('not taken down') });
    expect(await listTakenDown(db)).toEqual([]);
  });
});

describe('parseCallRef', () => {
  it.each([
    ['123', 123],
    [' 123 ', 123],
    ['/calls/123', 123],
    ['calls/123', 123],
    ['https://receipts.example.com/calls/123', 123],
    ['https://receipts.example.com/calls/123/', 123],
    ['https://receipts.example.com/calls/123?utm=x#top', 123],
    ['0', null],
    ['-5', null],
    ['1.5', null],
    ['99999999999', null],
    ['/calls/abc', null],
    ['/people/123', null],
    ['https://example.com/mycalls/123', null],
    ['', null],
  ])('%s is call %s', (text, id) => {
    expect(parseCallRef(text)).toBe(id);
  });
});

describe('a taken-down call in the admin queues', () => {
  it('resolveClaim refuses it and the claims list leaves it out', async () => {
    const { db, callId } = await world();
    expect((await listOpenClaims(db, '2026-12-01')).map((c) => c.callId)).toEqual([callId]);
    await takeDown(db, callId, 'Misattributed.');
    expect(await listOpenClaims(db, '2026-12-01')).toEqual([]);
    await expect(resolveClaim(db, callId, 'true', 'Kept.', '2026-12-01')).rejects.toThrow('taken down');
    expect((await db.select().from(call))[0].resolution).toBeNull();
    await putBack(db, callId, 'Back.');
    expect((await listOpenClaims(db, '2026-12-01')).map((c) => c.callId)).toEqual([callId]);
  });

  it('the open-flags list leaves out a flag on a taken-down call, and upholding it is refused', async () => {
    const { db, callId } = await world();
    await takeDown(db, callId, 'Misattributed.');
    // A flag that slipped in just after the take-down committed.
    const [late] = await db.insert(flag).values({ callId, email: 'late@example.com', reason: 'Arrived late.' }).returning();
    expect(await listOpenFlags(db)).toEqual([]);
    await expect(upholdFlag(db, late.id, { deadline: '2026-07-31' }, 'Fix.')).rejects.toThrow('taken down');
    expect((await db.select().from(flag))[0].status).toBe('open');
    expect((await db.select().from(call))[0].deadline).toBe('2026-06-30');
    await putBack(db, callId, 'Back.');
    expect((await listOpenFlags(db)).map((f) => f.flagId)).toEqual([late.id]);
  });
});

describe('approving a draft that matches a taken-down call', () => {
  it('says nothing was published instead of succeeding, and changes nothing on the call', async () => {
    const { db } = await world();
    held.jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
    const { decideDraft } = await import('../../src/app/admin/review/actions');
    const { insertDraft } = await import('../../src/core/drafts');
    const [member] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
    const [stock] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
    const when = new Date('2025-01-10T17:00:00Z');
    const src = { url: 'https://example.com/a', archivedUrl: 'https://web.archive.org/web/2025/https://example.com/a', outlet: 'Example', publishedAt: when, excerpt: 'Buy.' };
    const callId = await insertCall(db, { personId: member.id, assetId: stock.id, type: 'stance', direction: 'bullish', madeAt: when, source: src });
    await takeDown(db, callId, 'Misattributed.');
    const before = await db.select().from(call).where(eq(call.id, callId));
    const draftId = await insertDraft(db, {
      feed: 'congress', kind: 'call', confidence: 'low', sourceUrl: src.url, personId: member.id, assetId: stock.id,
      type: 'stance', direction: 'bullish', madeAt: when, source: { archivedUrl: src.archivedUrl, outlet: 'Example', publishedAt: when, excerpt: 'Buy.' },
    });
    expect(await decideDraft(draftId, null, form({ decision: 'approve' }))).toMatchObject({ error: expect.stringContaining('Nothing was published') });
    expect(await db.select().from(call).where(eq(call.id, callId))).toEqual(before);
    expect(await db.select().from(call)).toHaveLength(2); // the world's claim and the taken-down one: nothing new
  });
});
