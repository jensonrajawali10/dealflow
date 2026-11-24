// Imports House periodic transaction reports as trade calls: lists the filings of a window, reads each PDF and
// stores its rows through insertCall, with everything it can't handle as drafts. No AI is involved.
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';
import { archiveUrl, USER_AGENT } from '../core/archive';
import { insertCall, updateCall, type Conn, type NewCall } from '../core/calls';
import { insertDraft } from '../core/drafts';
import type { Db } from '../db/client';
import { call, changeLog, draft, person, source } from '../db/schema';
import { getBytes, HttpError } from '../prices/providers/http';
import { tradeMadeAt } from '../scoring/threads';
import { isPaperDocId } from './docid';
import { listHouseFilings, parseHousePtr, type HouseFilingRef } from './house';
import { CONGRESS_FROM, matchMember } from './members';
import {
  asDraft,
  HOUSE_OUTLET,
  houseId,
  resolveRow,
  toNewCall,
  type Filing,
  type Normalized,
  type ReviewDraft,
} from './normalize';
import type { ParsedFiling, RawTrade } from './types';

type Person = typeof person.$inferSelect;
export type Chamber = 'house' | 'senate';

/** Everything that reaches the network or the clock, so tests run offline. */
export type ImportDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Archives a filing's URL and returns the snapshot URL; Save Page Now by default. */
  archive?: (url: string) => Promise<string>;
  /** Reads a filing's PDF; parseHousePtr by default. */
  parse?: (pdf: Uint8Array) => Promise<ParsedFiling>;
};

export type ImportSummary = {
  /** Filings in the window. Each is new, already imported, or read again for its retryable drafts. */
  filings: number;
  alreadyImported: number;
  retried: number;
  /** New filings left for a later run because Save Page Now failed; nothing of them is stored or counted. */
  archiveFailed: number;
  /** The same filings by DocID and URL, so a person can tell which ones were never imported. */
  archiveFailedFilings: { docId: string; url: string }[];
  /** New calls stored. */
  calls: number;
  /** Stored calls corrected by an amended row, and withdrawn by a deleted row. */
  amended: number;
  withdrawn: number;
  /** Rows not imported, by reason. */
  skipped: Record<string, number>;
  /** Drafts stored for review, in all and by reason. */
  drafts: number;
  draftReasons: Record<string, number>;
  /** Drafts of an earlier run that a rerun settled: the row is a call now, or is skipped (ruling R2-20). */
  draftsResolved: number;
  /** Filings with no filing date in the Clerk's lists whose stored date is an estimate (ruling R2-16). */
  filingDateEstimated: number;
};

const PAUSE_MS = 1000; // about one request a second to the Clerk's site
const ARCHIVE_GAP_MS = 5000; // between two Save Page Now captures (ruling R2-21)
const ARCHIVE_FAILURES_TO_STOP = 3;
const PDF_TIMEOUT_MS = 120_000;
const FIRST_YEAR = Number(CONGRESS_FROM.slice(0, 4));
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
/** Draft reasons that completing the asset list or the member list can settle (ruling R2-20). */
const RETRY_REASONS = ['unresolved_asset', 'unmatched_member'];

/** The draft reason of an amended or deleted row whose only match is a call a reviewer took down. */
const TAKEN_DOWN_MATCH = 'matches_taken_down_call';
const TAKEN_DOWN_NOTE = 'The call this row amends or withdraws was taken down by a reviewer; nothing was changed.';

export const amendedReason = (docId: string) => `Amended filing ${docId}`;
export const withdrawnReason = (docId: string) => `Withdrawn by filing ${docId}`;

/** Save Page Now gave no snapshot after its retries. The filing is left for a later run. */
class ArchiveFailed extends Error {}

