import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { restoreCall, takeDownCall } from '../../src/core/calls';
import type { Group } from '../../src/core/types';
import type { Db } from '../../src/db/client';
import {
  asset,
  assetTicker,
  call,
  outcome,
  person,
  personStats,
  portfolioDaily,
  priceGapLog,
  prices,
} from '../../src/db/schema';
import { scoreAll } from '../../src/jobs/score-all';
import type * as Portfolio from '../../src/scoring/portfolio';
import { tradeMadeAt } from '../../src/scoring/threads';
import { createTestDb } from '../helpers/db';

/** One test's injected fault: building the portfolio that holds this call throws a TypeError. Null: no fault. */
const fault = vi.hoisted(() => ({ callId: null as number | null }));
vi.mock('../../src/scoring/portfolio', async (importOriginal) => {
  const real = await importOriginal<typeof Portfolio>();
  const buildPortfolio: typeof real.buildPortfolio = (positions, ...rest) => {
    if (positions.some((p) => p.callId === fault.callId)) throw new TypeError('sample fault while building the portfolio');
    return real.buildPortfolio(positions, ...rest);
  };
  return { ...real, buildPortfolio };
});

/** Prices by date: one number when close = adj_close, else [close, adj_close]. */
type Prices = Record<string, number | [number, number]>;

async function addAsset(db: Db, values: typeof asset.$inferInsert, series: Prices = {}): Promise<number> {
  const [row] = await db.insert(asset).values(values).returning();
  const rows = Object.entries(series).map(([date, p]) => {
    const [close, adjClose] = Array.isArray(p) ? p : [p, p];
    return { assetId: row.id, date, close, adjClose };
  });
  if (rows.length > 0) await db.insert(prices).values(rows);
  return row.id;
}

/** SPY, whose price dates are the trading days. */
async function addSpy(db: Db, series: Prices): Promise<number> {
  const id = await addAsset(db, { ticker: 'SPY', name: 'SPDR S&P 500 ETF', type: 'etf' }, series);
  await db.insert(assetTicker).values({ assetId: id, ticker: 'SPY' });
  return id;
}

async function addPerson(db: Db, slug: string, group: Group): Promise<number> {
  const [row] = await db.insert(person).values({ slug, name: slug, group }).returning();
  return row.id;
}

async function addCall(db: Db, values: typeof call.$inferInsert): Promise<number> {
  const [row] = await db.insert(call).values(values).returning();
  return row.id;
}

