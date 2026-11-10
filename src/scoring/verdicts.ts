import { addMonths, format, parseISO } from 'date-fns';
import type { CallStatus, NotScorableReason } from '../core/types';
import type { Calendar } from '../prices/calendar';
import type { PriceField, PriceLookup } from '../prices/store';
import { type CallInput, entryPending, type Position, type ThreadResult } from './threads';

/**
 * A call's outcome, as the `outcome` table stores it. Rule 1 measures returns on adjusted closes (adj_close,
 * which include splits and dividends: total returns); rule 2 measures levels on raw closes (close). Returns
 * are fractions (0.08 = +8%) of the price's own move and are never flipped for a sell: a right sell has a
 * negative return, or for a stock or ETF a negative excess return. A claim, a not-scorable call and a call
 * whose entry close hasn't loaded yet (ruling R5e) have every measure null.
 */
export type Outcome = {
  callId: number;
  /** 1 a stance or trade, 2 a target, 3 a claim, 4 not scorable (every not_scorable verdict is rule 4). */
  rule: 1 | 2 | 3 | 4;
  /** 'open' until the window or deadline has passed, and a claim until it is resolved. */
  verdict: CallStatus;
  /** Why the call can't be judged; set only when the verdict is not_scorable. */
  notScorableReason?: NotScorableReason;
  /** The trading day the call entered on. */
  entryDate: string | null;
  /**
   * Rule 1: the price the return starts from, adj_close (the return proxy's for an index, commodity or crypto
   * asset that has one), or the close of an asset with no proxy (a rate). Rule 2: the level when made (close).
   */
  entryPrice: number | null;
  /** The trading day the position closed; null while open. */
  exitDate: string | null;
  /** Rule 1: the price at exit, read like entryPrice. Rule 2: the level at the deadline (close). Null while open. */
  exitPrice: number | null;
  /**
   * Rule 1: exit / entry - 1, measured to the latest close while open. Rule 2: the level's change so far while
   * open (entryPrice to the latest close); null once closed, when exitPrice shows the actual level.
   */
  assetReturn: number | null;
  /** SPY's return over the same days, for a stock or ETF other than SPY and the S&P 500 trackers (R5f); else null. */
  benchmarkReturn: number | null;
  /** assetReturn - benchmarkReturn, not signed by the side (a right sell has it below 0); null without a benchmark. */
  excessReturn: number | null;
  /** Rule 2: |level at the deadline - target| / level at the deadline; null while open. */
  missPct: number | null;
  /** Rule 1, context only: the return from entry to the close 1 calendar month later; null until that close loads. */
  ret1m: number | null;
  /** The same over 3 calendar months. */
  ret3m: number | null;
  /** SPY's return over ret1m's days, when the call has a benchmark; else null. */
  benchmark1m: number | null;
  /** SPY's return over ret3m's days, when the call has a benchmark; else null. */
  benchmark3m: number | null;
};

/** The prices a return or level is read from. */
type Series = { assetId: number; field: PriceField };
type Market = { prices: PriceLookup; spyAssetId: number; cal: Calendar; today: string };

/** Returns closer than this are equal: the difference is float rounding. A tie is wrong. */
const TIE = 1e-9;
/** Ruling R5h: a move in close / adj_close larger than this between two dates is a split, not dividends. */
const SPLIT_RATIO_MOVE = 0.15;

const UNMEASURED = {
  entryDate: null,
  entryPrice: null,
  exitDate: null,
  exitPrice: null,
  assetReturn: null,
  benchmarkReturn: null,
  excessReturn: null,
  missPct: null,
  ret1m: null,
  ret3m: null,
  benchmark1m: null,
  benchmark3m: null,
};

/** Each thread result's positions by the call that opened them, built on first use. */
const positionsByCall = new WeakMap<ThreadResult, Map<number, Position>>();

/**
 * The position a call is scored on (ruling R5d): its own, or for a reaffirm, the reaffirmed call's. The
 * positions are indexed once per thread result, so scoring every call stays linear: pass a finished result
 * (buildThreads'), not one whose positions change between lookups.
 */
