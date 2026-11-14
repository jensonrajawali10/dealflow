import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { draft, source } from '../db/schema';
import type { Conn, NewCall, NewSource } from './calls';
import type { Confidence, DraftKind, DraftStatus, Group } from './types';

/**
 * A call that waits for review instead of being published, or a filing that could not be read. It carries
 * whatever call fields are known, and why it needs review. `sourceUrl` is the link its source row is stored
 * under; a `source` adds what is known of the archived copy, the outlet, the date and the excerpt (a filing that
 * could not be read has no excerpt, and may have no date).
 */
export type NewDraft = Partial<Omit<NewCall, 'source'>> & {
  source?: Partial<NewSource>;
  feed: Group;
  kind: DraftKind;
  reason?: string;
  sourceUrl: string;
  confidence: Confidence;
  jobId?: number;
  agentNotes?: string;
  /** `pending` when left out. The AI collector stores a quote it could not find on the page as `auto_rejected`. */
  status?: DraftStatus;
  /** The part of the fetched source text around the quote (about 300 characters). */
  fetchedTextSnippet?: string;
};

/** Call fields the draft table has no column for: a claim is resolved after it is published, never as a draft. */
const NOT_STORED = ['resolution'] as const satisfies readonly (keyof NewCall)[];

/**
 * Stores a draft and its source row in one transaction; returns the draft id. A draft never creates a call.
 * Throws, writing nothing, on a blank source link, on an external id another draft has, and on a call field
 * the draft table can't hold (so it is never dropped silently). Inside a caller's transaction it is one step of it.
 */
export async function insertDraft(db: Db | Conn, d: NewDraft): Promise<number> {
  if (d.sourceUrl.trim() === '') throw new Error('A draft needs the URL of its source');
  const notStored = NOT_STORED.filter((k) => d[k] !== undefined);
  if (notStored.length > 0) throw new Error(`A draft can't hold ${notStored.join(', ')}`);
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    if (d.externalId !== undefined) {
      const [taken] = await tx.select({ id: draft.id }).from(draft).where(eq(draft.externalId, d.externalId)).limit(1);
      if (taken) throw new Error(`externalId "${d.externalId}" is already used by draft ${taken.id}`);
    }
    const [{ id: sourceId }] = await tx
      .insert(source)
      .values({
        url: d.sourceUrl,
        archivedUrl: d.source?.archivedUrl,
        outlet: d.source?.outlet,
        publishedAt: d.source?.publishedAt,
        excerpt: d.source?.excerpt,
      })
      .returning({ id: source.id });
    const [{ id }] = await tx
      .insert(draft)
      .values({
        jobId: d.jobId,
        personId: d.personId,
        assetId: d.assetId,
        madeAt: d.madeAt,
        type: d.type,
        direction: d.direction,
        targetValue: d.targetValue,
        deadline: d.deadline,
        claimText: d.claimText,
        resolutionTest: d.resolutionTest,
        deadlineMoved: d.deadlineMoved,
        sourceId,
        confidence: d.confidence,
        agentNotes: d.agentNotes,
        kind: d.kind,
        reason: d.reason,
        feed: d.feed,
        externalId: d.externalId,
        owner: d.owner,
        amountRange: d.amountRange,
        tradeDate: d.tradeDate,
        notScorableReason: d.notScorableReason,
        claimTopic: d.claimTopic,
        status: d.status,
        fetchedTextSnippet: d.fetchedTextSnippet,
      })
      .returning({ id: draft.id });
    return id;
  });
}
