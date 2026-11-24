import { and, asc, desc, eq, gt, isNull, lt, lte, or, sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn, PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client';
import type * as schema from '../db/schema';
import { call, changeLog, flag, source, thread } from '../db/schema';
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
/** A field a call may need because of its type. */
type TypeField = 'targetValue' | 'deadline' | 'claimText' | 'resolutionTest' | 'claimTopic';
/** What a call of each type needs. A claim needs its topic too: without one it could never be threaded. */
const REQUIRED_BY_TYPE: Record<CallType, readonly TypeField[]> = {
  stance: [],
  trade: [],
  target: ['targetValue', 'deadline'],
  claim: ['claimText', 'resolutionTest', 'deadline', 'claimTopic'],
};
/**
 * What a call needs when a collector or a reviewer gave it a not-scorable reason (ruling R3-31): it is stored and
 * shown but never scored, so a vague target needs no number or deadline, and a claim only what was said.
 */
const REQUIRED_WHEN_NOT_SCORABLE: Record<CallType, readonly TypeField[]> = { stance: [], trade: [], target: [], claim: ['claimText'] };
/** The reasons that say so. The ones scoring writes (late_target, revision, split and the rest) relax nothing. */
const STATED_REASONS: readonly NotScorableReason[] = ['vague', 'conditional', 'untestable'];
const MAX_TOPIC_CHARS = 60;
/** Call types threaded per person and asset. A claim threads per person and claim topic instead. */
const ASSET_THREADED_TYPES: readonly CallType[] = ['stance', 'trade', 'target'];
/** Fields that decide a call's thread and its place in it. */
const THREAD_FIELDS: readonly CallField[] = ['personId', 'assetId', 'type', 'madeAt', 'claimTopic'];
/** Fields that decide whether the deadline rule resolves a claim: its place in its thread, and what the rule reads. */
const DEADLINE_RULE_FIELDS: readonly CallField[] = [...THREAD_FIELDS, 'deadlineMoved', 'notScorableReason'];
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
 * What a call of this type must have. A call with the reason vague, conditional or untestable needs less (ruling
 * R3-31); any other reason, or none, changes nothing.
 */
export function requiredFields(type: CallType, notScorableReason: NotScorableReason | null | undefined): readonly TypeField[] {
  const stated = notScorableReason !== null && notScorableReason !== undefined && STATED_REASONS.includes(notScorableReason);
  return (stated ? REQUIRED_WHEN_NOT_SCORABLE : REQUIRED_BY_TYPE)[type];
}

/**
 * A claim topic as it is stored and matched: lowercase, trimmed, single spaces, at most 60 characters. Null when
 * nothing is left, so a topic of spaces is no topic.
 */
export function normalizeTopic(topic: string | null | undefined): string | null {
  if (typeof topic !== 'string') return null;
  return topic.toLowerCase().trim().replace(/\s+/g, ' ').slice(0, MAX_TOPIC_CHARS).trimEnd() || null;
}

/**
 * Validates a call and stores it with its source in one transaction; returns the call id. Stance, trade and
 * target calls join the thread of their person and asset, and a claim joins the thread of its person and topic
 * (threads are created on first use; the topic is stored normalized, see normalizeTopic). A thread's calls are in
 * (made_at, id) order, the order scoring uses, and each links to the call just before it, so calls made at the
 * same moment chain by id (ruling R9e). A call that arrives late also becomes the previous call of the call just
 * after it. After a claim joins a thread the deadline rule runs on that thread (see applyDeadlineRule) in the same
 * transaction. Throws on invalid input and writes nothing. Inside a caller's transaction it is one step of it.
 */
export async function insertCall(db: Db | Conn, c: NewCall): Promise<number> {
  const { source: newSource, ...given } = c;
  const fields = { ...given, claimTopic: normalizeTopic(given.claimTopic) ?? undefined };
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
      if (fields.type === 'claim') await applyDeadlineRule(tx, threadId);
    }
    return id;
  });
}