export function positionFor(callId: number, threads: ThreadResult): Position | null {
  let byCall = positionsByCall.get(threads);
  if (!byCall) {
    byCall = new Map(threads.positions.map((p) => [p.callId, p]));
    positionsByCall.set(threads, byCall);
  }
  return byCall.get(threads.annotations.get(callId)?.reaffirmsCallId ?? callId) ?? null;
}

/**
 * Judges one call under spec section 4 (rules 1 to 4).
 * - `pos` is positionFor(call.id, threads). A reaffirm ("still a buy", a hold, a second purchase) opens no
 *   position and is scored on the one it reaffirms, so its outcome mirrors that call's (ruling R5d). The
 *   mirror is for display only and never counts separately in stats; neither does a closing trade
 *   (not_scorable closing_trade, ruling R7b). A position of any other call is a programming error: it throws.
 * - Rule 1 returns use adj_close: a stock or ETF against SPY; SPY itself, an S&P 500 tracker (ruling R5f) and
 *   any other asset on its own, through its return proxy, or its level (close) when it has none. Rule 2 levels
 *   use close, and a stock's or ETF's target across a split is not scorable (ruling R5h).
 * - A position still open is measured to the last close on or before `today`. A call that enters after the
 *   calendar's last day is open with nothing measured until its entry close loads (ruling R5e).
 */
export function scoreCall(
  call: CallInput,
  pos: Position | null,
  ann: ThreadResult['annotations'],
  prices: PriceLookup,
  spyAssetId: number,
  cal: Calendar,
  today: string,
): Outcome {
  if (pos !== null && pos.callId !== call.id && pos.callId !== ann.get(call.id)?.reaffirmsCallId) {
    throw new Error(`scoreCall: call ${call.id} was given the position of call ${pos.callId}`);
  }
  const reason = call.notScorableReason ?? ann.get(call.id)?.notScorable;
  if (reason) return unmeasured(call.id, 4, 'not_scorable', reason);
  if (call.type === 'claim') return unmeasured(call.id, 3, claimVerdict(call.resolution));
  if (pos === null && entryPending(call, cal)) return unmeasured(call.id, call.type === 'target' ? 2 : 1, 'open');
  // No position, or one without a holding period (delisted on its entry day, ruling R5c): nothing to measure.
  if (pos === null || pos.exitDate === pos.entryDate || call.assetId === null) return noPriceData(call.id);

  const market = { prices, spyAssetId, cal, today };
  const end = pos.exitDate ?? cal.lastTradingDayOnOrBefore(today) ?? today;
  const outcome =
    call.type === 'target'
      ? judgeTarget(call, call.assetId, pos, end, market)
      : judgeStance(call, call.assetId, pos, end, market);
  return outcome ?? noPriceData(call.id);
}

/** Rule 1: right if the side times the asset's return (a stock's or ETF's: its return over SPY's) is above 0. */
function judgeStance(call: CallInput, assetId: number, pos: Position, end: string, m: Market): Outcome | null {
  const series = returnSeries(call, assetId);
  const spy: Series | null = againstSpy(call, m.spyAssetId) ? { assetId: m.spyAssetId, field: 'adj_close' } : null;
  const asset = change(m.prices, series, pos.entryDate, end);
  const benchmark = spy && change(m.prices, spy, pos.entryDate, end);
  if (!asset || (spy && !benchmark)) return null;
  const judged = benchmark ? asset.ret - benchmark.ret : asset.ret;
  const right = Math.abs(judged) >= TIE && pos.side * judged > 0; // a tie is wrong
  return {
    callId: call.id,
    rule: 1,
    verdict: pos.exitDate === null ? 'open' : right ? 'right' : 'wrong',
    entryDate: pos.entryDate,
    entryPrice: asset.start,
    exitDate: pos.exitDate,
    exitPrice: pos.exitDate === null ? null : asset.end,
    assetReturn: asset.ret,
    benchmarkReturn: benchmark?.ret ?? null,
    excessReturn: benchmark ? judged : null,
    missPct: null,
    ret1m: contextReturn(series, pos.entryDate, 1, m),
    ret3m: contextReturn(series, pos.entryDate, 3, m),
    benchmark1m: contextReturn(spy, pos.entryDate, 1, m),
    benchmark3m: contextReturn(spy, pos.entryDate, 3, m),
  };
}

