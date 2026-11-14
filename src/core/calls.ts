import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client';
import type * as schema from '../db/schema';
import { call, changeLog, source, thread } from '../db/schema';
import type { CallType, Direction, NotScorableReason, TradeOwner } from './types';

export type NewSource = { url: string; archivedUrl: string; outlet: string; publishedAt: Date; excerpt: string };

/** A call as the importers and the review queue hand it in. A new field goes here and in CALL_COLUMNS. */
export type NewCall = {
  personId: number;
  assetId?: number;
  type: CallType;
  direction?: Direction;
  madeAt: Date;
  tradeDate?: string;
  targetValue?: number;
  deadline?: string;
  claimText?: string;
  resolutionTest?: string;
  deadlineMoved?: boolean;
  notScorableReason?: NotScorableReason;
  externalId?: string;
  owner?: TradeOwner;
  amountRange?: string;
  claimTopic?: string;
  /** Claims: whether the promise was kept. Left out while nobody has resolved the claim. */
  resolution?: boolean;
  source: NewSource;
};

/** insertCall or updateCall refused the call's fields or source; the message says what is wrong. */
export class CallValidationError extends Error {}

/** A correction for updateCall: a field left out or set to undefined stays as it is, and null clears it. */
export type CallPatch = { [K in keyof NewCall]?: NewCall[K] | null };

type CallFields = Omit<NewCall, 'source'>;
type CallField = keyof CallFields;
/** Call fields with a patch applied: a cleared field is null. */
type PatchedFields = { [K in CallField]?: CallFields[K] | null };
/** Call fields that passed validation: every call has a person, a type and a time. */
type ValidFields = PatchedFields & Pick<CallFields, 'personId' | 'type' | 'madeAt'>;
type CallRow = typeof call.$inferSelect;
type Change = { field: string; oldValue: string | null; newValue: string | null };
/** A database or an open transaction. */
export type Conn = PgDatabase<PgQueryResultHKT, typeof schema>;

/** The column behind each NewCall field, in change-log order. Typed as a full record, so no field is missed. */
const CALL_COLUMNS = {
  personId: call.personId,
  assetId: call.assetId,
  type: call.type,
  direction: call.direction,
  madeAt: call.madeAt,
  tradeDate: call.tradeDate,
  targetValue: call.targetValue,
  deadline: call.deadline,
  claimText: call.claimText,
  resolutionTest: call.resolutionTest,
  deadlineMoved: call.deadlineMoved,
  notScorableReason: call.notScorableReason,
  externalId: call.externalId,
  owner: call.owner,
  amountRange: call.amountRange,
  claimTopic: call.claimTopic,
  resolution: call.resolution,
} satisfies Record<CallField, AnyPgColumn>;
const CALL_FIELDS = Object.keys(CALL_COLUMNS) as CallField[];

const SOURCE_COLUMNS = {
  url: source.url,
  archivedUrl: source.archivedUrl,
  outlet: source.outlet,
  publishedAt: source.publishedAt,
  excerpt: source.excerpt,
} satisfies Record<keyof NewSource, AnyPgColumn>;
const SOURCE_FIELDS = Object.keys(SOURCE_COLUMNS) as (keyof NewSource)[];

/** Fields every call has: a new call can't leave them out, and a patch can change but not clear them. */
const REQUIRED_FIELDS: readonly CallField[] = ['personId', 'type', 'madeAt'];
const REQUIRED_BY_TYPE: Record<CallType, CallField[]> = {
  stance: [],
  trade: [],
  target: ['targetValue', 'deadline'],
  claim: ['claimText', 'resolutionTest', 'deadline'],
};
/**
 * What a call with a not-scorable reason needs (ruling R3-31): it is stored and shown but never scored, so a vague
 * target needs no number or deadline, and a claim only what was said.
 */