/**
 * Corrects a published call and writes one public change_log row per changed field, with the reason. Fields the
 * patch leaves out or sets to undefined stay as they are; null clears a field (logged with new_value null). A
 * `source` in the patch is written into the call's source row (a new URL counts as unchecked) and logs each
 * changed source field as `source.<column>`. A new person, asset, type, date or claim topic moves the call to its
 * place in its thread (a topic is normalized first, see normalizeTopic). When the change touches a claim's place,
 * its deadlineMoved flag or its not-scorable reason, the deadline rule runs on the thread it left and the thread it
 * is in (see applyDeadlineRule). The result is validated like insertCall, so clearing a required field fails;
 * nothing is written on failure. Returns how many fields it changed (source fields included; 0 for a patch that
 * changes nothing, which writes nothing), counted under the call-write lock, so a concurrent write can't skew it.
 */
export async function updateCall(db: Db | Conn, callId: number, patch: CallPatch, reason: string): Promise<number> {
  if (isBlank(reason)) throw new Error('updateCall needs a reason; it is shown in the public change log');
  const { source: newSource, ...fieldPatch } = patch;
  if (newSource === null) throw new Error("source can't be cleared");
  if (newSource) validateSource(newSource);
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    const [row] = await tx.select().from(call).where(eq(call.id, callId));
    if (!row) throw new Error(`Call ${callId} not found`);
    // Nothing writes into a taken-down call: a correction waits until a reviewer puts it back.
    if (row.takenDownAt !== null) throw new CallValidationError(`Call ${callId} is taken down; put it back before correcting it`);
    const before = fieldsOf(row);
    const after: PatchedFields = { ...before, ...withoutUndefined(fieldPatch) };
    after.claimTopic = normalizeTopic(after.claimTopic);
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
    const threadId = changed.some((k) => THREAD_FIELDS.includes(k)) ? await moveInThread(tx, row, after) : row.threadId;
    if (changes.length > 0) await tx.insert(changeLog).values(changes.map((ch) => ({ callId, reason, ...ch })));
    // After the change is logged, so the log reads cause first, then the resolutions that follow from it.
    if ((before.type === 'claim' || after.type === 'claim') && changed.some((k) => DEADLINE_RULE_FIELDS.includes(k))) {
      for (const id of new Set([row.threadId, threadId])) if (id !== null) await applyDeadlineRule(tx, id);
    }
    return changes.length;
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
  const missing = requiredFields(type, c.notScorableReason).filter((k) => isBlank(c[k]));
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
  if (c.type === 'claim') return typeof c.claimTopic === 'string' ? { assetId: null, topic: c.claimTopic } : null; // normalized: never blank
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

/**
 * Re-links the call just after the place (madeAt, id) in a thread to the call now just before it. When a call
 * arrives at, or leaves, a place, that is the only other call whose previous call changes.
 */
async function relinkCallAfter(tx: Conn, threadId: number, madeAt: Date, id: number): Promise<void> {
  const [next] = await tx
    .select({ id: call.id, madeAt: call.madeAt })
    .from(call)
    .where(and(eq(call.threadId, threadId), isAfter(madeAt, id)))
    .orderBy(asc(call.madeAt), asc(call.id))
    .limit(1);
  if (!next) return;
  const previousCallId = await lastCallWhere(tx, threadId, isBefore(next.madeAt, next.id));
  await tx.update(call).set({ previousCallId }).where(eq(call.id, next.id));
}

/**
 * The deadline rule for one person's topic thread (rulings R3-26b and R3-26c). A statement that gives a new date for
 * a promise means the earlier promises on that topic were not kept. A claim in the thread is resolved as false when
 * all three hold: it is scorable (it has no not-scorable reason), it has no resolution yet, and a later claim in
 * the thread, in (made_at, id) order, has deadlineMoved set. Whether that later claim is itself scorable does not
 * matter. The outcome depends only on what the thread holds, never on the order its claims arrived in. Each
 * resolution goes through updateCall, so it is in the public change log.
 *
 * insertCall runs this after a claim joins a thread, and updateCall after a change to a claim's date, topic,
 * deadlineMoved flag or not-scorable reason (for the thread it left and the one it is in); run it inside the same
 * transaction as the write.
 *
 * The rule only ever sets a resolution. A claim that has one, true or false, keeps it, and nothing is un-set: a
 * reviewer who takes a deadlineMoved flag off must reset the resolutions it caused by hand.
 */
export async function applyDeadlineRule(tx: Conn, threadId: number): Promise<void> {
  const claims = await tx
    .select({ id: call.id, resolution: call.resolution, notScorableReason: call.notScorableReason, deadlineMoved: call.deadlineMoved })
    .from(call)
    .where(and(eq(call.threadId, threadId), eq(call.type, 'claim'), isNull(call.takenDownAt))) // a taken-down claim decides nothing
    .orderBy(desc(call.madeAt), desc(call.id));
  // Newest first, so by the time a claim is reached it is known whether a later one moved the deadline.
  let movedLater = false;
  for (const c of claims) {
    if (movedLater && c.resolution === null && c.notScorableReason === null) {
      await updateCall(tx, c.id, { resolution: false }, DEADLINE_MOVED_REASON);
    }
    movedLater ||= c.deadlineMoved;
  }
}

/**
 * Puts a call whose person, asset, type, date or claim topic changed (already saved) in its place, and re-links the
 * calls just after its old and its new place. Returns the thread it is in now.
 */
async function moveInThread(tx: Conn, was: CallRow, now: ValidFields): Promise<number | null> {
  const threadId = await threadFor(tx, now);
  const previousCallId = threadId === null ? null : await lastCallWhere(tx, threadId, isBefore(now.madeAt, was.id));
  await tx.update(call).set({ threadId, previousCallId }).where(eq(call.id, was.id));
  if (was.threadId !== null) await relinkCallAfter(tx, was.threadId, was.madeAt, was.id);
  if (threadId !== null) await relinkCallAfter(tx, threadId, now.madeAt, was.id);
  return threadId;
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

/** takeDownCall or restoreCall refused: the call is not in the state the move needs, or the reason is not usable. */
export class TakeDownError extends Error {}

const TAKE_DOWN_REASON_MAX = 2000;
/** The change-log field a take-down and a put-back are logged under, with the values `yes` and `no`. */
const TAKEN_DOWN_FIELD = 'taken_down';

/** The trimmed public reason, or a refusal when it is empty or longer than 2,000 characters. */
function takeDownReason(reason: string): string {
  const t = reason.trim();
  if (t === '') throw new TakeDownError('A take-down or a put-back needs a reason; it is shown publicly.');
  if (t.length > TAKE_DOWN_REASON_MAX) {
    throw new TakeDownError(`Keep the reason to ${TAKE_DOWN_REASON_MAX.toLocaleString('en-US')} characters.`);
  }
  return t;
}

/**
 * Takes a published call off the site: sets its take-down date and reason, closes every open flag on it as upheld
 * with the same reason, and writes one change_log row (field `taken_down`, `no` to `yes`). Nothing else on the call
 * or its source changes, so restoreCall puts it back exactly as it was. The site stops showing the call at once and
 * the nightly scoring run leaves it out (src/jobs/score-all.ts). One transaction under the call-writes lock. Returns
 * how many open flags it closed. A claim that moved a deadline stops counting for the deadline rule: the earlier
 * claims the rule marked as missed because of it are reset to unresolved (see undoDeadlineRule). Refused (TakeDownError, nothing written) for an unknown call, a call that is already
 * down, and a reason that is empty or longer than 2,000 characters (trimmed).
 */
export async function takeDownCall(db: Db | Conn, callId: number, reason: string): Promise<{ flagsClosed: number }> {
  const why = takeDownReason(reason);
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    const row = await callForTakeDown(tx, callId);
    if (row.takenDownAt !== null) throw new TakeDownError(`Call ${callId} is already taken down.`);
    const now = new Date();
    await tx.update(call).set({ takenDownAt: now, takenDownReason: why }).where(eq(call.id, callId));
    await tx.insert(changeLog).values({ callId, field: TAKEN_DOWN_FIELD, oldValue: 'no', newValue: 'yes', reason: why });
    if (row.type === 'claim' && row.threadId !== null) await undoDeadlineRule(tx, row.threadId);
    const closed = await tx
      .update(flag)
      .set({ status: 'upheld', decidedAt: now, decisionNote: why })
      .where(and(eq(flag.callId, callId), eq(flag.status, 'open')))
      .returning({ id: flag.id });
    return { flagsClosed: closed.length };
  });
}

