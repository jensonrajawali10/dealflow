import { addMonths, format, parseISO } from 'date-fns';
import type { CallStatus, NotScorableReason } from '../core/types';
import type { Calendar } from '../prices/calendar';
import type { PriceField, PriceLookup } from '../prices/store';
import type { CallInput, Position, ThreadResult } from './threads';

export type Outcome = {
  callId: number;
  rule: 1 | 2 | 3 | 4;
  verdict: CallStatus;
  notScorableReason?: NotScorableReason;
  entryDate: string | null;
  entryPrice: number | null;
  exitDate: string | null;
  exitPrice: number | null;
  assetReturn: number | null;
  benchmarkReturn: number | null;
  excessReturn: number | null;
  missPct: number | null;
  ret1m: number | null;
  ret3m: number | null;
  benchmark1m: number | null;
  benchmark3m: number | null;
};

/** The prices a return or level is read from. */
type Series = { assetId: number; field: PriceField };
type Market = { prices: PriceLookup; spyAssetId: number; cal: Calendar; today: string };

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

/**
 * Judges one call under spec section 4 (rules 1 to 4).
 * - `pos` is the position buildThreads opened for the call. A reaffirm ("still a buy", a hold, a second
 *   purchase) opens none: it takes the outcome of the call it reaffirms, so pass that call's position.
 * - Rule 1 returns use adj_close: a stock or ETF against SPY; any other asset on its own, through its return
 *   proxy, or its level (close) when it has none. Rule 2 levels use close.
 * - A position still open is measured to the last close on or before `today`.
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
  const reaffirmed = ann.get(call.id)?.reaffirmsCallId;
  const reason = call.notScorableReason ?? ann.get(reaffirmed ?? call.id)?.notScorable;
  if (reason) return unmeasured(call.id, 4, 'not_scorable', reason);
  if (call.type === 'claim') return unmeasured(call.id, 3, claimVerdict(call.resolution));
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
  const spy: Series | null = isStockOrEtf(call) ? { assetId: m.spyAssetId, field: 'adj_close' } : null;
  const asset = change(m.prices, series, pos.entryDate, end);
  const benchmark = spy && change(m.prices, spy, pos.entryDate, end);
  if (!asset || (spy && !benchmark)) return null;
  const judged = benchmark ? asset.ret - benchmark.ret : asset.ret; // a tie (0) is wrong
  return {
    callId: call.id,
    rule: 1,
    verdict: pos.exitDate === null ? 'open' : pos.side * judged > 0 ? 'right' : 'wrong',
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
  const target = call.targetValue;
  const closed = pos.exitDate !== null;
  const right = Math.sign(target - levels.start) === Math.sign(levels.end - levels.start);
  return {
    ...unmeasured(call.id, 2, !closed ? 'open' : right ? 'right' : 'wrong'),
    entryDate: pos.entryDate,
    entryPrice: levels.start,
    exitDate: pos.exitDate,
    exitPrice: closed ? levels.end : null,
    missPct: closed ? Math.abs(levels.end - target) / levels.end : null,
  };
}

const isStockOrEtf = (call: CallInput) => call.assetType === 'stock' || call.assetType === 'etf';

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

/** Return from entry to the close `months` calendar months later, shown for context; null until that date. */
function contextReturn(s: Series | null, entry: string, months: number, m: Market): number | null {
  const date = format(addMonths(parseISO(entry), months), 'yyyy-MM-dd');
  const close = date <= m.today ? m.cal.lastTradingDayOnOrBefore(date) : null;
  return s && close ? (change(m.prices, s, entry, close)?.ret ?? null) : null;
}

function claimVerdict(resolution: CallInput['resolution']): CallStatus {
  return resolution === 'true' ? 'right' : resolution === 'false' ? 'wrong' : 'open';
}

function unmeasured(callId: number, rule: Outcome['rule'], verdict: CallStatus, reason?: NotScorableReason): Outcome {
  return { callId, rule, verdict, ...(reason ? { notScorableReason: reason } : {}), ...UNMEASURED };
}

const noPriceData = (callId: number) => unmeasured(callId, 4, 'not_scorable', 'no_price_data');
