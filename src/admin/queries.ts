import { and, asc, desc, eq, getTableColumns, inArray, isNotNull, isNull, lt, sql } from 'drizzle-orm';
import type { Conn } from '@/core/calls';
import type { Db } from '../db/client';
import { asset, call, draft, flag, job, person, source, type SkippedUnit } from '../db/schema';

/** Drafts the review queue can decide: call drafts that are pending or sampled. */
const waiting = and(eq(draft.kind, 'call'), inArray(draft.status, ['pending', 'sampled']));

export type QueueRow = {
  /** Null for the group of importer drafts, which belong to no job. */
  jobId: number | null;
  feed: string;
  year: number | null;
  /** A daily job's New York day (a backfill job has a year instead). */
  day: string | null;
  status: string | null;
  /** How many mistakes a sent-back job kept; 0 for any other. */
  mistakes: number;
  /** Why a paused job stopped, when the runner left a reason (a model, archive or discovery failure). */
  note: string | null;
  /** The units of the job whose page search kept failing and that were skipped. */
  skipped: SkippedUnit[];
  total: number;
  waiting: number;
  sampledTotal: number;
  sampledReviewed: number;
  sampledWrong: number;
};

export type Overview = {
  jobs: QueueRow[];
  /** Importer drafts (the Congress importer's unmatched_member, unresolved_asset, bad_date, ...): drafts with no job. */
  importer: QueueRow | null;
  /** Filings only the scan reader can read; not reviewable here. */
  unparsedFilings: number;
};

