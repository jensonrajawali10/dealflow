import { createHash } from 'node:crypto';
import { and, count, eq, gt, lt, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { loginAttempt } from '../db/schema';

/**
 * The admin sign-in limit. Failed sign-ins are kept in the database (the site runs serverless, so memory would
 * not last between requests). All the numbers are here and nowhere else.
 */
export const LOGIN_LIMIT = {
  /** Failures in the window after which one visitor is blocked. */
  perVisitor: 5,
  /** Failures in the window, all visitors together, after which everyone is blocked. */
  overall: 30,
  windowMinutes: 15,
  /** Failures older than this are deleted on the next attempt. */
  keepHours: 24,
} as const;

export const BLOCKED_MESSAGE = `Too many attempts. Try again in ${LOGIN_LIMIT.windowMinutes} minutes.`;

/** Any fixed number: one transaction at a time takes this lock, so two guesses cannot both slip under the limit. */
const LOCK_KEY = 7_203_001;

export type LoginOutcome = 'blocked' | 'wrong' | 'ok';

/**
 * Who is signing in: the first address of x-forwarded-for, else x-real-ip, else "unknown", stored only as
 * sha256(secret:address) in hex. The address itself is never kept.
 */
export function visitorOf(headers: { get(name: string): string | null }, secret: string): string {
  const address = headers.get('x-forwarded-for')?.split(',')[0]?.trim() || headers.get('x-real-ip')?.trim() || 'unknown';
  return createHash('sha256').update(`${secret}:${address}`).digest('hex');
}

/**
 * One sign-in attempt, in one transaction. Blocked (5 failures by this visitor or 30 by everyone in the last
 * 15 minutes): `checkPassword` is not called and nothing is recorded. Otherwise `checkPassword` decides: a wrong
 * one records a failure, a right one deletes this visitor's failures. Failures older than 24 hours go every time.
 */
export async function attemptLogin(db: Db, visitor: string, checkPassword: () => Promise<boolean>, now: Date = new Date()): Promise<LoginOutcome> {
  const since = new Date(now.getTime() - LOGIN_LIMIT.windowMinutes * 60_000);
  const expired = new Date(now.getTime() - LOGIN_LIMIT.keepHours * 3_600_000);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${LOCK_KEY})`);
    await tx.delete(loginAttempt).where(lt(loginAttempt.at, expired));
    const [mine] = await tx.select({ n: count() }).from(loginAttempt).where(and(eq(loginAttempt.visitor, visitor), gt(loginAttempt.at, since)));
    const [all] = await tx.select({ n: count() }).from(loginAttempt).where(gt(loginAttempt.at, since));
    if (mine.n >= LOGIN_LIMIT.perVisitor || all.n >= LOGIN_LIMIT.overall) return 'blocked';
    if (!(await checkPassword())) {
      await tx.insert(loginAttempt).values({ visitor, at: now });
      return 'wrong';
    }
    await tx.delete(loginAttempt).where(eq(loginAttempt.visitor, visitor));
    return 'ok';
  });
}