/**
 * Imports the House periodic transaction reports filed from `opts.from` to `opts.to` (YYYY-MM-DD, inclusive).
 *
 * Which filings: the Clerk's lists of each year from the one before `from` (a filing can sit in the previous
 * year's list) to the year of `to`; of those, the filings dated in the window, and the undated ones (only the
 * Clerk's search lists them) of the window's own years. They are imported in filing-date order, undated ones
 * after the dated ones of their year, so a filing comes before one that amends or withdraws its rows.
 *
 * Each filing, once: a filing that already has a stored call or draft, or a change-log entry of its amendment or
 * withdrawal, is skipped from the listing alone (no download, no archiving). A paper filing (by its DocID), a PDF
 * that turns out to be a scan, a PDF the parser can't read and a PDF the Clerk no longer has (404 or 410) each
 * become one `unparsed_filing` draft. Otherwise every row goes through toNewCall: a new row is stored as a call or
 * a draft; an amended row corrects the call it matches (updateCall, reason "Amended filing <DocID>") or is stored
 * as new when it matches none; a deleted row withdraws the call it matches (not-scorable reason `withdrawn`,
 * "Withdrawn by filing <DocID>") or becomes an `unmatched_withdrawal` draft. A row matches the filer's stored
 * House trade calls with the same asset, trade date, direction and owner (ruling R2-3): first one with the row's
 * disclosed range, then the newest; only the calls of the filing it amends when the filing names one. A filing's
 * rows are stored in one transaction, so a filing is stored whole or not at all.
 *
 * Retries (ruling R2-20): a stored filing that still has a pending row draft with reason `unresolved_asset` or
 * `unmatched_member` is read again (one download, no new archiving). Such a row that is a call now is stored and
 * its draft discarded; one that is skipped now has its draft discarded; one that still drafts keeps its draft,
 * with its new reason if that changed. Nothing else of the filing is touched.
 *
 * Archiving (ruling R2-21): a filing is archived once, only when something of it is stored, with at least 5
 * seconds between two captures. A filing Save Page Now fails on is not stored and is left for a later run; three
 * such failures in a row stop the run.
 *
 * Any other network error (after the retries) or a database error stops the import: it throws, and the filings
 * stored before it stay. The Senate is not available yet; asking for it throws before any request.
 */
export async function importCongress(
  db: Db,
  opts: { from: string; to: string; chambers?: Chamber[] },
  deps: ImportDeps = {},
): Promise<ImportSummary> {
  for (const key of ['from', 'to'] as const) {
    if (!ISO_DAY.test(opts[key])) throw new Error(`importCongress: ${key} must be a date as YYYY-MM-DD, got "${opts[key]}"`);
  }
  if (opts.from > opts.to) throw new Error(`importCongress: from ${opts.from} is after to ${opts.to}`);
  const chambers = opts.chambers ?? ['house'];
  if (chambers.includes('senate')) throw new Error('Senate import is not available yet');

  const summary: ImportSummary = {
    filings: 0,
    alreadyImported: 0,
    retried: 0,
    archiveFailed: 0,
    archiveFailedFilings: [],
    calls: 0,
    amended: 0,
    withdrawn: 0,
    skipped: {},
    drafts: 0,
    draftReasons: {},
    draftsResolved: 0,
    filingDateEstimated: 0,
  };
  if (!chambers.includes('house')) return summary;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const capture = deps.archive ?? ((url: string) => archiveUrl(url, fetchImpl, sleep));
  let captures = 0;
  let failedInARow = 0;
  const run: Run = {
    db,
    summary,
    members: await db.select().from(person).where(eq(person.group, 'congress')),
    parse: deps.parse ?? parseHousePtr,
    archive: async (url) => {
      if (captures++ > 0) await sleep(ARCHIVE_GAP_MS);
      try {
        const snapshot = await capture(url);
        failedInARow = 0;
        return snapshot;
      } catch (err) {
        failedInARow++;
        throw new ArchiveFailed(err instanceof Error ? err.message : String(err), { cause: err });
      }
    },
    download: async (ref) => {
      await sleep(PAUSE_MS); // the listing requests came before it
      return getBytes('House Clerk', ref.url, `PTR ${ref.docId}`, {
        fetchFn: fetchImpl,
        sleep,
        headers: { 'User-Agent': USER_AGENT },
        timeoutMs: PDF_TIMEOUT_MS,
      });
    },
  };

  const [fromYear, toYear] = [opts.from, opts.to].map((day) => Number(day.slice(0, 4)));
  const listed = new Map<string, HouseFilingRef>();
  const firstYear = Math.max(FIRST_YEAR, fromYear - 1);
  for (let year = firstYear; year <= toYear; year++) {
    if (year > firstYear) await sleep(PAUSE_MS); // listHouseFilings paces only its own two requests
    for (const ref of await listHouseFilings(year, fetchImpl, sleep)) {
      if (!listed.has(ref.docId)) listed.set(ref.docId, ref);
    }
  }
  const inWindow = [...listed.values()]
    .filter((ref) =>
      ref.filingDate === null ? fromYear <= ref.year && ref.year <= toYear : opts.from <= ref.filingDate && ref.filingDate <= opts.to,
    )
    .sort((a, b) => order(a).localeCompare(order(b)) || a.docId.localeCompare(b.docId));

  summary.filings = inWindow.length;
  for (const ref of inWindow) {
    const pending = await retryableDrafts(db, ref.docId);
    if (pending.length > 0) {
      summary.retried++;
      await retryFiling(run, ref, pending);
    } else if (await alreadyImported(db, ref.docId)) {
      summary.alreadyImported++;
    } else {
      try {
        await importFiling(run, ref);
      } catch (err) {
        if (!(err instanceof ArchiveFailed)) throw err;
        summary.archiveFailed++;
        summary.archiveFailedFilings.push({ docId: ref.docId, url: ref.url });
        if (failedInARow >= ARCHIVE_FAILURES_TO_STOP) {
          throw new Error(
            `Save Page Now failed for ${failedInARow} filings in a row (last: ${err.message}). ` +
              'Nothing of them was stored; run the import again later. ' +
              `Filings left unstored so far: ${summary.archiveFailedFilings.map((f) => f.docId).join(', ')}.`,
            { cause: err },
          );
        }
      }
    }
  }
  return summary;
}