/** Monday-to-Friday dates from `from` to `to`, inclusive. */
function weekdays(from: string, to: string): string[] {
  const dates: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00Z`); t <= Date.parse(`${to}T00:00:00Z`); t += 86_400_000) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) dates.push(d.toISOString().slice(0, 10));
  }
  return dates;
}

/** The same price on every date, with exceptions. */
const steady = (dates: string[], price: number, except: Prices = {}): Prices => ({
  ...Object.fromEntries(dates.map((d) => [d, price])),
  ...except,
});

/** `before` until `from`, then `after` on `from` and every later date. */
const step = (dates: string[], from: string, before: number, after: number): Prices =>
  Object.fromEntries(dates.map((d) => [d, d < from ? before : after]));

/** Everything scoreAll writes. */
async function tables(db: Db) {
  return {
    call: await db.select().from(call).orderBy(asc(call.id)),
    outcome: await db.select().from(outcome).orderBy(asc(outcome.callId)),
    portfolioDaily: await db.select().from(portfolioDaily).orderBy(asc(portfolioDaily.personId), asc(portfolioDaily.date)),
    personStats: await db.select().from(personStats).orderBy(asc(personStats.personId)),
    priceGapLog: await db.select().from(priceGapLog).orderBy(asc(priceGapLog.id)),
  };
}

const statusOf = async (db: Db, id: number) =>
  (await db.select({ status: call.status, reason: call.notScorableReason }).from(call).where(eq(call.id, id)))[0];
const outcomeOf = async (db: Db, callId: number) =>
  (await db.select().from(outcome).where(eq(outcome.callId, callId)))[0];
const statsOf = async (db: Db, personId: number) =>
  (await db.select().from(personStats).where(eq(personStats.personId, personId)))[0];
const daysOf = (db: Db, personId: number) =>
  db.select().from(portfolioDaily).where(eq(portfolioDaily.personId, personId)).orderBy(asc(portfolioDaily.date));

afterEach(() => {
  vi.restoreAllMocks();
  fault.callId = null;
});

describe('scoreAll', () => {
  it("scores two people's calls, portfolios and stats, and a second run changes nothing", async () => {
    const db = await createTestDb();
    // A sparse calendar: these eleven SPY dates are the only trading days. It starts before the first call, since a
    // call made before the calendar's first day can't be placed.
    await addSpy(db, {
      '2021-01-04': 398,
      '2021-01-06': 400,
      '2021-03-02': 410,
      '2021-06-02': 420,
      '2021-12-01': 430,
      '2022-01-04': 440,
      '2022-06-02': 399,
      '2022-12-30': 486.2025,
      '2023-06-01': 500,
      '2024-06-03': 520,
      '2025-01-06': 486.2025,
    });
    const alpha = await addAsset(db, { ticker: 'AAA', name: 'Alpha Corp', type: 'stock' }, {
      '2021-01-06': 50,
      '2021-03-02': 52,
      '2021-06-02': 55,
      '2021-12-01': 49.5,
      '2022-01-04': 49.5,
      '2022-06-02': 54.45,
    });
    const fund = await addAsset(db, { ticker: 'IDXF', name: 'Sample index fund', type: 'etf' }, {
      '2022-01-04': 200,
      '2022-06-02': 260,
      '2022-12-30': 286,
    });
    // The index's level (close) differs from its adj_close: a target sided on adj_close would be short.
    const index = await addAsset(db, { name: 'Sample index', type: 'index', returnProxyAssetId: fund }, {
      '2022-01-04': [4000, 5000],
      '2022-12-30': [4400, 5500],
    });
    // No Beta price on 2021-06-02: that day carries 2021-03-02 forward and logs a gap.
    const beta = await addAsset(db, { ticker: 'BBB', name: 'Beta Corp', type: 'stock' }, { '2021-03-02': 20, '2021-12-01': 19 });
    const gamma = await addAsset(db, { ticker: 'CCC', name: 'Gamma Corp', type: 'stock' }, { '2024-06-03': 100, '2025-01-06': 105 });

    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const member = await addPerson(db, 'sample-member', 'congress');
    const stance = (madeAt: string, direction: 'bullish' | 'bearish') =>
      addCall(db, { personId: pundit, assetId: alpha, type: 'stance', direction, madeAt: new Date(madeAt) });
    const trade = (assetId: number, tradeDate: string, direction: 'bullish' | 'bearish') =>
      addCall(db, { personId: member, assetId, type: 'trade', direction, tradeDate, madeAt: tradeMadeAt(tradeDate) });

    const buy = await stance('2021-01-05T15:00:00-05:00', 'bullish'); // enters 2021-01-06 at 50
    const stillBuy = await stance('2021-03-01T15:00:00-05:00', 'bullish'); // reaffirms the buy
    const sell = await stance('2021-06-01T15:00:00-04:00', 'bearish'); // reverses at 2021-06-02 (55), short to 2022-06-02
    const target = await addCall(db, {
      personId: pundit,
      assetId: index,
      type: 'target',
      targetValue: 4600, // above the 4,000 level when made: long the index fund to the deadline
      deadline: '2022-12-30',
      madeAt: new Date('2022-01-03T15:00:00-05:00'),
    });
    const claim = await addCall(db, {
      personId: pundit,
      type: 'claim',
      claimText: 'Sample product ships in 2023',
      resolutionTest: 'The product is on sale by the deadline',
      deadline: '2024-01-01',
      resolution: false,
      deadlineMoved: true,
      madeAt: new Date('2023-02-01T15:00:00-05:00'),
    });
    const purchase = await trade(beta, '2021-03-02', 'bullish');
    const sale = await trade(beta, '2021-12-01', 'bearish'); // closes the purchase
    const openPurchase = await trade(gamma, '2024-06-03', 'bullish'); // its window ends after today

    expect(await scoreAll(db, '2025-01-06')).toEqual({ calls: 8, people: 2 });
    const first = await tables(db);

    const row = (id: number) => first.call.find((c) => c.id === id)!;
    const written = (id: number) => {
      const c = row(id);
      return [c.status, c.notScorableReason, c.tradeRole, c.reaffirmsCallId];
    };
    expect(written(buy)).toEqual(['right', null, null, null]); // Alpha +10% vs SPY +5%
    expect(written(stillBuy)).toEqual(['right', null, null, buy]); // mirrors the buy (ruling R5d)
    expect(written(sell)).toEqual(['wrong', null, null, null]); // Alpha -1% vs SPY -5%: a short loses
    expect(written(target)).toEqual(['right', null, null, null]); // 4,400 at the deadline is above 4,000, like 4,600
    expect(written(claim)).toEqual(['wrong', null, null, null]);
    expect(written(purchase)).toEqual(['wrong', null, 'opens', null]); // Beta -5% vs SPY +4.9%
    expect(written(sale)).toEqual(['not_scorable', 'closing_trade', 'closes', null]);
    expect(written(openPurchase)).toEqual(['open', null, 'opens', null]);

    expect(first.outcome.map((o) => o.callId)).toEqual([buy, stillBuy, sell, target, claim, purchase, sale, openPurchase]);
    const outcomeRow = (id: number) => first.outcome.find((o) => o.callId === id)!;
    expect(outcomeRow(buy)).toMatchObject({ rule: 1, verdict: 'right', entryDate: '2021-01-06', exitDate: '2021-06-02' });
    expect(outcomeRow(buy).excessReturn).toBeCloseTo(0.05, 9);
    const measures = (id: number) => ({ ...outcomeRow(id), id: 0, callId: 0 });
    expect(measures(stillBuy)).toEqual(measures(buy));
    expect(outcomeRow(target)).toMatchObject({ rule: 2, verdict: 'right', entryPrice: 4000, exitPrice: 4400 });
    expect(outcomeRow(target).missPct).toBeCloseTo(200 / 4400, 9);
    expect(outcomeRow(openPurchase)).toMatchObject({ verdict: 'open', entryDate: '2024-06-03', exitDate: null });
    expect(outcomeRow(openPurchase).assetReturn).toBeCloseTo(0.05, 9);
    expect(outcomeRow(sale)).toMatchObject({ rule: 4, verdict: 'not_scorable', notScorableReason: 'closing_trade' });

    // The pundit's portfolio, by hand. Positions: long Alpha 2021-01-06 to 2021-06-02, short Alpha to 2022-06-02,
    // long the index fund (the index's return proxy) 2022-01-04 to 2022-12-30. Each day's return:
    //   2021-03-02 long Alpha 52/50 - 1 = +4%                    10,000 x 1.04 = 10,400
    //   2021-06-02 long Alpha 55/52 - 1                           10,400 x 55/52 = 11,000
    //   2021-12-01 short Alpha -(49.5/55 - 1) = +10%              12,100
    //   2022-01-04 short Alpha -(49.5/49.5 - 1) = 0               12,100 (the target enters at this close)
    //   2022-06-02 mean(short Alpha -(54.45/49.5 - 1) = -10%,
    //                   long fund 260/200 - 1 = +30%) = +10%      13,310
    //   2022-12-30 long fund 286/260 - 1 = +10%                   14,641
    //   then nothing is open, so it holds SPY: 486.2025 -> 500 -> 520 -> 486.2025 ends where it started.
    // End value 14,641 = 10,000 x 1.1^4 over 2021-01-06 to 2025-01-06, 1,461 days = 4 years of 365.25 days:
    //   CAGR = 1.4641^(1/4) - 1 = 0.10. SPY: 400 -> 486.2025 = 1.21550625 = 1.05^4, so 0.05. Gap 0.05.
    const days = first.portfolioDaily.filter((d) => d.personId === pundit);
    expect(days.map((d) => d.date)).toEqual([
      '2021-03-02', '2021-06-02', '2021-12-01', '2022-01-04', '2022-06-02',
      '2022-12-30', '2023-06-01', '2024-06-03', '2025-01-06',
    ]);
    const idle = (v: number, spy: number) => (v * spy) / 486.2025;
    const values = [10400, 11000, 12100, 12100, 13310, 14641, idle(14641, 500), idle(14641, 520), 14641];
    values.forEach((v, i) => expect(days[i].value, days[i].date).toBeCloseTo(v, 6));
    const spy = [410, 420, 430, 440, 399, 486.2025, 500, 520, 486.2025];
    spy.forEach((p, i) => expect(days[i].benchmarkValue, days[i].date).toBeCloseTo(p * 25, 6)); // 10,000 / 400
    // The opposite portfolio flips every open day: x 0.96, x 49/52, x 0.9, x 1, x 0.9, x 0.9, then SPY.
    const inverse = [9600, (9600 * 49) / 52, (8640 * 49) / 52, (8640 * 49) / 52, (7776 * 49) / 52, (6998.4 * 49) / 52];
    inverse.forEach((v, i) => expect(days[i].inverseValue, days[i].date).toBeCloseTo(v, 6));
    expect(days[8].inverseValue).toBeCloseTo((6998.4 * 49) / 52, 6);

    const punditStats = first.personStats.find((s) => s.personId === pundit)!;
    expect(punditStats.cagr).toBeCloseTo(0.1, 4);
    expect(punditStats.benchmarkCagr).toBeCloseTo(0.05, 4);
    expect(punditStats.gap).toBeCloseTo(0.05, 4);
    expect(punditStats).toMatchObject({
      group: 'tv',
      hitRate: 0.5, // right: the buy and the target; wrong: the short and the claim (the reaffirm doesn't count)
      closedScored: 4,
      scorableCalls: 4,
      allCalls: 5,
      scorableShare: 1,
      deadlinesMoved: 1,
      resolvedClaims: 1,
      claimWilson: 0,
      spanDays: 757, // 2021-01-05 to 2023-02-01
      eligible: false,
    });
    expect(punditStats.avgMissPct).toBeCloseTo(200 / 4400, 9);

    // The member: the purchase is held 2021-03-02 to the sale on 2021-12-01: 2021-06-02 carries Beta forward (0%),
    // 2021-12-01 is 19/20 - 1 = -5%; SPY from then to 2024-06-03 (430 -> 520), and Gamma +5% on 2025-01-06.
    const memberDays = first.portfolioDaily.filter((d) => d.personId === member);
    expect(memberDays.at(-1)!.value).toBeCloseTo((9500 * 520 * 1.05) / 430, 6);
    expect(first.personStats.find((s) => s.personId === member)).toMatchObject({
      group: 'congress',
      hitRate: 0,
      closedScored: 1,
      scorableCalls: 2, // the purchases; the closing sale doesn't count (ruling R7b)
      allCalls: 3,
      scorableShare: 1,
      avgMissPct: null,
      resolvedClaims: 0,
      claimWilson: null,
      spanDays: 1189,
    });
    expect(first.priceGapLog).toEqual([{ id: expect.any(Number), assetId: beta, date: '2021-06-02', usedDate: '2021-03-02' }]);

    expect(await scoreAll(db, '2025-01-06')).toEqual({ calls: 8, people: 2 });
    expect(await tables(db)).toEqual(first);
  });

  it('keeps a not-scorable reason stored with the call and works out again one an earlier run wrote', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-31');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const madeAt = new Date('2025-01-06T15:00:00-05:00');
    const vague = await addCall(db, { personId: pundit, assetId: stock, type: 'stance', direction: 'bullish', madeAt, notScorableReason: 'vague' });
    // Scored before Sigma's prices had loaded; they have now.
    const stale = await addCall(db, {
      personId: pundit,
      assetId: stock,
      type: 'stance',
      direction: 'bullish',
      madeAt: new Date('2025-01-08T15:00:00-05:00'),
      status: 'not_scorable',
      notScorableReason: 'no_price_data',
    });

    await scoreAll(db, '2025-01-31');
    expect(await statusOf(db, vague)).toEqual({ status: 'not_scorable', reason: 'vague' });
    expect(await statusOf(db, stale)).toEqual({ status: 'open', reason: null });
    expect(await outcomeOf(db, stale)).toMatchObject({ rule: 1, verdict: 'open', entryDate: '2025-01-09', notScorableReason: null });
  });

  it('keeps a trade its filer withdrew not scorable, and opens no position for it (ruling R2-17)', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-31');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, step(dates, '2025-01-15', 10, 12));
    const member = await addPerson(db, 'sample-member', 'congress');
    const buy = (tradeDate: string, over: Partial<typeof call.$inferInsert> = {}) =>
      addCall(db, { personId: member, assetId: stock, type: 'trade', direction: 'bullish', tradeDate, madeAt: tradeMadeAt(tradeDate), ...over });
    // Withdrawn by a later filing, after an earlier run had scored it as the purchase that opened the position.
    const withdrawn = await buy('2025-01-06', { notScorableReason: 'withdrawn', status: 'open', tradeRole: 'opens' });
    const kept = await buy('2025-01-08');

    for (const run of [1, 2]) {
      await scoreAll(db, '2025-01-31');
      expect(await statusOf(db, withdrawn), `run ${run}`).toEqual({ status: 'not_scorable', reason: 'withdrawn' });
      expect(await outcomeOf(db, withdrawn)).toMatchObject({ rule: 4, verdict: 'not_scorable', notScorableReason: 'withdrawn', entryDate: null });
    }
    // The kept purchase opens the position itself, on its own date: there is no earlier one for it to reaffirm.
    const [withdrawnRow] = await db.select().from(call).where(eq(call.id, withdrawn));
    expect(withdrawnRow).toMatchObject({ tradeRole: null, reaffirmsCallId: null });
    const [keptRow] = await db.select().from(call).where(eq(call.id, kept));
    expect(keptRow).toMatchObject({ status: 'open', tradeRole: 'opens', reaffirmsCallId: null });
    expect(await outcomeOf(db, kept)).toMatchObject({ verdict: 'open', entryDate: '2025-01-08' });
    // The portfolio's first day is the one after the kept trade's entry; a position from the withdrawn trade
    // would start it on 2025-01-07.
    expect((await daysOf(db, member))[0].date).toBe('2025-01-09');
    expect(await statsOf(db, member)).toMatchObject({ allCalls: 2, scorableCalls: 1 });
  });

  it('sides a target by the raw level when made, and judges S&P 500 trackers on their own return', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, step(dates, '2025-01-07', 100, 102));
    const fund = await addAsset(db, { ticker: 'IDXF', name: 'Sample index fund', type: 'etf' }, step(dates, '2025-01-07', 100, 110));
    const index = await addAsset(db, { name: 'Sample index', type: 'index', returnProxyAssetId: fund }, steady(dates, 5000));
    const voo = await addAsset(db, { ticker: 'VOO', name: 'Vanguard S&P 500 ETF', type: 'etf' }, step(dates, '2025-01-07', 50, 51));
    const strategist = await addPerson(db, 'sample-strategist', 'strategist');
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const madeAt = new Date('2025-01-02T15:00:00-05:00'); // enters 2025-01-03, the index at 5,000
    const target = (targetValue: number, deadline: string) =>
      addCall(db, { personId: strategist, assetId: index, type: 'target', targetValue, deadline, madeAt });
    const below = await target(4500, '2025-12-31');
    const level = await target(5000, '2026-06-30'); // neither above nor below: no side, no position
    const onVoo = await addCall(db, { personId: pundit, assetId: voo, type: 'stance', direction: 'bullish', madeAt });
    const onFund = await addCall(db, { personId: pundit, assetId: fund, type: 'stance', direction: 'bullish', madeAt });

    await scoreAll(db, '2025-01-10');
    expect(await statusOf(db, below)).toEqual({ status: 'open', reason: null });
    expect(await statusOf(db, level)).toEqual({ status: 'not_scorable', reason: 'no_price_data' });
    // Short the index fund (the index's return proxy): it gains 10% on 2025-01-07, so the portfolio loses 10%.
    expect((await daysOf(db, strategist)).map((d) => d.value)).toEqual([10000, 9000, 9000, 9000, 9000]);

    // VOO tracks the S&P 500: judged on its own +2%, not against SPY's +2% (ruling R5f). The fund is a plain ETF.
    const vooOutcome = await outcomeOf(db, onVoo);
    expect(vooOutcome).toMatchObject({ verdict: 'open', benchmarkReturn: null, excessReturn: null });
    expect(vooOutcome.assetReturn).toBeCloseTo(0.02, 9);
    expect((await outcomeOf(db, onFund)).benchmarkReturn).toBeCloseTo(0.02, 9);
  });

  it('judges a fund on its own return when any ticker it has had tracks the S&P 500 (ruling R5f-b)', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, step(dates, '2025-01-07', 100, 102));
    const up2 = step(dates, '2025-01-07', 50, 51);
    // SPLG was renamed SPYM on 2025-10-31: the asset row carries the new ticker.
    const renamed = await addAsset(db, { ticker: 'SPYM', name: 'SPDR Portfolio S&P 500 ETF', type: 'etf' }, up2);
    // Only a former ticker is on the list, stored in lower case.
    const former = await addAsset(db, { ticker: 'NEWT', name: 'Renamed S&P 500 fund', type: 'etf' }, up2);
    await db.insert(assetTicker).values([
      { assetId: former, ticker: 'ivv', validTo: '2024-12-31' },
      { assetId: former, ticker: 'NEWT', validFrom: '2025-01-01' },
    ]);
    // Never a tracker: judged against SPY like any ETF.
    const other = await addAsset(db, { ticker: 'OTHR', name: 'Other fund', type: 'etf' }, up2);
    await db.insert(assetTicker).values({ assetId: other, ticker: 'OTHR' });
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const madeAt = new Date('2025-01-02T15:00:00-05:00'); // enters 2025-01-03
    const buy = (assetId: number) => addCall(db, { personId: pundit, assetId, type: 'stance', direction: 'bullish', madeAt });
    const onRenamed = await buy(renamed);
    const onFormer = await buy(former);
    const onOther = await buy(other);

    await scoreAll(db, '2025-01-10');
    for (const id of [onRenamed, onFormer]) {
      const o = await outcomeOf(db, id);
      expect(o).toMatchObject({ verdict: 'open', benchmarkReturn: null, excessReturn: null });
      expect(o.assetReturn).toBeCloseTo(0.02, 9);
    }
    const against = await outcomeOf(db, onOther);
    expect(against.benchmarkReturn).toBeCloseTo(0.02, 9);
    expect(against.excessReturn).toBeCloseTo(0, 9);
  });

  it('ends positions when an asset stops trading: at its stored delisting date, or after 10 trading days without a price', async () => {
    const db = await createTestDb();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const dates = weekdays('2025-01-02', '2025-03-31'); // the latest close is Monday 2025-03-31
    await addSpy(db, steady(dates, 100));
    const upTo = (last: string) => dates.filter((d) => d <= last);
    // Delisted on Tuesday 2025-02-18; its last close was Friday 2025-02-14.
    const delisted = await addAsset(
      db,
      { ticker: 'DDD', name: 'Delta Corp', type: 'stock', delistedOn: '2025-02-18' },
      steady(upTo('2025-02-14'), 10, { '2025-02-14': 12 }),
    );
    // No date stored. Last close Friday 2025-03-14: 11 trading days before 2025-03-31, so it counts as delisted.
    const silent = await addAsset(db, { ticker: 'EEE', name: 'Echo Corp', type: 'stock' }, steady(upTo('2025-03-14'), 20, { '2025-03-14': 18 }));
    // Last close Monday 2025-03-17: exactly 10 trading days before, so it still trades.
    const quiet = await addAsset(db, { ticker: 'FFF', name: 'Foxtrot Corp', type: 'stock' }, steady(upTo('2025-03-17'), 30));
    // A delisting recorded ahead of time (an announced takeover): it still trades on the day scored.
    const leaving = await addAsset(db, { ticker: 'GGG', name: 'Golf Corp', type: 'stock', delistedOn: '2025-04-15' }, steady(dates, 40));
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const madeAt = new Date('2025-01-06T15:00:00-05:00'); // enters 2025-01-07; the 12-month windows end in 2026
    const buy = (assetId: number) => addCall(db, { personId: pundit, assetId, type: 'stance', direction: 'bullish', madeAt });
    const onDelisted = await buy(delisted);
    const onSilent = await buy(silent);
    const onQuiet = await buy(quiet);
    const onLeaving = await buy(leaving);

    await scoreAll(db, '2025-03-31');
    expect(await outcomeOf(db, onDelisted)).toMatchObject({ verdict: 'right', exitDate: '2025-02-14', exitPrice: 12 });
    expect(await outcomeOf(db, onSilent)).toMatchObject({ verdict: 'wrong', exitDate: '2025-03-14', exitPrice: 18 });
    expect(await outcomeOf(db, onQuiet)).toMatchObject({ verdict: 'open', exitDate: null });
    expect(await outcomeOf(db, onLeaving)).toMatchObject({ verdict: 'open', exitDate: null });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/Echo Corp.*2025-03-14/);
  });

  it('clears a person without a portfolio, and keeps rates and calls that are not scorable out of portfolios', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    const yieldAsset = await addAsset(db, { name: 'US 10-year yield', type: 'rate' }, step(dates, '2025-01-07', 4, 6));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, step(dates, '2025-01-07', 10, 11));
    // Prices start after the call's entry: it gets a position from threading, but no price data to score it.
    const unlisted = await addAsset(db, { ticker: 'PPP', name: 'Papa Corp', type: 'stock' }, { '2025-01-08': 20, '2025-01-09': 22 });
    const rateOnly = await addPerson(db, 'sample-strategist', 'strategist');
    const mixed = await addPerson(db, 'sample-pundit', 'tv');
    // Rows from an earlier run, when the strategist still had a portfolio.
    await db.insert(portfolioDaily).values([
      { personId: rateOnly, date: '2024-12-30', value: 10100, benchmarkValue: 10050, inverseValue: 9900 },
      { personId: rateOnly, date: '2024-12-31', value: 10200, benchmarkValue: 10100, inverseValue: 9800 },
    ]);
    await db.insert(personStats).values({ personId: rateOnly, group: 'strategist', cagr: 0.5, benchmarkCagr: 0.2, gap: 0.3, inverseGap: -0.4 });
    const madeAt = new Date('2025-01-02T15:00:00-05:00');
    const bullish = (personId: number, assetId: number) => addCall(db, { personId, assetId, type: 'stance', direction: 'bullish', madeAt });
    const rateCall = await bullish(rateOnly, yieldAsset);
    await bullish(mixed, yieldAsset);
    await bullish(mixed, stock);
    const unpriced = await bullish(mixed, unlisted);

    expect(await scoreAll(db, '2025-01-10')).toEqual({ calls: 4, people: 2 });
    expect(await daysOf(db, rateOnly)).toEqual([]);
    expect(await statsOf(db, rateOnly)).toMatchObject({ cagr: null, benchmarkCagr: null, gap: null, inverseGap: null, scorableCalls: 1 });
    expect(await statusOf(db, rateCall)).toEqual({ status: 'open', reason: null });
    expect((await outcomeOf(db, rateCall)).assetReturn).toBeCloseTo(0.5, 9); // scored on the yield's level: 4 -> 6
    expect(await statusOf(db, unpriced)).toEqual({ status: 'not_scorable', reason: 'no_price_data' });
    // Only the stock is held: +10% on 2025-01-07, not a mean with the yield's +50% or with Papa's 0% then +10%.
    expect((await daysOf(db, mixed)).map((d) => d.value)).toEqual([10000, 11000, 11000, 11000, 11000]);
  });

  it('stores a person whose portfolio prices are corrupt without a portfolio, and goes on', async () => {
    const db = await createTestDb();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    // A NaN adjusted close mid-window: the call's own entry and latest close are fine, the portfolio is not.
    const corrupt = await addAsset(db, { ticker: 'KKK', name: 'Kilo Corp', type: 'stock' }, steady(dates, 10, { '2025-01-07': [10, Number.NaN] }));
    const clean = await addAsset(db, { ticker: 'LLL', name: 'Lima Corp', type: 'stock' }, steady(dates, 10, { '2025-01-07': 11 }));
    const hit = await addPerson(db, 'sample-pundit', 'tv');
    const fine = await addPerson(db, 'sample-strategist', 'strategist');
    await db.insert(portfolioDaily).values({ personId: hit, date: '2024-12-31', value: 10100, benchmarkValue: 10050, inverseValue: 9900 });
    const madeAt = new Date('2025-01-02T15:00:00-05:00'); // enters 2025-01-03
    const hitCall = await addCall(db, { personId: hit, assetId: corrupt, type: 'stance', direction: 'bullish', madeAt });
    await addCall(db, { personId: fine, assetId: clean, type: 'stance', direction: 'bullish', madeAt });

    expect(await scoreAll(db, '2025-01-10')).toEqual({ calls: 2, people: 2 });
    expect(await statsOf(db, hit)).toMatchObject({ cagr: null, benchmarkCagr: null, gap: null, inverseGap: null, scorableCalls: 1 });
    expect(await daysOf(db, hit)).toEqual([]);
    expect(await outcomeOf(db, hitCall)).toMatchObject({ verdict: 'open', entryPrice: 10, assetReturn: 0 });
    expect((await statsOf(db, fine)).gap).not.toBeNull();
    expect(await daysOf(db, fine)).toHaveLength(5);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toMatch(new RegExp(`person ${hit}\\b`));
  });

  it('rolls back a person whose rows fail to save, stores everyone else, then fails naming them', async () => {
    const db = await createTestDb();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const saved = await addPerson(db, 'sample-pundit', 'tv');
    const broken = await addPerson(db, 'sample-ceo', 'ceo');
    const claim = (personId: number, resolution: boolean) =>
      addCall(db, {
        personId,
        type: 'claim',
        claimText: 'Sample claim',
        resolutionTest: 'Sample test',
        deadline: '2024-12-31',
        resolution,
        madeAt: new Date('2024-01-02T15:00:00-05:00'),
      });
    const savedClaim = await claim(saved, false);
    await addCall(db, { personId: saved, assetId: stock, type: 'stance', direction: 'bullish', madeAt: new Date('2025-01-02T15:00:00-05:00') });
    const brokenClaim = await claim(broken, true);
    // The database refuses the CEO's stats row, the last write of their transaction.
    await db.execute(
      sql.raw(`create function refuse_stats() returns trigger language plpgsql as $$
        begin
          if new.person_id = ${broken} then raise exception 'stats refused for person %', new.person_id; end if;
          return new;
        end $$`),
    );
    await db.execute(sql`create trigger refuse_stats before insert or update on person_stats for each row execute function refuse_stats()`);

    await expect(scoreAll(db, '2025-01-10')).rejects.toThrow(new RegExp(`people .*\\b${broken}\\b`));
    expect(await statusOf(db, savedClaim)).toEqual({ status: 'wrong', reason: null });
    expect(await statsOf(db, saved)).toMatchObject({ allCalls: 2, resolvedClaims: 1 });
    expect(await daysOf(db, saved)).toHaveLength(5);
    // The CEO's claim would be 'right', but none of their writes stayed.
    expect(await statusOf(db, brokenClaim)).toEqual({ status: 'open', reason: null });
    expect(await outcomeOf(db, brokenClaim)).toBeUndefined();
    expect(await statsOf(db, broken)).toBeUndefined();
    expect(error.mock.calls.map((c) => String(c[0])).join('\n')).toMatch(new RegExp(`person ${broken}\\b`));
  });

  it('fails on a fault in the scoring step that is not corrupt prices, without storing that person', async () => {
    const db = await createTestDb();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const hit = await addPerson(db, 'sample-pundit', 'tv');
    const fine = await addPerson(db, 'sample-strategist', 'strategist');
    const madeAt = new Date('2025-01-02T15:00:00-05:00'); // enters 2025-01-03
    const buy = (personId: number) => addCall(db, { personId, assetId: stock, type: 'stance', direction: 'bullish', madeAt });
    const hitCall = await buy(hit);
    const fineCall = await buy(fine);
    fault.callId = hitCall;

    await expect(scoreAll(db, '2025-01-10')).rejects.toThrow(new RegExp(`1 of 2 people failed \\(ids ${hit}\\)`));
    // Not taken for corrupt prices, which would store the person without a portfolio.
    expect(await statsOf(db, hit)).toBeUndefined();
    expect(await outcomeOf(db, hitCall)).toBeUndefined();
    expect(await daysOf(db, hit)).toEqual([]);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0][0])).toMatch(new RegExp(`person ${hit}\\b.* not stored`));
    expect(error.mock.calls[0][1]).toBeInstanceOf(TypeError);
    // The next person is still stored.
    expect(await outcomeOf(db, fineCall)).toMatchObject({ verdict: 'open', entryDate: '2025-01-03' });
    expect(await daysOf(db, fine)).toHaveLength(5);
  });

  it('stores a person without calls with empty stats and nothing else', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const silent = await addPerson(db, 'sample-strategist', 'strategist'); // scored first, with nothing to score
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const buy = await addCall(db, {
      personId: pundit,
      assetId: stock,
      type: 'stance',
      direction: 'bullish',
      madeAt: new Date('2025-01-02T15:00:00-05:00'),
    });

    expect(await scoreAll(db, '2025-01-10')).toEqual({ calls: 1, people: 2 });
    expect(await statsOf(db, silent)).toEqual({
      personId: silent,
      group: 'strategist',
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
    const after = await tables(db);
    expect(after.outcome.map((o) => o.callId)).toEqual([buy]);
    expect(after.portfolioDaily.map((d) => d.personId)).toEqual([pundit, pundit, pundit, pundit, pundit]);
  });

  it('after scoreAll a taken-down call has no outcome row and is counted in no person stats or portfolio; restoring it and scoring again brings it back', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-17');
    await addSpy(db, steady(dates, 100));
    const sigma = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const omega = await addAsset(db, { ticker: 'OOO', name: 'Omega Corp', type: 'stock' }, steady(dates, 20));
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    const stance = (assetId: number) =>
      addCall(db, { personId: pundit, assetId, type: 'stance', direction: 'bullish', madeAt: new Date('2025-01-02T15:00:00-05:00') });
    const first = await stance(sigma);
    const second = await stance(omega);

    expect(await scoreAll(db, '2025-01-17')).toEqual({ calls: 2, people: 1 });
    expect((await tables(db)).outcome.map((o) => o.callId)).toEqual([first, second]);
    expect((await statsOf(db, pundit)).allCalls).toBe(2);
    const both = await daysOf(db, pundit);
    expect(both.length).toBeGreaterThan(0);

    await takeDownCall(db, first, 'Misattributed.');
    expect(await scoreAll(db, '2025-01-17')).toEqual({ calls: 1, people: 1 });
    expect((await tables(db)).outcome.map((o) => o.callId)).toEqual([second]);
    expect((await statsOf(db, pundit)).allCalls).toBe(1);
    expect((await daysOf(db, pundit)).length).toBeGreaterThan(0);

    await takeDownCall(db, second, 'Misattributed too.');
    await scoreAll(db, '2025-01-17');
    expect((await tables(db)).outcome).toEqual([]);
    expect(await statsOf(db, pundit)).toMatchObject({ allCalls: 0, scorableCalls: 0, eligible: false });
    expect(await daysOf(db, pundit)).toEqual([]);

    await restoreCall(db, first, 'It was right.');
    await restoreCall(db, second, 'It was right.');
    await scoreAll(db, '2025-01-17');
    expect((await tables(db)).outcome.map((o) => o.callId)).toEqual([first, second]);
    expect((await statsOf(db, pundit)).allCalls).toBe(2);
    expect(await daysOf(db, pundit)).toEqual(both);
  });

  it('refuses to score while no price is loaded, and writes nothing', async () => {
    const db = await createTestDb();
    await addSpy(db, { '2025-01-13': 100 }); // SPY is known, but has no price up to the day scored
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' });
    const pundit = await addPerson(db, 'sample-pundit', 'tv');
    await addCall(db, {
      personId: pundit,
      assetId: stock,
      type: 'stance',
      direction: 'bullish',
      madeAt: new Date('2025-01-02T15:00:00-05:00'),
    });
    const before = await tables(db);

    await expect(scoreAll(db, '2025-01-10')).rejects.toThrow(/no prices loaded up to 2025-01-10.*run the price job first/);
    expect(await tables(db)).toEqual(before);
  });

  it('leaves one portfolio row per person and date when run twice in a row, and again the next night', async () => {
    const db = await createTestDb();
    const dates = weekdays('2025-01-02', '2025-01-10');
    await addSpy(db, steady(dates, 100));
    const stock = await addAsset(db, { ticker: 'SSS', name: 'Sigma Corp', type: 'stock' }, steady(dates, 10));
    const people = [await addPerson(db, 'sample-pundit', 'tv'), await addPerson(db, 'sample-strategist', 'strategist')];
    for (const personId of people) {
      // Enters 2025-01-03: the portfolio's first row is the next trading day, 2025-01-06.
      await addCall(db, { personId, assetId: stock, type: 'stance', direction: 'bullish', madeAt: new Date('2025-01-02T15:00:00-05:00') });
    }
    const keys = async () => (await tables(db)).portfolioDaily.map((d) => [d.personId, d.date]);
    const expected = (days: string[]) => people.flatMap((personId) => days.map((date) => [personId, date]));

    await scoreAll(db, '2025-01-09');
    await scoreAll(db, '2025-01-09');
    expect(await keys()).toEqual(expected(['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09']));
    await scoreAll(db, '2025-01-10');
    expect(await keys()).toEqual(expected(['2025-01-06', '2025-01-07', '2025-01-08', '2025-01-09', '2025-01-10']));
  });
});
