import type { CallType, Direction, Group, NotScorableReason, TradeOwner } from '../core/types';
import { nyDate } from '../prices/calendar';
import type { PortfolioDay } from '../scoring/portfolio';
import type { Board, PersonStatsView, VerdictView } from './queries';

// How the site words and formats what the queries return: verdict copy, numbers, dates and the headline-stats rule.

/** What a headline needs from a call. */
export type HeadlineCall = {
  type: CallType;
  direction: Direction | null;
  targetValue: number | null;
  deadline: string | null;
  claimText: string | null;
};

/**
 * Which headline stats a person gets (ruling R7a):
 * - `none`: no scorable calls yet (or the scorer hasn't run), so "Not enough scored calls yet".
 * - `cagr`: a follow-the-calls portfolio spanning at least 365 days, first to last portfolio_daily date: the CAGR,
 *   the S&P 500 CAGR and the gap as the scorer stored them.
 * - `total`: a shorter portfolio. A yearly rate from a few months of calls is meaningless (it can run into the
 *   thousands of percent), so it shows total returns from the $10,000 start instead.
 * - `hitRate`: scorable calls but no portfolio (CEO claims, or only calls on rates): the hit rate leads.
 */
export type HeadlineStats =
  | { kind: 'none' }
  | { kind: 'hitRate' }
  | { kind: 'cagr'; cagr: number; benchmarkCagr: number; gap: number; inverseGap: number | null; from: string; to: string }
  | {
      kind: 'total';
      /** `short`: under a year of calls. `no_rate`: a year or more, but the scorer stored no growth rate yet. */
      reason: 'short' | 'no_rate';
      total: number;
      benchmarkTotal: number;
      inverseTotal: number;
      from: string;
      to: string;
    };

/** Every follow-the-calls portfolio starts at $10,000 (spec 4.5). */
export const PORTFOLIO_START = 10_000;
const MIN_CAGR_DAYS = 365;

const REASON_TEXT: Record<NotScorableReason, string> = {
  vague: 'vague',
  conditional: 'conditional',
  untestable: 'untestable',
  hold_without_stance: 'hold without a stance',
  late_target: 'late target',
  revision: 'revision',
  no_price_data: 'no price data',
  same_day_reversal: 'same-day reversal',
  closing_trade: 'closing trade',
  split: 'split target',
  withdrawn: 'withdrawn by the filer',
};

const OWNER_TEXT: Record<TradeOwner, string> = {
  self: 'Own account',
  spouse: 'Spouse’s account',
  joint: 'Joint account',
  dependent: 'Dependent child’s account',
};

const GROUP_TEXT: Record<Group, string> = {
  tv: 'TV pundit',
  strategist: 'Strategist',
  ceo: 'CEO',
  congress: 'Member of Congress',
};

/** Change-log field names (call columns, and source columns as `source.<column>`) in plain words. */
const FIELD_TEXT: Record<string, string> = {
  person_id: 'Person',
  asset_id: 'Asset',
  type: 'Call type',
  direction: 'Direction',
  made_at: 'Date made',
  trade_date: 'Trade date',
  target_value: 'Target',
  deadline: 'Deadline',
  claim_text: 'Claim',
  resolution_test: 'Resolution test',
  deadline_moved: 'Deadline moved',
  not_scorable_reason: 'Reason it is not scorable',
  external_id: 'Filing reference',
  owner: 'Account owner',
  amount_range: 'Disclosed amount',
  claim_topic: 'Claim topic',
  taken_down: 'Taken down',
  'source.url': 'Source link',
  'source.archived_url': 'Archived copy',
  'source.outlet': 'Outlet',
  'source.published_at': 'Publication date',
  'source.excerpt': 'Quote',
};

const MINUS = '−';
const DAY_MS = 86_400_000;
const DAY_FORMAT = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T/;

/** The verdict copy: "Right", "Wrong under rule N", "Open" or "Not scorable: <reason>". Never anything about the person. */
export function verdictText(v: VerdictView): string {
  switch (v.verdict) {
    case 'right':
      return 'Right';
    case 'wrong':
      return v.rule === null ? 'Wrong' : `Wrong under rule ${v.rule}`;
    case 'open':
      return 'Open';
    case 'not_scorable':
      return v.reason === null ? 'Not scorable' : `Not scorable: ${reasonText(v.reason)}`;
  }
}

/** Why a call can't be scored, in plain words. */
export function reasonText(reason: NotScorableReason): string {
  return REASON_TEXT[reason] ?? reason.replaceAll('_', ' ');
}

/**
 * Whose account a filed trade was in and its disclosed value range: "Spouse’s account · $1,001 - $15,000". Null
 * for a call with neither (any call that is no filed trade).
 */