const REQUIRED_WHEN_NOT_SCORABLE: Record<CallType, CallField[]> = { stance: [], trade: [], target: [], claim: ['claimText'] };
/** Call types threaded per person and asset. A claim threads per person and claim topic instead. */
const ASSET_THREADED_TYPES: readonly CallType[] = ['stance', 'trade', 'target'];
/** Fields that decide a call's thread and its place in it. */
const THREAD_FIELDS: readonly CallField[] = ['personId', 'assetId', 'type', 'madeAt', 'claimTopic'];
/** The change-log reason when a later statement on the same topic gives a new date for a promise. */
const DEADLINE_MOVED_REASON = 'Deadline moved by a later statement';
export const MAX_EXCERPT_SENTENCES = 2;
/** Advisory lock that serializes call writes, so a thread is created once and previous-call links stay consistent. */
const CALL_WRITES_LOCK = 7_301_001;

/**
 * Abbreviations that don't end a sentence: ruling R5's list, then words common in security and person names
 * ("Federal Natl. Mtg. Assn. - Pfd. Series S", "Warner Bros.", "Ph.D.") and in the option rows of filings.
 * Initialisms such as U.S., L.P., e.g. and i.e. are matched by shape.
 */
const ABBREVIATIONS = new Set([
  ...['inc', 'corp', 'co', 'ltd', 'jr', 'sr', 'mr', 'mrs', 'ms', 'dr', 'st', 'no', 'vs', 'etc', 'cl'],
  ...['bros', 'intl', 'natl', 'assn', 'mtg', 'hldgs', 'pfd', 'grp', 'mfg', 'svcs', 'cos', 'ph.d'],
  ...['adr', 'ord', 'ser', 'var', 'nt', 'gtd', 'sub', 'conv', 'cv'],
  'exp', // an option's expiry in a filing row: "Exp. 11/16/18"
]);
const INITIALISM = /^(?:[a-z]\.)+$/i;
/** A whole run of end punctuation, any closing quotes or brackets, then whitespace before more text. */
const SENTENCE_END = /(?<![.!?…])([.!?…]+)["'”’)\]]*\s+(?=\S)/g;
/** A spaced ellipsis: ". . .", ".  .  ." or a longer run. */
const SPACED_ELLIPSIS = /\.(?:\s+\.){2,}/g;

/**
 * Counts the sentences in a quote. Listed abbreviations, initialisms and ellipses ("...", "…", ". . .") don't end a
 * sentence, nor does a period followed by " - " ("Apple Inc. - Common Stock (AAPL)" is one sentence), and a decimal
 * point never does (it isn't followed by a space). Known undercount: a sentence that ends in a listed abbreviation
 * or a single capital ("Buy the Class B. Sell the A shares.") runs into the next one.
 */
export function countSentences(text: string): number {
  const t = text.trim().replace(SPACED_ELLIPSIS, '…');
  if (t === '') return 0;
  let count = 1;
  for (const m of t.matchAll(SENTENCE_END)) {
    const mark = m[1];
    const at = m.index ?? 0;
    if (mark.includes('..') || mark.includes('…')) continue;
    if (mark === '.' && (t.startsWith(' - ', at + 1) || endsAbbreviation(t, at))) continue;
    count++;
  }
  return count;
}

/** Whether the period at `index` ends an abbreviation ("Inc.", "Ph.D.") or initials ("U.S.", "e.g.", "J."). */
function endsAbbreviation(text: string, index: number): boolean {
  let start = index;
  while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) start--;
  const word = text.slice(start, index + 1);
  // Ignores case (R9-case): filing text keeps damaged case (R2-11); undercounting "Buy CL. Sell MS." beats rejecting a trade row.
  if (ABBREVIATIONS.has(word.slice(0, -1).toLowerCase())) return true;
  // One letter right after a digit or "$" is part of an amount ("$4T.", "1.5T."), not an initial; "4p.m." is a time.
  return INITIALISM.test(word) && !(word.length === 2 && /[\d$]/.test(text[start - 1] ?? ''));
}

/**
 * Validates a call and stores it with its source in one transaction; returns the call id. Stance, trade and
 * target calls join the thread of their person and asset, and a claim with a topic joins the thread of its person
 * and topic (threads are created on first use). A thread's calls are in (made_at, id) order, the order scoring
 * uses, and each links to the call just before it, so calls made at the same moment chain by id (ruling R9e). A
 * call that arrives late also becomes the previous call of the call just after it. A claim in a thread follows
 * the deadline rule (see applyDeadlineRule) in the same transaction. Throws on invalid input and writes nothing.
 * Inside a caller's transaction it is one step of it.
 */
