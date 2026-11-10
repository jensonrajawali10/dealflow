import { createHash, timingSafeEqual } from 'node:crypto';
import { getIronSession, type SessionOptions } from 'iron-session';
import { cookies } from 'next/headers';
import { notFound, redirect } from 'next/navigation';

/** What the admin cookie holds. Nothing else is ever put in it. */
export type AdminSession = { admin?: true };

export const LOGIN_PATH = '/admin/login';
const SESSION_HOURS = 12;
const MIN_SECRET_LENGTH = 32;

type Env = Record<string, string | undefined>;

/**
 * The admin settings, or null when the admin area is closed: ADMIN_PASSWORD and SESSION_SECRET (at least 32
 * characters) must both be set. A closed area answers 404 everywhere and no login can succeed.
 */
export function adminConfig(env: Env = process.env): { password: string; secret: string } | null {
  const password = env.ADMIN_PASSWORD;
  const secret = env.SESSION_SECRET;
  if (!password || !secret || secret.length < MIN_SECRET_LENGTH) return null;
  return { password, secret };
}

const digest = (text: string) => createHash('sha256').update(text).digest();

/** Whether `candidate` is the admin password: compares SHA-256 digests in constant time. False when the area is closed. */
export function checkPassword(candidate: string, env: Env = process.env): boolean {
  const config = adminConfig(env);
  if (!config) return false;
  return timingSafeEqual(digest(candidate), digest(config.password));
}

/** The cookie: httpOnly, same-site lax, secure in production, sealed with SESSION_SECRET, valid for 12 hours. */
export function sessionOptions(secret: string): SessionOptions {
  return {
    cookieName: 'receipts_admin',
    password: secret,
    ttl: SESSION_HOURS * 3600,
    cookieOptions: { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' },
  };
}

/** Whether the request carries a valid admin cookie; used by the request-level gate (proxy.ts). */
export async function requestIsAdmin(request: Request, response: Response): Promise<boolean> {
  const config = adminConfig();
  if (!config) return false;
  const session = await getIronSession<AdminSession>(request, response, sessionOptions(config.secret));
  return session.admin === true;
}

/**
 * The check every admin page and server action makes itself, whatever the gate did (a server action can be called
 * directly): 404 when the area is closed, a redirect to the login without a session.
 */
export async function requireAdmin(): Promise<void> {
  const config = adminConfig();
  if (!config) notFound();
  const session = await getIronSession<AdminSession>(await cookies(), sessionOptions(config.secret));
  if (session.admin !== true) redirect(LOGIN_PATH);
}

/** Starts an admin session if the password is right; returns whether it did. Server actions only (it sets a cookie). */
export async function logIn(password: string): Promise<boolean> {
  const config = adminConfig();
  if (!config || !checkPassword(password)) return false;
  const session = await getIronSession<AdminSession>(await cookies(), sessionOptions(config.secret));
  session.admin = true;
  await session.save();
  return true;
}

/** Ends the admin session. Server actions only. */
export async function logOut(): Promise<void> {
  const config = adminConfig();
  if (!config) return;
  const session = await getIronSession<AdminSession>(await cookies(), sessionOptions(config.secret));
  session.destroy();
}
