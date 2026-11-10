import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import seedrandom from 'seedrandom';
import type { Db } from '../db/client';
import { CallValidationError, type Conn } from '../core/calls';
import type { PersonConfig } from '../core/people';
import { draft, job, reviewLog, source, type JobMistake } from '../db/schema';
import { DraftNotPublishableError, IncompleteDraftError, publishDraft, UnknownPersonError } from './publish';

/** A job passes its spot-check when at most this share of the sampled drafts is wrong (spec 5.4). */
const MAX_ERROR_RATE = 0.05;
/** The share of medium and high drafts that is spot-checked, rounded up. Every low draft is checked. */
const SAMPLE_DENOMINATOR = 10;

/** publishDraft's refusals: they say what is wrong with one draft, so the job goes on without it. */
const REFUSALS = [UnknownPersonError, DraftNotPublishableError, IncompleteDraftError, CallValidationError];

/**
 * The drafts to spot-check: every low draft (and any draft with no known confidence, which is no better), plus ceil(10%)
 * of the medium and high drafts. The same input and seed always give the same ids, whatever order they arrive in:
 * the candidates are sorted, shuffled with the seeded generator and the first n taken. Returns the ids, ascending.
 */
export function selectSample(drafts: { id: number; confidence: string }[], seed: string): number[] {
  const ids = (keep: (confidence: string) => boolean) => drafts.filter((d) => keep(d.confidence)).map((d) => d.id).sort((a, b) => a - b);
  const rest = ids((c) => c === 'medium' || c === 'high');
  const sure = ids((c) => c !== 'medium' && c !== 'high');

  const random = seedrandom(seed);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  const picked = rest.slice(0, Math.ceil(rest.length / SAMPLE_DENOMINATOR));
  return [...sure, ...picked].sort((a, b) => a - b);
}

/**
 * Picks the job's spot-check sample (seeded by the job id) from its pending call drafts, marks them `sampled` and sets
 * the job to `awaiting_review`. Returns how many were sampled. Never samples a second time: a job that already has
 * sampled drafts is left as it is and its count returned. A job already published or returned is left alone too.
 */
export async function markSample(db: Db | Conn, jobId: number): Promise<number> {
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    const row = await lockJob(tx, jobId);
    const [existing] = await tx.select({ n: sql<number>`count(*)`.mapWith(Number) }).from(draft).where(and(eq(draft.jobId, jobId), eq(draft.sampled, true)));
    if (existing.n > 0 || row.status === 'published' || row.status === 'returned') return existing.n;

    const candidates = await tx
      .select({ id: draft.id, confidence: draft.confidence })
      .from(draft)
      .where(and(eq(draft.jobId, jobId), eq(draft.kind, 'call'), eq(draft.status, 'pending')));
    const picked = selectSample(candidates.map((d) => ({ id: d.id, confidence: d.confidence ?? '' })), String(jobId));
    if (picked.length > 0) await tx.update(draft).set({ sampled: true, status: 'sampled' }).where(inArray(draft.id, picked));
    await tx.update(job).set({ status: 'awaiting_review' }).where(eq(job.id, jobId));
    return picked.length;
  });
}

/**
 * Closes a job in `awaiting_review` once its sample is judged, in one transaction. `pending` while any sampled draft
 * is not judged yet (nothing is written). Otherwise the error rate is the wrong share of the sampled drafts, stored on
 * the job. At most 5% wrong: every remaining pending draft is published in id order and the job is `published`; a
 * draft publishDraft refuses (an unlisted person, a missing field) goes to the manual queue instead (sampled, with
 * the reason in its notes) and doesn't count in the rate. Above 5%: the job is `returned`, its wrong drafts are kept in
 * `job.mistakes` and its unpublished drafts are `discarded`. A job already published or returned returns its status
 * unchanged; any other status throws. `people` is passed to publishDraft.
 */