export function tradeAccountText(owner: TradeOwner | null, amountRange: string | null): string | null {
  const parts = [owner && (OWNER_TEXT[owner] ?? owner), amountRange].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function groupText(group: Group): string {
  return GROUP_TEXT[group] ?? group;
}

const BOARD_TEXT: Record<Board, string> = {
  overall: 'Overall',
  tv: 'TV pundits',
  strategist: 'Strategists',
  congress: 'Congress',
  ceo: 'CEOs',
};

/** A board's name, as its heading and links word it. */
export function boardText(board: Board): string {
  return BOARD_TEXT[board];
}

/**
 * The hit rate with its count: "60.0% (12 of 20 closed calls)", or with `noun: 'resolved claims'` for CEOs.
 * "No closed calls yet" until one has closed.
 */
export function hitRateText(stats: PersonStatsView, noun = 'closed calls'): string {
  if (stats.hitRate === null) return `No ${noun} yet`;
  const count = noun === 'resolved claims' ? stats.resolvedClaims : stats.closedScored;
  return `${formatPercent(stats.hitRate, { signed: false })} (${Math.round(stats.hitRate * count)} of ${count} ${noun})`;
}

export function changeFieldText(field: string): string {
  return FIELD_TEXT[field] ?? field.replace(/^source\./, 'source ').replaceAll('_', ' ');
}

/** A change-log value in quotes, timestamps as New York dates; an empty field is "nothing". */
export function changeValueText(value: string | null): string {
  if (value === null || value === '') return 'nothing';
  return `“${ISO_TIMESTAMP.test(value) ? formatMadeAt(new Date(value)) : value}”`;
}

/** What was called, on what: "Bullish on Demo Motors", "Target 6,500 for Demo 500 index by Dec 31, 2026". */
export function callHeadline(c: HeadlineCall, asset: { name: string } | null): string {
  const on = asset?.name ?? 'an unlisted asset';
  switch (c.type) {
    case 'claim':
      return c.claimText ?? 'Claim';
    case 'target': {
      const level = c.targetValue === null ? '' : ` ${formatLevel(c.targetValue)}`;
      return `Target${level} for ${on}${c.deadline ? ` by ${formatDay(c.deadline)}` : ''}`;
    }
    case 'trade':
      return c.direction === 'bullish' || c.direction === 'bearish'
        ? `${capitalize(c.direction)} trade in ${on}`
        : `Trade in ${on}`;
    case 'stance':
      return c.direction === null ? `Call on ${on}` : `${capitalize(c.direction)} on ${on}`;
  }
}

/** An asset as a heading names it: "Demo Motors (DMOT)". */
export function assetTitle(asset: { name: string; ticker: string | null }): string {
  return asset.ticker && asset.ticker !== asset.name ? `${asset.name} (${asset.ticker})` : asset.name;
}

/** See HeadlineStats. `stats` is null until the scorer has written the person's row. */
export function headlineStats(stats: PersonStatsView | null, portfolio: PortfolioDay[]): HeadlineStats {
  if (stats === null || stats.scorableCalls === 0) return { kind: 'none' };
  if (portfolio.length === 0) return { kind: 'hitRate' };
  const first = portfolio[0];
  const last = portfolio[portfolio.length - 1];
  const { cagr, benchmarkCagr, gap } = stats;
  const span = (Date.parse(last.date) - Date.parse(first.date)) / DAY_MS;
  if (span >= MIN_CAGR_DAYS && cagr !== null && benchmarkCagr !== null && gap !== null) {
    return { kind: 'cagr', cagr, benchmarkCagr, gap, inverseGap: stats.inverseGap, from: first.date, to: last.date };
  }
  const total = (value: number) => (value - PORTFOLIO_START) / PORTFOLIO_START;
  return {
    kind: 'total',
    reason: span >= MIN_CAGR_DAYS ? 'no_rate' : 'short',
    total: total(last.value),
    benchmarkTotal: total(last.benchmarkValue),
    inverseTotal: total(last.inverseValue),
    from: first.date,
    to: last.date,
  };
}

/** The link only if it is an http or https URL; anything else (javascript:, data:, a relative path) is null and shows as plain text. */
export function safeHref(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol) ? url : null;
  } catch {
    return null;
  }
}

/** An open call with no entry date yet: made after the latest close, so its entry (the next trading day's close) isn't in. */
export function entryPending(c: { type: CallType; verdict: VerdictView; outcome: { entryDate: string | null } | null }): boolean {
  return c.type !== 'claim' && c.verdict.verdict === 'open' && (c.outcome?.entryDate ?? null) === null;
}

/** A fraction as a percent with one decimal: "+12.3%", "−4.0%", "0.0%". `signed: false` drops the plus sign. */
export function formatPercent(x: number, { signed = true } = {}): string {
  const text = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(
    Math.abs(x) * 100,
  );
  if (Number(text.replaceAll(',', '')) === 0) return '0.0%';
  return `${x < 0 ? MINUS : signed ? '+' : ''}${text}%`;
}

/** A difference of two fractions in percentage points: "+2.5 pts". */
export function formatPoints(x: number): string {
  return `${formatPercent(x).slice(0, -1)} pts`;
}

/** Whole dollars: "$14,231". */
export function formatMoney(x: number): string {
  return `$${new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 }).format(x)}`;
}

/** A price or index level: "6,500", "182.30". */
export function formatLevel(x: number): string {
  const digits = Number.isInteger(x) ? 0 : 2;
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: 2 }).format(x);
}

/** A `YYYY-MM-DD` date: "Jan 13, 2025". */
export function formatDay(day: string): string {
  return DAY_FORMAT.format(new Date(`${day}T00:00:00Z`));
}

/** The New York date of an instant, the date a call counts as made on: "Jan 10, 2025". */
export function formatMadeAt(at: Date): string {
  return formatDay(nyDate(at));
}

/** The initials the site shows instead of a photo: first and last name. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const picked = words.length > 1 ? [words[0], words[words.length - 1]] : words;
  return picked.map((w) => Array.from(w)[0].toUpperCase()).join('');
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}
