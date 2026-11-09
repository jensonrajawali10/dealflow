import { differenceInCalendarDays, parseISO } from 'date-fns';
import type { Group } from '../core/types';
import { nyDate } from '../prices/calendar';
import type { PortfolioResult } from './portfolio';
import type { CallInput } from './threads';
import type { Outcome } from './verdicts';

/**
 * One person's row in `person_stats` (spec 4.5). Every number is finite or null, never NaN or Infinity
 * (ruling R7a). "Counted" calls are all but the reaffirms and closing trades (see computePersonStats).
 */
export type PersonStats = {
  personId: number;
  group: Group;
  /** The follow-the-calls portfolio's CAGR, the S&P 500's over the same dates, and the gaps; null without one. */
  cagr: number | null;
  benchmarkCagr: number | null;
  gap: number | null;
  inverseGap: number | null;
  /** Right ÷ closedScored; null until a counted call has closed. */
  hitRate: number | null;
  /** Counted calls judged right or wrong. */
  closedScored: number;
  /** Counted calls that are open, right or wrong (not not_scorable). */
  scorableCalls: number;
  /** Every call the person made, counted or not. */
  allCalls: number;
  /** scorableCalls ÷ counted calls; null without any. */
  scorableShare: number | null;
  /** Mean miss % of the counted targets past their deadline (rule 2); null without any. */
  avgMissPct: number | null;
  /** Claims whose deadline the person moved (spec 4.3). */
  deadlinesMoved: number;
  /** Counted claims resolved true or false (rule 3). */
  resolvedClaims: number;
  /** wilsonLowerBound(claims resolved true, resolvedClaims), which ranks CEOs; null without any. */
  claimWilson: number | null;
  /** Calendar days between the first and last New York made_at dates of counted scorable calls; 0 if under two. */
  spanDays: number;
  /** Whether the person appears on their leaderboard. */
  eligible: boolean;
};

/** Leaderboard minimums (spec 4.5). */
const MIN_RESOLVED_CLAIMS = 20;
const MIN_SCORABLE_CALLS = 20;
const MIN_SPAN_DAYS = 730;
/** The groups on the overall board: everyone but CEOs, whose claims aren't trades. */
const OVERALL_GROUPS: readonly Group[] = ['tv', 'strategist', 'congress'];

/**
 * The lower end of the Wilson score interval for `successes` out of `n` (z = 1.96 gives 95%); null when n = 0.
 * Written in counts, (s + z²/2 − z·√(s·(n − s)/n + z²/4)) / (n + z²), so no successes give exactly 0.
 * Throws a RangeError unless 0 <= successes <= n and z > 0.
 */
export function wilsonLowerBound(successes: number, n: number, z = 1.96): number | null {
  if (!(successes >= 0 && successes <= n && z > 0)) {
    throw new RangeError(`wilsonLowerBound needs 0 <= successes <= n and z > 0 (got ${successes} of ${n}, z ${z})`);
  }
  if (n === 0) return null;
  const z2 = z * z;
  return (successes + z2 / 2 - z * Math.sqrt((successes * (n - successes)) / n + z2 / 4)) / (n + z2);
}

/**
 * A person's stats (spec 4.5) from their calls, the calls' outcomes (scoreCall's, matched by callId) and their
 * follow-the-calls portfolio (null: none yet). `notCounted` holds the reaffirms and closing trades from the
 * thread annotations (rulings R5d and R7b): each belongs to a position already counted through the call that
 * opened it, so it counts in allCalls only. Every other call is counted.
 * - A counted call is scorable unless its verdict is not_scorable, and closed once right or wrong: an open call
 *   counts toward scorableCalls, spanDays and eligibility, but not toward hitRate.
 * - resolvedClaims counts the claims judged under rule 3; a claim that isn't scorable doesn't count, whatever
 *   its resolution. deadlinesMoved counts every claim with deadlineMoved set.
 * - Eligible: a CEO with 20 resolved claims; anyone else with 20 scorable calls whose New York made_at dates
 *   span at least 730 days.
 * Throws when a call is another person's, or a counted call has no outcome: both are programming errors.
 */
