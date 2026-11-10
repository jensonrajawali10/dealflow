import { expect, it } from 'vitest';
import { NOT_SCORABLE_REASONS } from '../../src/core/types';
import type { personStats } from '../../src/db/schema';
import {
  callHeadline,
  changeFieldText,
  formatDay,
  formatMadeAt,
  formatMoney,
  formatPercent,
  formatPoints,
  entryPending,
  headlineStats,
  hitRateText,
  initials,
  safeHref,
  reasonText,
  tradeAccountText,
  verdictText,
} from '../../src/site/display';
import type { PortfolioDay } from '../../src/scoring/portfolio';

const noStats: typeof personStats.$inferSelect = {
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
  spanDays: null,
  eligible: false,
};
const stats = { ...noStats, cagr: 0.12, benchmarkCagr: 0.1, gap: 0.02, inverseGap: -0.03, scorableCalls: 4 };

/** A portfolio whose first and last rows are `first` and `last`, ending at the given values. */
const portfolio = (first: string, last: string, value: number, benchmarkValue: number, inverseValue: number): PortfolioDay[] => [
  { date: first, value: 10_050, benchmarkValue: 10_020, inverseValue: 9_950 },
  { date: last, value, benchmarkValue, inverseValue },
];

it('verdict copy reads "Right" or "Wrong under rule N" and gives the not-scorable reason in plain words', () => {
  expect(verdictText({ verdict: 'right', rule: 1, reason: null })).toBe('Right');
  expect(verdictText({ verdict: 'right', rule: 3, reason: null })).toBe('Right');
  expect(verdictText({ verdict: 'wrong', rule: 1, reason: null })).toBe('Wrong under rule 1');
  expect(verdictText({ verdict: 'wrong', rule: 2, reason: null })).toBe('Wrong under rule 2');
  expect(verdictText({ verdict: 'open', rule: 1, reason: null })).toBe('Open');
  expect(verdictText({ verdict: 'not_scorable', rule: 4, reason: 'hold_without_stance' })).toBe(
    'Not scorable: hold without a stance',
  );
  expect(verdictText({ verdict: 'not_scorable', rule: null, reason: null })).toBe('Not scorable');
  expect(NOT_SCORABLE_REASONS.map(reasonText)).toEqual([
    'vague',
    'conditional',
    'untestable',
    'hold without a stance',
    'late target',
    'revision',
    'no price data',
    'same-day reversal',
    'closing trade',
    'split target',
    'withdrawn by the filer',
  ]);
});

it('a trade says whose account it was in and the disclosed range, when the filing gave them', () => {
  expect(tradeAccountText('spouse', '$1,001 - $15,000')).toBe('Spouse’s account · $1,001 - $15,000');
  expect(tradeAccountText('self', '$15,001 - $50,000')).toBe('Own account · $15,001 - $50,000');
  expect(tradeAccountText('joint', '$1,000,001 - $5,000,000')).toBe('Joint account · $1,000,001 - $5,000,000');
  expect(tradeAccountText('dependent', null)).toBe('Dependent child’s account');
  expect(tradeAccountText(null, '$1,001 - $15,000')).toBe('$1,001 - $15,000');
  expect(tradeAccountText(null, null)).toBeNull(); // a call that is no filed trade shows no such line
});

it('change-log entries name the owner and the disclosed amount in plain words', () => {
  expect(changeFieldText('owner')).toBe('Account owner');
  expect(changeFieldText('amount_range')).toBe('Disclosed amount');
  expect(changeFieldText('claim_topic')).toBe('Claim topic');
});

it('headline stats show CAGR and gap only for a portfolio spanning at least 365 days, else the total return so far', () => {
  // 2024-01-11 to 2025-01-10 is 365 days (2024 is a leap year).
  expect(headlineStats(stats, portfolio('2024-01-11', '2025-01-10', 12_000, 10_500, 9_000))).toEqual({
    kind: 'cagr',
    cagr: 0.12,
    benchmarkCagr: 0.1,
    gap: 0.02,
    inverseGap: -0.03,
    from: '2024-01-11',
    to: '2025-01-10',
  });
  const short = headlineStats(stats, portfolio('2024-01-11', '2025-01-09', 12_000, 10_500, 9_000));
  expect(short).toMatchObject({ kind: 'total', from: '2024-01-11', to: '2025-01-09' });
  // Total returns from the $10,000 start.
  expect(short.kind === 'total' && [short.total, short.benchmarkTotal, short.inverseTotal]).toEqual([0.2, 0.05, -0.1]);
  // A stored CAGR missing for a long span still falls back to the total return.
  expect(headlineStats({ ...stats, cagr: null }, portfolio('2024-01-11', '2026-01-09', 12_000, 10_500, 9_000)).kind).toBe(
    'total',
  );
});

it('headline stats: no scorable calls is "none"; scorable calls without a portfolio rest on the hit rate', () => {
  expect(headlineStats(null, [])).toEqual({ kind: 'none' }); // the scorer hasn't run yet
  expect(headlineStats(noStats, [])).toEqual({ kind: 'none' });
  expect(headlineStats({ ...noStats, allCalls: 3, scorableShare: 0 }, [])).toEqual({ kind: 'none' });
  expect(headlineStats({ ...noStats, group: 'ceo', scorableCalls: 5, hitRate: 0.6 }, [])).toEqual({ kind: 'hitRate' });
});

