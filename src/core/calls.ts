import { and, asc, desc, eq, gt, isNull, lt, min, sql } from 'drizzle-orm';
import type { AnyPgColumn, PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client';
import type * as schema from '../db/schema';
import { call, changeLog, source, thread } from '../db/schema';
import type { CallType, Direction, NotScorableReason } from './types';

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
  source: NewSource;
};

type CallFields = Omit<NewCall, 'source'>;
type CallField = keyof CallFields;
type CallRow = typeof call.$inferSelect;
type Change = { field: string; oldValue: string | null; newValue: string | null };
/** A database or an open transaction. */
type Conn = PgDatabase<PgQueryResultHKT, typeof schema>;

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

const REQUIRED_BY_TYPE: Record<CallType, CallField[]> = {
  stance: [],
  trade: [],
  target: ['targetValue', 'deadline'],
  claim: ['claimText', 'resolutionTest', 'deadline'],
};
/** Call types threaded per person and asset. Claims thread by topic, which comes with Plan 3. */
const THREADED_TYPES: readonly CallType[] = ['stance', 'trade', 'target'];
/** Fields that decide a call's thread and its place in it. */
const THREAD_FIELDS: readonly CallField[] = ['personId', 'assetId', 'type', 'madeAt'];
const MAX_EXCERPT_SENTENCES = 2;
/** Advisory lock that serializes call writes, so a thread is created once and previous-call links stay consistent. */
const CALL_WRITES_LOCK = 7_301_001;

/** Abbreviations that don't end a sentence (ruling R5). Initialisms such as U.S., L.P., e.g. and i.e. are matched by shape. */
const ABBREVIATIONS = new Set(['inc', 'corp', 'co', 'ltd', 'jr', 'sr', 'mr', 'mrs', 'ms', 'dr', 'st', 'no', 'vs', 'etc', 'cl']);
const INITIALISM = /^(?:[a-z]\.)+$/i;
/** A whole run of end punctuation, any closing quotes or brackets, then whitespace before more text. */
const SENTENCE_END = /(?<![.!?…])([.!?…]+)["'”’)\]]*\s+(?=\S)/g;

/**
 * Counts the sentences in a quote. Listed abbreviations, initialisms and ellipses don't end a sentence, and a
 * decimal point never does (it isn't followed by a space), so "Apple Inc. - Common Stock (AAPL)" is one sentence.
 */
export function countSentences(text: string): number {
  const t = text.trim();
  if (t === '') return 0;
  let count = 1;
  for (const m of t.matchAll(SENTENCE_END)) {
    const mark = m[1];
    if (mark.includes('..') || mark.includes('…')) continue;
    if (mark === '.') {
      const word = wordEndingAt(t, m.index ?? 0);
      if (ABBREVIATIONS.has(word.slice(0, -1).toLowerCase()) || INITIALISM.test(word)) continue;
    }
    count++;
  }
  return count;
}

/** The letters and dots before the period at `index`, with the period: "Inc.", "U.S.", "e.g.". */
function wordEndingAt(text: string, index: number): string {
  let start = index;
  while (start > 0 && /[A-Za-z.]/.test(text[start - 1])) start--;
  return text.slice(start, index + 1);
}

/**
 * Validates a call and stores it with its source in one transaction; returns the call id. Stance, trade and
 * target calls join the thread of their person and asset (created on first use) and link to the latest call in
 * it made strictly before them. A call that arrives late also becomes the previous call of the call that follows
 * it. Throws on invalid input and writes nothing.
 */
export async function insertCall(db: Db, c: NewCall): Promise<number> {
  const { source: newSource, ...fields } = c;
  validateFields(fields);
  validateSource(newSource);
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    await assertExternalIdFree(tx, fields.externalId);
    const [{ id: sourceId }] = await tx.insert(source).values(newSource).returning({ id: source.id });
    const threadId = await threadFor(tx, fields);
    const previousCallId = threadId === null ? null : await previousInThread(tx, threadId, fields.madeAt);
    const [{ id }] = await tx
      .insert(call)
      .values({ ...fields, sourceId, threadId, previousCallId })
      .returning({ id: call.id });
    if (threadId !== null) await relinkNext(tx, threadId, fields.madeAt);
    return id;
  });
}

/**
 * Corrects a published call and writes one public change_log row per changed field, with the reason. Fields the
 * patch leaves out or sets to undefined stay as they are. A `source` in the patch is written into the call's
 * source row (a new URL counts as unchecked) and logs each changed source field as `source.<column>`. A new
 * person, asset, type or date moves the call to its place in its thread. The result is validated like insertCall;
 * nothing is written on failure.
 */
