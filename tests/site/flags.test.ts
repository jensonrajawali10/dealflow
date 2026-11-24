import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getFlagDetail, listOpenFlags } from '../../src/admin/queries';
import { insertCall, type NewCall } from '../../src/core/calls';
import { asset, flag, person } from '../../src/db/schema';
import { FLAG_LIMIT, getCallPage, submitFlag, type FlagResult } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars-long';
const REASON = 'The quote is from another show.';
const UNDER_REVIEW: FlagResult = { ok: true, message: 'This call is already under review. Thank you.' };
const TOMORROW = { ok: false, field: 'limit', error: 'You have sent several flags today. Please try again tomorrow.' };

// The flag form's server action runs with the request headers and the database mocked.
const held = vi.hoisted(() => ({ db: null as unknown, headers: new Headers() }));
vi.mock('next/headers', () => ({ headers: async () => held.headers }));
vi.mock('next/cache', () => ({ refresh: () => undefined }));
vi.mock('@/site/db', () => ({ siteDb: () => held.db }));
const { flagCall } = await import('../../src/app/calls/[id]/actions');

const T0 = new Date('2026-11-24T12:00:00Z');
const hours = (n: number) => new Date(T0.getTime() + n * 3_600_000);

beforeEach(() => {
  vi.stubEnv('SESSION_SECRET', SECRET);
  held.headers = new Headers();
});
afterEach(() => vi.unstubAllEnvs());

async function setup() {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' }).returning();
  const [aapl] = await db.insert(asset).values({ ticker: 'AAPL', name: 'Apple Inc.', type: 'stock' }).returning();
  const newCall = (day: string): NewCall => ({
    personId: p.id,
    assetId: aapl.id,
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date(`${day}T17:00:00Z`),
    source: {
      url: `https://example.com/${day}`,
      archivedUrl: `https://web.archive.org/web/${day}/https://example.com/${day}`,
      outlet: 'Example News',
      publishedAt: new Date(`${day}T17:00:00Z`),
      excerpt: 'Apple is a buy.',
    },
  });
  const a = await insertCall(db, newCall('2024-01-10'));
  const b = await insertCall(db, newCall('2024-01-11'));
  held.db = db;
  return { db, a, b };
}

type TestDb = Awaited<ReturnType<typeof setup>>['db'];
const send = (db: TestDb, callId: number, visitor: string | null, now = T0) =>
  submitFlag(db, { callId, email: 'reader@example.com', reason: REASON }, { visitor, now });

function formData() {
  const form = new FormData();
  form.set('email', 'reader@example.com');
  form.set('reason', REASON);
  return form;
}

it('keeps its numbers in one place', () => {
  expect(FLAG_LIMIT).toEqual({ perCall: 3, perVisitor: 5, windowHours: 24 });
});

it('the fourth open flag on a call stores nothing and says the call is already under review', async () => {
  const { db, a } = await setup();
  for (let i = 0; i < 3; i++) expect(await send(db, a, `v${i}`)).toEqual({ ok: true });
  expect(await send(db, a, 'v9')).toEqual(UNDER_REVIEW);
  expect(await db.select().from(flag)).toHaveLength(3);
});

it('a decided flag does not count toward the three: after one is dismissed a new flag is stored', async () => {
  const { db, a } = await setup();
  for (let i = 0; i < 3; i++) await send(db, a, `v${i}`);
  const [first] = await db.select().from(flag).orderBy(flag.id);
  await db.update(flag).set({ status: 'dismissed', decidedAt: T0 }).where(eq(flag.id, first.id));
  expect(await send(db, a, 'v9')).toEqual({ ok: true });
  expect(await db.select().from(flag)).toHaveLength(4);
  expect(await send(db, a, 'v8')).toEqual(UNDER_REVIEW);
});

it('the sixth flag from one visitor within 24 hours is refused with the try-again-tomorrow message; a different visitor is not', async () => {
  const { db, a, b } = await setup();
  for (const [call, n] of [[a, 3], [b, 2]] as const) {
    for (let i = 0; i < n; i++) expect(await send(db, call, 'me')).toEqual({ ok: true });
  }
  expect(await send(db, b, 'me')).toEqual(TOMORROW);
  expect(await db.select().from(flag)).toHaveLength(5);
  // Checked before the per-call cap: a capped call does not hide the visitor's limit.
  expect(await send(db, a, 'me')).toEqual(TOMORROW);
  expect(await send(db, b, 'someone else')).toEqual({ ok: true });
});