/** Rule 2: right if the level moved the way the target pointed from the level when made; miss % at the deadline. */
function judgeTarget(call: CallInput, assetId: number, pos: Position, end: string, m: Market): Outcome | null {
  const levels = change(m.prices, { assetId, field: 'close' }, pos.entryDate, end);
  if (!levels || call.targetValue === undefined) return null;
  if (isStockOrEtf(call) && splitBetween(m.prices, assetId, pos.entryDate, end)) {
    return unmeasured(call.id, 4, 'not_scorable', 'split'); // a split breaks raw-close levels
  }
  const target = call.targetValue;
  const closed = pos.exitDate !== null;
  const right = Math.sign(target - levels.start) === Math.sign(levels.end - levels.start);
  return {
    ...unmeasured(call.id, 2, !closed ? 'open' : right ? 'right' : 'wrong'),
    entryDate: pos.entryDate,
    entryPrice: levels.start,
    exitDate: pos.exitDate,
    exitPrice: closed ? levels.end : null,
    assetReturn: closed ? null : levels.ret,
    missPct: closed ? Math.abs(levels.end - target) / levels.end : null,
  };
}

const isStockOrEtf = (call: CallInput) => call.assetType === 'stock' || call.assetType === 'etf';

/** A stock or ETF is judged against SPY, except SPY itself and funds tracking the S&P 500 (ruling R5f). */
const againstSpy = (call: CallInput, spyAssetId: number) =>
  isStockOrEtf(call) && call.assetId !== spyAssetId && !call.benchmarkTracker;

function returnSeries(call: CallInput, assetId: number): Series {
  if (isStockOrEtf(call)) return { assetId, field: 'adj_close' };
  if (call.returnProxyAssetId != null) return { assetId: call.returnProxyAssetId, field: 'adj_close' };
  return { assetId, field: 'close' };
}

/** Prices of `s` on two dates (each the nearest on or before it) and the return between them. */
function change(prices: PriceLookup, s: Series, from: string, to: string) {
  const start = prices(s.assetId, from, s.field);
  const end = prices(s.assetId, to, s.field);
  return start && end ? { start: start.value, end: end.value, ret: end.value / start.value - 1 } : null;
}

/**
 * Ruling R5h: whether the asset split between two dates. A split moves the raw close but not the adjusted
 * one, so close / adj_close jumps; dividends move that ratio only slowly.
 */
function splitBetween(prices: PriceLookup, assetId: number, from: string, to: string): boolean {
  const ratio = (date: string) => {
    const close = prices(assetId, date, 'close');
    const adjusted = prices(assetId, date, 'adj_close');
    return close && adjusted ? close.value / adjusted.value : null;
  };
  const start = ratio(from);
  const end = ratio(to);
  return start !== null && end !== null && Math.abs(end / start - 1) > SPLIT_RATIO_MOVE;
}

/**
 * Return from entry to the close `months` calendar months later, shown for context. Null until that close has
 * loaded: the date must be on or before both today and the calendar's last day (a later run fills it in).
 */
function contextReturn(s: Series | null, entry: string, months: number, m: Market): number | null {
  const date = format(addMonths(parseISO(entry), months), 'yyyy-MM-dd');
  const lastDay = m.cal.lastDay();
  const close = lastDay !== null && date <= lastDay && date <= m.today ? m.cal.lastTradingDayOnOrBefore(date) : null;
  return s && close ? (change(m.prices, s, entry, close)?.ret ?? null) : null;
}

function claimVerdict(resolution: CallInput['resolution']): CallStatus {
  return resolution === 'true' ? 'right' : resolution === 'false' ? 'wrong' : 'open';
}

function unmeasured(callId: number, rule: Outcome['rule'], verdict: CallStatus, reason?: NotScorableReason): Outcome {
  return { callId, rule, verdict, ...(reason ? { notScorableReason: reason } : {}), ...UNMEASURED };
}

const noPriceData = (callId: number) => unmeasured(callId, 4, 'not_scorable', 'no_price_data');