type Run = {
  db: Db;
  summary: ImportSummary;
  members: Person[];
  parse: (pdf: Uint8Array) => Promise<ParsedFiling>;
  /** Paced; throws ArchiveFailed when Save Page Now gives no snapshot. */
  archive: (url: string) => Promise<string>;
  download: (ref: HouseFilingRef) => Promise<Uint8Array>;
};

/** Filing-date order; an undated filing sorts after the dated ones of the year it is listed under. */
const order = (ref: HouseFilingRef) => ref.filingDate ?? `${ref.year}-99`;

const count = (tally: Record<string, number>, reason: string) => {
  tally[reason] = (tally[reason] ?? 0) + 1;
};

/** Whether an external id is one of the filing's rows: `house:<DocID>:<rowIndex>`. */
const isRowOf = (column: typeof call.externalId | typeof draft.externalId, docId: string) =>
  sql`starts_with(${column}, ${`${houseId(docId)}:`})`;

/**
 * Whether an earlier run stored this filing: a call or draft of one of its rows, its filing draft, or a change-log
 * entry of its amendment or withdrawal. A filing is stored whole, so any of these means all of it was. A filing
 * whose rows were all skipped leaves no trace and is read again by the next run, which stores nothing either.
 */
async function alreadyImported(db: Db, docId: string): Promise<boolean> {
  const [aCall] = await db.select({ id: call.id }).from(call).where(isRowOf(call.externalId, docId)).limit(1);
  if (aCall) return true;
  const [aDraft] = await db
    .select({ id: draft.id })
    .from(draft)
    .where(or(eq(draft.externalId, houseId(docId)), isRowOf(draft.externalId, docId)))
    .limit(1);
  if (aDraft) return true;
  const [aChange] = await db
    .select({ id: changeLog.id })
    .from(changeLog)
    .where(inArray(changeLog.reason, [amendedReason(docId), withdrawnReason(docId)]))
    .limit(1);
  return aChange !== undefined;
}

type ReadFiling = { parsed: ParsedFiling } | { unparsed: 'scanned' | 'parse_error' | 'pdf_missing'; note?: string };

/**
 * Downloads and parses a filing. A paper filing (known from its DocID, with no download), a PDF that is a scan, a
 * PDF the parser throws on and a PDF the Clerk answers 404 or 410 for have no rows to read. Any other failed
 * download throws.
 */
async function readFiling(run: Run, ref: HouseFilingRef): Promise<ReadFiling> {
  if (isPaperDocId(ref.docId)) return { unparsed: 'scanned' };
  let pdf: Uint8Array;
  try {
    pdf = await run.download(ref);
  } catch (err) {
    // Gone for good: asking again would fail the same way on every run.
    if (err instanceof HttpError && (err.status === 404 || err.status === 410)) return { unparsed: 'pdf_missing', note: err.message };
    throw err;
  }
  try {
    const parsed = await run.parse(pdf);
    return parsed.scanned ? { unparsed: 'scanned' } : { parsed };
  } catch (err) {
    // Whatever the parser throws is a filing it can't read; a person reads it instead.
    return { unparsed: 'parse_error', note: err instanceof Error ? err.message : String(err) };
  }
}

