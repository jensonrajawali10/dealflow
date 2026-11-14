import { eq } from 'drizzle-orm';
import type { Db } from '../db/client';
import { asset, draft, person, reviewLog, source } from '../db/schema';
import { isWebUrl, lockCallWrites, type Conn } from '../core/calls';
import type { PersonConfig } from '../core/people';
import { publishDraft } from './publish';

/** The draft can't be reviewed: it doesn't exist, it is not a call draft, or it is not waiting (pending or sampled). */
export class DraftNotReviewableError extends Error {}
/** The decision can't be applied as asked: a fix that changes nothing or names a person that doesn't exist, a bad link. */
export class InvalidReviewError extends Error {}

type DraftRow = typeof draft.$inferSelect;
type SourceRow = typeof source.$inferSelect;

/** Draft fields a reviewer may change. */
const PATCH_FIELDS = [
  'personId',
  'assetId',
  'madeAt',
  'type',
  'direction',
  'targetValue',
  'deadline',
  'claimText',
  'resolutionTest',
  'claimTopic',
  'deadlineMoved',
  'notScorableReason',
  'confidence',
] as const;
const SOURCE_FIELDS = ['outlet', 'excerpt', 'url', 'archivedUrl', 'publishedAt'] as const;
/** Fields that decide how a call is scored: changing one of them means the collector got the call wrong. */
const SCORED_FIELDS: readonly string[] = [
  'personId',
  'assetId',
  'type',
  'madeAt',
  'direction',
  'targetValue',
  'deadline',
  'resolutionTest',
  'deadlineMoved', // it resolves the earlier claims on the topic as false
];

/** What a fix changes: draft fields, and the draft's source under `source`. A field left out (or undefined) stays; null clears it. */
export type ReviewPatch = { [K in (typeof PATCH_FIELDS)[number]]?: DraftRow[K] } & {
  source?: { [K in (typeof SOURCE_FIELDS)[number]]?: SourceRow[K] };
};

type Decision = 'approve' | 'fix' | 'reject';
type Change = { from: unknown; to: unknown };

/**
 * Records a reviewer's decision on a draft waiting for review (kind `call`, status `pending` or `sampled`), in one
 * transaction: a failure, including a refused publish, writes nothing and reaches the caller.
 * - `approve` publishes the draft as it is (wrong = false).
 * - `fix` applies `patch` to the draft and its source, then publishes it. wrong = true when the patch changes a scored
 *   field (person, asset, type, date, direction, target value, deadline, resolution test, deadline moved), else false. A patch that
 *   changes nothing is an error: that is an approval.
 * - `reject` sets status `rejected` and wrong = true; nothing is published.
 * Approving or fixing publishes through publishDraft, which leaves the draft `published`; the decision itself is
 * in review_log.decision. changed_fields holds `{ field: { from, to } }` for a fix (source fields as `source.<name>`),
 * plus `note` when one was given (null when there is neither). `people` is passed through to publishDraft.
 */
export async function reviewDraft(
  db: Db | Conn,
  draftId: number,
  decision: Decision,
  patch?: ReviewPatch,
  note?: string,
  reviewer = 'admin',
  people?: PersonConfig[],
): Promise<void> {
  if (decision !== 'fix' && patch !== undefined) throw new InvalidReviewError(`A ${decision} takes no changes`);
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    // The same lock publishDraft takes: two reviewers can't decide one draft at once.
    await lockCallWrites(tx);
    const [row] = await tx.select().from(draft).where(eq(draft.id, draftId));
    assertReviewable(row, draftId);

    let changes: Record<string, Change> = {};
    let wrong = decision === 'reject';
    if (decision === 'fix') {
      changes = await applyFix(tx, row, patch ?? {});
      wrong = Object.keys(changes).some((k) => SCORED_FIELDS.includes(k));
    }
    await tx
      .update(draft)
      .set(decision === 'reject' ? { status: 'rejected', wrong } : { wrong })
      .where(eq(draft.id, draftId));
    if (decision !== 'reject') await publishDraft(tx, draftId, people);

    const trimmed = note?.trim();
    const logged = { ...changes, ...(trimmed ? { note: trimmed } : {}) };
    await tx.insert(reviewLog).values({
      draftId,
      reviewer,
      decision,
      changedFields: Object.keys(logged).length > 0 ? logged : null,
    });
  });
}

