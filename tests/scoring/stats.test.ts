import { describe, expect, it } from 'vitest';
import type { Group, NotScorableReason } from '../../src/core/types';
import { Calendar } from '../../src/prices/calendar';
import { buildPortfolio, type PortfolioResult } from '../../src/scoring/portfolio';
import { computePersonStats, type PersonStats, rankLeaderboard, wilsonLowerBound } from '../../src/scoring/stats';
import { type CallInput, tradeMadeAt } from '../../src/scoring/threads';
import type { Outcome } from '../../src/scoring/verdicts';
import { priceLookup } from '../helpers/prices';

const SPY = 1;
const STOCK = 2;
const INDEX = 10;

/** A bullish stance on the stock by person 1, made at midday New York time (17:00 UTC) on `day`. */
function call(id: number, day: string, over: Partial<CallInput> = {}): CallInput {
  return {
    id,
    personId: 1,
    assetId: STOCK,
    assetType: 'stock',
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date(`${day}T17:00:00Z`),
    lastPriceDate: null,
    ...over,
  };
}

const target = (id: number, day: string, over: Partial<CallInput> = {}) =>
  call(id, day, { assetId: INDEX, assetType: 'index', type: 'target', targetValue: 6000, deadline: '2025-12-31', ...over });
const claim = (id: number, day: string, over: Partial<CallInput> = {}) =>
  call(id, day, { assetId: null, assetType: null, type: 'claim', direction: null, deadline: '2025-12-31', ...over });
/** A Congress trade on the stock, made at 12:00 New York time on its trade date. */
const trade = (id: number, tradeDate: string, over: Partial<CallInput> = {}) =>
  call(id, tradeDate, { type: 'trade', tradeDate, madeAt: tradeMadeAt(tradeDate), ...over });

