import { sealData } from 'iron-session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars-long';
let jar: Record<string, string> = {};

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar ? { name, value: jar[name] } : undefined),
    getAll: () => Object.entries(jar).map(([name, value]) => ({ name, value })),
    set: (name: string, value: string) => void (jar[name] = value),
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

const { requireAdmin, logIn, logOut } = await import('../../src/admin/session');

beforeEach(() => {
  jar = {};
  vi.stubEnv('ADMIN_PASSWORD', 'open sesame');
  vi.stubEnv('SESSION_SECRET', SECRET);
});
afterEach(() => vi.unstubAllEnvs());

describe('requireAdmin (the check every admin page and server action makes itself)', () => {
  it('sends a visitor without a session to the login', async () => {
    await expect(requireAdmin()).rejects.toThrow('REDIRECT /admin/login');
  });

  it('rejects a cookie that was not sealed with the secret, and one that holds no admin flag', async () => {
    jar.receipts_admin = 'not-a-seal';
    await expect(requireAdmin()).rejects.toThrow('REDIRECT /admin/login');
    jar.receipts_admin = await sealData({ admin: false }, { password: SECRET, ttl: 3600 });
    await expect(requireAdmin()).rejects.toThrow('REDIRECT /admin/login');
    jar.receipts_admin = await sealData({ admin: true }, { password: 'another-secret-that-is-at-least-32-chars!', ttl: 3600 });
    await expect(requireAdmin()).rejects.toThrow('REDIRECT /admin/login');
  });

  it('lets in a valid admin cookie, and a login and logout round trip works', async () => {
    jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
    await expect(requireAdmin()).resolves.toBeUndefined();

    jar = {};
    expect(await logIn('wrong')).toBe(false);
    expect(jar).toEqual({});
    expect(await logIn('open sesame')).toBe(true);
    await expect(requireAdmin()).resolves.toBeUndefined();
    await logOut();
    await expect(requireAdmin()).rejects.toThrow('REDIRECT /admin/login');
  });

  it('answers 404 while the area is closed, even with a cookie that was valid', async () => {
    jar.receipts_admin = await sealData({ admin: true }, { password: SECRET, ttl: 3600 });
    vi.stubEnv('ADMIN_PASSWORD', '');
    await expect(requireAdmin()).rejects.toThrow('NOT_FOUND');
    vi.stubEnv('ADMIN_PASSWORD', 'open sesame');
    vi.stubEnv('SESSION_SECRET', 'short');
    await expect(requireAdmin()).rejects.toThrow('NOT_FOUND');
    expect(await logIn('open sesame')).toBe(false);
  });
});