function assertReviewable(row: DraftRow | undefined, draftId: number): asserts row is DraftRow {
  if (!row) throw new DraftNotReviewableError(`Draft ${draftId} not found`);
  if (row.kind !== 'call') throw new DraftNotReviewableError(`Draft ${draftId} is a ${row.kind}, which can't be reviewed here`);
  if (row.status !== 'pending' && row.status !== 'sampled') {
    throw new DraftNotReviewableError(`Draft ${draftId} is ${row.status}, not waiting for review`);
  }
}

const same = (a: unknown, b: unknown): boolean => {
  const x = a ?? null;
  const y = b ?? null;
  if (x instanceof Date && y instanceof Date) return x.getTime() === y.getTime();
  // The form trims what it sends, so a stored value with stray spaces is not changed by being sent back.
  return typeof x === 'string' && typeof y === 'string' ? x.trim() === y.trim() : x === y;
};
const asLogged = (v: unknown): unknown => (v instanceof Date ? v.toISOString() : (v ?? null));

/** Validates the patch, writes the changed fields to the draft and its source, and returns them as { from, to }. */
async function applyFix(tx: Conn, row: DraftRow, patch: ReviewPatch): Promise<Record<string, Change>> {
  const unknown = Object.keys(patch).filter((k) => k !== 'source' && !(PATCH_FIELDS as readonly string[]).includes(k));
  if (unknown.length > 0) throw new InvalidReviewError(`A fix can't change ${unknown.join(', ')}`);
  const sourcePatch = patch.source ?? {};
  const unknownSource = Object.keys(sourcePatch).filter((k) => !(SOURCE_FIELDS as readonly string[]).includes(k));
  if (unknownSource.length > 0) throw new InvalidReviewError(`A fix can't change source ${unknownSource.join(', ')}`);

  const changes: Record<string, Change> = {};
  const set: Record<string, unknown> = {};
  for (const k of PATCH_FIELDS) {
    const to = patch[k];
    if (to === undefined || same(row[k], to)) continue;
    changes[k] = { from: asLogged(row[k]), to: asLogged(to) };
    set[k] = to;
  }
  if (typeof set.personId === 'number') await assertExists(tx, person, set.personId, 'person');
  if (typeof set.assetId === 'number') await assertExists(tx, asset, set.assetId, 'asset');

  const [src] = row.sourceId === null ? [] : await tx.select().from(source).where(eq(source.id, row.sourceId));
  const sourceSet: Record<string, unknown> = {};
  for (const k of SOURCE_FIELDS) {
    const to = sourcePatch[k];
    if (to === undefined) continue;
    if (!src) throw new InvalidReviewError(`Draft ${row.id} has no source to change`);
    if (same(src[k], to)) continue;
    changes[`source.${k}`] = { from: asLogged(src[k]), to: asLogged(to) };
    sourceSet[k] = to;
  }
  if (typeof sourceSet.url === 'string' && !isWebUrl(sourceSet.url)) {
    throw new InvalidReviewError('The source URL must be an http or https link');
  }
  if (sourceSet.url === null) throw new InvalidReviewError('A source needs its URL');
  if (typeof sourceSet.archivedUrl === 'string' && !isWebUrl(sourceSet.archivedUrl)) {
    throw new InvalidReviewError('The archived URL must be an http or https link');
  }

  if (Object.keys(changes).length === 0) throw new InvalidReviewError('The fix changes nothing; approve the draft instead');
  if (Object.keys(set).length > 0) await tx.update(draft).set(set).where(eq(draft.id, row.id));
  if (Object.keys(sourceSet).length > 0 && src) await tx.update(source).set(sourceSet).where(eq(source.id, src.id));
  return changes;
}

async function assertExists(tx: Conn, table: typeof person | typeof asset, id: number, what: string): Promise<void> {
  const [found] = await tx.select({ id: table.id }).from(table).where(eq(table.id, id));
  if (!found) throw new InvalidReviewError(`No ${what} has id ${id}`);
}
