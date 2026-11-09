import { differenceInCalendarDays, parseISO } from 'date-fns';
import type { Calendar } from '../prices/calendar';
import type { PriceLookup } from '../prices/store';
import type { Position } from './threads';

export type PortfolioDay = { date: string; value: number; benchmarkValue: number; inverseValue: number };
export type PortfolioResult = { days: PortfolioDay[]; cagr: number; benchmarkCagr: number; gap: number; inverseGap: number };

const START_VALUE = 10_000;

/** CAGR = (end / start)^(1 / years) - 1, with years = calendar days / 365.25. */
export function cagr(start: number, end: number, startDate: string, endDate: string): number {
  const years = differenceInCalendarDays(parseISO(endDate), parseISO(startDate)) / 365.25;
  if (!(years > 0) || !(start > 0) || !(end >= 0)) {
    throw new RangeError(`cagr needs span > 0, start > 0 and end >= 0 (${startDate} to ${endDate}, start ${start}, end ${end})`);
  }
  return (end / start) ** (1 / years) - 1;
}

/**
 * Follow-the-calls portfolio (spec 4.5): open positions share equally and rebalance daily; with none
 * open the portfolio holds SPY. Also tracks SPY alone and the same portfolio with every side flipped.
 * Missing prices carry forward from the nearest earlier close. Null if there are no positions or no trading day after the start through endDate.
 */
export function buildPortfolio(
  positions: (Position & { returnAssetId: number })[],
  prices: PriceLookup,
  spyAssetId: number,
  cal: Calendar,
  endDate: string,
): PortfolioResult | null {
  if (positions.length === 0) return null;
  const start = positions.reduce((min, p) => (p.entryDate < min ? p.entryDate : min), positions[0].entryDate);

  const dailyReturn = (assetId: number, t: string, prev: string): number => {
    const now = prices(assetId, t, 'adj_close');
    const before = prices(assetId, prev, 'adj_close');
    return now && before && before.value !== 0 ? now.value / before.value - 1 : 0;
  };

  let value = START_VALUE;
  let inverse = START_VALUE;
  let benchmark = START_VALUE;
  const days: PortfolioDay[] = [];
  for (const t of cal.between(start, endDate)) {
    const prev = cal.previous(t);
    if (t === start || prev === null) continue;
    const open = positions.filter((p) => p.entryDate < t && (p.exitDate === null || t <= p.exitDate));
    const spy = dailyReturn(spyAssetId, t, prev);
    let r = spy;
    let rInv = spy;
    if (open.length > 0) {
      const signed = open.map((p) => p.side * dailyReturn(p.returnAssetId, t, prev));
      r = signed.reduce((a, b) => a + b, 0) / open.length;
      rInv = -r;
    }
    // A portfolio can lose everything but not more: floor each day's growth factor at zero.
    value *= Math.max(0, 1 + r);
    inverse *= Math.max(0, 1 + rInv);
    benchmark *= 1 + spy;
    days.push({ date: t, value, benchmarkValue: benchmark, inverseValue: inverse });
  }

  if (days.length === 0) return null;
  const last = days[days.length - 1].date;
  const portfolioCagr = cagr(START_VALUE, value, start, last);
  const benchmarkCagr = cagr(START_VALUE, benchmark, start, last);
  return {
    days,
    cagr: portfolioCagr,
    benchmarkCagr,
    gap: portfolioCagr - benchmarkCagr,
    inverseGap: cagr(START_VALUE, inverse, start, last) - benchmarkCagr,
  };
}
