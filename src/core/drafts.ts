import { eq } from 'drizzle-orm';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import type { Db } from '../db/client';
import type * as schema from '../db/schema';
import { draft, source } from '../db/schema';
import type { NewCall } from './calls';
import type { Confidence, DraftKind, Group } from './types';

/**
 * A call that waits for review instead of being published, or a filing that could not be read. It carries
 * whatever call fields are known, and why it needs review. `sourceUrl` is the link its source row is stored
 * under; a `source` adds the archived copy, the outlet, the date and the excerpt.
 */
export type NewDraft = Partial<NewCall> & {
  feed: Group;
  kind: DraftKind;
  reason?: string;
  sourceUrl: string;
  confidence: Confidence;
  jobId?: number;
  agentNotes?: string;
};

/** Call fields the draft table has no column for yet. */
const NOT_STORED = ['deadlineMoved', 'notScorableReason', 'claimTopic'] as const satisfies readonly (keyof NewCall)[];

/**
 * Stores a draft and its source row in one transaction; returns the draft id. A draft never creates a call.
 * Throws, writing nothing, on a blank source link, on an external id another draft has, and on a call field
 * the draft table can't hold (so it is never dropped silently).
 */
export async function insertDraft(db: Db, d: NewDraft): Promise<number> {
  if (d.sourceUrl.trim() === '') throw new Error('A draft needs the URL of its source');
  const notStored = NOT_STORED.filter((k) => d[k] !== undefined);
  if (notStored.length > 0) throw new Error(`A draft can't hold ${notStored.join(', ')}`);
  const conn: PgDatabase<PgQueryResultHKT, typeof schema> = db;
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
      })
      .returning({ id: draft.id });
    return id;
  });
}