it('formats percents, points, money, days and initials', () => {
  expect(formatPercent(0.1234)).toBe('+12.3%');
  expect(formatPercent(-0.04)).toBe('−4.0%');
  expect(formatPercent(0)).toBe('0.0%');
  expect(formatPercent(-0.00004)).toBe('0.0%');
  expect(formatPercent(0.5, { signed: false })).toBe('50.0%');
  expect(formatPoints(0.025)).toBe('+2.5 pts');
  expect(formatPoints(-0.1)).toBe('−10.0 pts');
  expect(formatMoney(14_231.4)).toBe('$14,231');
  expect(formatDay('2025-01-13')).toBe('Jan 13, 2025');
  expect(formatMadeAt(new Date('2025-01-11T01:30:00Z'))).toBe('Jan 10, 2025'); // 8:30pm Friday in New York
  expect(initials('Dana Demo')).toBe('DD');
  expect(initials('Jim Cramer')).toBe('JC');
  expect(initials('Alexandria Ocasio-Cortez')).toBe('AO');
  expect(initials('Madonna')).toBe('M');
});

it('call headlines say what was called, on what', () => {
  const motors = { name: 'Demo Motors' };
  const base = { type: 'stance' as const, direction: null, targetValue: null, deadline: null, claimText: null };
  expect(callHeadline({ ...base, direction: 'bullish' }, motors)).toBe('Bullish on Demo Motors');
  expect(callHeadline({ ...base, direction: 'bearish' }, motors)).toBe('Bearish on Demo Motors');
  expect(callHeadline({ ...base, direction: 'hold' }, motors)).toBe('Hold on Demo Motors');
  expect(callHeadline({ ...base, type: 'trade', direction: 'bullish' }, motors)).toBe('Bullish trade in Demo Motors');
  expect(
    callHeadline({ ...base, type: 'target', targetValue: 6500, deadline: '2026-12-31' }, { name: 'Demo 500 index' }),
  ).toBe('Target 6,500 for Demo 500 index by Dec 31, 2026');
  expect(callHeadline({ ...base, type: 'claim', claimText: 'Robotaxis in 10 cities by 2026' }, null)).toBe(
    'Robotaxis in 10 cities by 2026',
  );
});

it('headline stats: a long span with no stored growth rate says so, apart from a short span', () => {
  const long = headlineStats({ ...noStats, scorableCalls: 3, cagr: null }, portfolio('2024-01-11', '2026-01-09', 12_000, 10_500, 9_000));
  expect(long).toMatchObject({ kind: 'total', reason: 'no_rate' });
  const short = headlineStats({ ...noStats, scorableCalls: 3 }, portfolio('2024-01-11', '2024-06-09', 12_000, 10_500, 9_000));
  expect(short).toMatchObject({ kind: 'total', reason: 'short' });
});

it('safeHref passes only http and https links', () => {
  expect(safeHref('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
  expect(safeHref('http://example.com/a')).toBe('http://example.com/a');
  expect(safeHref('HTTPS://example.com/a')).toBe('HTTPS://example.com/a');
  for (const bad of ['javascript:alert(1)', ' javascript:alert(1)', 'data:text/html,hi', 'ftp://example.com', '/relative', '', 'nope']) {
    expect(safeHref(bad)).toBeNull();
  }
  expect(safeHref(null)).toBeNull();
});

it('a call is pending when it is open and has no entry date yet', () => {
  const open = { verdict: 'open' as const, rule: 1, reason: null };
  expect(entryPending({ type: 'stance', verdict: open, outcome: null })).toBe(true);
  expect(entryPending({ type: 'stance', verdict: open, outcome: { entryDate: null } })).toBe(true);
  expect(entryPending({ type: 'stance', verdict: open, outcome: { entryDate: '2026-11-09' } })).toBe(false);
  expect(entryPending({ type: 'claim', verdict: open, outcome: null })).toBe(false);
  expect(entryPending({ type: 'stance', verdict: { verdict: 'right', rule: 1, reason: null }, outcome: null })).toBe(false);
  expect(entryPending({ type: 'stance', verdict: { verdict: 'not_scorable', rule: 4, reason: 'vague' }, outcome: null })).toBe(false);
});

it('the hit rate uses one count for its numerator and its denominator', () => {
  const tv = { ...noStats, hitRate: 0.6, closedScored: 20, resolvedClaims: 0 };
  expect(hitRateText(tv)).toBe('60.0% (12 of 20 closed calls)');
  // A CEO with closed non-claim calls too: claims alone make the count, so 10 of 20 and not 15 of 20.
  const ceo = { ...noStats, group: 'ceo' as const, hitRate: 0.5, closedScored: 30, resolvedClaims: 20 };
  expect(hitRateText(ceo, 'resolved claims')).toBe('50.0% (10 of 20 resolved claims)');
  expect(hitRateText({ ...noStats, hitRate: null })).toBe('No closed calls yet');
});