it('a flag older than 24 hours no longer counts for its visitor', async () => {
  const { db, a, b } = await setup();
  await send(db, a, 'me', T0);
  for (const [call, n] of [[a, 2], [b, 2]] as const) for (let i = 0; i < n; i++) await send(db, call, 'me', hours(1));
  expect(await send(db, b, 'me', hours(23))).toEqual(TOMORROW);
  const later = new Date(hours(24).getTime() + 60_000); // the first flag is now just over 24 hours old
  expect(await send(db, b, 'me', later)).toEqual({ ok: true });
  expect(await send(db, b, 'me', later)).toEqual(TOMORROW); // five in the window again
});

it('without SESSION_SECRET no visitor value is stored and only the per-call cap applies', async () => {
  vi.stubEnv('SESSION_SECRET', '');
  const { db, a, b } = await setup();
  held.headers = new Headers({ 'x-forwarded-for': '203.0.113.9' });
  for (let i = 0; i < 3; i++) expect(await flagCall(a, null, formData())).toEqual({ ok: true });
  expect(await flagCall(a, null, formData())).toEqual(UNDER_REVIEW);
  for (let i = 0; i < 3; i++) expect(await flagCall(b, null, formData())).toEqual({ ok: true });
  const rows = await db.select().from(flag);
  expect(rows).toHaveLength(6);
  expect(rows.every((r) => r.visitor === null)).toBe(true);
});

it('field errors still come first and store nothing', async () => {
  const { db, a, b } = await setup();
  for (const [call, n] of [[a, 3], [b, 2]] as const) for (let i = 0; i < n; i++) await send(db, call, 'me');
  const before = await db.select().from(flag);
  // The visitor is at the limit and call a is full, yet a bad field is what gets reported.
  const bad = (email: string, reason: string, callId = a) => submitFlag(db, { callId, email, reason }, { visitor: 'me', now: T0 });
  expect(await bad('nope', REASON)).toMatchObject({ ok: false, field: 'email', error: 'Enter a valid email address.' });
  expect(await bad('reader@example.com', 'short')).toMatchObject({ ok: false, field: 'reason' });
  expect(await bad('reader@example.com', REASON, 9999)).toMatchObject({ ok: false, field: 'call', error: 'This call does not exist.' });
  expect(await db.select().from(flag)).toEqual(before);
});

it('the stored visitor value is a 64-character hash that contains neither the address nor the secret', async () => {
  const { db, a } = await setup();
  held.headers = new Headers({ 'x-forwarded-for': '203.0.113.9, 10.0.0.1' });
  expect(await flagCall(a, null, formData())).toEqual({ ok: true });
  const [row] = await db.select().from(flag);
  expect(row.visitor).toMatch(/^[0-9a-f]{64}$/);
  expect(row.visitor).not.toContain('203.0.113.9');
  expect(row.visitor).not.toContain(SECRET);
  expect(row.createdAt).toBeInstanceOf(Date);
});

it('the typed values still go back with the try-again-tomorrow message', async () => {
  const { a, b } = await setup();
  held.headers = new Headers({ 'x-forwarded-for': '203.0.113.9' });
  for (const [call, n] of [[a, 3], [b, 2]] as const) for (let i = 0; i < n; i++) await flagCall(call, null, formData());
  expect(await flagCall(b, null, formData())).toEqual({ ...TOMORROW, values: { email: 'reader@example.com', reason: REASON } });
});

it('no page query returns the visitor value', async () => {
  const { db, a } = await setup();
  await send(db, a, 'the-secret-visitor-hash');
  const [row] = await db.select().from(flag);
  const seen = JSON.stringify([await listOpenFlags(db), await getFlagDetail(db, row.id), await getCallPage(db, a)]);
  expect(seen).not.toContain('the-secret-visitor-hash');
  expect(seen).not.toContain('visitor');
  expect(Object.keys((await getFlagDetail(db, row.id))!.flag)).not.toContain('visitor');
});
