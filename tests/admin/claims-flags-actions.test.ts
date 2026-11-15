import { eq } from 'drizzle-orm';
import { sealData } from 'iron-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CALL_FIELDS, valuesOf } from '../../src/admin/review-form';
import { insertCall, updateCall } from '../../src/core/calls';
import { call, changeLog, flag, person } from '../../src/db/schema';
import { submitFlag } from '../../src/site/queries';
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

const { resolveClaimAction } = await import('../../src/app/admin/claims/actions');
const { dismissFlagAction, upholdFlagAction } = await import('../../src/app/admin/flags/actions');

beforeEach(() => {
  held.jar = {};
  vi.stubEnv('ADMIN_PASSWORD', 'open sesame');
  vi.stubEnv('SESSION_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());

async function world() {
  const db = await createTestDb();
  held.db = db;
  const [p] = await db.insert(person).values({ slug: 'sam-ceo', name: 'Sam CEO', group: 'ceo' }).returning();
  const claimId = await insertCall(db, {
    personId: p.id,
    madeAt: new Date('2026-01-10T16:00:00Z'),
    type: 'claim',
    claimText: 'Robotaxis will run in ten cities.',
    resolutionTest: 'Ten cities have a paid service.',
    deadline: '2026-06-30',
    claimTopic: 'robotaxis',
    source: { url: 'https://example.com/a', archivedUrl: 'https://web.archive.org/web/2026/https://example.com/a', outlet: 'Example', publishedAt: new Date('2026-01-10T16:00:00Z'), excerpt: 'Robotaxis.' },
  });
  await submitFlag(db, { callId: claimId, email: 'reader@example.com', reason: 'The deadline is wrong.' });
  const [f] = await db.select().from(flag);
  return { db, claimId, flagId: f.id };
}

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe('the claim and flag actions check the session themselves', () => {
  it('without a session they redirect to the login and change nothing', async () => {
    const { db, claimId, flagId } = await world();
    await expect(resolveClaimAction(claimId, null, form({ resolution: 'true', note: 'Done.' }))).rejects.toThrow('REDIRECT /admin/login');
    await expect(dismissFlagAction(flagId, null, form({ reason: 'No.' }))).rejects.toThrow('REDIRECT /admin/login');
    await expect(upholdFlagAction(flagId, null, form({ reason: 'Yes.', deadline: '2026-07-31' }))).rejects.toThrow('REDIRECT /admin/login');
    expect((await db.select().from(call).where(eq(call.id, claimId)))[0]).toMatchObject({ resolution: null, deadline: '2026-06-30' });
    expect((await db.select().from(flag))[0].status).toBe('open');
  });

  it('answer 404 while the admin area is closed', async () => {
    const { claimId } = await world();
    vi.stubEnv('ADMIN_PASSWORD', '');
    await expect(resolveClaimAction(claimId, null, form({ resolution: 'true', note: 'Done.' }))).rejects.toThrow('NOT_FOUND');
  });
});

describe('with an admin session', () => {
  beforeEach(async () => {
    held.jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
  });

  it('resolveClaimAction sends back a message for a refused resolution and goes back to the list after a made one', async () => {
    const { db, claimId } = await world();
    expect(await resolveClaimAction(claimId, null, form({ resolution: 'true', note: ' ' }))).toMatchObject({ error: expect.stringContaining('note') });
    expect(await resolveClaimAction(claimId, null, form({ note: 'No button pressed.' }))).toMatchObject({ error: expect.stringContaining('True or False') });
    await expect(resolveClaimAction(claimId, null, form({ resolution: 'false', note: 'It did not happen.' }))).rejects.toThrow('REDIRECT /admin/claims');
    expect((await db.select().from(call).where(eq(call.id, claimId)))[0].resolution).toBe(false);
  });

  it('upholdFlagAction reads the correction fields, and sends back a message for a field it can not read or a patch that changes nothing', async () => {
    const { db, claimId, flagId } = await world();
    const unchanged = { reason: 'Looked at it.', deadline: '2026-06-30', claimText: 'Robotaxis will run in ten cities.', resolutionTest: 'Ten cities have a paid service.', claimTopic: 'robotaxis' };
    expect(await upholdFlagAction(flagId, null, form(unchanged))).toMatchObject({ error: expect.stringContaining('correct') });
    expect(await upholdFlagAction(flagId, null, form({ ...unchanged, deadline: 'next June' }))).toMatchObject({ error: expect.stringContaining('Deadline') });
    expect((await db.select().from(flag))[0].status).toBe('open');

    await expect(upholdFlagAction(flagId, null, form({ ...unchanged, deadline: '2026-07-31' }))).rejects.toThrow('REDIRECT /admin/flags');
    expect((await db.select().from(call).where(eq(call.id, claimId)))[0].deadline).toBe('2026-07-31');
    expect((await db.select().from(flag))[0]).toMatchObject({ status: 'upheld', decisionNote: 'Looked at it.' });
  });

  it('dismissFlagAction closes the flag and goes back to the list', async () => {
    const { db, flagId } = await world();
    expect(await dismissFlagAction(flagId, null, form({ reason: '' }))).toMatchObject({ error: expect.stringContaining('reason') });
    await expect(dismissFlagAction(flagId, null, form({ reason: 'The call is right.' }))).rejects.toThrow('REDIRECT /admin/flags');
    expect((await db.select().from(flag))[0].status).toBe('dismissed');
  });
});

describe('the uphold form as the browser sends it: every pre-filled field', () => {
  beforeEach(async () => {
    held.jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
  });

  /** The form built from the call's stored values, with textarea line breaks as CRLF. */
  async function fullForm(over: Record<string, string> = {}) {
    const w = await world();
    await updateCall(w.db, w.claimId, { claimText: 'Line one.\nLine two.' }, 'Two lines.');
    const [row] = await w.db.select().from(call).where(eq(call.id, w.claimId));
    const values = valuesOf(row, null);
    const fields = Object.fromEntries(CALL_FIELDS.map((k) => [k, values[k].replaceAll('\n', '\r\n')]));
    const logged = async () => (await w.db.select().from(changeLog).where(eq(changeLog.callId, w.claimId))).length;
    return { ...w, form: form({ ...fields, reason: 'Checked it.', ...over }), logged, before: await logged() };
  }

  it('untouched is refused as changing nothing (the CRLF breaks are not an edit)', async () => {
    const { flagId, form: f, logged, before } = await fullForm();
    expect(await upholdFlagAction(flagId, null, f)).toMatchObject({ error: expect.stringContaining('changes nothing') });
    expect(await logged()).toBe(before);
  });

  it('one field edited writes exactly one change-log row', async () => {
    const { db, flagId, form: f, logged, before } = await fullForm({ deadline: '2026-07-31' });
    await expect(upholdFlagAction(flagId, null, f)).rejects.toThrow('REDIRECT /admin/flags');
    expect(await logged()).toBe(before + 1);
    expect((await db.select().from(flag))[0].status).toBe('upheld');
  });

  it('a blanked type is refused with a message and nothing is stored', async () => {
    const { db, claimId, flagId, form: f, logged, before } = await fullForm({ type: '' });
    expect(await upholdFlagAction(flagId, null, f)).toMatchObject({ error: expect.stringContaining('type') });
    expect(await logged()).toBe(before);
    expect((await db.select().from(call).where(eq(call.id, claimId)))[0].type).toBe('claim');
    expect((await db.select().from(flag))[0].status).toBe('open');
  });
});