const count = (filter: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${filter})`.mapWith(Number);

/** One row per job and one for importer drafts, with the sampled-review progress and the counts the error rate comes from. */
export async function getOverview(db: Db): Promise<Overview> {
  const isCall = eq(draft.kind, 'call');
  const sums = await db
    .select({
      jobId: draft.jobId,
      total: count(sql`${isCall}`),
      waiting: count(sql`${waiting}`),
      sampledTotal: count(sql`${isCall} and ${draft.sampled}`),
      sampledReviewed: count(sql`${isCall} and ${draft.sampled} and ${draft.wrong} is not null`),
      sampledWrong: count(sql`${isCall} and ${draft.sampled} and ${draft.wrong}`),
    })
    .from(draft)
    .groupBy(draft.jobId);
  const [filings] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(draft)
    .where(and(eq(draft.kind, 'unparsed_filing'), eq(draft.status, 'pending')));

  const empty = { total: 0, waiting: 0, sampledTotal: 0, sampledReviewed: 0, sampledWrong: 0 };
  const byJob = new Map(sums.map((s) => [s.jobId, s]));
  const jobs = await db.select().from(job).orderBy(asc(job.feed), asc(job.year), asc(job.day), asc(job.id));
  const importer = byJob.get(null);
  return {
    jobs: jobs.map((j) => ({
      jobId: j.id,
      feed: j.feed,
      year: j.year,
      day: j.day,
      status: j.status,
      mistakes: j.mistakes?.length ?? 0,
      note: pauseNote(j.cursor),
      skipped: j.skipped,
      ...(byJob.get(j.id) ?? empty),
    })),
    importer: importer && importer.total > 0 ? { ...importer, jobId: null, feed: 'Importer drafts', year: null, day: null, status: null, mistakes: 0, note: null, skipped: [] } : null,
    unparsedFilings: filings.n,
  };
}

/** The note the job runner leaves in a paused job's cursor, if any. */
function pauseNote(cursor: unknown): string | null {
  const note = (cursor as { note?: unknown } | null)?.note;
  return typeof note === 'string' ? note : null;
}

/** The status of a job, or null when there is no such job. */
export async function jobStatus(db: Db | Conn, jobId: number): Promise<string | null> {
  const [row] = await db.select({ status: job.status }).from(job).where(eq(job.id, jobId));
  return row?.status ?? null;
}

export type WaitingDraft = {
  id: number;
  sampled: boolean;
  status: string;
  type: string | null;
  direction: string | null;
  confidence: string | null;
  reason: string | null;
  personName: string | null;
  assetName: string | null;
};

const LIST_LIMIT = 200;

/** The drafts of one job (or, with null, of no job) that can be decided, sampled ones first. */
export function listWaiting(db: Db, jobId: number | null): Promise<WaitingDraft[]> {
  return db
    .select({
      id: draft.id,
      sampled: draft.sampled,
      status: draft.status,
      type: draft.type,
      direction: draft.direction,
      confidence: draft.confidence,
      reason: draft.reason,
      personName: person.name,
      assetName: asset.name,
    })
    .from(draft)
    .leftJoin(person, eq(person.id, draft.personId))
    .leftJoin(asset, eq(asset.id, draft.assetId))
    .where(and(waiting, jobId === null ? isNull(draft.jobId) : eq(draft.jobId, jobId)))
    .orderBy(desc(draft.sampled), asc(draft.id))
    .limit(LIST_LIMIT);
}

/** The next draft to decide in a job (or in no job): a sampled one first, then the lowest id. Null when none is left. */
export async function nextWaitingId(db: Db, jobId: number | null): Promise<number | null> {
  const [next] = await db
    .select({ id: draft.id })
    .from(draft)
    .where(and(waiting, jobId === null ? isNull(draft.jobId) : eq(draft.jobId, jobId)))
    .orderBy(desc(draft.sampled), asc(draft.id))
    .limit(1);
  return next?.id ?? null;
}

export type DraftDetail = {
  draft: typeof draft.$inferSelect;
  source: typeof source.$inferSelect | null;
  personName: string | null;
  assetName: string | null;
  /** Whether it can be decided here. */
  waiting: boolean;
};

export async function getDraftDetail(db: Db, id: number): Promise<DraftDetail | null> {
  const [row] = await db.select().from(draft).where(eq(draft.id, id));
  if (!row) return null;
  const [src] = row.sourceId === null ? [] : await db.select().from(source).where(eq(source.id, row.sourceId));
  const [who] = row.personId === null ? [] : await db.select({ name: person.name }).from(person).where(eq(person.id, row.personId));
  const [what] = row.assetId === null ? [] : await db.select({ name: asset.name }).from(asset).where(eq(asset.id, row.assetId));
  return {
    draft: row,
    source: src ?? null,
    personName: who?.name ?? null,
    assetName: what?.name ?? null,
    waiting: row.kind === 'call' && (row.status === 'pending' || row.status === 'sampled'),
  };
}

export type OpenClaim = {
  callId: number;
  personName: string;
  claimText: string | null;
  deadline: string | null;
  resolutionTest: string | null;
  sourceUrl: string | null;
};

/**
 * Claims whose deadline is before `today` (a New York day, YYYY-MM-DD) and that nobody has resolved, oldest deadline
 * first. A claim with a resolution (a person's, or the deadline rule's own), not scorable or taken down is not waiting
 * for one.
 */
export function listOpenClaims(db: Db, today: string): Promise<OpenClaim[]> {
  return db
    .select({
      callId: call.id,
      personName: person.name,
      claimText: call.claimText,
      deadline: call.deadline,
      resolutionTest: call.resolutionTest,
      sourceUrl: source.url,
    })
    .from(call)
    .innerJoin(person, eq(person.id, call.personId))
    .leftJoin(source, eq(source.id, call.sourceId))
    .where(
      and(eq(call.type, 'claim'), isNull(call.resolution), isNull(call.notScorableReason), isNull(call.takenDownAt), lt(call.deadline, today)),
    )
    .orderBy(asc(call.deadline), asc(call.id));
}

/** What a call says in one line: its claim, or its direction, asset, target and deadline. */
export function describeCall(c: {
  claimText: string | null;
  direction: string | null;
  assetName: string | null;
  targetValue: number | null;
  deadline: string | null;
}): string {
  if (c.claimText) return c.claimText;
  const parts = [c.direction, c.assetName && `on ${c.assetName}`, c.targetValue !== null && `target ${c.targetValue}`, c.deadline && `by ${c.deadline}`];
  return parts.filter((p): p is string => typeof p === 'string' && p !== '').join(' ') || 'No details';
}

/** The flag's columns that pages may read: everything but `visitor`, which only the cap on the flag form uses. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped on purpose
const { visitor: _visitor, ...flagColumns } = getTableColumns(flag);

export type OpenFlag = {
  flagId: number;
  callId: number;
  /** The reporter's email: for admin pages only. */
  email: string | null;
  reason: string;
  personName: string;
  type: string;
  summary: string;
};

/** Open flags on calls that are up, oldest first, each with the call it is about. */
export async function listOpenFlags(db: Db): Promise<OpenFlag[]> {
  const rows = await db
    .select({ flag: flagColumns, call, personName: person.name, assetName: asset.name })
    .from(flag)
    .innerJoin(call, eq(call.id, flag.callId))
    .innerJoin(person, eq(person.id, call.personId))
    .leftJoin(asset, eq(asset.id, call.assetId))
    .where(and(eq(flag.status, 'open'), isNull(call.takenDownAt))) // a flag that slipped in after a take-down waits for a put-back
    .orderBy(asc(flag.id));
  return rows.map((r) => ({
    flagId: r.flag.id,
    callId: r.call.id,
    email: r.flag.email,
    reason: r.flag.reason,
    personName: r.personName,
    type: r.call.type,
    summary: describeCall({ ...r.call, assetName: r.assetName }),
  }));
}

export type FlagDetail = {
  flag: Omit<typeof flag.$inferSelect, 'visitor'>;
  call: typeof call.$inferSelect;
  source: typeof source.$inferSelect | null;
  personName: string;
  assetName: string | null;
  summary: string;
};

/** A flag with its call, whatever its status; null when there is no such flag. */
export async function getFlagDetail(db: Db, flagId: number): Promise<FlagDetail | null> {
  const [row] = await db
    .select({ flag: flagColumns, call, source, personName: person.name, assetName: asset.name })
    .from(flag)
    .innerJoin(call, eq(call.id, flag.callId))
    .innerJoin(person, eq(person.id, call.personId))
    .leftJoin(source, eq(source.id, call.sourceId))
    .leftJoin(asset, eq(asset.id, call.assetId))
    .where(eq(flag.id, flagId));
  if (!row) return null;
  return { ...row, summary: describeCall({ ...row.call, assetName: row.assetName }) };
}

export type AdminCall = {
  call: typeof call.$inferSelect;
  source: typeof source.$inferSelect | null;
  personName: string;
  assetName: string | null;
  summary: string;
  /** Flags nobody has decided yet: taking the call down closes them. */
  openFlags: number;
};

/** A call as the reviewer needs it, taken down or not; null when there is no such call. */
export async function getAdminCall(db: Db, callId: number): Promise<AdminCall | null> {
  const [row] = await db
    .select({ call, source, personName: person.name, assetName: asset.name })
    .from(call)
    .innerJoin(person, eq(person.id, call.personId))
    .leftJoin(source, eq(source.id, call.sourceId))
    .leftJoin(asset, eq(asset.id, call.assetId))
    .where(eq(call.id, callId));
  if (!row) return null;
  const [open] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(flag)
    .where(and(eq(flag.callId, callId), eq(flag.status, 'open')));
  return { ...row, summary: describeCall({ ...row.call, assetName: row.assetName }), openFlags: open.n };
}

export type TakenDownCall = { callId: number; at: Date; reason: string; personName: string };

/** The calls that are taken down, the most recent take-down first. */
export async function listTakenDown(db: Db): Promise<TakenDownCall[]> {
  const rows = await db
    .select({ callId: call.id, at: call.takenDownAt, reason: call.takenDownReason, personName: person.name })
    .from(call)
    .innerJoin(person, eq(person.id, call.personId))
    .where(isNotNull(call.takenDownAt))
    .orderBy(desc(call.takenDownAt), desc(call.id));
  return rows.map((r) => ({ ...r, at: r.at!, reason: r.reason ?? '' }));
}

const KEYS_SHOWN = 10;

/** The queue's line for a job with skipped units, or null when it has none. */
export function skippedLine(row: Pick<QueueRow, 'feed' | 'year' | 'day' | 'skipped'>): string | null {
  const n = row.skipped.length;
  if (n === 0) return null;
  const keys = row.skipped.slice(0, KEYS_SHOWN).map((s) => s.key).join(', ');
  const more = n > KEYS_SHOWN ? ` and ${n - KEYS_SHOWN} more` : '';
  return `${row.feed} ${row.year ?? row.day}: the page search kept failing for ${n} of its people, so they were skipped: ${keys}${more}.`;
}