export function computePersonStats(
  personId: number,
  group: Group,
  calls: CallInput[],
  outcomes: Outcome[],
  portfolio: PortfolioResult | null,
  notCounted: ReadonlySet<number> = new Set(),
): PersonStats {
  const outcomeOf = new Map(outcomes.map((o) => [o.callId, o]));
  const counted: { call: CallInput; outcome: Outcome }[] = [];
  for (const call of calls) {
    if (call.personId !== personId) {
      throw new Error(`computePersonStats: call ${call.id} belongs to person ${call.personId}, not ${personId}`);
    }
    if (notCounted.has(call.id)) continue;
    const outcome = outcomeOf.get(call.id);
    if (!outcome) throw new Error(`computePersonStats: call ${call.id} has no outcome`);
    counted.push({ call, outcome });
  }

  const scorable = counted.filter(({ outcome }) => outcome.verdict !== 'not_scorable');
  const closed = scorable.map(({ outcome }) => outcome).filter((o) => o.verdict !== 'open');
  const right = closed.filter((o) => o.verdict === 'right').length;
  const misses = closed.flatMap((o) => (o.rule === 2 && o.missPct !== null ? [o.missPct] : []));
  const claims = closed.filter((o) => o.rule === 3);
  const days = scorable.map(({ call }) => nyDate(call.madeAt)).sort();
  const spanDays = days.length < 2 ? 0 : differenceInCalendarDays(parseISO(days[days.length - 1]), parseISO(days[0]));

  return {
    personId,
    group,
    cagr: finiteOrNull(portfolio?.cagr),
    benchmarkCagr: finiteOrNull(portfolio?.benchmarkCagr),
    gap: finiteOrNull(portfolio?.gap),
    inverseGap: finiteOrNull(portfolio?.inverseGap),
    hitRate: ratio(right, closed.length),
    closedScored: closed.length,
    scorableCalls: scorable.length,
    allCalls: calls.length,
    scorableShare: ratio(scorable.length, counted.length),
    avgMissPct: finiteOrNull(ratio(misses.reduce((sum, m) => sum + m, 0), misses.length)),
    deadlinesMoved: calls.filter((c) => c.type === 'claim' && c.deadlineMoved === true).length,
    resolvedClaims: claims.length,
    claimWilson: wilsonLowerBound(claims.filter((o) => o.verdict === 'right').length, claims.length),
    spanDays,
    eligible:
      group === 'ceo'
        ? claims.length >= MIN_RESOLVED_CLAIMS
        : scorable.length >= MIN_SCORABLE_CALLS && spanDays >= MIN_SPAN_DAYS,
  };
}

/**
 * A leaderboard (spec 4.5): one group's eligible people, or `overall` for TV pundits, strategists and Congress
 * together. CEOs rank by claimWilson and everyone else by gap, highest first, ties to the lower personId. An
 * eligible person with a null gap (no portfolio, e.g. only rate calls) can't be placed by it and comes last.
 * Returns a new array.
 */
export function rankLeaderboard(stats: PersonStats[], board: Group | 'overall'): PersonStats[] {
  const onBoard = (s: PersonStats) => (board === 'overall' ? OVERALL_GROUPS.includes(s.group) : s.group === board);
  const score = (s: PersonStats) => (board === 'ceo' ? s.claimWilson : s.gap);
  return stats
    .filter((s) => s.eligible && onBoard(s))
    .sort((a, b) => highestFirst(score(a), score(b)) || a.personId - b.personId);
}

/** Sort order for scores: highest first, and null after every number. */
function highestFirst(a: number | null, b: number | null): number {
  if (a === null || b === null) return Number(a === null) - Number(b === null);
  return b - a;
}

/** Ruling R7a: a stat that isn't a finite number is null. */
const finiteOrNull = (x: number | null | undefined): number | null => (x != null && Number.isFinite(x) ? x : null);

/** num ÷ den, or null when den is 0. */
const ratio = (num: number, den: number): number | null => (den > 0 ? num / den : null);