async function importFiling(run: Run, ref: HouseFilingRef): Promise<void> {
  const { summary } = run;
  const read = await readFiling(run, ref);
  if ('unparsed' in read) return unparsedFiling(run, ref, read.unparsed, read.note);
  const { parsed } = read;

  // A filing whose rows are all skipped stores nothing, so it is not archived either.
  const skips: string[] = [];
  for (const trade of parsed.trades) {
    const resolved = await resolveRow(trade, run.db);
    if ('skip' in resolved) skips.push(resolved.skip);
  }
  if (skips.length === parsed.trades.length) {
    for (const reason of skips) count(summary.skipped, reason);
    return;
  }

  const filing: Filing = {
    url: ref.url,
    archivedUrl: await run.archive(ref.url),
    docId: ref.docId,
    filedOn: filedOn(ref, parsed),
  };
  const rows: { trade: RawTrade; result: Normalized }[] = [];
  for (const trade of parsed.trades) {
    rows.push({ trade, result: await toNewCall(trade, memberFor(run.members, ref, filing.filedOn, trade), filing, run.db) });
  }

  // One transaction: the filing is stored whole or not at all. A failure throws out of the import, so what was
  // counted for a filing that failed is never reported.
  let dated = 0; // rows stored under the filing's date
  const conn: Conn = run.db;
  await conn.transaction(async (tx) => {
    const storeDraft = async (d: ReviewDraft) => {
      await insertDraft(tx, d);
      summary.drafts++;
      count(summary.draftReasons, d.reason);
      dated++;
    };
    for (const { trade, result } of rows) {
      if ('skip' in result) {
        count(summary.skipped, result.skip);
      } else if (trade.status === 'deleted') {
        // A deleted row reports no trade: it is never stored as a call, whatever it normalizes to.
        if ('call' in result && (await withdrawCall(tx, result.call, filing))) summary.withdrawn++;
        else if ('call' in result && (await matchingCall(tx, result.call, filing, null, true)) !== null) {
          await storeDraft(asDraft(result.call, TAKEN_DOWN_MATCH, TAKEN_DOWN_NOTE));
        } else await storeDraft(unmatchedWithdrawal(result));
      } else if ('draft' in result) {
        const amends = trade.status === 'amended' ? { agentNotes: 'This row amends a row reported earlier.' } : {};
        await storeDraft({ ...result.draft, ...amends });
      } else if (trade.status === 'amended' && (await amendCall(tx, result.call, filing, parsed.amendsDocId)) !== null) {
        summary.amended++;
        dated++;
      } else if (trade.status === 'amended' && (await matchingCall(tx, result.call, filing, parsed.amendsDocId, true)) !== null) {
        await storeDraft(asDraft(result.call, TAKEN_DOWN_MATCH, TAKEN_DOWN_NOTE));
      } else {
        await insertCall(tx, result.call);
        summary.calls++;
        dated++;
      }
    }
  });
  if (ref.filingDate === null && dated > 0) summary.filingDateEstimated++;
}

/** The filing's pending row drafts that a rerun retries, with the archived copy their source already has. */
function retryableDrafts(db: Db | Conn, docId: string) {
  const conn: Conn = db;
  return conn
    .select({
      id: draft.id,
      externalId: draft.externalId,
      reason: draft.reason,
      agentNotes: draft.agentNotes,
      archivedUrl: source.archivedUrl,
    })
    .from(draft)
    .innerJoin(source, eq(source.id, draft.sourceId))
    .where(
      and(
        isRowOf(draft.externalId, docId),
        eq(draft.kind, 'call'),
        eq(draft.status, 'pending'),
        inArray(draft.reason, RETRY_REASONS),
        isNotNull(source.archivedUrl), // a call needs an archived copy, and a retry makes no new one
      ),
    )
    .orderBy(asc(draft.id));
}
type RetryableDraft = Awaited<ReturnType<typeof retryableDrafts>>[number];

/**
 * Reads a stored filing again for its retryable drafts (see importCongress) and settles those that can be. Its
 * other rows, calls and drafts are not touched, and nothing is archived: a new call rests on the archived copy
 * of its draft.
 */