export async function insertCall(db: Db | Conn, c: NewCall): Promise<number> {
  const { source: newSource, ...fields } = c;
  validateFields(fields);
  validateSource(newSource);
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    await assertExternalIdFree(tx, fields.externalId);
    const [{ id: sourceId }] = await tx.insert(source).values(newSource).returning({ id: source.id });
    const threadId = await threadFor(tx, fields);
    // The new call gets the highest id, so it comes after every call made at the same moment.
    const previousCallId = threadId === null ? null : await lastCallWhere(tx, threadId, lte(call.madeAt, fields.madeAt));
    const [{ id }] = await tx
      .insert(call)
      .values({ ...fields, sourceId, threadId, previousCallId })
      .returning({ id: call.id });
    if (threadId !== null) {
      await relinkCallAfter(tx, threadId, fields.madeAt, id);
      if (fields.type === 'claim') await applyDeadlineRule(tx, threadId, { ...fields, id }, previousCallId);
    }
    return id;
  });
}

/**
 * Corrects a published call and writes one public change_log row per changed field, with the reason. Fields the
 * patch leaves out or sets to undefined stay as they are; null clears a field (logged with new_value null). A
 * `source` in the patch is written into the call's source row (a new URL counts as unchecked) and logs each
 * changed source field as `source.<column>`. A new person, asset, type, date or claim topic moves the call to its
 * place in its thread; the deadline rule is not applied again, because a reviewer made the change. The result is
 * validated like insertCall, so clearing a required field fails; nothing is written on failure.
 */
export async function updateCall(db: Db | Conn, callId: number, patch: CallPatch, reason: string): Promise<void> {
  if (isBlank(reason)) throw new Error('updateCall needs a reason; it is shown in the public change log');
  const { source: newSource, ...fieldPatch } = patch;
  if (newSource === null) throw new Error("source can't be cleared");
  if (newSource) validateSource(newSource);
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    const [row] = await tx.select().from(call).where(eq(call.id, callId));
    if (!row) throw new Error(`Call ${callId} not found`);
    const before = fieldsOf(row);
    const after: PatchedFields = { ...before, ...withoutUndefined(fieldPatch) };
    validateFields(after);
    const changed = CALL_FIELDS.filter((k) => asText(before[k]) !== asText(after[k]));
    if (changed.includes('externalId')) await assertExternalIdFree(tx, after.externalId);

    const changes: Change[] = changed.map((k) => ({
      field: CALL_COLUMNS[k].name,
      oldValue: asText(before[k]),
      newValue: asText(after[k]),
    }));
    if (newSource) changes.push(...(await replaceSource(tx, row, newSource)));
    if (changed.length > 0) {
      const set = Object.fromEntries(changed.map((k) => [k, after[k]])) as Partial<typeof call.$inferInsert>;
      await tx.update(call).set(set).where(eq(call.id, callId));
    }
    if (changed.some((k) => THREAD_FIELDS.includes(k))) await moveInThread(tx, row, after);
    if (changes.length > 0) await tx.insert(changeLog).values(changes.map((ch) => ({ callId, reason, ...ch })));
  });
}

/**
 * The latest call in the person's thread on the asset made strictly before `before`, or null. Among calls made
 * at the same moment, the higher id counts as later.
 */
export async function findPreviousCall(db: Db | Conn, personId: number, assetId: number, before: Date): Promise<number | null> {
  const threadId = await findThread(db, personId, { assetId, topic: null });
  return threadId === null ? null : lastCallWhere(db, threadId, lt(call.madeAt, before));
}

function validateFields(c: PatchedFields): asserts c is ValidFields {
  const unset = REQUIRED_FIELDS.filter((k) => c[k] === null || c[k] === undefined);
  // deadlineMoved can't be cleared either, but a new call may leave it out: the column defaults to false.
  if (c.deadlineMoved === null) unset.push('deadlineMoved');
  if (unset.length > 0) throw new CallValidationError(`A call needs ${unset.join(', ')}`);
  const type = c.type as CallType;
  const required = isBlank(c.notScorableReason) ? REQUIRED_BY_TYPE : REQUIRED_WHEN_NOT_SCORABLE;
  const missing = required[type].filter((k) => isBlank(c[k]));
  if (missing.length > 0) throw new CallValidationError(`A ${type} call needs ${missing.join(', ')}`);
}

