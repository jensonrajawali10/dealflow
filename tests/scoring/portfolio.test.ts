import { describe, expect, it } from 'vitest';
import { Calendar } from '../../src/prices/calendar';
import type { PriceLookup } from '../../src/prices/store';
import { buildPortfolio, cagr } from '../../src/scoring/portfolio';

const DAYS = ['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-01-10', '2025-01-13'];
const SPY = 1;
const [A, B, C] = [2, 3, 4];

const series: Record<number, (number | null)[]> = {
  [SPY]: [100, 101, 100, 102, 103, 104],
  [A]: [50, null, 52, 51, 53, 54], // halt on the 7th
  [B]: [20, 20, 19, 19.5, 20, 20],
  [C]: [10, 10, 10, 10, 11, null], // delisted before the 13th
};

/** Plain-data lookup: nearest earlier price on or before the date, like the real one. */
function lookupFrom(data: Record<number, (number | null)[]>): PriceLookup {
  const fn = ((assetId: number, date: string) => {
    const s = data[assetId];
    for (let i = DAYS.length - 1; i >= 0; i--) {
      if (DAYS[i] <= date && s?.[i] != null) return { date: DAYS[i], value: s[i] as number };
    }
    return null;
  }) as unknown as PriceLookup;
  fn.flush = async () => {};
  return fn;
}

const round2 = (xs: number[]) => xs.map((x) => Math.round(x * 100) / 100);
const cal = Calendar.fromDates(DAYS);
const prices = lookupFrom(series);

const positions = [
  { callId: 1, side: 1 as const, entryDate: '2025-01-06', exitDate: '2025-01-08', exitReason: 'window' as const, returnAssetId: A },
  { callId: 2, side: -1 as const, entryDate: '2025-01-07', exitDate: '2025-01-09', exitReason: 'window' as const, returnAssetId: B },
  { callId: 3, side: 1 as const, entryDate: '2025-01-09', exitDate: '2025-01-10', exitReason: 'delisted' as const, returnAssetId: C },
];