async function retryFiling(run: Run, ref: HouseFilingRef, pending: RetryableDraft[]): Promise<void> {
  const { summary } = run;
  const read = await readFiling(run, ref);
  if ('unparsed' in read) return; // it had rows when it was stored; whatever is wrong now, its drafts stay for a person
  const { parsed } = read;
  const date = filedOn(ref, parsed);

  const rows: { d: RetryableDraft; trade: RawTrade; filing: Filing; result: Normalized }[] = [];
  for (const d of pending) {
    const trade = parsed.trades.find((t) => houseId(ref.docId, t.rowIndex) === d.externalId);
    if (!trade || trade.status === 'deleted') continue; // a deleted row is never stored as a call
    const filing: Filing = { url: ref.url, archivedUrl: d.archivedUrl!, docId: ref.docId, filedOn: date };
    rows.push({ d, trade, filing, result: await toNewCall(trade, memberFor(run.members, ref, date, trade), filing, run.db) });
  }

  const conn: Conn = run.db;
  await conn.transaction(async (tx) => {
    const discard = async (d: RetryableDraft, note: string) => {
      const agentNotes = [d.agentNotes, note].filter(Boolean).join(' ');
      await tx.update(draft).set({ status: 'discarded', agentNotes }).where(eq(draft.id, d.id));
      summary.draftsResolved++;
    };
    for (const { d, trade, filing, result } of rows) {
      if ('draft' in result) {
        // Still a draft: it keeps its place. A new reason is recorded, with the filer and asset now known.
        if (result.draft.reason !== d.reason) {
          const { reason, personId = null, assetId = null } = result.draft;
          await tx.update(draft).set({ reason, personId, assetId }).where(eq(draft.id, d.id));
        }
      } else if ('skip' in result) {
        count(summary.skipped, result.skip);
        await discard(d, `On a rerun of the import the row was skipped: ${result.skip}.`);
      } else {
        const [stored] = await tx.select({ id: call.id }).from(call).where(eq(call.externalId, d.externalId!)).limit(1);
        if (stored) continue; // the row is a call already: both are left as they are
        const amended = trade.status === 'amended' ? await amendCall(tx, result.call, filing, parsed.amendsDocId) : null;
        if (amended === null && trade.status === 'amended' && (await matchingCall(tx, result.call, filing, parsed.amendsDocId, true)) !== null) {
          // Its only match is a taken-down call: the row stays a draft, for a person.
          await tx.update(draft).set({ reason: TAKEN_DOWN_MATCH, agentNotes: [d.agentNotes, TAKEN_DOWN_NOTE].filter(Boolean).join(' ') }).where(eq(draft.id, d.id));
        } else if (amended !== null) {
          summary.amended++;
          await discard(d, `Resolved on a rerun of the import: corrected call ${amended}.`);
        } else {
          const id = await insertCall(tx, result.call);
          summary.calls++;
          await discard(d, `Resolved on a rerun of the import: stored as call ${id}.`);
        }
      }
    }
  });
}

/**
 * The filing date, or what stands in for it when only the Clerk's search lists the filing (ruling R2-16): the
 * latest notification date among its rows, else the latest trade date.
 */
function filedOn(ref: HouseFilingRef, parsed: ParsedFiling): string {
  if (ref.filingDate !== null) return ref.filingDate;
  const latest = (days: (string | null)[]) => days.reduce<string | null>((max, d) => (d !== null && (max === null || d > max) ? d : max), null);
  return latest(parsed.trades.map((t) => t.notifiedDate)) ?? latest(parsed.trades.map((t) => t.tradeDate))!;
}

/** The member the Clerk's listing names, serving in the House on `on`; null when none or several fit. */
function memberOf(members: Person[], ref: HouseFilingRef, on: string): Person | null {
  return matchMember(members, {
    last: ref.last,
    first: ref.first,
    state: ref.stateDst.slice(0, 2),
    district: ref.stateDst,
    chamber: 'house',
    on,
  });
}

/**
 * The filer of a row. The listing names the filer with the district at filing, so the filing date comes first; a
 * member who had left by then is found on the trade date.
 */
const memberFor = (members: Person[], ref: HouseFilingRef, date: string, trade: RawTrade) =>
  memberOf(members, ref, date) ?? memberOf(members, ref, trade.tradeDate);

/**
 * One draft for a filing with no rows to read: a scan (Plan 3 reads it), a PDF the parser failed on, or a PDF the
 * Clerk no longer has. A missing PDF is not archived: there is nothing to capture.
 */
