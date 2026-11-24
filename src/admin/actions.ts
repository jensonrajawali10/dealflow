// The reviewer's decisions on claims and flags, as plain functions of the database. The server actions next to the
// pages (src/app/admin/claims, src/app/admin/flags) check the admin session and call these. Every change to a call goes
// through updateCall, so the public change log gets its row and its reason.
import { and, eq, sql } from 'drizzle-orm';
import { CallValidationError, restoreCall, takeDownCall, TakeDownError, updateCall, type CallPatch, type Conn } from '../core/calls';
import type { Db } from '../db/client';
import { call, flag } from '../db/schema';
import { nyDate } from '../prices/calendar';

/** A decision that was refused; the message says why, in words a reviewer can act on. */
export class AdminActionError extends Error {}

const NOTE_MAX = 2000;

/** The trimmed note, or a refusal when it is empty or longer than 2,000 characters. `what` names it in the message. */
function required(text: string, what: string): string {
  const t = text.trim();
  if (t === '') throw new AdminActionError(`Write a ${what}.`);
  if (t.length > NOTE_MAX) throw new AdminActionError(`Keep the ${what} to ${NOTE_MAX.toLocaleString('en-US')} characters.`);
  return t;
}

/** updateCall, with its refusals (a field it can't accept) as a message. */
async function correct(conn: Conn, callId: number, patch: CallPatch, reason: string): Promise<number> {
  try {
    return await updateCall(conn, callId, patch, reason);
  } catch (err) {
    if (err instanceof CallValidationError) throw new AdminActionError(err.message);
    throw err;
  }
}

/**
 * Resolves a claim: `'true'` when the promise was kept, `'false'` when it was not. The call must be a scorable claim
 * nobody has resolved. The note is the public reason in the change log (1 to 2,000 characters). A claim can be marked
 * kept at any time, but not missed before its deadline has passed (`today` is a New York day, now by default).
 */
export async function resolveClaim(db: Db, callId: number, resolution: 'true' | 'false', note: string, today: string = nyDate(new Date())): Promise<void> {
  const reason = required(note, 'note');
  const [row] = await db.select().from(call).where(eq(call.id, callId));
  if (!row) throw new AdminActionError(`Call ${callId} was not found.`);
  if (row.takenDownAt !== null) throw new AdminActionError(`Call ${callId} is taken down. Put it back before resolving it.`);
  if (row.type !== 'claim') throw new AdminActionError(`Call ${callId} is not a claim.`);
  if (row.notScorableReason !== null) throw new AdminActionError(`Call ${callId} is not scorable, so it has nothing to resolve.`);
  if (row.resolution !== null) throw new AdminActionError(`Call ${callId} is already resolved as ${row.resolution}.`);
  if (resolution === 'false' && !(row.deadline !== null && row.deadline < today)) {
    throw new AdminActionError(`Its deadline (${row.deadline ?? 'none'}) has not passed, so it can not be marked as missed yet.`);
  }
  await correct(db, callId, { resolution: resolution === 'true' }, reason);
}

/** The flag's state as a decision needs it: the flag exists and is still open. */
async function openFlag(conn: Conn, flagId: number): Promise<typeof flag.$inferSelect> {
  const [row] = await conn.select().from(flag).where(eq(flag.id, flagId));
  if (!row) throw new AdminActionError(`Flag ${flagId} was not found.`);
  if (row.status !== 'open') throw new AdminActionError(`Flag ${flagId} is already ${row.status}.`);
  return row;
}

/** Closes the flag as `status` with the reason; refused when someone decided it meanwhile. */
async function closeFlag(conn: Conn, flagId: number, status: 'upheld' | 'dismissed', reason: string): Promise<void> {
  const closed = await conn
    .update(flag)
    .set({ status, decidedAt: sql`now()`, decisionNote: reason })
    .where(and(eq(flag.id, flagId), eq(flag.status, 'open')))
    .returning({ id: flag.id });
  if (closed.length === 0) throw new AdminActionError(`Flag ${flagId} was decided by someone else just now.`);
}

/**
 * Dismisses an open flag: the call stays as it is, and without another open flag it no longer shows "Under review".
 * The reason (1 to 2,000 characters) is kept with the flag.
 */
export async function dismissFlag(db: Db, flagId: number, reason: string): Promise<void> {
  const why = required(reason, 'reason');
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    await openFlag(tx, flagId);
    await closeFlag(tx, flagId, 'dismissed', why);
  });
}

/**
 * Upholds an open flag: applies `patch` to the call and closes the flag, in one transaction, with the reason both in
 * the public change log and on the flag. Upholding means correcting something, so a patch that changes nothing is
 * refused. A patch the call can't take (see updateCall) is refused with its message, and nothing is stored.
 */
export async function upholdFlag(db: Db, flagId: number, patch: CallPatch, reason: string): Promise<void> {
  const why = required(reason, 'reason');
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    const row = await openFlag(tx, flagId);
    if ((await correct(tx, row.callId, patch, why)) === 0) throw new AdminActionError('That changes nothing. Upholding a flag means correcting something on the call.');
    await closeFlag(tx, flagId, 'upheld', why);
  });
}

/** takeDownCall or restoreCall, with its refusals (a call in the wrong state, an unusable reason) as a message. */
async function move(change: () => Promise<unknown>): Promise<void> {
  try {
    await change();
  } catch (err) {
    if (err instanceof TakeDownError) throw new AdminActionError(err.message);
    throw err;
  }
}

/**
 * Takes a published call off the site (see takeDownCall): its page shows only a notice and the reason, every list
 * leaves it out, and the next nightly run leaves it out of the scores. The reason (1 to 2,000 characters) is public.
 */
export function takeDown(db: Db, callId: number, reason: string): Promise<void> {
  return move(() => takeDownCall(db, callId, reason));
}

/** Puts a taken-down call back on the site (see restoreCall). The reason (1 to 2,000 characters) goes in its change log. */
export function putBack(db: Db, callId: number, reason: string): Promise<void> {
  return move(() => restoreCall(db, callId, reason));
}