describe('buildPortfolio', () => {
  const result = buildPortfolio(positions, prices, SPY, cal, '2025-01-13');
  const days = result!.days;

  it('compounds equal-weighted positions, carrying forward missing prices', () => {
    expect(round2(days.map((d) => d.value))).toEqual([10000, 10450, 10175, 11192.5, 11301.17]);
  });
  it('tracks the benchmark and the flipped portfolio', () => {
    expect(round2(days.map((d) => d.benchmarkValue))).toEqual([10100, 10000, 10200, 10300, 10400]);
    expect(round2(days.map((d) => d.inverseValue))).toEqual([10000, 9550, 9801.32, 8821.18, 8906.83]);
  });
  it('keeps every value finite', () => {
    expect(days.every((d) => [d.value, d.benchmarkValue, d.inverseValue].every(Number.isFinite))).toBe(true);
  });
  it('reports CAGR and gaps consistently', () => {
    const r = result!;
    expect(r.cagr).toBeCloseTo(cagr(10000, days[4].value, '2025-01-06', '2025-01-13'), 10);
    expect(r.gap).toBeCloseTo(r.cagr - r.benchmarkCagr, 10);
    expect(r.inverseGap).toBeCloseTo(cagr(10000, days[4].inverseValue, '2025-01-06', '2025-01-13') - r.benchmarkCagr, 10);
  });
  it('keeps open-ended positions open through the end date', () => {
    const open = [{ ...positions[0], exitDate: null, exitReason: null }];
    const r = buildPortfolio(open, prices, SPY, cal, '2025-01-13')!;
    expect(r.days).toHaveLength(5);
    expect(round2([r.days[4].value])[0]).toBeCloseTo(10000 * (52 / 50) * (51 / 52) * (53 / 51) * (54 / 53), 1);
  });
  it('counts a position through endDate when it exits later', () => {
    const r = buildPortfolio([positions[0]], prices, SPY, cal, '2025-01-07')!;
    expect(r.days.map((d) => d.date)).toEqual(['2025-01-07']);
    const withExitBefore = buildPortfolio([{ ...positions[0], exitDate: '2025-01-10' }], prices, SPY, cal, '2025-01-08')!;
    expect(withExitBefore.days).toHaveLength(2);
    expect(withExitBefore.days[1].value).toBeCloseTo(10000 * (52 / 50), 6);
  });
  it('returns null when endDate is the start date or every entry is after endDate', () => {
    expect(buildPortfolio([positions[0]], prices, SPY, cal, '2025-01-06')).toBeNull();
    expect(buildPortfolio([positions[2]], prices, SPY, cal, '2025-01-08')).toBeNull();
  });
  it('floors a wiped-out portfolio at zero with CAGR of -1', () => {
    const wipe = lookupFrom({ ...series, [5]: [10, 25, 30, 30, 30, 30] });
    const short = [{ callId: 9, side: -1 as const, entryDate: '2025-01-06', exitDate: null, exitReason: null, returnAssetId: 5 }];
    const r = buildPortfolio(short, wipe, SPY, cal, '2025-01-13')!;
    expect(r.days.every((d) => Number.isFinite(d.value) && Number.isFinite(d.inverseValue))).toBe(true);
    expect(r.days[4].value).toBe(0);
    expect(r.cagr).toBe(-1);
    // By hand: SPY goes 100 to 104 in 7 calendar days, so benchmarkCagr = 1.04^(365.25 / 7) - 1 = 6.7406122,
    // and the portfolio CAGR is -1, so gap = -1 - 6.7406122.
    expect(r.gap).toBeCloseTo(-7.7406122, 6);
  });
  it('floors a wiped-out inverse portfolio at zero with CAGR of -1', () => {
    const wipe = lookupFrom({ ...series, [5]: [10, 25, 30, 30, 30, 30] });
    const long = [{ callId: 9, side: 1 as const, entryDate: '2025-01-06', exitDate: null, exitReason: null, returnAssetId: 5 }];
    const r = buildPortfolio(long, wipe, SPY, cal, '2025-01-13')!;
    // The asset gains 150% on day one, so the flipped side loses 150%: floored at 0, and 0 from then on.
    expect(r.days.map((d) => d.inverseValue)).toEqual([0, 0, 0, 0, 0]);
    // As in the short case, benchmarkCagr = 6.7406122 by hand; the inverse CAGR is -1, so inverseGap = -1 - 6.7406122.
    expect(r.benchmarkCagr).toBeCloseTo(6.7406122, 6);
    expect(r.inverseGap).toBeCloseTo(-7.7406122, 6);
  });
  it('gives a weekend endDate the same rows and CAGRs as the Friday before it', () => {
    const fri = buildPortfolio(positions, prices, SPY, cal, '2025-01-10')!;
    const sat = buildPortfolio(positions, prices, SPY, cal, '2025-01-11')!;
    expect(sat.days).toEqual(fri.days);
    expect(sat.cagr).toBe(fri.cagr);
    expect(sat.benchmarkCagr).toBe(fri.benchmarkCagr);
    expect(sat.inverseGap).toBe(fri.inverseGap);
  });
  it('can start with a row that is not an idle day', () => {
    const b = [{ ...positions[1], exitDate: null, exitReason: null }];
    const r = buildPortfolio(b, prices, SPY, cal, '2025-01-13')!;
    expect(r.days[0].date).toBe('2025-01-08');
    expect(r.days[0].value).toBeCloseTo(10500, 6);
    expect(r.days[0].value).not.toBeCloseTo(r.days[0].benchmarkValue, 0);
  });
  it('returns null with no positions', () => {
    expect(buildPortfolio([], prices, SPY, cal, '2025-01-13')).toBeNull();
  });
});

describe('cagr', () => {
  it('throws on a non-positive span or start value', () => {
    expect(() => cagr(10000, 10000, '2025-01-06', '2025-01-06')).toThrow(RangeError);
    expect(() => cagr(10000, 10000, '2025-01-13', '2025-01-06')).toThrow(RangeError); // endDate before startDate
    expect(() => cagr(0, 1, '2025-01-06', '2025-01-13')).toThrow(RangeError);
    expect(() => cagr(-10000, 10000, '2025-01-06', '2025-01-13')).toThrow(RangeError);
  });
  it('throws on a negative or non-numeric end value, and allows a total loss', () => {
    expect(() => cagr(10000, -1, '2025-01-06', '2025-01-13')).toThrow(RangeError);
    expect(() => cagr(10000, Number.NaN, '2025-01-06', '2025-01-13')).toThrow(RangeError);
    expect(cagr(10000, 0, '2025-01-06', '2025-01-13')).toBe(-1);
  });
  it('doubling in ten years is 7.18% a year', () => {
    expect(cagr(10000, 20000, '2012-01-03', '2022-01-03')).toBeCloseTo(0.071763, 5);
  });
});
