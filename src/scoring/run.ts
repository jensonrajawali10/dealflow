import type { Direction, Group } from '../core/types';
import { type Calendar, nyDate } from '../prices/calendar';
import type { PriceLookup } from '../prices/store';
import { buildPortfolio, type PortfolioResult } from './portfolio';
import { computePersonStats, type PersonStats } from './stats';
import { buildThreads, type CallInput, type ThreadResult } from './threads';
import { type Outcome, positionFor, scoreCall } from './verdicts';

/** What every call is scored against: prices, the trading days, SPY (the benchmark) and the day scored. */
export type Market = { prices: PriceLookup; cal: Calendar; spyAssetId: number; today: string };

/** One person's results, as the nightly job stores them. */
export type PersonScore = {
  /** One per call, in the order the calls were given. */
  outcomes: Outcome[];
  /** buildThreads' annotations by call id: trade roles, reaffirmed calls, not-scorable reasons. */
  annotations: ThreadResult['annotations'];
  /** The follow-the-calls portfolio; null with no position in it yet, or when its prices are corrupt. */
  portfolio: PortfolioResult | null;
  /** The RangeError buildPortfolio threw on corrupt prices (such as a NaN adjusted close); portfolio is then null. */
  portfolioError: RangeError | null;
  stats: PersonStats;
};

/** Trading days an asset can go without a price before it counts as delisted, when no delisting date is stored. */
export const DELISTED_AFTER_TRADING_DAYS = 10;

/**
 * An asset's CallInput.lastPriceDate: the last close it traded at if it stopped trading (spec 7: a window ends
 * there), else null.
 * - With a stored delisting date the calendar has reached: the earlier of that date and the asset's last stored price.
 * - Without one, or with one still ahead (an announced takeover): the last stored price, when more than 10 trading
 *   days follow it up to the calendar's last day.
 *   `inferred` is then true, so the job can log it. An asset with no prices at all is left alone: its calls have
 *   no price data in any case.
 */
export function lastPriceDate(
  delistedOn: string | null,
  lastStored: string | null,
  cal: Calendar,
): { date: string | null; inferred: boolean } {
  const lastDay = cal.lastDay();
  if (delistedOn !== null && lastDay !== null && delistedOn <= lastDay) {
    return { date: lastStored !== null && lastStored < delistedOn ? lastStored : delistedOn, inferred: false };
  }
  if (lastStored === null || lastDay === null) return { date: null, inferred: false };
  const silentDays = cal.between(lastStored, lastDay).filter((d) => d > lastStored).length;
  return silentDays > DELISTED_AFTER_TRADING_DAYS ? { date: lastStored, inferred: true } : { date: null, inferred: false };
}

/**
 * Scores one person's calls as of `m.today` (spec 4). Pure: the nightly job loads the inputs and stores the result.
 * 1. Each target is sided by where it points from the level when made (ruling R4b), and threading must agree.
 * 2. buildThreads turns the calls into positions. scoreCall judges each call on positionFor's position, so a
 *    reaffirm mirrors the call it reaffirms (ruling R5d).
 * 3. The portfolio holds the positions of scorable calls on assets that can be bought: not a rate, not a call that
 *    is not scorable, not a position closed on the day it opened (ruling R5c). A position earns its asset's return
 *    proxy's return where one exists. A RangeError from corrupt prices leaves the person without a portfolio.
 * 4. The stats leave out reaffirms and closing trades (ruling R7b).
 * Throws on a programming error, such as a target position on the wrong side.
 */
export function scorePerson(personId: number, group: Group, calls: CallInput[], m: Market): PersonScore {
  const sided = calls.map((c) => (c.type === 'target' ? { ...c, direction: targetDirection(c, m) } : c));
  const byId = new Map(sided.map((c) => [c.id, c]));
  const threads = buildThreads(sided, m.cal, m.today);
  for (const p of threads.positions) {
    const c = byId.get(p.callId);
    if (c?.type === 'target' && pointing(c, p.entryDate, m) !== p.side) {
      throw new Error(`scorePerson: target call ${c.id} has side ${p.side}, but points the other way from its level on ${p.entryDate}`);
    }
  }

  const outcomes = sided.map((c) =>
    scoreCall(c, positionFor(c.id, threads), threads.annotations, m.prices, m.spyAssetId, m.cal, m.today),
  );

  const scorable = new Set(outcomes.filter((o) => o.verdict !== 'not_scorable').map((o) => o.callId));
  const held = threads.positions.flatMap((p) => {
    const c = byId.get(p.callId);
    if (!c || c.assetId === null || c.assetType === 'rate' || !scorable.has(c.id) || p.exitDate === p.entryDate) return [];
    return [{ ...p, returnAssetId: c.returnProxyAssetId ?? c.assetId }];
  });
  let portfolio: PortfolioResult | null = null;
  let portfolioError: RangeError | null = null;
  try {
    portfolio = buildPortfolio(held, m.prices, m.spyAssetId, m.cal, m.today);
  } catch (err) {
    if (!(err instanceof RangeError)) throw err;
    portfolioError = err;
  }

  const notCounted = new Set<number>();
  for (const [id, a] of threads.annotations) {
    if (a.reaffirmsCallId !== undefined || a.tradeRole === 'closes') notCounted.add(id);
  }
  const stats = computePersonStats(personId, group, sided, outcomes, portfolio, notCounted);
  return { outcomes, annotations: threads.annotations, portfolio, portfolioError, stats };
}

/**
 * Ruling R4b: a target above the level when made (the asset's raw close on the target's entry day) is bullish, one
 * below it bearish (spec 4.5). Null, so no position, when it equals that level, the level has no price, or there is
 * no entry day yet. The entry day is buildThreads': the first trading day after the New York date it was made, when
 * the calendar has begun by then and the asset still trades.
 */
function targetDirection(call: CallInput, m: Market): Direction | null {
  const made = nyDate(call.madeAt);
  const first = m.cal.firstDay();
  const entry = first !== null && made >= first ? m.cal.firstTradingDayAfter(made) : null;
  if (entry === null || (call.lastPriceDate !== null && call.lastPriceDate < entry)) return null;
  const sign = pointing(call, entry, m);
  return sign === 1 ? 'bullish' : sign === -1 ? 'bearish' : null;
}

/** Where a target points from the asset's raw close on `day`: 1 above, -1 below, 0 level; null without a price. */
function pointing(call: CallInput, day: string, m: Market): number | null {
  if (call.assetId === null || call.targetValue === undefined) return null;
  const level = m.prices(call.assetId, day, 'close');
  return level ? Math.sign(call.targetValue - level.value) : null;
}
