import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loginAttempt } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars-long';
const PASSWORD = 'open sesame open sesame';
const GENERIC = { error: 'That did not work. Check the password and try again.' };

// The action runs with next/headers mocked; `held.headers` is what the visitor "sent".
const held = vi.hoisted(() => ({ db: null as unknown, headers: null as unknown as Headers }));
vi.mock('next/headers', () => ({
  headers: async () => held.headers,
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

const { visitorOf } = await import('../../src/core/visitor');
const { attemptLogin, LOGIN_LIMIT, BLOCKED_MESSAGE } = await import('../../src/admin/login-limit');
const { login } = await import('../../src/app/admin/login/actions');

const T0 = new Date('2026-11-24T12:00:00Z');
const minutes = (n: number) => new Date(T0.getTime() + n * 60_000);
const wrong = async () => false;
const right = async () => true;
const never = async (): Promise<boolean> => {
  throw new Error('the password must not be checked while blocked');
};

beforeEach(() => {
  vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
  vi.stubEnv('SESSION_SECRET', SECRET);
  held.headers = new Headers();
});
afterEach(() => vi.unstubAllEnvs());

const rows = async (db: Awaited<ReturnType<typeof createTestDb>>) => db.select().from(loginAttempt);

describe('the admin sign-in limit', () => {
  it('five wrong passwords from one visitor block the sixth attempt, even with the right password, and record nothing more', async () => {
    const db = await createTestDb();
    for (let i = 0; i < 5; i++) expect(await attemptLogin(db, 'a', wrong, minutes(i))).toBe('wrong');
    expect(await attemptLogin(db, 'a', never, minutes(6))).toBe('blocked');
    expect(await rows(db)).toHaveLength(5);
  });

  it('the block lifts 15 minutes after the oldest of the five failures leaves the window', async () => {
    const db = await createTestDb();
    for (let i = 0; i < 5; i++) await attemptLogin(db, 'a', wrong, minutes(i));
    expect(await attemptLogin(db, 'a', never, minutes(14.9))).toBe('blocked');
    expect(await attemptLogin(db, 'a', right, minutes(15))).toBe('ok');
  });

  it("a right password clears that visitor's failures and leaves other visitors' alone", async () => {
    const db = await createTestDb();
    for (let i = 0; i < 3; i++) await attemptLogin(db, 'a', wrong, minutes(i));
    await attemptLogin(db, 'b', wrong, minutes(3));
    expect(await attemptLogin(db, 'a', right, minutes(4))).toBe('ok');
    expect((await rows(db)).map((r) => r.visitor)).toEqual(['b']);
  });

  it('thirty failures across visitors block a visitor who has none', async () => {
    const db = await createTestDb();
    // Ten visitors with three failures each: nobody reaches five, together they are thirty.
    for (let i = 0; i < 30; i++) expect(await attemptLogin(db, `v${i % 10}`, wrong, minutes(i / 10))).toBe('wrong');
    expect(await attemptLogin(db, 'fresh', never, minutes(4))).toBe('blocked');
    expect(await rows(db)).toHaveLength(30);
    expect(await attemptLogin(db, 'fresh', right, minutes(15.5))).toBe('ok');
  });

  it('rows older than 24 hours are removed on the next attempt', async () => {
    const db = await createTestDb();
    await db.insert(loginAttempt).values([
      { visitor: 'old', at: new Date(T0.getTime() - 25 * 3_600_000) },
      { visitor: 'recent', at: new Date(T0.getTime() - 23 * 3_600_000) },
    ]);
    await attemptLogin(db, 'a', right, T0);
    expect((await rows(db)).map((r) => r.visitor)).toEqual(['recent']);
  });

  it('keeps its numbers in one place', () => {
    expect(LOGIN_LIMIT).toMatchObject({ perVisitor: 5, overall: 30, windowMinutes: 15, keepHours: 24 });
    expect(BLOCKED_MESSAGE).toBe('Too many attempts. Try again in 15 minutes.');
  });
});

describe('who a visitor is', () => {
  const hash = (h: Record<string, string>) => visitorOf(new Headers(h), SECRET);

  it('x-forwarded-for with several addresses uses the first; no header falls back to x-real-ip, then to "unknown"', () => {
    expect(hash({ 'x-forwarded-for': ' 203.0.113.9 , 10.0.0.1', 'x-real-ip': '198.51.100.1' })).toBe(hash({ 'x-forwarded-for': '203.0.113.9' }));
    expect(hash({ 'x-forwarded-for': '203.0.113.9' })).not.toBe(hash({ 'x-forwarded-for': '10.0.0.1' }));
    expect(hash({ 'x-real-ip': '198.51.100.1' })).toBe(hash({ 'x-forwarded-for': '198.51.100.1' }));
    expect(hash({})).toBe(hash({ 'x-forwarded-for': 'unknown' }));
    expect(hash({})).not.toBe(hash({ 'x-real-ip': '198.51.100.1' }));
  });

  it('the stored visitor value is a 64-character hash that contains neither the address nor the secret', async () => {
    const db = await createTestDb();
    held.db = db;
    held.headers = new Headers({ 'x-forwarded-for': '203.0.113.9' });
    const form = new FormData();
    form.set('password', 'wrong guess');
    await login(null, form);
    const [row] = await rows(db);
    expect(row.visitor).toMatch(/^[0-9a-f]{64}$/);
    expect(row.visitor).toBe(hash({ 'x-forwarded-for': '203.0.113.9' }));
    expect(JSON.stringify(row)).not.toContain('203.0.113.9');
    expect(JSON.stringify(row)).not.toContain(SECRET);
  });
});

describe('the login action', () => {
  const form = (password: string) => {
    const f = new FormData();
    f.set('password', password);
    return f;
  };

  it('answers the generic message for a wrong password and the limit message once blocked', async () => {
    const db = await createTestDb();
    held.db = db;
    for (let i = 0; i < 5; i++) expect(await login(null, form('nope'))).toEqual(GENERIC);
    expect(await login(null, form('nope'))).toEqual({ error: BLOCKED_MESSAGE });
    expect(await login(null, form(PASSWORD))).toEqual({ error: BLOCKED_MESSAGE });
    expect(await rows(db)).toHaveLength(5);
  });

  it('while the admin area is closed nothing is recorded', async () => {
    const db = await createTestDb();
    held.db = db;
    vi.stubEnv('ADMIN_PASSWORD', '');
    expect(await login(null, form('anything'))).toEqual(GENERIC);
    vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
    vi.stubEnv('SESSION_SECRET', 'short');
    expect(await login(null, form(PASSWORD))).toEqual(GENERIC);
    expect(await rows(db)).toHaveLength(0);
  });
});