export async function updateCall(db: Db, callId: number, patch: Partial<NewCall>, reason: string): Promise<void> {
  if (isBlank(reason)) throw new Error('updateCall needs a reason; it is shown in the public change log');
  const { source: newSource, ...fieldPatch } = patch;
  if (newSource) validateSource(newSource);
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    const [row] = await tx.select().from(call).where(eq(call.id, callId));
    if (!row) throw new Error(`Call ${callId} not found`);
    const before = fieldsOf(row);
    const after: CallFields = { ...before, ...withoutUndefined(fieldPatch) };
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
  const threadId = await findThread(db, personId, assetId);
  return threadId === null ? null : previousInThread(db, threadId, before);
}

function validateFields(c: CallFields): void {
  const missing = REQUIRED_BY_TYPE[c.type].filter((k) => isBlank(c[k]));
  if (missing.length > 0) throw new Error(`A ${c.type} call needs ${missing.join(', ')}`);
}

function validateSource(s: NewSource): void {
  if (isBlank(s.url)) throw new Error('A call needs the URL of its source');
  if (isBlank(s.archivedUrl)) throw new Error('A call needs an archived URL of its source');
  const sentences = countSentences(s.excerpt);
  if (sentences > MAX_EXCERPT_SENTENCES) {
    throw new Error(`The excerpt has ${sentences} sentences; at most ${MAX_EXCERPT_SENTENCES} are allowed`);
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

function fieldsOf(row: CallRow): CallFields {
  return Object.fromEntries(CALL_FIELDS.map((k) => [k, row[k] ?? undefined])) as CallFields;
}

function withoutUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

async function lockCallWrites(tx: Conn): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${CALL_WRITES_LOCK})`);
}

async function assertExternalIdFree(tx: Conn, externalId: string | undefined): Promise<void> {
  if (externalId === undefined) return;
  const [taken] = await tx.select({ id: call.id }).from(call).where(eq(call.externalId, externalId)).limit(1);
  if (taken) throw new Error(`externalId "${externalId}" is already used by call ${taken.id}`);
}

async function findThread(db: Conn, personId: number, assetId: number): Promise<number | null> {
  const [row] = await db
    .select({ id: thread.id })
    .from(thread)
    .where(and(eq(thread.personId, personId), eq(thread.assetId, assetId), isNull(thread.topic)))
    .orderBy(asc(thread.id))
    .limit(1);
  return row?.id ?? null;
}

/** The person and asset thread of a stance, trade or target call, created on first use; null for other calls. */
async function threadFor(tx: Conn, c: CallFields): Promise<number | null> {
  if (c.assetId === undefined || !THREADED_TYPES.includes(c.type)) return null;
  const found = await findThread(tx, c.personId, c.assetId);
  if (found !== null) return found;
  const [created] = await tx
    .insert(thread)
    .values({ personId: c.personId, assetId: c.assetId })
    .returning({ id: thread.id });
  return created.id;
}

async function previousInThread(db: Conn, threadId: number, before: Date): Promise<number | null> {
  const [row] = await db
    .select({ id: call.id })
    .from(call)
    .where(and(eq(call.threadId, threadId), lt(call.madeAt, before)))
    .orderBy(desc(call.madeAt), desc(call.id))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Re-links the calls made next after `after` in a thread, the only ones whose previous call changes when a call
 * is added at, or moved away from, that moment.
 */
async function relinkNext(tx: Conn, threadId: number, after: Date): Promise<void> {
  const [{ next }] = await tx
    .select({ next: min(call.madeAt) })
    .from(call)
    .where(and(eq(call.threadId, threadId), gt(call.madeAt, after)));
  if (next === null) return;
  const previousCallId = await previousInThread(tx, threadId, next);
  await tx
    .update(call)
    .set({ previousCallId })
    .where(and(eq(call.threadId, threadId), eq(call.madeAt, next)));
}

/** Places a call whose person, asset, type or date changed (already saved) and re-links its old and new neighbours. */
async function moveInThread(tx: Conn, was: CallRow, now: CallFields): Promise<void> {
  const threadId = await threadFor(tx, now);
  const previousCallId = threadId === null ? null : await previousInThread(tx, threadId, now.madeAt);
  await tx.update(call).set({ threadId, previousCallId }).where(eq(call.id, was.id));
  if (was.threadId !== null) await relinkNext(tx, was.threadId, was.madeAt);
  if (threadId !== null) await relinkNext(tx, threadId, now.madeAt);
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