const NOTHING_MEASURED = {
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

/** An outcome as scoreCall returns it. Stats read only its rule, verdict and missPct. */
function outcome(callId: number, rule: Outcome['rule'], verdict: Outcome['verdict'], over: Partial<Outcome> = {}): Outcome {
  return { callId, rule, verdict, ...NOTHING_MEASURED, ...over };
}
const notScorable = (callId: number, reason: NotScorableReason) =>
  outcome(callId, 4, 'not_scorable', { notScorableReason: reason });

/** `n` stance calls judged right: the last made on `last`, the others on `first`. */
function rightCalls(n: number, first: string, last: string) {
  const calls = Array.from({ length: n }, (_, i) => call(i + 1, i === n - 1 ? last : first));
  return { calls, outcomes: calls.map((c) => outcome(c.id, 1, 'right')) };
}

/** Ruling R7a: every number in the stats is finite, never NaN or Infinity. */
const allFinite = (s: PersonStats) => Object.values(s).every((v) => typeof v !== 'number' || Number.isFinite(v));

describe('wilsonLowerBound', () => {
  it('gives the lower end of the 95% Wilson score interval', () => {
    expect(wilsonLowerBound(70, 100)).toBeCloseTo(0.6041, 4);
    expect(wilsonLowerBound(3, 3)).toBeCloseTo(0.4385, 4);
  });

  it('takes z for another confidence level', () => {
    // 99%, z = 2.576: (70 + 3.317888 - 2.576 * sqrt(70 * 30 / 100 + 1.658944)) / (100 + 6.635776) = 61.055764 / 106.635776
    expect(wilsonLowerBound(70, 100, 2.576)).toBeCloseTo(0.5726, 4);
  });

  it('is null when n = 0, and exactly 0 with no successes', () => {
    expect(wilsonLowerBound(0, 0)).toBeNull();
    expect(wilsonLowerBound(0, 20)).toBe(0);
  });

  it('throws unless 0 <= successes <= n and z > 0', () => {
    expect(() => wilsonLowerBound(4, 3)).toThrow(RangeError);
    expect(() => wilsonLowerBound(-1, 3)).toThrow(RangeError);
    expect(() => wilsonLowerBound(Number.NaN, 3)).toThrow(RangeError);
    expect(() => wilsonLowerBound(1, 3, 0)).toThrow(RangeError);
  });
});

describe('computePersonStats', () => {
  it('counts hit rate, scorable share, miss % and span from the outcomes', () => {
    const calls = [
      call(1, '2024-01-10'),
      call(2, '2024-02-01', { direction: 'bearish' }),
      call(3, '2024-03-01'),
      target(4, '2024-01-05'),
      target(5, '2024-01-20', { deadline: '2025-06-30' }),
      target(6, '2024-06-03', { deadline: '2026-12-31' }),
      claim(7, '2024-04-01', { resolution: 'true' }),
      claim(8, '2024-04-02', { deadline: '2026-12-31' }),
      call(9, '2023-06-01', { notScorableReason: 'vague' }), // made first, but not scorable
      target(10, '2024-09-03', { assetId: STOCK, assetType: 'stock', targetValue: 250 }), // made last, but split (R5h)
      call(11, '2024-05-01'),
    ];
    const outcomes = [
      outcome(1, 1, 'right'),
      outcome(2, 1, 'wrong'),
      outcome(3, 1, 'open', { entryDate: '2024-03-04', entryPrice: 100, assetReturn: 0.05 }),
      outcome(4, 2, 'right', { missPct: 0.1 }),
      outcome(5, 2, 'wrong', { missPct: 0.3 }),
      outcome(6, 2, 'open'),
      outcome(7, 3, 'right'),
      outcome(8, 3, 'open'),
      notScorable(9, 'vague'),
      notScorable(10, 'split'),
      notScorable(11, 'no_price_data'),
      outcome(99, 1, 'right'), // a call this person didn't make: ignored
    ];
    const portfolio: PortfolioResult = { days: [], cagr: 0.12, benchmarkCagr: 0.1, gap: 0.02, inverseGap: -0.21 };

    expect(computePersonStats(1, 'strategist', calls, outcomes, portfolio)).toEqual({
      personId: 1,
      group: 'strategist',
      cagr: 0.12,
      benchmarkCagr: 0.1,
      gap: 0.02,
      inverseGap: -0.21,
      hitRate: 0.6, // right 1, 4 and 7 of the closed 1, 2, 4, 5 and 7
      closedScored: 5,
      scorableCalls: 8, // the closed five and the open 3, 6 and 8
      allCalls: 11,
      scorableShare: expect.closeTo(8 / 11, 12),
      avgMissPct: 0.2, // closed targets only: (0.1 + 0.3) / 2
      deadlinesMoved: 0,
      resolvedClaims: 1,
      claimWilson: expect.closeTo(1 / 4.8416, 12), // 1 of 1: 1 / (1 + 1.96^2)
      spanDays: 150, // 2024-01-05 (call 4) to 2024-06-03 (call 6)
      eligible: false,
    });
  });

  it('only open calls → hitRate null, no NaN anywhere, not eligible', () => {
    // Review Focus 3, for a pundit and a CEO alike.
    const calls = [call(1, '2025-03-03'), target(2, '2025-03-05'), claim(3, '2025-03-07')];
    const outcomes = [
      outcome(1, 1, 'open', { entryDate: '2025-03-04', entryPrice: 100, assetReturn: 0.02 }),
      outcome(2, 2, 'open'),
      outcome(3, 3, 'open'),
    ];
    for (const group of ['tv', 'ceo'] as const) {
      const s = computePersonStats(1, group, calls, outcomes, null);
      expect(s).toMatchObject({
        cagr: null,
        benchmarkCagr: null,
        gap: null,
        inverseGap: null,
        hitRate: null,
        closedScored: 0,
        scorableCalls: 3,
        allCalls: 3,
        scorableShare: 1,
        avgMissPct: null,
        resolvedClaims: 0,
        claimWilson: null,
        spanDays: 4,
        eligible: false,
      });
      expect(allFinite(s)).toBe(true);
      expect(rankLeaderboard([s], group)).toEqual([]);
      expect(rankLeaderboard([s], 'overall')).toEqual([]);
    }
  });

  it('gives a person with no calls, or none scorable, zero counts and null ratios', () => {
    expect(computePersonStats(1, 'tv', [], [], null)).toEqual({
      personId: 1,
      group: 'tv',
      cagr: null,
      benchmarkCagr: null,
      gap: null,
      inverseGap: null,
      hitRate: null,
      closedScored: 0,
      scorableCalls: 0,
      allCalls: 0,
      scorableShare: null,
      avgMissPct: null,
      deadlinesMoved: 0,
      resolvedClaims: 0,
      claimWilson: null,
      spanDays: 0,
      eligible: false,
    });
    const vague = computePersonStats(1, 'tv', [call(1, '2025-03-03', { notScorableReason: 'vague' })], [notScorable(1, 'vague')], null);
    expect(vague).toMatchObject({ allCalls: 1, scorableCalls: 0, scorableShare: 0, hitRate: null, spanDays: 0, eligible: false });
  });

  it('19 closed calls → not eligible; 20 spanning 729 days → not eligible; 20 spanning 730 → eligible', () => {
    const stats = (n: number, last: string) => {
      const { calls, outcomes } = rightCalls(n, '2023-01-02', last);
      return computePersonStats(1, 'tv', calls, outcomes, null);
    };
    expect(stats(19, '2025-06-02')).toMatchObject({ closedScored: 19, spanDays: 882, eligible: false });
    expect(stats(20, '2024-12-31')).toMatchObject({ closedScored: 20, spanDays: 729, eligible: false });
    expect(stats(20, '2025-01-01')).toMatchObject({ closedScored: 20, spanDays: 730, eligible: true });
  });

  it('open calls do not count toward the 20 (ruling R7e)', () => {
    // 25 open calls spanning 882 days: scorable, but none scored yet.
    const open = Array.from({ length: 25 }, (_, i) => call(i + 1, i === 24 ? '2025-06-02' : '2023-01-02'));
    const allOpen = computePersonStats(1, 'tv', open, open.map((c) => outcome(c.id, 1, 'open')), null);
    expect(allOpen).toMatchObject({ scorableCalls: 25, closedScored: 0, spanDays: 882, eligible: false });

    // 19 closed calls and 5 open ones: 24 scorable calls, still one closed call short.
    const { calls, outcomes } = rightCalls(19, '2023-01-02', '2025-06-02');
    const more = [20, 21, 22, 23, 24].map((id) => call(id, '2024-03-01'));
    const mixed = computePersonStats(1, 'tv', [...calls, ...more], [...outcomes, ...more.map((c) => outcome(c.id, 1, 'open'))], null);
    expect(mixed).toMatchObject({ scorableCalls: 24, closedScored: 19, spanDays: 882, eligible: false });

    // The 20th closed call makes the person eligible, whichever way it was judged.
    const closed = [...outcomes, outcome(20, 1, 'wrong'), ...more.slice(1).map((c) => outcome(c.id, 1, 'open'))];
    expect(computePersonStats(1, 'tv', [...calls, ...more], closed, null)).toMatchObject({ closedScored: 20, eligible: true });
  });

  it('measures the span between New York dates', () => {
    const { calls, outcomes } = rightCalls(20, '2023-01-02', '2025-01-01');
    // 03:00 UTC on 2025-01-01 is still 2024-12-31 in New York, so the span is 729 days, not 730.
    calls[19] = { ...calls[19], madeAt: new Date('2025-01-01T03:00:00Z') };
    expect(computePersonStats(1, 'tv', calls, outcomes, null)).toMatchObject({ spanDays: 729, eligible: false });
    calls[19] = { ...calls[19], madeAt: new Date('2025-01-01T05:00:00Z') }; // midnight in New York
    expect(computePersonStats(1, 'tv', calls, outcomes, null)).toMatchObject({ spanDays: 730, eligible: true });
  });

  it('applies the CEO rule to CEOs and the calls-and-span rule to everyone else', () => {
    // 20 resolved claims made within 100 days.
    const claims = Array.from({ length: 20 }, (_, i) => claim(i + 1, i === 19 ? '2024-04-10' : '2024-01-01', { resolution: 'true' }));
    const claimOutcomes = claims.map((c) => outcome(c.id, 3, 'right'));
    expect(computePersonStats(1, 'ceo', claims, claimOutcomes, null)).toMatchObject({ resolvedClaims: 20, eligible: true });
    expect(computePersonStats(1, 'tv', claims, claimOutcomes, null)).toMatchObject({ spanDays: 100, eligible: false });

    // 20 stance calls over 730 days and no claims.
    const { calls, outcomes } = rightCalls(20, '2023-01-02', '2025-01-01');
    expect(computePersonStats(1, 'tv', calls, outcomes, null)).toMatchObject({ eligible: true });
    expect(computePersonStats(1, 'ceo', calls, outcomes, null)).toMatchObject({ resolvedClaims: 0, eligible: false });
  });

  it('gives CEOs the Wilson bound on their resolved claims', () => {
    const resolved = Array.from({ length: 20 }, (_, i) => claim(i + 1, '2024-03-01', { resolution: i < 14 ? 'true' : 'false' }));
    const calls = [
      ...resolved,
      claim(21, '2025-02-03', { deadline: '2027-12-31' }),
      claim(22, '2025-02-04', { deadline: '2027-12-31' }),
      claim(23, '2024-05-01', { notScorableReason: 'untestable', resolution: 'false' }), // not scorable: no stats
    ];
    const outcomes = [
      ...resolved.map((c, i) => outcome(c.id, 3, i < 14 ? 'right' : 'wrong')),
      outcome(21, 3, 'open'),
      outcome(22, 3, 'open'),
      notScorable(23, 'untestable'),
    ];
    const s = computePersonStats(1, 'ceo', calls, outcomes, null);
    expect(s).toMatchObject({ allCalls: 23, scorableCalls: 22, closedScored: 20, resolvedClaims: 20, hitRate: 0.7, eligible: true });
    // (14 + 1.9208 - 1.96 * sqrt(14 * 6 / 20 + 0.9604)) / (20 + 3.8416) = 11.468363 / 23.8416
    expect(s.claimWilson).toBeCloseTo(0.481023, 6);

    // 19 resolved claims aren't enough, however many are open.
    expect(computePersonStats(1, 'ceo', calls.slice(1), outcomes.slice(1), null)).toMatchObject({ resolvedClaims: 19, eligible: false });
  });

  it('counts claims whose deadline moved', () => {
    const calls = [
      claim(1, '2024-06-03', { deadline: '2025-06-30', resolution: 'false', deadlineMoved: true }),
      claim(2, '2025-05-15', { deadline: '2026-12-31' }), // the new deadline, a new claim
      claim(3, '2024-02-01', { deadline: '2024-12-31', resolution: 'false', deadlineMoved: true }),
      claim(4, '2024-07-01', { deadline: '2025-12-31', resolution: 'true' }),
      target(5, '2025-01-06', { deadlineMoved: true }), // not a claim
    ];
    const outcomes = [outcome(1, 3, 'wrong'), outcome(2, 3, 'open'), outcome(3, 3, 'wrong'), outcome(4, 3, 'right'), outcome(5, 2, 'open')];
    expect(computePersonStats(1, 'ceo', calls, outcomes, null).deadlinesMoved).toBe(2);
  });

  it('maps a non-finite CAGR from a very short span to null', () => {
    // One trading day in which the stock goes from 1 to 10: the portfolio's CAGR overflows to Infinity.
    const cal = Calendar.fromDates(['2025-01-06', '2025-01-07']);
    const prices = priceLookup({
      [SPY]: { '2025-01-06': 100, '2025-01-07': 101 },
      [STOCK]: { '2025-01-06': 1, '2025-01-07': 10 },
    });
    const position = { callId: 1, side: 1 as const, entryDate: '2025-01-06', exitDate: null, exitReason: null, returnAssetId: STOCK };
    const portfolio = buildPortfolio([position], prices, SPY, cal, '2025-01-07');
    expect(portfolio?.cagr).toBe(Infinity);

    const s = computePersonStats(1, 'tv', [call(1, '2025-01-03')], [outcome(1, 1, 'open')], portfolio);
    expect(s).toMatchObject({ cagr: null, gap: null });
    const spyCagr = 1.01 ** 365.25 - 1; // SPY's 1% that day, annualized: finite
    expect(s.benchmarkCagr).toBeCloseTo(spyCagr, 6);
    expect(s.inverseGap).toBeCloseTo(-1 - spyCagr, 6); // the flipped portfolio lost everything: CAGR -1
    expect(allFinite(s)).toBe(true);

    const broken: PortfolioResult = { days: [], cagr: Infinity, benchmarkCagr: Infinity, gap: Number.NaN, inverseGap: -Infinity };
    expect(computePersonStats(1, 'tv', [], [], broken)).toMatchObject({ cagr: null, benchmarkCagr: null, gap: null, inverseGap: null });
  });

  it('maps an infinite miss % average to null', () => {
    // A target whose level ended at 0 has an infinite miss %, so the average has no finite value.
    const calls = [target(1, '2024-01-05'), target(2, '2024-01-08', { deadline: '2025-06-30' })];
    const outcomes = [outcome(1, 2, 'wrong', { missPct: Infinity }), outcome(2, 2, 'right', { missPct: 0.1 })];
    const s = computePersonStats(1, 'strategist', calls, outcomes, null);
    expect(s).toMatchObject({ avgMissPct: null, hitRate: 0.5 });
    expect(allFinite(s)).toBe(true);
  });

  it('throws on a call without an outcome or made by someone else', () => {
    expect(() => computePersonStats(1, 'tv', [call(1, '2025-03-03')], [], null)).toThrow('call 1 has no outcome');
    expect(() => computePersonStats(2, 'tv', [call(1, '2025-03-03')], [outcome(1, 1, 'right')], null)).toThrow(
      'call 1 belongs to person 1, not 2',
    );
  });
});

describe('computePersonStats: reaffirms and closing trades (ruling R7b)', () => {
  it('counts them in allCalls only, so one position counts once', () => {
    // Congress: a purchase (1), a second purchase that reaffirms it (2) and mirrors its verdict (R5d), a short
    // sale of another stock (3), a purchase still open (4), and the sale that closes 1 (5).
    const calls = [
      trade(1, '2024-01-10'),
      trade(2, '2024-06-03'),
      trade(3, '2024-02-01', { assetId: 3, direction: 'bearish' }),
      trade(4, '2024-04-01', { assetId: 4 }),
      trade(5, '2024-08-01', { direction: 'bearish' }),
    ];
    const outcomes = [
      outcome(1, 1, 'right'),
      outcome(2, 1, 'right'),
      outcome(3, 1, 'wrong'),
      outcome(4, 1, 'open'),
      notScorable(5, 'closing_trade'),
    ];

    const counted = computePersonStats(1, 'congress', calls, outcomes, null, new Set([2, 5]));
    // 1, 3 and 4 are scorable, 1 and 3 closed; the span runs from 1 (2024-01-10) to 4 (2024-04-01).
    expect(counted).toMatchObject({ allCalls: 5, scorableCalls: 3, closedScored: 2, hitRate: 0.5, scorableShare: 1, spanDays: 82 });

    // Counted on its own, the reaffirm would score 1's position twice and stretch the span to 2024-06-03.
    const twice = computePersonStats(1, 'congress', calls, outcomes, null);
    expect(twice).toMatchObject({ allCalls: 5, scorableCalls: 4, closedScored: 3, scorableShare: 0.8, spanDays: 145 });
    expect(twice.hitRate).toBeCloseTo(2 / 3, 12);
  });

  it('19 real calls plus 5 reaffirms is still not eligible', () => {
    const { calls, outcomes } = rightCalls(19, '2023-01-02', '2025-06-02');
    const reaffirms = [20, 21, 22, 23, 24].map((id) => call(id, '2023-03-01'));
    const all = [...calls, ...reaffirms];
    const allOutcomes = [...outcomes, ...reaffirms.map((c) => outcome(c.id, 1, 'right'))];

    const s = computePersonStats(1, 'tv', all, allOutcomes, null, new Set([20, 21, 22, 23, 24]));
    expect(s).toMatchObject({ allCalls: 24, scorableCalls: 19, closedScored: 19, hitRate: 1, scorableShare: 1, eligible: false });
    expect(computePersonStats(1, 'tv', all, allOutcomes, null)).toMatchObject({ scorableCalls: 24, eligible: true });
  });
});

describe('rankLeaderboard', () => {
  /** Stats for ranking: eligible, with no gap or claim bound unless given. */
  function person(personId: number, group: Group, over: Partial<PersonStats> = {}): PersonStats {
    return {
      personId,
      group,
      cagr: null,
      benchmarkCagr: null,
      gap: null,
      inverseGap: null,
      hitRate: null,
      closedScored: 0,
      scorableCalls: 0,
      allCalls: 0,
      scorableShare: null,
      avgMissPct: null,
      deadlinesMoved: 0,
      resolvedClaims: 0,
      claimWilson: null,
      spanDays: 0,
      eligible: true,
      ...over,
    };
  }

  const people = [
    person(1, 'tv', { gap: 0.02 }),
    person(2, 'strategist', { gap: 0.05 }),
    person(3, 'congress', { gap: -0.01 }),
    person(4, 'ceo', { gap: 0.3, claimWilson: 0.4 }),
    person(5, 'ceo', { claimWilson: 0.55 }),
    person(6, 'ceo', { claimWilson: 0.7, eligible: false }),
    person(7, 'tv', { gap: 0.09, eligible: false }),
  ];
  const ids = (stats: PersonStats[], board: Group | 'overall') => rankLeaderboard(stats, board).map((s) => s.personId);

  it('overall board excludes CEOs; CEO board ranks by claimWilson', () => {
    expect(ids(people, 'overall')).toEqual([2, 1, 3]); // by gap: CEO 4's gap doesn't count, 7 isn't eligible
    expect(ids(people, 'ceo')).toEqual([5, 4]); // 6 has the highest bound but isn't eligible
  });

  it('ranks each other board by gap, with only its own eligible people', () => {
    expect(ids(people, 'tv')).toEqual([1]);
    expect(ids(people, 'strategist')).toEqual([2]);
    expect(ids(people, 'congress')).toEqual([3]);
  });

  it('breaks ties by personId', () => {
    const tied = [person(12, 'tv', { gap: 0.03 }), person(11, 'congress', { gap: 0.03 }), person(9, 'tv', { gap: -0.5 })];
    expect(ids(tied, 'overall')).toEqual([11, 12, 9]);
    expect(ids([person(8, 'ceo', { claimWilson: 0.5 }), person(3, 'ceo', { claimWilson: 0.5 })], 'ceo')).toEqual([3, 8]);
  });

  it('leaves an eligible person without a gap off the gap-ranked boards (ruling R7d)', () => {
    const stats = [
      person(1, 'tv', { gap: 0.02 }),
      person(2, 'strategist'), // eligible, but no portfolio (say, only rate calls): nothing to rank by
      person(3, 'strategist', { gap: -0.4 }),
      person(4, 'tv', { gap: 0 }), // a gap of zero is a gap
    ];
    expect(ids(stats, 'overall')).toEqual([1, 4, 3]);
    expect(ids(stats, 'strategist')).toEqual([3]);
    expect(ids(stats, 'tv')).toEqual([1, 4]);
  });

  it('leaves the input as it was', () => {
    const input = [person(1, 'tv', { gap: 0.01 }), person(2, 'tv', { gap: 0.02 }), person(3, 'tv', { gap: 0.03, eligible: false })];
    expect(ids(input, 'tv')).toEqual([2, 1]);
    expect(input.map((s) => s.personId)).toEqual([1, 2, 3]);
  });
});