async function unparsedFiling(run: Run, ref: HouseFilingRef, reason: 'scanned' | 'parse_error' | 'pdf_missing', note?: string): Promise<void> {
  const filer = `Listed filer: ${ref.last}, ${ref.first} (${ref.stateDst}), filing year ${ref.year}.`;
  const member = ref.filingDate === null ? null : memberOf(run.members, ref, ref.filingDate);
  const archivedUrl = reason === 'pdf_missing' ? undefined : await run.archive(ref.url);
  await insertDraft(run.db, {
    feed: 'congress',
    kind: 'unparsed_filing',
    reason,
    sourceUrl: ref.url,
    confidence: 'low',
    externalId: houseId(ref.docId),
    ...(member ? { personId: member.id } : {}),
    agentNotes: note === undefined ? filer : `${note}\n${filer}`,
    source: {
      ...(archivedUrl === undefined ? {} : { archivedUrl }),
      outlet: HOUSE_OUTLET,
      ...(ref.filingDate === null ? {} : { publishedAt: tradeMadeAt(ref.filingDate) }),
    },
  });
  run.summary.drafts++;
  count(run.summary.draftReasons, reason);
}

/**
 * The stored call a row of another filing amends or withdraws: a House trade call of the same person, asset,
 * trade date, direction and owner (ruling R2-3) that is not withdrawn and does not already rest on this filing
 * (its own rows, or a call an earlier row of it corrected). Of several, one with the row's disclosed range comes
 * first, then the newest. With `amendsDocId`, only that filing's calls. A call a reviewer took down is never a
 * candidate (nothing writes into it); with `takenDown` set, only those are, to tell that apart from no match at all.
 */
async function matchingCall(tx: Conn, c: NewCall, filing: Filing, amendsDocId: string | null = null, takenDown = false): Promise<number | null> {
  if (c.assetId === undefined || c.tradeDate === undefined || c.direction === undefined) return null;
  const [found] = await tx
    .select({ id: call.id })
    .from(call)
    .innerJoin(source, eq(source.id, call.sourceId))
    .where(
      and(
        eq(call.personId, c.personId),
        eq(call.type, 'trade'),
        eq(call.assetId, c.assetId),
        eq(call.tradeDate, c.tradeDate),
        eq(call.direction, c.direction),
        c.owner === undefined ? isNull(call.owner) : eq(call.owner, c.owner),
        sql`starts_with(${call.externalId}, ${amendsDocId === null ? 'house:' : `${houseId(amendsDocId)}:`})`,
        or(isNull(call.notScorableReason), ne(call.notScorableReason, 'withdrawn')),
        ne(source.url, filing.url),
        takenDown ? isNotNull(call.takenDownAt) : isNull(call.takenDownAt),
      ),
    )
    .orderBy(desc(sql`coalesce(${call.amountRange} = ${c.amountRange ?? null}, false)`), desc(call.id))
    .limit(1);
  return found?.id ?? null;
}

/** The draft for a deleted row that withdrew no stored call. */
function unmatchedWithdrawal(result: { call: NewCall } | { draft: ReviewDraft }): ReviewDraft {
  const note = 'This row withdraws a trade reported earlier; it reports no new trade.';
  if ('call' in result) return asDraft(result.call, 'unmatched_withdrawal', note);
  return { ...result.draft, reason: 'unmatched_withdrawal', agentNotes: `${note} Not matched to a call: ${result.draft.reason}.` };
}

/** Corrects the stored call an amended row matches and returns its id; null when it matches none. */
async function amendCall(tx: Conn, c: NewCall, filing: Filing, amendsDocId: string | null): Promise<number | null> {
  const id = await matchingCall(tx, c, filing, amendsDocId);
  if (id === null) return null;
  // The matched fields are equal already; updateCall writes and logs only what differs.
  await updateCall(tx, id, { amountRange: c.amountRange, source: c.source }, amendedReason(filing.docId));
  return id;
}

/** Withdraws the stored call a deleted row matches; false when it matches none. */
async function withdrawCall(tx: Conn, c: NewCall, filing: Filing): Promise<boolean> {
  const id = await matchingCall(tx, c, filing);
  if (id === null) return false;
  await updateCall(tx, id, { notScorableReason: 'withdrawn' }, withdrawnReason(filing.docId));
  return true;
}
