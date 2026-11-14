import { and, eq, gte, isNull, lte, type SQL } from 'drizzle-orm';
import type { Db } from '../db/client';
import { call, draft, person, source } from '../db/schema';
import { insertCall, lockCallWrites, updateCall, type Conn, type NewCall } from '../core/calls';
import { loadPeopleConfig, normalizeName, type PersonConfig } from '../core/people';
import type { CallType } from '../core/types';

/** Calls made this close together (inclusive) are the same call found twice. */
const MERGE_WINDOW_MS = 3 * 24 * 3_600_000;
/** Types whose drafts are merged with an existing call. Trades never are: two identical filing rows are two trades. */
const MERGED_TYPES: readonly CallType[] = ['stance', 'target', 'claim'];
const EARLIER_SOURCE_REASON = 'Earlier source found';

/** The draft names nobody, or someone who is neither on the people list nor a member of Congress. */
export class UnknownPersonError extends Error {}
/** The draft can't be published in its state: it is not a call draft, or it was rejected, discarded or published. */
export class DraftNotPublishableError extends Error {}
/** The draft lacks fields a call needs. `missing` names them (source fields as `source.<name>`). */
export class IncompleteDraftError extends Error {
  constructor(readonly missing: string[], draftId: number) {
    super(`Draft ${draftId} can't be published, it is missing: ${missing.join(', ')}`);
  }
}

type DraftRow = typeof draft.$inferSelect;
type SourceRow = typeof source.$inferSelect;

/**
 * Publishes a draft as a call, in one transaction (or as one step of the caller's): the only way a draft reaches
 * the public `call` table. The draft's person must be a member of Congress or be on the people list (`people`,
 * default config/people.yaml, matched by name and alias). A stance, target or claim draft that matches an existing
 * call (same person, asset and type; same direction, or target value and deadline, or claim topic and deadline;
 * made within 3 days) is merged into it instead: the call with the earlier source wins, and a draft with an earlier
 * source moves the call to its date and source through updateCall. A trade draft is never merged, but one whose
 * external id is already a call returns that call. Sets the draft to `published` with the call's id.
 * Throws, writing nothing, on an unknown or unpublishable draft, an unlisted person or a missing field.
 */
export async function publishDraft(db: Db | Conn, draftId: number, people?: PersonConfig[]): Promise<{ callId: number; merged: boolean }> {
  const conn: Conn = db;
  return conn.transaction(async (tx) => {
    // Serializes with every other call write, so two drafts of one call can't both insert, and the status read below is final.
    await lockCallWrites(tx);
    const [row] = await tx.select().from(draft).where(eq(draft.id, draftId));
    if (!row) throw new DraftNotPublishableError(`Draft ${draftId} not found`);
    assertPublishable(row);
    await assertListed(tx, row, people);
    const fields = callFields(row);
    const src = await draftSource(tx, row);
    const missing = missingFields(row, src);
    if (missing.length > 0) throw new IncompleteDraftError(missing, draftId);
    const newCall = { ...fields, source: sourceOf(src) } as NewCall;

    const existing = await findExisting(tx, newCall);
    let result: { callId: number; merged: boolean };
    if (existing === null) {
      result = { callId: await insertCall(tx, newCall), merged: false };
    } else {
      if (existing.sourcePublishedAt !== null && src.publishedAt! < existing.sourcePublishedAt) {
        await updateCall(tx, existing.id, { madeAt: newCall.madeAt, source: newCall.source }, EARLIER_SOURCE_REASON);
      }
      result = { callId: existing.id, merged: true };
    }
    await tx.update(draft).set({ status: 'published', callId: result.callId }).where(eq(draft.id, draftId));
    return result;
  });
}

function assertPublishable(row: DraftRow): void {
  if (row.kind !== 'call') throw new DraftNotPublishableError(`Draft ${row.id} is a ${row.kind}, not a call`);
  if (['rejected', 'auto_rejected', 'discarded', 'published'].includes(row.status)) {
    throw new DraftNotPublishableError(`Draft ${row.id} is ${row.status} and can't be published`);
  }
}

/** Members of Congress come from the official member list; everyone else must be on the people list. */
async function assertListed(tx: Conn, row: DraftRow, people: PersonConfig[] | undefined): Promise<void> {
  const [who] = row.personId === null ? [] : await tx.select().from(person).where(eq(person.id, row.personId));
  if (!who) throw new UnknownPersonError(`Draft ${row.id} names no person on the people list`);
  if (who.group === 'congress') return;
  const listed = people ?? loadPeopleConfig();
  const names = new Set(listed.flatMap((p) => [p.name, ...p.aliases]).map(normalizeName));
  if (!names.has(normalizeName(who.name))) {
    throw new UnknownPersonError(`Draft ${row.id} names "${who.name}", who is not on the people list`);
  }
}

async function draftSource(tx: Conn, row: DraftRow): Promise<Partial<SourceRow>> {
  if (row.sourceId === null) return {};
  const [src] = await tx.select().from(source).where(eq(source.id, row.sourceId));
  return src ?? {};
}

