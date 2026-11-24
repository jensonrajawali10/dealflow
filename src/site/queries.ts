import { format, parseISO, subDays, subMonths } from 'date-fns';
import { and, asc, count, desc, eq, gt, inArray, isNotNull, isNull, max, min, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import {
  asset,
  call,
  changeLog,
  flag,
  outcome,
  person,
  personStats,
  portfolioDaily,
  prices,
  source,
} from '../db/schema';
import type { Group, NotScorableReason, Verdict } from '../core/types';
import { nyDate } from '../prices/calendar';
import type { PortfolioDay } from '../scoring/portfolio';
import { rankLeaderboard, type PersonStats } from '../scoring/stats';
import { headlineStats, type HeadlineStats } from './display';

// Reads for the public pages. The site reads only what the scorer and the call writers stored; it computes nothing
// that the scorer owns. Flag emails never leave this module: pages get only whether a call has an open flag.

/** A verdict as the site shows it: the scorer's verdict, the rule it was judged under, and why it can't be scored. */
export type VerdictView = { verdict: Verdict; rule: number | null; reason: NotScorableReason | null };

type CallRow = typeof call.$inferSelect;
type OutcomeRow = typeof outcome.$inferSelect;
type JoinedCall = {
  call: CallRow;
  asset: typeof asset.$inferSelect | null;
  source: typeof source.$inferSelect | null;
  outcome: OutcomeRow | null;
};

export type PersonView = typeof person.$inferSelect;
export type PersonStatsView = typeof personStats.$inferSelect;
export type AssetView = { id: number; name: string; ticker: string | null; type: (typeof asset.$inferSelect)['type'] };
export type SourceView = {
  url: string;
  archivedUrl: string | null;
  outlet: string | null;
  publishedAt: Date | null;
  excerpt: string | null;
  /** False once the link checker found the URL gone: the page then shows only the archived copy. */
  linkOk: boolean;
};
/** Another call, as a link to it: enough to name it and show its verdict. */
export type CallLink = Pick<CallRow, 'id' | 'madeAt' | 'type' | 'direction' | 'targetValue' | 'deadline' | 'claimText'> & {
  verdict: VerdictView;
};
export type CallView = {
  call: CallRow;
  asset: AssetView | null;
  source: SourceView | null;
  outcome: OutcomeRow | null;
  verdict: VerdictView;
  /** The call before it in its thread: its previous_call_id (ruling R9e). */
  before: CallLink | null;
  /** The call after it: the one whose previous_call_id is this call. */
  after: CallLink | null;
  /** For a reaffirm, the call it reaffirms, whose verdict it carries (ruling R5d). */
  reaffirms: CallLink | null;
  /** Someone flagged the call and no reviewer has decided yet: it shows "Under review". */
  openFlag: boolean;
};
/** A raw close (`close`, as price charts show it). */
export type PricePoint = { date: string; close: number };
/** A person's calls on one asset, newest first, with the asset's prices for its chart. Claims have no asset. */
export type ThreadView = {
  asset: AssetView | null;
  calls: CallView[];
  /** Thinned (see loadChartPrices); empty for a thread without a chart. */
  prices: PricePoint[];
  /** Whether the page draws a chart for it: one of the CHART_LIMIT asset threads with the most recent calls. */
  charted: boolean;
};
export type PersonPage = {
  person: PersonView;
  /** Null until the scorer has written the person's row. */
  stats: PersonStatsView | null;
  /** The follow-the-calls portfolio, oldest day first. */
  portfolio: PortfolioDay[];
  latestCalls: CallView[];
  /** Newest first: by each thread's latest call. */
  threads: ThreadView[];
};
export type ChangeLogEntry = Pick<
  typeof changeLog.$inferSelect,
  'changedAt' | 'field' | 'oldValue' | 'newValue' | 'reason'
>;
export type CallPage = CallView & {
  person: PersonView;
  /** The calls in its thread, oldest first; just the call itself when it has no thread. */
  thread: CallLink[];
  /** Every correction since it was published, oldest first. */
  changeLog: ChangeLogEntry[];
};

/** What the page of a call that was taken down shows: when, and the reason a reviewer gave. Nothing of the call. */
export type TakenDownPage = { takenDown: { at: Date; reason: string } };

/** The leaderboards, in the order the site lists them. */
export const BOARDS = ['overall', 'tv', 'strategist', 'congress', 'ceo'] as const;
export type Board = (typeof BOARDS)[number];

/** Whether a URL segment names a board; anything else is a 404. */
export const isBoard = (value: string): value is Board => (BOARDS as readonly string[]).includes(value);

export type LeaderboardRow = {
  rank: number;
  person: PersonView;
  stats: PersonStatsView;
  /** What the row may show (ruling R7a): a yearly rate only for a portfolio spanning a year. */
  headline: HeadlineStats;
};
/** One side of the compare page: the person, their stats (null until scored) and what their headline may show. */
export type CompareSide = { person: PersonView; stats: PersonStatsView | null; headline: HeadlineStats };
export type PersonLink = Pick<PersonView, 'id' | 'slug' | 'name' | 'group'>;
export type PersonCall = CallView & { person: PersonLink };
export type AssetPage = { asset: AssetView; calls: PersonCall[] };

export type FlagInput = { callId: number; email: string; reason: string };
/** `visitor`: the salted hash of who is sending (null when it cannot be told: no per-visitor cap then). `now` is for tests. */
export type FlagContext = { visitor?: string | null; now?: Date };
/**
 * `values` is what the person typed, filled in by the server action so a rejected form keeps it. It goes back only to
 * the person who submitted it, in the action's response; it must never be rendered into a shared or cached page.
 */
export type FlagResult =
  | { ok: true; message?: string }
  | { ok: false; field: 'email' | 'reason' | 'call' | 'limit'; error: string; values?: { email: string; reason: string } };

const LATEST_CALLS = 5;
/** A thread's price chart starts this many months before its first call. */
const CHART_LEAD_MONTHS = 1;
/** A person page draws price charts for this many asset threads: the ones with the most recent calls. */
export const CHART_LIMIT = 30;
/** Charts show every trading day of this many recent days; before that, the last trading day of each week. */
const DAILY_DAYS = 365;
/** The caps on the public flag form. All the numbers are here and nowhere else. */
export const FLAG_LIMIT = {
  /** Open flags on one call; a further flag is not stored. */
  perCall: 3,
  /** Flags one visitor can have stored in the window. */
  perVisitor: 5,
  windowHours: 24,
} as const;
/** Any fixed number: one transaction at a time takes this lock, so two flags cannot both slip under a cap. */
const FLAG_LOCK_KEY = 7_203_002;
const FLAG_REASON_MIN = 10;
const FLAG_REASON_MAX = 2000;
const EMAIL_MAX = 254;
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
/** Ids are Postgres `serial` (int4) columns. */
const MAX_ROW_ID = 2_147_483_647;

/** Whether a value can be a row id; anything else can't match a call, so it isn't sent to the database. */
const isRowId = (id: unknown): id is number => Number.isInteger(id) && (id as number) > 0 && (id as number) <= MAX_ROW_ID;

/** Everything the person page shows, or null for an unknown slug. */
export async function getPersonPage(db: Db, slug: string, today: string = nyDate(new Date())): Promise<PersonPage | null> {
  const [p] = await db.select().from(person).where(eq(person.slug, slug));
  if (!p) return null;
  const [stats] = await db.select().from(personStats).where(eq(personStats.personId, p.id));
  const portfolio = await db
    .select({
      date: portfolioDaily.date,
      value: portfolioDaily.value,
      benchmarkValue: portfolioDaily.benchmarkValue,
      inverseValue: portfolioDaily.inverseValue,
    })
    .from(portfolioDaily)
    .where(eq(portfolioDaily.personId, p.id))
    .orderBy(asc(portfolioDaily.date));
  const ofPerson = eq(call.personId, p.id);
  const views = await toViews(db, await joinedCalls(db, ofPerson), await openFlagged(db, ofPerson));

  const threads = new Map<number | null, ThreadView>();
  for (const v of views) {
    const key = v.asset?.id ?? null;
    const thread = threads.get(key) ?? { asset: v.asset, calls: [], prices: [], charted: false };
    thread.calls.push(v);
    threads.set(key, thread);
  }
  await attachPrices(db, [...threads.values()], today);
  return {
    person: p,
    stats: stats ?? null,
    portfolio,
    latestCalls: views.slice(0, LATEST_CALLS),
    threads: [...threads.values()],
  };
}

/**
 * The people on a board, best first (ruling R11a): the scorer's eligible rows for the board, ranked by
 * `rankLeaderboard`, each with the headline the person page would show.
 */
export async function getLeaderboard(db: Db, board: Board): Promise<LeaderboardRow[]> {
  const rows = await db
    .select({ person, stats: personStats })
    .from(personStats)
    .innerJoin(person, eq(person.id, personStats.personId));
  const byId = new Map(rows.map((r) => [r.stats.personId, r]));
  const ranked = rankLeaderboard(
    rows.map((r): PersonStats => ({ ...r.stats, spanDays: r.stats.spanDays ?? 0 })),
    board,
  );
  const ends = await portfolioEnds(
    db,
    ranked.map((s) => s.personId),
  );
  return ranked.map((s, i) => {
    const row = byId.get(s.personId)!;
    return { rank: i + 1, person: row.person, stats: row.stats, headline: headlineStats(row.stats, ends.get(s.personId) ?? []) };
  });
}

/** Two people for the compare page; a side is null when its slug matches no one. */
export async function getCompare(
  db: Db,
  slugA: string,
  slugB: string,
): Promise<{ a: CompareSide | null; b: CompareSide | null }> {
  const found = await db
    .select({ person, stats: personStats })
    .from(person)
    .leftJoin(personStats, eq(personStats.personId, person.id))
    .where(inArray(person.slug, [slugA, slugB]));
  const ends = await portfolioEnds(
    db,
    found.map((r) => r.person.id),
  );
  const side = (slug: string): CompareSide | null => {
    const r = found.find((f) => f.person.slug === slug);
    return r ? { person: r.person, stats: r.stats, headline: headlineStats(r.stats, ends.get(r.person.id) ?? []) } : null;
  };
  return { a: side(slugA), b: side(slugB) };
}

/** Everyone, by name: the compare page's pickers. */
export function listPeople(db: Db): Promise<PersonLink[]> {
  return db
    .select({ id: person.id, slug: person.slug, name: person.name, group: person.group })
    .from(person)
    .orderBy(asc(person.name), asc(person.id));
}

/** Every call on an asset, newest first, each with who made it; null for an unknown id. */
export async function getAssetPage(db: Db, id: number): Promise<AssetPage | null> {
  const [a] = isRowId(id) ? await db.select().from(asset).where(eq(asset.id, id)) : [];
  if (!a) return null;
  const onAsset = eq(call.assetId, id);
  const views = await toViews(db, await joinedCalls(db, onAsset), await openFlagged(db, onAsset));
  return {
    asset: { id: a.id, name: a.name, ticker: a.ticker, type: a.type },
    calls: await withPeople(db, views),
  };
}

/** The newest calls across everyone, for the home page. */
export async function getLatestCalls(db: Db, limit: number): Promise<PersonCall[]> {
  const rows = await joinedCalls(db, undefined, limit);
  if (rows.length === 0) return [];
  const shown = new Set(rows.map((r) => r.call.id));
  const flagged = await openFlagged(db, inArray(call.id, [...shown]));
  // A reaffirm shows the verdict of the call it reaffirms, which may not be among the newest.
  const reaffirmed = rows.flatMap((r) => (r.call.reaffirmsCallId === null ? [] : [r.call.reaffirmsCallId]));
  const extra = reaffirmed.length === 0 ? [] : await joinedCalls(db, inArray(call.id, reaffirmed));
  const views = await toViews(db, [...rows, ...extra.filter((r) => !shown.has(r.call.id))], flagged);
  return withPeople(
    db,
    views.filter((v) => shown.has(v.call.id)),
  );
}

/**
 * What the public call address answers: the call page, only the notice for a call a reviewer took down, or null for
 * an unknown id. A taken-down call is not read beyond its date and reason, so nothing else of it can reach the page,
 * its title or the browser.
 */
export async function getPublicCall(db: Db, id: number): Promise<CallPage | TakenDownPage | null> {
  const [self] = await db
    .select({ at: call.takenDownAt, reason: call.takenDownReason })
    .from(call)
    .where(eq(call.id, id));
  if (!self) return null;
  if (self.at !== null) return { takenDown: { at: self.at, reason: self.reason ?? '' } };
  return getCallPage(db, id);
}

/** Everything the call page shows, or null for an unknown id and for a call that was taken down (see getPublicCall). */
export async function getCallPage(db: Db, id: number): Promise<CallPage | null> {
  const [self] = await db.select().from(call).where(and(eq(call.id, id), isNull(call.takenDownAt)));
  if (!self) return null;
  const linked = [id, self.previousCallId, self.reaffirmsCallId].filter((x): x is number => x !== null);
  const related = or(
    inArray(call.id, linked),
    eq(call.previousCallId, id),
    self.threadId === null ? undefined : eq(call.threadId, self.threadId),
  );
  const views = await toViews(db, await joinedCalls(db, related), await openFlagged(db, eq(call.id, id)));
  const view = views.find((v) => v.call.id === id)!;
  const [p] = await db.select().from(person).where(eq(person.id, self.personId));
  const changes = await db
    .select({
      changedAt: changeLog.changedAt,
      field: changeLog.field,
      oldValue: changeLog.oldValue,
      newValue: changeLog.newValue,
      reason: changeLog.reason,
    })
    .from(changeLog)
    .where(eq(changeLog.callId, id))
    .orderBy(asc(changeLog.changedAt), asc(changeLog.id));
  const inThread = self.threadId === null ? [view] : views.filter((v) => v.call.threadId === self.threadId);
  return { ...view, person: p, thread: inThread.reverse().map(toLink), changeLog: changes };
}

/**
 * Stores a reader's flag as an open flag, which puts the call under review. Checks, in this order: the email's shape
 * and that the reason has at least 10 characters (both trimmed); that the call exists; that this visitor has fewer
 * than 5 flags stored in the last 24 hours (skipped without a visitor); that the call has fewer than 3 open flags
 * (otherwise nothing is stored and the answer is a thank-you). On a problem it writes nothing. The check and the
 * insert run in one transaction.
 */
export async function submitFlag(db: Db, input: FlagInput, context: FlagContext = {}): Promise<FlagResult> {
  const email = input.email.trim();
  const reason = input.reason.trim();
  if (email.length > EMAIL_MAX || !EMAIL.test(email)) {
    return { ok: false, field: 'email', error: 'Enter a valid email address.' };
  }
  if (reason.length < FLAG_REASON_MIN) {
    return { ok: false, field: 'reason', error: `Give a reason of at least ${FLAG_REASON_MIN} characters.` };
  }
  if (reason.length > FLAG_REASON_MAX) {
    return { ok: false, field: 'reason', error: `Keep the reason to ${FLAG_REASON_MAX.toLocaleString('en-US')} characters.` };
  }
  const callId = input.callId;
  if (!isRowId(callId)) return { ok: false, field: 'call', error: 'This call does not exist.' };
  const visitor = context.visitor || null;
  const now = context.now ?? new Date();
  const since = new Date(now.getTime() - FLAG_LIMIT.windowHours * 3_600_000);
  return db.transaction(async (tx): Promise<FlagResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(${FLAG_LOCK_KEY})`);
    const [found] = await tx.select({ id: call.id }).from(call).where(and(eq(call.id, callId), isNull(call.takenDownAt)));
    if (!found) return { ok: false, field: 'call', error: 'This call does not exist.' };
    if (visitor) {
      const [mine] = await tx.select({ n: count() }).from(flag).where(and(eq(flag.visitor, visitor), gt(flag.createdAt, since)));
      if (mine.n >= FLAG_LIMIT.perVisitor) {
        return { ok: false, field: 'limit', error: 'You have sent several flags today. Please try again tomorrow.' };
      }
    }
    const [open] = await tx.select({ n: count() }).from(flag).where(and(eq(flag.callId, callId), eq(flag.status, 'open')));
    if (open.n >= FLAG_LIMIT.perCall) return { ok: true, message: 'This call is already under review. Thank you.' };
    await tx.insert(flag).values({ callId, email, reason, visitor, createdAt: now });
    return { ok: true };
  });
}

/** Calls with their asset, source and outcome, newest first: by made_at, then id. */
function joinedCalls(db: Db, where: SQL | undefined, limit?: number): Promise<JoinedCall[]> {
  const query = db
    .select({ call, asset, source, outcome })
    .from(call)
    .leftJoin(asset, eq(asset.id, call.assetId))
    .leftJoin(source, eq(source.id, call.sourceId))
    .leftJoin(outcome, eq(outcome.callId, call.id))
    .where(and(isNull(call.takenDownAt), where)) // a call that was taken down is on no list
    .orderBy(desc(call.madeAt), desc(call.id))
    .$dynamic();
  return limit === undefined ? query : query.limit(limit);
}

/** Adds the person who made each call, keeping the order. */
async function withPeople(db: Db, views: CallView[]): Promise<PersonCall[]> {
  const ids = [...new Set(views.map((v) => v.call.personId))];
  if (ids.length === 0) return [];
  const people = await db
    .select({ id: person.id, slug: person.slug, name: person.name, group: person.group })
    .from(person)
    .where(inArray(person.id, ids));
  const byId = new Map(people.map((p) => [p.id, p]));
  return views.map((v) => ({ ...v, person: byId.get(v.call.personId)! }));
}

/**
 * Each person's first and last portfolio day (the two days `headlineStats` reads), oldest first; a person without
 * a portfolio has no entry. Loads two rows per person instead of the whole history.
 */
async function portfolioEnds(db: Db, personIds: number[]): Promise<Map<number, PortfolioDay[]>> {
  const out = new Map<number, PortfolioDay[]>();
  if (personIds.length === 0) return out;
  const spans = await db
    .select({ personId: portfolioDaily.personId, first: min(portfolioDaily.date), last: max(portfolioDaily.date) })
    .from(portfolioDaily)
    .where(inArray(portfolioDaily.personId, personIds))
    .groupBy(portfolioDaily.personId);
  if (spans.length === 0) return out;
  const dates = [...new Set(spans.flatMap((s) => [s.first!, s.last!]))];
  const rows = await db
    .select({
      personId: portfolioDaily.personId,
      date: portfolioDaily.date,
      value: portfolioDaily.value,
      benchmarkValue: portfolioDaily.benchmarkValue,
      inverseValue: portfolioDaily.inverseValue,
    })
    .from(portfolioDaily)
    .where(
      and(
        inArray(
          portfolioDaily.personId,
          spans.map((s) => s.personId),
        ),
        inArray(portfolioDaily.date, dates),
      ),
    )
    .orderBy(asc(portfolioDaily.date));
  for (const s of spans) {
    const days = rows.filter((r) => r.personId === s.personId && (r.date === s.first || r.date === s.last));
    out.set(
      s.personId,
      days.map((d) => ({ date: d.date, value: d.value, benchmarkValue: d.benchmarkValue, inverseValue: d.inverseValue })),
    );
  }
  return out;
}

/** The previous call of every call that was taken down, by id: how a link to the call before steps over it. */
async function takenDownPrevious(db: Db): Promise<Map<number, number | null>> {
  const rows = await db.select({ id: call.id, previous: call.previousCallId }).from(call).where(isNotNull(call.takenDownAt));
  return new Map(rows.map((r) => [r.id, r.previous]));
}

/** Ids of the calls matching `where` that have an open flag. */
async function openFlagged(db: Db, where: SQL): Promise<Set<number>> {
  const rows = await db
    .selectDistinct({ callId: flag.callId })
    .from(flag)
    .innerJoin(call, eq(call.id, flag.callId))
    .where(and(eq(flag.status, 'open'), where));
  return new Set(rows.map((r) => r.callId));
}

/**
 * Views of calls given newest first. Links resolve among the given calls only, so pass every call they point to. A
 * link to the call before skips the calls that were taken down: it goes to the nearest one that is still up.
 */
async function toViews(db: Db, rows: JoinedCall[], flagged: Set<number>): Promise<CallView[]> {
  const down = rows.length === 0 ? new Map<number, number | null>() : await takenDownPrevious(db);
  const visiblePrevious = (id: number | null): number | null => {
    let p = id;
    while (p !== null && down.has(p)) p = down.get(p) ?? null;
    return p;
  };
  const links = new Map(rows.map((r) => [r.call.id, toLink(r)]));
  const after = new Map<number, CallLink>();
  for (const r of [...rows].reverse()) {
    // Oldest first, so a call pointed at twice (never written by insertCall) gets the earlier one as its next.
    const before = visiblePrevious(r.call.previousCallId);
    if (before !== null && !after.has(before)) after.set(before, links.get(r.call.id)!);
  }
  const linkTo = (id: number | null) => (id === null ? null : (links.get(id) ?? null));
  return rows.map((r) => ({
    call: r.call,
    asset: r.asset && { id: r.asset.id, name: r.asset.name, ticker: r.asset.ticker, type: r.asset.type },
    source: r.source && {
      url: r.source.url,
      archivedUrl: r.source.archivedUrl,
      outlet: r.source.outlet,
      publishedAt: r.source.publishedAt,
      excerpt: r.source.excerpt,
      linkOk: r.source.linkOk,
    },
    outcome: r.outcome,
    verdict: links.get(r.call.id)!.verdict,
    before: linkTo(visiblePrevious(r.call.previousCallId)),
    after: after.get(r.call.id) ?? null,
    reaffirms: linkTo(r.call.reaffirmsCallId),
    openFlag: flagged.has(r.call.id),
  }));
}

function toLink({ call: c, outcome: o }: { call: CallRow; outcome: OutcomeRow | null }): CallLink {
  const { id, madeAt, type, direction, targetValue, deadline, claimText } = c;
  return { id, madeAt, type, direction, targetValue, deadline, claimText, verdict: verdictOf(c, o) };
}

/**
 * The scorer's verdict and rule. Before the scorer has run, a call stored as not scorable already says why, and any
 * other call shows its status (open).
 */
function verdictOf(c: CallRow, o: OutcomeRow | null): VerdictView {
  if (o) {
    const reason = o.verdict === 'not_scorable' ? (o.notScorableReason ?? c.notScorableReason) : null;
    return { verdict: o.verdict, rule: o.rule, reason };
  }
  if (c.notScorableReason !== null) return { verdict: 'not_scorable', rule: null, reason: c.notScorableReason };
  return { verdict: c.status, rule: null, reason: null };
}

/**
 * Marks the CHART_LIMIT asset threads with the most recent calls (`threads` is newest first) and fills their raw
 * closes, from a month before the first call, thinned by the database (loadChartPrices). Other threads get no prices.
 */
async function attachPrices(db: Db, threads: ThreadView[], today: string): Promise<void> {
  const charted = threads.filter((t) => t.asset).slice(0, CHART_LIMIT);
  if (charted.length === 0) return;
  const specs = charted.map((t) => {
    const days = t.calls.map((v) => callDay(v.call));
    const first = days.reduce((min, d) => (d < min ? d : min));
    return { assetId: t.asset!.id, start: format(subMonths(parseISO(first), CHART_LEAD_MONTHS), 'yyyy-MM-dd'), days };
  });
  const byAsset = new Map(charted.map((t) => [t.asset!.id, t]));
  for (const t of charted) t.charted = true;
  for (const r of await loadChartPrices(db, specs, today)) byAsset.get(r.assetId)!.prices.push({ date: r.date, close: r.close });
}

/**
 * The closes a chart needs, thinned in SQL so the rest never leave the database. For each thread, from its `start`:
 * every day in the last DAILY_DAYS days; before that, the last trading day of each week; always the first and the
 * latest row; and, for each call day in `days`, the row on or before it (where the call's marker sits) and the next
 * trading day after it (the entry day). Rows come back by asset, then date.
 */
export async function loadChartPrices(
  db: Db,
  threads: { assetId: number; start: string; days: string[] }[],
  today: string,
): Promise<{ assetId: number; date: string; close: number }[]> {
  if (threads.length === 0) return [];
  const starts = JSON.stringify(threads.map((t) => ({ asset_id: t.assetId, start: t.start })));
  const callDays = JSON.stringify(threads.flatMap((t) => t.days.map((day) => ({ asset_id: t.assetId, day }))));
  const dailyFrom = format(subDays(parseISO(today), DAILY_DAYS), 'yyyy-MM-dd');
  const result = await db.execute(sql`
    with spec as (
      select s.asset_id, s.start::date as start
      from jsonb_to_recordset(${starts}::jsonb) as s(asset_id int, start text)
    ), ranked as (
      select p.asset_id, p.date, p.close,
        row_number() over (partition by p.asset_id order by p.date) as from_first,
        row_number() over (partition by p.asset_id order by p.date desc) as from_last,
        row_number() over (partition by p.asset_id, date_trunc('week', p.date) order by p.date desc) as in_week
      from ${prices} p
      join spec s on s.asset_id = p.asset_id and p.date >= s.start
    ), marks as (
      select c.asset_id, c.day::date as day, s.start
      from jsonb_to_recordset(${callDays}::jsonb) as c(asset_id int, day text)
      join spec s on s.asset_id = c.asset_id
    ), at_calls as (
      select m.asset_id, (
        select p.date from ${prices} p
        where p.asset_id = m.asset_id and p.date >= m.start and p.date <= m.day
        order by p.date desc limit 1
      ) as date from marks m
      union
      select m.asset_id, (
        select p.date from ${prices} p
        where p.asset_id = m.asset_id and p.date > m.day
        order by p.date limit 1
      ) as date from marks m
    )
    select r.asset_id as "assetId", r.date::text as date, r.close
    from ranked r
    where r.date > ${dailyFrom}::date
      or r.in_week = 1 or r.from_first = 1 or r.from_last = 1
      or exists (select 1 from at_calls a where a.asset_id = r.asset_id and a.date = r.date)
    order by r.asset_id, r.date`);
  const rows = (Array.isArray(result) ? result : result.rows) as { assetId: number; date: string; close: number }[];
  return rows.map((r) => ({ assetId: Number(r.assetId), date: r.date, close: Number(r.close) }));
}

/** The day a call is placed on a chart: a trade's trade date, any other call's New York date. */
export function callDay(c: Pick<CallRow, 'type' | 'tradeDate' | 'madeAt'>): string {
  return c.type === 'trade' && c.tradeDate ? c.tradeDate : nyDate(c.madeAt);
}

/** The New York year of a call: a trade's trade date, any other call's made_at (the same day rule as callDay). */
const callYear = sql<number>`extract(year from case when ${call.type} = 'trade' and ${call.tradeDate} is not null then ${call.tradeDate}::timestamp else ${call.madeAt} at time zone 'America/New_York' end)`.mapWith(Number);

/** For each group of people, the years (ascending) that have at least one call. A group with no calls has none. */
export async function getCoverage(db: Db): Promise<Record<Group, number[]>> {
  const rows = await db
    .select({ group: person.group, year: callYear })
    .from(call)
    .innerJoin(person, eq(person.id, call.personId))
    .where(isNull(call.takenDownAt))
    .groupBy(person.group, callYear);
  const years: Record<Group, number[]> = { tv: [], strategist: [], ceo: [], congress: [] };
  for (const r of rows) years[r.group]?.push(r.year);
  for (const list of Object.values(years)) list.sort((a, b) => a - b);
  return years;
}

/** getCoverage for a page: a database fault is logged on the server and gives null, so the rest of the page still renders. */
export async function getCoverageOrNull(openDb: () => Db): Promise<Record<Group, number[]> | null> {
  try {
    return await getCoverage(openDb()); // opening the database can fail too (no DATABASE_URL)
  } catch (err) {
    console.error('getCoverage failed; the coverage section is left out:', err);
    return null;
  }
}

/** The years from `from` to `to` (both included) that are not in `years`. */
export function coverageGaps(years: number[], from: number, to: number): number[] {
  const have = new Set(years);
  const gaps: number[] = [];
  for (let y = from; y <= to; y++) if (!have.has(y)) gaps.push(y);
  return gaps;
}

/** Ascending years as runs: 2012-2014, 2016. */
export function yearRanges(years: number[]): string {
  const runs: string[] = [];
  for (let i = 0; i < years.length; ) {
    let j = i;
    while (j + 1 < years.length && years[j + 1] === years[j] + 1) j++;
    runs.push(j > i ? `${years[i]}-${years[j]}` : String(years[i]));
    i = j + 1;
  }
  return runs.join(', ');
}