export async function finalizeJob(db: Db | Conn, jobId: number, people?: PersonConfig[]): Promise<'published' | 'returned' | 'pending'> {
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    const { status } = await lockJob(tx, jobId);
    if (status === 'published' || status === 'returned') return status;
    if (status !== 'awaiting_review') throw new Error(`Job ${jobId} is ${status}, not awaiting review; it can't be finalized`);

    const sampled = await tx
      .select({ id: draft.id, wrong: draft.wrong })
      .from(draft)
      .where(and(eq(draft.jobId, jobId), eq(draft.sampled, true)));
    if (sampled.some((d) => d.wrong === null)) return 'pending';
    const wrong = sampled.filter((d) => d.wrong).map((d) => d.id);
    const errorRate = sampled.length === 0 ? 0 : wrong.length / sampled.length;

    if (errorRate <= MAX_ERROR_RATE) {
      await publishRemaining(tx, jobId, people);
      await tx.update(job).set({ status: 'published', errorRate }).where(eq(job.id, jobId));
      return 'published';
    }
    const mistakes = await mistakesOf(tx, wrong);
    await tx.update(draft).set({ status: 'discarded' }).where(and(eq(draft.jobId, jobId), inArray(draft.status, ['pending', 'sampled'])));
    await tx.update(job).set({ status: 'returned', errorRate, mistakes }).where(eq(job.id, jobId));
    return 'returned';
  });
}

async function lockJob(tx: Conn, jobId: number): Promise<typeof job.$inferSelect> {
  const [row] = await tx.select().from(job).where(eq(job.id, jobId)).for('update');
  if (!row) throw new Error(`Job ${jobId} not found`);
  return row;
}

/** Publishes the job's unsampled pending call drafts, lowest id first. A refused one is held for a person to decide. */
async function publishRemaining(tx: Conn, jobId: number, people: PersonConfig[] | undefined): Promise<void> {
  const rest = await tx
    .select({ id: draft.id, agentNotes: draft.agentNotes })
    .from(draft)
    .where(and(eq(draft.jobId, jobId), eq(draft.kind, 'call'), eq(draft.status, 'pending'), eq(draft.sampled, false)))
    .orderBy(asc(draft.id));
  for (const d of rest) {
    try {
      await publishDraft(tx, d.id, people); // a nested transaction: a refusal undoes only this draft
    } catch (err) {
      if (!REFUSALS.some((refusal) => err instanceof refusal)) throw err;
      const note = `Could not be published automatically: ${(err as Error).message}`;
      await tx
        .update(draft)
        .set({ sampled: true, status: 'sampled', agentNotes: d.agentNotes ? `${d.agentNotes}\n${note}` : note })
        .where(eq(draft.id, d.id));
    }
  }
}

/** The fields of a draft a mistake keeps, as the collector wrote them. */
const COLLECTED = ['personId', 'assetId', 'madeAt', 'type', 'direction', 'targetValue', 'deadline', 'claimText', 'resolutionTest', 'claimTopic', 'notScorableReason', 'confidence'] as const;

/**
 * One entry per wrong draft: the latest review decision with its changed fields and note, the quote and the draft's
 * fields as the collector produced them. A fix has overwritten the draft, so its logged `from` values are put back.
 */
async function mistakesOf(tx: Conn, draftIds: number[]): Promise<JobMistake[]> {
  if (draftIds.length === 0) return [];
  const rows = await tx.select().from(draft).where(inArray(draft.id, draftIds)).orderBy(asc(draft.id));
  const sources = await tx.select().from(source).where(inArray(source.id, rows.flatMap((d) => (d.sourceId === null ? [] : [d.sourceId]))));
  const logs = await tx.select().from(reviewLog).where(inArray(reviewLog.draftId, draftIds)).orderBy(desc(reviewLog.id));

  return rows.map((d) => {
    const log = logs.find((l) => l.draftId === d.id); // the latest first
    const { note, ...changes } = (log?.changedFields ?? {}) as Record<string, unknown>;
    const was = (field: string, now: unknown): unknown => {
      const change = changes[field] as { from?: unknown } | undefined;
      return change ? (change.from ?? null) : (now ?? null);
    };
    const excerpt = sources.find((s) => s.id === d.sourceId)?.excerpt;
    return {
      draftId: d.id,
      decision: log?.decision ?? null,
      changedFields: changes,
      note: typeof note === 'string' ? note : null,
      quote: (was('source.excerpt', excerpt) as string | null) ?? null,
      collected: Object.fromEntries(COLLECTED.map((k) => [k, was(k, d[k])])),
    };
  });
}
