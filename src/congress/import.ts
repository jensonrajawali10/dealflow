// Imports House periodic transaction reports as trade calls: lists the filings of a window, reads each PDF and
// stores its rows through insertCall, with everything it can't handle as drafts. No AI is involved.
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { archiveUrl, USER_AGENT } from '../core/archive';
import { insertCall, updateCall, type Conn, type NewCall } from '../core/calls';
import { insertDraft } from '../core/drafts';
import type { Db } from '../db/client';
import { call, changeLog, draft, person, source } from '../db/schema';
import { getBytes } from '../prices/providers/http';
import { tradeMadeAt } from '../scoring/threads';
import { isPaperDocId } from './docid';
import { listHouseFilings, parseHousePtr, type HouseFilingRef } from './house';
import { CONGRESS_FROM, matchMember } from './members';
import { asDraft, HOUSE_OUTLET, houseId, skipReason, toNewCall, type Filing, type Normalized, type ReviewDraft } from './normalize';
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
  /** Filings in the window, and how many of them an earlier run had stored. */
  filings: number;
  alreadyImported: number;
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
  /** Filings with no filing date in the Clerk's lists whose stored date is an estimate (ruling R2-16). */
  filingDateEstimated: number;
};

const PAUSE_MS = 1000; // about one request a second to the Clerk's site
const PDF_TIMEOUT_MS = 120_000;
const FIRST_YEAR = Number(CONGRESS_FROM.slice(0, 4));
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export const amendedReason = (docId: string) => `Amended filing ${docId}`;
export const withdrawnReason = (docId: string) => `Withdrawn by filing ${docId}`;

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
 * that turns out to be a scan and a PDF the parser can't read each become one `unparsed_filing` draft. Otherwise
 * every row goes through toNewCall: a new row is stored as a call or a draft; an amended row corrects the call
 * it matches (updateCall, reason "Amended filing <DocID>") or is stored as new when it matches none; a deleted
 * row withdraws the call it matches (not-scorable reason `withdrawn`, "Withdrawn by filing <DocID>") or becomes
 * an `unmatched_withdrawal` draft. A row matches the filer's stored House trade calls with the same asset, trade
 * date, direction and owner (ruling R2-3), the newest first; only the calls of the filing it amends when the
 * filing names one. A filing's rows are stored in one transaction, so a filing is stored whole or not at all.
 * A filing is archived once, and only when something of it is stored.
 *
 * A network error (after the retries) or a database error stops the import: it throws, and the filings stored
 * before it stay. The Senate is not available yet; asking for it throws before any request.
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
    calls: 0,
    amended: 0,
    withdrawn: 0,
    skipped: {},
    drafts: 0,
    draftReasons: {},
    filingDateEstimated: 0,
  };
  if (!chambers.includes('house')) return summary;

  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const run: Run = {
    db,
    summary,
    members: await db.select().from(person).where(eq(person.group, 'congress')),
    parse: deps.parse ?? parseHousePtr,
    archive: deps.archive ?? ((url) => archiveUrl(url, fetchImpl, sleep)),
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
    if (await alreadyImported(db, ref.docId)) summary.alreadyImported++;
    else await importFiling(run, ref);
  }
  return summary;
}

type Run = {
  db: Db;
  summary: ImportSummary;
  members: Person[];
  parse: (pdf: Uint8Array) => Promise<ParsedFiling>;
  archive: (url: string) => Promise<string>;
  download: (ref: HouseFilingRef) => Promise<Uint8Array>;
};

/** Filing-date order; an undated filing sorts after the dated ones of the year it is listed under. */
const order = (ref: HouseFilingRef) => ref.filingDate ?? `${ref.year}-99`;

const count = (tally: Record<string, number>, reason: string) => {
  tally[reason] = (tally[reason] ?? 0) + 1;
};

/**
 * Whether an earlier run stored this filing: a call or draft of one of its rows, its filing draft, or a change-log
 * entry of its amendment or withdrawal. A filing is stored whole, so any of these means all of it was. A filing
 * whose rows were all skipped leaves no trace and is read again by the next run, which stores nothing either.
 */
async function alreadyImported(db: Db, docId: string): Promise<boolean> {
  const ofRow = (column: typeof call.externalId | typeof draft.externalId) => sql`starts_with(${column}, ${`${houseId(docId)}:`})`;
  const [aCall] = await db.select({ id: call.id }).from(call).where(ofRow(call.externalId)).limit(1);
  if (aCall) return true;
  const [aDraft] = await db
    .select({ id: draft.id })
    .from(draft)
    .where(or(eq(draft.externalId, houseId(docId)), ofRow(draft.externalId)))
    .limit(1);
  if (aDraft) return true;
  const [aChange] = await db
    .select({ id: changeLog.id })
    .from(changeLog)
    .where(inArray(changeLog.reason, [amendedReason(docId), withdrawnReason(docId)]))
    .limit(1);
  return aChange !== undefined;
}