function validateSource(s: NewSource): void {
  if (isBlank(s.url)) throw new CallValidationError('A call needs the URL of its source');
  if (isBlank(s.archivedUrl)) throw new CallValidationError('A call needs an archived URL of its source');
  if (!isWebUrl(s.url)) throw new CallValidationError('The source URL must be an http or https link');
  if (!isWebUrl(s.archivedUrl)) throw new CallValidationError('The archived URL must be an http or https link');
  const sentences = countSentences(s.excerpt);
  if (sentences > MAX_EXCERPT_SENTENCES) {
    throw new CallValidationError(`The excerpt has ${sentences} sentences; at most ${MAX_EXCERPT_SENTENCES} are allowed`);
  }
}

/** Source links are shown on public pages, so only web links go in (never javascript: or data: URLs). */
export function isWebUrl(v: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

function isBlank(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v === 'string') return v.trim() === '';
  if (typeof v === 'number') return !Number.isFinite(v);
  return false;
}

/** How a value is compared and written to the change log. */
function asText(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.toISOString() : String(v);
}

function fieldsOf(row: CallRow): ValidFields {
  return Object.fromEntries(CALL_FIELDS.map((k) => [k, row[k]])) as ValidFields;
}

function withoutUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/** Takes the lock that serializes call writes until the transaction ends. */
export async function lockCallWrites(tx: Conn): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${CALL_WRITES_LOCK})`);
}

async function assertExternalIdFree(tx: Conn, externalId: string | null | undefined): Promise<void> {
  if (externalId === undefined || externalId === null) return;
  const [taken] = await tx.select({ id: call.id }).from(call).where(eq(call.externalId, externalId)).limit(1);
  if (taken) throw new Error(`externalId "${externalId}" is already used by call ${taken.id}`);
}

/** What a person's thread is about: an asset, or the topic of a claim. */
type ThreadKey = { assetId: number; topic: null } | { assetId: null; topic: string };

/** The key of the thread a call belongs in, or null: a claim needs a topic, any other call an asset. */
function threadKey(c: ValidFields): ThreadKey | null {
  if (c.type === 'claim') return typeof c.claimTopic === 'string' && !isBlank(c.claimTopic) ? { assetId: null, topic: c.claimTopic } : null;
  if (typeof c.assetId === 'number' && ASSET_THREADED_TYPES.includes(c.type)) return { assetId: c.assetId, topic: null };
  return null;
}

async function findThread(db: Conn, personId: number, key: ThreadKey): Promise<number | null> {
  const [row] = await db
    .select({ id: thread.id })
    .from(thread)
    .where(
      and(
        eq(thread.personId, personId),
        key.assetId === null ? isNull(thread.assetId) : eq(thread.assetId, key.assetId),
        key.topic === null ? isNull(thread.topic) : eq(thread.topic, key.topic),
      ),
    )
    .orderBy(asc(thread.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * The thread a call belongs in, created on first use: person and asset for a stance, trade or target call, person
 * and topic for a claim. Null for a call that has neither.
 */
async function threadFor(tx: Conn, c: ValidFields): Promise<number | null> {
  const key = threadKey(c);
  if (key === null) return null;
  const found = await findThread(tx, c.personId, key);
  if (found !== null) return found;
  const [created] = await tx
    .insert(thread)
    .values({ personId: c.personId, ...key })
    .returning({ id: thread.id });
  return created.id;
}

// A thread's calls in the order scoring uses: by made_at, then id. Each call's previous_call_id is the call just before.
const isBefore = (madeAt: Date, id: number) => or(lt(call.madeAt, madeAt), and(eq(call.madeAt, madeAt), lt(call.id, id)));
const isAfter = (madeAt: Date, id: number) => or(gt(call.madeAt, madeAt), and(eq(call.madeAt, madeAt), gt(call.id, id)));

/** The last call in (made_at, id) order among a thread's calls that meet `where`, or null. */
async function lastCallWhere(db: Conn, threadId: number, where: SQL | undefined): Promise<number | null> {
  const [row] = await db
    .select({ id: call.id })
    .from(call)
    .where(and(eq(call.threadId, threadId), where))
    .orderBy(desc(call.madeAt), desc(call.id))
    .limit(1);
  return row?.id ?? null;
}

/** The call just after the place (madeAt, id) in a thread, if there is one. */
async function callAfter(
  db: Conn,
  threadId: number,
  madeAt: Date,
  id: number,
): Promise<{ id: number; madeAt: Date; deadlineMoved: boolean } | undefined> {
  const [next] = await db
    .select({ id: call.id, madeAt: call.madeAt, deadlineMoved: call.deadlineMoved })
    .from(call)
    .where(and(eq(call.threadId, threadId), isAfter(madeAt, id)))
    .orderBy(asc(call.madeAt), asc(call.id))
    .limit(1);
  return next;
}

/**
 * Re-links the call just after the place (madeAt, id) in a thread to the call now just before it. When a call
 * arrives at, or leaves, a place, that is the only other call whose previous call changes.
 */
async function relinkCallAfter(tx: Conn, threadId: number, madeAt: Date, id: number): Promise<void> {
  const next = await callAfter(tx, threadId, madeAt, id);
  if (!next) return;
  const previousCallId = await lastCallWhere(tx, threadId, isBefore(next.madeAt, next.id));
  await tx.update(call).set({ previousCallId }).where(eq(call.id, next.id));
}

/**
 * The deadline rule, for a claim just stored in a topic thread. A statement that gives a new date for a promise
 * means the promise before it was not kept, so:
 * - a new claim that moved the deadline resolves the claim just before it as false;
 * - a new claim whose next claim moved the deadline is itself resolved as false (claims can arrive newest first).
 * A claim that already has a resolution keeps it. Each resolution set here goes through updateCall, so it is in the
 * public change log.
 */
async function applyDeadlineRule(
  tx: Conn,
  threadId: number,
  c: Pick<ValidFields, 'madeAt' | 'deadlineMoved' | 'resolution'> & { id: number },
  previousCallId: number | null,
): Promise<void> {
  if (c.deadlineMoved === true && previousCallId !== null) {
    const [previous] = await tx.select({ resolution: call.resolution }).from(call).where(eq(call.id, previousCallId));
    if (previous.resolution === null) await updateCall(tx, previousCallId, { resolution: false }, DEADLINE_MOVED_REASON);
  }
  if (typeof c.resolution !== 'boolean') {
    const next = await callAfter(tx, threadId, c.madeAt, c.id);
    if (next?.deadlineMoved) await updateCall(tx, c.id, { resolution: false }, DEADLINE_MOVED_REASON);
  }
}

/**
 * Puts a call whose person, asset, type, date or claim topic changed (already saved) in its place, and re-links the
 * calls just after its old and its new place.
 */
async function moveInThread(tx: Conn, was: CallRow, now: ValidFields): Promise<void> {
  const threadId = await threadFor(tx, now);
  const previousCallId = threadId === null ? null : await lastCallWhere(tx, threadId, isBefore(now.madeAt, was.id));
  await tx.update(call).set({ threadId, previousCallId }).where(eq(call.id, was.id));
  if (was.threadId !== null) await relinkCallAfter(tx, was.threadId, was.madeAt, was.id);
  if (threadId !== null) await relinkCallAfter(tx, threadId, now.madeAt, was.id);
}

/** Writes a new source into the call's source row and returns one change per changed source field. */
async function replaceSource(tx: Conn, row: CallRow, s: NewSource): Promise<Change[]> {
  const [old] = row.sourceId === null ? [] : await tx.select().from(source).where(eq(source.id, row.sourceId));
  const changed = SOURCE_FIELDS.filter((k) => asText(old?.[k]) !== asText(s[k]));
  if (changed.length === 0) return [];
  if (old) {
    const recheck = changed.includes('url') ? { linkOk: true, checkedAt: null } : {};
    await tx.update(source).set({ ...s, ...recheck }).where(eq(source.id, old.id));
  } else {
    const [{ id }] = await tx.insert(source).values(s).returning({ id: source.id });
    await tx.update(call).set({ sourceId: id }).where(eq(call.id, row.id));
  }
  return changed.map((k) => ({
    field: `source.${SOURCE_COLUMNS[k].name}`,
    oldValue: asText(old?.[k]),
    newValue: asText(s[k]),
  }));
}