const orUndefined = <T>(v: T | null): T | undefined => v ?? undefined;

function callFields(row: DraftRow): Partial<Omit<NewCall, 'source'>> {
  return {
    personId: orUndefined(row.personId),
    assetId: orUndefined(row.assetId),
    type: orUndefined(row.type),
    direction: orUndefined(row.direction),
    madeAt: orUndefined(row.madeAt),
    tradeDate: orUndefined(row.tradeDate),
    targetValue: orUndefined(row.targetValue),
    deadline: orUndefined(row.deadline),
    claimText: orUndefined(row.claimText),
    resolutionTest: orUndefined(row.resolutionTest),
    deadlineMoved: row.deadlineMoved,
    notScorableReason: orUndefined(row.notScorableReason),
    externalId: orUndefined(row.externalId),
    owner: orUndefined(row.owner),
    amountRange: orUndefined(row.amountRange),
    claimTopic: orUndefined(row.claimTopic),
  };
}

/** The source as insertCall wants it. A missing outlet stays null in the database (the type asks for a string). */
function sourceOf(s: Partial<SourceRow>): NewCall['source'] {
  return { url: s.url, archivedUrl: s.archivedUrl, outlet: s.outlet, publishedAt: s.publishedAt, excerpt: s.excerpt } as NewCall['source'];
}

/** What insertCall needs and the draft lacks: person is checked before, so it is not here. */
const REQUIRED_BY_TYPE = {
  stance: [],
  trade: [],
  target: ['targetValue', 'deadline'],
  claim: ['claimText', 'resolutionTest', 'deadline'],
} as const satisfies Record<CallType, readonly string[]>;
/** The same for a draft with a not-scorable reason (ruling R3-31): it is shown, never scored, so only a claim's text is needed. */
const REQUIRED_WHEN_NOT_SCORABLE = {
  stance: [],
  trade: [],
  target: [],
  claim: ['claimText'],
} as const satisfies Record<CallType, readonly string[]>;

function missingFields(row: DraftRow, src: Partial<SourceRow>): string[] {
  const blank = (v: unknown) => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
  const missing: string[] = [];
  if (row.type === null) missing.push('type');
  if (row.madeAt === null) missing.push('madeAt');
  if (row.type !== null) {
    const required = blank(row.notScorableReason) ? REQUIRED_BY_TYPE : REQUIRED_WHEN_NOT_SCORABLE;
    for (const k of required[row.type]) if (blank(row[k])) missing.push(k);
  }
  for (const k of ['url', 'archivedUrl', 'excerpt', 'publishedAt'] as const) if (blank(src[k])) missing.push(`source.${k}`);
  return missing;
}

const sameOrNull = <T>(col: Parameters<typeof eq>[0], v: T | undefined): SQL | undefined =>
  v === undefined ? isNull(col) : eq(col, v);

/**
 * The existing call this draft duplicates, or null: for a trade, the call with its external id; for a stance,
 * target or claim, the match made closest in time, then the lowest id. Also returns the call's source date.
 */
async function findExisting(tx: Conn, c: NewCall): Promise<{ id: number; sourcePublishedAt: Date | null } | null> {
  if (c.type === 'trade') {
    if (c.externalId === undefined) return null;
    const [taken] = await tx.select({ id: call.id }).from(call).where(eq(call.externalId, c.externalId)).limit(1);
    return taken ? { id: taken.id, sourcePublishedAt: null } : null;
  }
  if (!MERGED_TYPES.includes(c.type)) return null;
  let same: SQL | undefined;
  if (c.type === 'stance') same = sameOrNull(call.direction, c.direction);
  // A not-scorable target may have no value or deadline, and a not-scorable claim no deadline: none then matches none.
  else if (c.type === 'target') same = and(sameOrNull(call.targetValue, c.targetValue), sameOrNull(call.deadline, c.deadline));
  else if (c.claimTopic !== undefined) same = and(eq(call.claimTopic, c.claimTopic), sameOrNull(call.deadline, c.deadline));
  else return null; // a claim without a topic has nothing to match on
  const near = await tx
    .select({ id: call.id, madeAt: call.madeAt, sourcePublishedAt: source.publishedAt })
    .from(call)
    .leftJoin(source, eq(call.sourceId, source.id))
    .where(
      and(
        eq(call.personId, c.personId),
        sameOrNull(call.assetId, c.assetId),
        eq(call.type, c.type),
        same,
        gte(call.madeAt, new Date(c.madeAt.getTime() - MERGE_WINDOW_MS)),
        lte(call.madeAt, new Date(c.madeAt.getTime() + MERGE_WINDOW_MS)),
      ),
    );
  const apart = (m: Date) => Math.abs(m.getTime() - c.madeAt.getTime());
  near.sort((a, b) => apart(a.madeAt) - apart(b.madeAt) || a.id - b.id);
  return near[0] ?? null;
}