async function importFiling(run: Run, ref: HouseFilingRef): Promise<void> {
  const { summary } = run;
  if (isPaperDocId(ref.docId)) return unparsedFiling(run, ref, 'scanned');
  const pdf = await run.download(ref);
  let parsed: ParsedFiling;
  try {
    parsed = await run.parse(pdf);
  } catch (err) {
    // Whatever the parser throws is a filing it can't read; a person reads it instead.
    return unparsedFiling(run, ref, 'parse_error', err instanceof Error ? err.message : String(err));
  }
  if (parsed.scanned) return unparsedFiling(run, ref, 'scanned');

  if (parsed.trades.every((t) => skipReason(t) !== null)) {
    for (const t of parsed.trades) count(summary.skipped, skipReason(t)!);
    return; // nothing of it is stored, so it is not archived either
  }
  const filing: Filing = {
    url: ref.url,
    archivedUrl: await run.archive(ref.url),
    docId: ref.docId,
    filedOn: ref.filingDate ?? estimatedFilingDate(parsed.trades),
  };
  // The listing names the filer with the district at filing; a member who has left since is found on the trade date.
  const filer = memberOf(run.members, ref, filing.filedOn);
  const rows: { trade: RawTrade; result: Normalized }[] = [];
  for (const trade of parsed.trades) {
    const member = filer ?? memberOf(run.members, ref, trade.tradeDate);
    rows.push({ trade, result: await toNewCall(trade, member, filing, run.db) });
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
        else await storeDraft(unmatchedWithdrawal(result));
      } else if ('draft' in result) {
        const amends = trade.status === 'amended' ? { agentNotes: 'This row amends a row reported earlier.' } : {};
        await storeDraft({ ...result.draft, ...amends });
      } else if (trade.status === 'amended' && (await amendCall(tx, result.call, filing, parsed.amendsDocId))) {
        summary.amended++;
        dated++;
      } else {
        await insertCall(tx, result.call);
        summary.calls++;
        dated++;
      }
    }
  });
  if (ref.filingDate === null && dated > 0) summary.filingDateEstimated++;
}

/**
 * The date that stands in for the filing date of a filing only the Clerk's search lists (ruling R2-16): the
 * latest notification date among its rows, else the latest trade date.
 */
function estimatedFilingDate(trades: RawTrade[]): string {
  const latest = (days: (string | null)[]) => days.reduce<string | null>((max, d) => (d !== null && (max === null || d > max) ? d : max), null);
  return latest(trades.map((t) => t.notifiedDate)) ?? latest(trades.map((t) => t.tradeDate))!;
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

/** One draft for a filing with no rows to read: a scan (Plan 3 reads it) or a PDF the parser failed on. */
async function unparsedFiling(run: Run, ref: HouseFilingRef, reason: 'scanned' | 'parse_error', error?: string): Promise<void> {
  const filer = `Listed filer: ${ref.last}, ${ref.first} (${ref.stateDst}), filing year ${ref.year}.`;
  const member = ref.filingDate === null ? null : memberOf(run.members, ref, ref.filingDate);
  const archivedUrl = await run.archive(ref.url);
  await insertDraft(run.db, {
    feed: 'congress',
    kind: 'unparsed_filing',
    reason,
    sourceUrl: ref.url,
    confidence: 'low',
    externalId: houseId(ref.docId),
    ...(member ? { personId: member.id } : {}),
    agentNotes: error === undefined ? filer : `${error}\n${filer}`,
    source: {
      archivedUrl,
      outlet: HOUSE_OUTLET,
      ...(ref.filingDate === null ? {} : { publishedAt: tradeMadeAt(ref.filingDate) }),
    },
  });
  run.summary.drafts++;
  count(run.summary.draftReasons, reason);
}

/**
 * The newest stored call a row of another filing can amend or withdraw: a House trade call of the same person,
 * asset, trade date, direction and owner (ruling R2-3) that is not withdrawn and does not already rest on this
 * filing (its own rows, or a call an earlier row of it corrected). With `amendsDocId`, only that filing's calls.
 */
async function matchingCall(tx: Conn, c: NewCall, filing: Filing, amendsDocId: string | null = null): Promise<number | null> {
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
      ),
    )
    .orderBy(desc(call.id))
    .limit(1);
  return found?.id ?? null;
}

/** The draft for a deleted row that withdrew no stored call. */
function unmatchedWithdrawal(result: { call: NewCall } | { draft: ReviewDraft }): ReviewDraft {
  const note = 'This row withdraws a trade reported earlier; it reports no new trade.';
  if ('call' in result) return asDraft(result.call, 'unmatched_withdrawal', note);
  return { ...result.draft, reason: 'unmatched_withdrawal', agentNotes: `${note} Not matched to a call: ${result.draft.reason}.` };
}

/** Corrects the stored call an amended row matches; false when it matches none. */
async function amendCall(tx: Conn, c: NewCall, filing: Filing, amendsDocId: string | null): Promise<boolean> {
  const id = await matchingCall(tx, c, filing, amendsDocId);
  if (id === null) return false;
  // The matched fields are equal already; updateCall writes and logs only what differs.
  await updateCall(tx, id, { amountRange: c.amountRange, source: c.source }, amendedReason(filing.docId));
  return true;
}

/** Withdraws the stored call a deleted row matches; false when it matches none. */
async function withdrawCall(tx: Conn, c: NewCall, filing: Filing): Promise<boolean> {
  const id = await matchingCall(tx, c, filing);
  if (id === null) return false;
  await updateCall(tx, id, { notScorableReason: 'withdrawn' }, withdrawnReason(filing.docId));
  return true;
}
