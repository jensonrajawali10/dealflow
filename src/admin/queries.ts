import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import type { Conn } from '@/core/calls';
import type { Db } from '../db/client';
import { asset, draft, job, person, source } from '../db/schema';

/** Drafts the review queue can decide: call drafts that are pending or sampled. */
const waiting = and(eq(draft.kind, 'call'), inArray(draft.status, ['pending', 'sampled']));

export type QueueRow = {
  /** Null for the group of importer drafts, which belong to no job. */
  jobId: number | null;
  feed: string;
  year: number | null;
  status: string | null;
  /** How many mistakes a sent-back job kept; 0 for any other. */
  mistakes: number;
  /** Why a paused job stopped, when the runner left a reason (a model, archive or discovery failure). */
  note: string | null;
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
  const call = eq(draft.kind, 'call');
  const sums = await db
    .select({
      jobId: draft.jobId,
      total: count(sql`${call}`),
      waiting: count(sql`${waiting}`),
      sampledTotal: count(sql`${call} and ${draft.sampled}`),
      sampledReviewed: count(sql`${call} and ${draft.sampled} and ${draft.wrong} is not null`),
      sampledWrong: count(sql`${call} and ${draft.sampled} and ${draft.wrong}`),
    })
    .from(draft)
    .groupBy(draft.jobId);
  const [filings] = await db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(draft)
    .where(and(eq(draft.kind, 'unparsed_filing'), eq(draft.status, 'pending')));

  const empty = { total: 0, waiting: 0, sampledTotal: 0, sampledReviewed: 0, sampledWrong: 0 };
  const byJob = new Map(sums.map((s) => [s.jobId, s]));
  const jobs = await db.select().from(job).orderBy(asc(job.feed), asc(job.year), asc(job.id));
  const importer = byJob.get(null);
  return {
    jobs: jobs.map((j) => ({
      jobId: j.id,
      feed: j.feed,
      year: j.year,
      status: j.status,
      mistakes: j.mistakes?.length ?? 0,
      note: pauseNote(j.cursor),
      ...(byJob.get(j.id) ?? empty),
    })),
    importer: importer && importer.total > 0 ? { ...importer, jobId: null, feed: 'Importer drafts', year: null, status: null, mistakes: 0, note: null } : null,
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
