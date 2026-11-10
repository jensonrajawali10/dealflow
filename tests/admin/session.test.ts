import { describe, expect, it } from 'vitest';
import { adminConfig, checkPassword } from '../../src/admin/session';

const SECRET = 'unit-test-secret-that-is-at-least-32-chars-long';
const env = (over: Record<string, string | undefined> = {}) => ({ ADMIN_PASSWORD: 'open sesame', SESSION_SECRET: SECRET, ...over });

describe('admin access config', () => {
  it('is open to the right password only', () => {
    expect(checkPassword('open sesame', env())).toBe(true);
    expect(checkPassword('open sesame ', env())).toBe(false);
    expect(checkPassword('wrong', env())).toBe(false);
    expect(checkPassword('', env())).toBe(false);
  });

  it('is closed when the password or the secret is missing, so nothing can log in', () => {
    for (const closed of [
      env({ ADMIN_PASSWORD: undefined }),
      env({ ADMIN_PASSWORD: '' }),
      env({ SESSION_SECRET: undefined }),
      env({ SESSION_SECRET: '' }),
    ]) {
      expect(adminConfig(closed)).toBeNull();
      expect(checkPassword('open sesame', closed)).toBe(false);
      expect(checkPassword('', closed)).toBe(false);
      expect(checkPassword('undefined', closed)).toBe(false);
    }
  });

  it('is closed when the session secret is shorter than 32 characters', () => {
    const short = env({ SESSION_SECRET: 'x'.repeat(31) });
    expect(adminConfig(short)).toBeNull();
    expect(checkPassword('open sesame', short)).toBe(false);
    expect(adminConfig(env({ SESSION_SECRET: 'x'.repeat(32) }))).not.toBeNull();
  });
});