/**
 * Puts a taken-down call back on the site: clears its take-down date and reason and writes one change_log row
 * (field `taken_down`, `yes` to `no`) with the reason. Closed flags stay closed. Scoring counts the call again from
 * the next nightly run. Refused (TakeDownError, nothing written) for an unknown call, a call that is not down, and
 * a reason that is empty or longer than 2,000 characters (trimmed).
 */
export async function restoreCall(db: Db | Conn, callId: number, reason: string): Promise<void> {
  const why = takeDownReason(reason);
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    await lockCallWrites(tx);
    const row = await callForTakeDown(tx, callId);
    if (row.takenDownAt === null) throw new TakeDownError(`Call ${callId} is not taken down.`);
    await tx.update(call).set({ takenDownAt: null, takenDownReason: null }).where(eq(call.id, callId));
    await tx.insert(changeLog).values({ callId, field: TAKEN_DOWN_FIELD, oldValue: 'yes', newValue: 'no', reason: why });
    // Its statement counts again, so the deadline rule gives what it would have given all along.
    if (row.type === 'claim' && row.threadId !== null) await applyDeadlineRule(tx, row.threadId);
  });
}

async function callForTakeDown(tx: Conn, callId: number): Promise<CallRow> {
  const [row] = await tx.select().from(call).where(eq(call.id, callId));
  if (!row) throw new TakeDownError(`Call ${callId} was not found.`);
  return row;
}

/** The change-log reason when taking a claim down undoes what the deadline rule wrote because of it. */
const RULE_UNDONE_REASON = 'The later statement that moved the deadline was taken down';

/**
 * After a claim in the thread was taken down: resets, through updateCall, each resolution the deadline rule wrote that
 * the thread's remaining public claims no longer cause, so the result is what the rule gives without the taken-down
 * claim. A resolution is the rule's own when the last change-log row of its resolution has the rule's reason; one a
 * reviewer set by hand, and one a still-public later claim also causes, stay as they are.
 */
async function undoDeadlineRule(tx: Conn, threadId: number): Promise<void> {
  const claims = await tx
    .select({ id: call.id, resolution: call.resolution, deadlineMoved: call.deadlineMoved })
    .from(call)
    .where(and(eq(call.threadId, threadId), eq(call.type, 'claim'), isNull(call.takenDownAt)))
    .orderBy(desc(call.madeAt), desc(call.id));
  let movedLater = false;
  for (const c of claims) {
    if (!movedLater && c.resolution === false && (await lastResolutionReason(tx, c.id)) === DEADLINE_MOVED_REASON) {
      await updateCall(tx, c.id, { resolution: null }, RULE_UNDONE_REASON);
    }
    movedLater ||= c.deadlineMoved;
  }
}

async function lastResolutionReason(tx: Conn, callId: number): Promise<string | null> {
  const [last] = await tx
    .select({ reason: changeLog.reason })
    .from(changeLog)
    .where(and(eq(changeLog.callId, callId), eq(changeLog.field, 'resolution')))
    .orderBy(desc(changeLog.id))
    .limit(1);
  return last?.reason ?? null;
}
