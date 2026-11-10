import { describe, expect, it } from 'vitest';
import type { Calendar } from '../../src/prices/calendar';
import { type Annotation, buildThreads, type CallInput, type Position, tradeMadeAt } from '../../src/scoring/threads';
import { type Outcome, positionFor, scoreCall } from '../../src/scoring/verdicts';
import { weekdayCalendar } from '../helpers/calendar';
import { type PriceTable, priceLookup } from '../helpers/prices';

const cal = weekdayCalendar('2024-01-01', '2026-12-31');
const today = '2026-11-06';
const SPY = 1;
const STOCK = 2;
const BTC = 3;
const INDEX = 10;

/** A buy on the stock, made Friday 2025-01-10 (entry Monday 2025-01-13). */
function stance(over: Partial<CallInput> = {}): CallInput {
  return {
    id: 1,
    personId: 1,
    assetId: STOCK,
    assetType: 'stock',
    type: 'stance',
    direction: 'bullish',
    madeAt: new Date('2025-01-10T17:00:00Z'),
    lastPriceDate: null,
    ...over,
  };
}

/** A target on the index: 5500 by 2025-12-31. */
function target(over: Partial<CallInput> = {}): CallInput {
  return stance({ assetId: INDEX, assetType: 'index', type: 'target', targetValue: 5500, deadline: '2025-12-31', ...over });
}

/** A Congress trade on the stock, made at 12:00 New York time on its trade date. */
function trade(over: Partial<CallInput> & { tradeDate: string }): CallInput {
  return stance({ type: 'trade', madeAt: tradeMadeAt(over.tradeDate), ...over });
}

/** Held from 2025-01-13 to the 12-month exit unless told otherwise. */
function held(side: 1 | -1, over: Partial<Position> = {}): Position {
  return { callId: 1, side, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window', ...over };
}

const toDeadline = held(1, { exitDate: '2025-12-31', exitReason: 'deadline' });

function score(call: CallInput, pos: Position | null, prices: PriceTable, ann = new Map<number, Annotation>()): Outcome {
  return scoreCall(call, pos, ann, priceLookup(prices), SPY, cal, today);
}

/** SPY [close, adj_close]: the adjusted close (the total return) rose 2%, the raw close less than 1%. */
const spyUp2: PriceTable[number] = { '2025-01-13': [520, 500], '2026-01-13': [525, 510] };
const nothingMeasured = {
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

describe('rule 1: stocks and ETFs against the S&P 500', () => {
  it('buy beats the index → right under rule 1', () => {
    // stock +8%, SPY +2% → excessReturn 0.06, verdict 'right'. SPY's raw close rose only 525 / 520 - 1 = 0.96%,
    // so a benchmark read from close instead of adj_close gives a different excess return.
    const o = score(stance(), held(1), { [SPY]: spyUp2, [STOCK]: { '2025-01-13': 100, '2026-01-13': 108 } });
    expect(o).toMatchObject({ callId: 1, rule: 1, verdict: 'right', entryDate: '2025-01-13', entryPrice: 100 });
    expect(o).toMatchObject({ exitDate: '2026-01-13', exitPrice: 108, missPct: null });
    expect(o.assetReturn).toBeCloseTo(0.08, 6);
    expect(o.benchmarkReturn).toBeCloseTo(0.02, 6);
    expect(o.excessReturn).toBeCloseTo(0.06, 6);
  });

  it('sell while stock outruns the index → wrong', () => {
    // stock +40%, SPY +10% → 'wrong'
    const prices = { [SPY]: { '2025-01-13': 500, '2026-01-13': 550 }, [STOCK]: { '2025-01-13': 100, '2026-01-13': 140 } };
    const o = score(stance({ direction: 'bearish' }), held(-1), prices);
    expect(o.verdict).toBe('wrong');
    expect(o.excessReturn).toBeCloseTo(0.3, 6);
  });

  it('a tie with the index counts as wrong', () => {
    const o = score(stance(), held(1), { [SPY]: spyUp2, [STOCK]: { '2025-01-13': 100, '2026-01-13': 102 } });
    expect(o.excessReturn).toBe(0);
    expect(o.verdict).toBe('wrong');
  });

  it('returns equal but for float rounding are a tie, so a sell is not right by rounding error', () => {
    // 12.1 / 11 and 550 / 500 are both exactly 1.1, but in floating point the stock's return comes out
    // 2.2e-16 below SPY's, which would make the sell right.
    const prices = { [SPY]: { '2025-01-13': 500, '2026-01-13': 550 }, [STOCK]: { '2025-01-13': 11, '2026-01-13': 12.1 } };
    const sell = score(stance({ direction: 'bearish' }), held(-1), prices);
    expect(sell.excessReturn).not.toBe(0);
    expect(Math.abs(sell.excessReturn ?? 1)).toBeLessThan(1e-9);
    expect(sell.verdict).toBe('wrong');
    expect(score(stance(), held(1), prices).verdict).toBe('wrong');
  });

  it('an open position is measured to today; 3-month context waits until three months have passed', () => {
    // sell made 2026-09-14, entry 2026-09-15: by today one month has passed, three have not
    const prices = {
      [SPY]: { '2026-09-15': 640, '2026-10-15': 656, '2026-11-06': 672 },
      [STOCK]: { '2026-09-15': 80, '2026-10-15': 76, '2026-11-06': 72 },
    };
    const open = held(-1, { entryDate: '2026-09-15', exitDate: null, exitReason: null });
    const o = score(stance({ direction: 'bearish' }), open, prices);
    expect(o).toMatchObject({ verdict: 'open', entryDate: '2026-09-15', entryPrice: 80, exitDate: null, exitPrice: null });
    expect(o).toMatchObject({ ret3m: null, benchmark3m: null });
    expect(o.assetReturn).toBeCloseTo(-0.1, 6);
    expect(o.benchmarkReturn).toBeCloseTo(0.05, 6);
    expect(o.excessReturn).toBeCloseTo(-0.15, 6);
    expect(o.ret1m).toBeCloseTo(-0.05, 6);
    expect(o.benchmark1m).toBeCloseTo(0.025, 6);
  });
});

describe('rule 1: calls on the benchmark itself (ruling R5f)', () => {
  const VOO = 4;
  const prices = { [SPY]: spyUp2, [VOO]: { '2025-01-13': 400, '2026-01-13': 408 } };

  it('a call on SPY is judged on its own return, with no benchmark', () => {
    // Against itself it would always tie. SPY's adjusted close: 510 / 500 - 1 = +2%, so the buy is right.
    const o = score(stance({ assetId: SPY, assetType: 'etf' }), held(1), prices);
    expect(o).toMatchObject({ rule: 1, verdict: 'right', entryPrice: 500, exitPrice: 510 });
    expect(o).toMatchObject({ benchmarkReturn: null, excessReturn: null, benchmark1m: null, benchmark3m: null });
    expect(o.assetReturn).toBeCloseTo(0.02, 6);
  });

  it('so is a call on a fund that tracks the S&P 500', () => {
    // VOO 408 / 400 - 1 = +2%, so the sell is wrong.
    const call = stance({ assetId: VOO, assetType: 'etf', direction: 'bearish', benchmarkTracker: true });
    const o = score(call, held(-1), prices);
    expect(o).toMatchObject({ rule: 1, verdict: 'wrong', entryPrice: 400, exitPrice: 408 });
    expect(o).toMatchObject({ benchmarkReturn: null, excessReturn: null, benchmark1m: null, benchmark3m: null });
    expect(o.assetReturn).toBeCloseTo(0.02, 6);
  });
});

describe('rule 1: other assets on their own return', () => {
  it('bitcoin bullish judged on absolute return', () => {
    // BTC −5% → 'wrong', benchmarkReturn null
    const o = score(stance({ assetId: BTC, assetType: 'crypto' }), held(1), {
      [SPY]: spyUp2,
      [BTC]: { '2025-01-13': 100000, '2026-01-13': 95000 },
    });
    expect(o).toMatchObject({ rule: 1, verdict: 'wrong', benchmarkReturn: null, excessReturn: null });
    expect(o).toMatchObject({ benchmark1m: null, benchmark3m: null });
    expect(o.assetReturn).toBeCloseTo(-0.05, 6);
  });

  it("an index call uses its return proxy's adj_close, or its own level without a proxy", () => {
    // SPY [close, adj_close]: the level fell 0.4% while the proxy's total return was +1%
    const prices: PriceTable = {
      [SPY]: { '2025-01-13': [500, 400], '2026-01-13': [498, 404] },
      [INDEX]: { '2025-01-13': 5000, '2026-01-13': 4980 },
    };
    const proxied = score(stance({ assetId: INDEX, assetType: 'index', returnProxyAssetId: SPY }), held(1), prices);
    expect(proxied).toMatchObject({ verdict: 'right', entryPrice: 400, exitPrice: 404, benchmarkReturn: null });
    expect(proxied.assetReturn).toBeCloseTo(0.01, 6);
    const levelOnly = score(stance({ assetId: INDEX, assetType: 'index' }), held(1), prices);
    expect(levelOnly).toMatchObject({ verdict: 'wrong', entryPrice: 5000, exitPrice: 4980 });
    expect(levelOnly.assetReturn).toBeCloseTo(-0.004, 6);
  });
});

describe('rule 2: price targets', () => {
  it('target with the right direction but a miss', () => {
    // level0 5000, target 5500, end 6000 → 'right', missPct 0.083333
    const o = score(target(), toDeadline, { [INDEX]: { '2025-01-13': 5000, '2025-12-31': 6000 } });
    expect(o).toMatchObject({ rule: 2, verdict: 'right', entryPrice: 5000, exitDate: '2025-12-31', exitPrice: 6000 });
    expect(o).toMatchObject({ assetReturn: null, benchmarkReturn: null, ret1m: null });
    expect(o.missPct).toBeCloseTo(0.083333, 6);
  });

  it('target with the wrong direction', () => {
    // level0 5000, target 5500, end 4500 → 'wrong', missPct 0.222222
    const o = score(target(), toDeadline, { [INDEX]: { '2025-01-13': 5000, '2025-12-31': 4500 } });
    expect(o).toMatchObject({ rule: 2, verdict: 'wrong', exitPrice: 4500 });
    expect(o.missPct).toBeCloseTo(0.222222, 6);
  });

  it('an open target shows the raw level change so far; the exit level and miss wait for the deadline', () => {
    // [close, adj_close]: a target uses the raw close, 5000 when made and 5600 today: +12% so far.
    const open = held(1, { exitDate: null, exitReason: null });
    const prices: PriceTable = { [INDEX]: { '2025-01-13': [5000, 4000], '2026-11-06': [5600, 4100] } };
    const o = score(target({ deadline: '2026-12-31' }), open, prices);
    expect(o).toEqual({
      callId: 1,
      rule: 2,
      verdict: 'open',
      ...nothingMeasured,
      entryDate: '2025-01-13',
      entryPrice: 5000,
      assetReturn: expect.closeTo(0.12, 6),
    });
  });

  it('a stock target across a split is not scorable (ruling R5h)', () => {
    // [close, adj_close]: a 4-for-1 split on 2025-06-02 takes close / adj_close from 4 (400 / 100) to 1.
    const prices: PriceTable = { [STOCK]: { '2025-01-13': [400, 100], '2025-06-02': [111, 111], '2025-12-31': [125, 125] } };
    const call = target({ assetId: STOCK, assetType: 'stock', targetValue: 480 });
    const split = { callId: 1, rule: 4, verdict: 'not_scorable', notScorableReason: 'split', ...nothingMeasured };
    expect(score(call, toDeadline, prices)).toEqual(split);
    // While still open, the ratio is compared at the latest close.
    expect(score({ ...call, deadline: '2026-12-31' }, held(1, { exitDate: null, exitReason: null }), prices)).toEqual(split);
  });

  it('dividends alone are not a split, and an index target ignores the ratio', () => {
    // close / adj_close goes from 100 / 95 to 120 / 115, under 1% apart: judged on raw closes, 100 up to 120.
    const dividends: PriceTable = { [STOCK]: { '2025-01-13': [100, 95], '2025-12-31': [120, 115] } };
    const stock = score(target({ assetId: STOCK, assetType: 'stock', targetValue: 110 }), toDeadline, dividends);
    expect(stock).toMatchObject({ rule: 2, verdict: 'right', entryPrice: 100, exitPrice: 120 });
    expect(stock.missPct).toBeCloseTo(0.083333, 6); // |120 - 110| / 120
    const levels: PriceTable = { [INDEX]: { '2025-01-13': [5000, 1000], '2025-12-31': [6000, 6000] } };
    expect(score(target(), toDeadline, levels)).toMatchObject({ rule: 2, verdict: 'right', entryPrice: 5000, exitPrice: 6000 });
  });
});

describe('rule 3: claims', () => {
  it("a claim's verdict comes from its resolution; unresolved is open", () => {
    const claim = (resolution: CallInput['resolution']) =>
      stance({ assetId: null, assetType: null, type: 'claim', direction: null, deadline: '2025-12-31', resolution });
    expect(score(claim('true'), null, {})).toEqual({ callId: 1, rule: 3, verdict: 'right', ...nothingMeasured });
    expect(score(claim('false'), null, {}).verdict).toBe('wrong');
    expect(score(claim(null), null, {}).verdict).toBe('open');
  });
});

describe('not scorable (rule 4)', () => {
  it('call before the asset has prices → no_price_data', () => {
    // Review Focus 1: the stock's first price is after the entry date
    const o = score(stance(), held(1), { [SPY]: spyUp2, [STOCK]: { '2025-03-03': 100, '2026-01-13': 108 } });
    expect(o).toEqual({ callId: 1, rule: 4, verdict: 'not_scorable', notScorableReason: 'no_price_data', ...nothingMeasured });
  });

  it('a call made before the calendar starts has no price data, even with prices that early', () => {
    // The calendar starts Monday 2024-01-01, so buildThreads gives the Friday 2023-12-29 call no position.
    const early = stance({ madeAt: new Date('2023-12-29T12:00:00-05:00') });
    const threads = buildThreads([early], cal, today);
    const prices = { [SPY]: { '2023-12-29': 470, '2024-12-31': 590 }, [STOCK]: { '2023-12-29': 20, '2024-12-31': 30 } };
    const o = scoreCall(early, positionFor(1, threads), threads.annotations, priceLookup(prices), SPY, cal, today);
    expect(o).toEqual({ callId: 1, rule: 4, verdict: 'not_scorable', notScorableReason: 'no_price_data', ...nothingMeasured });
  });

  it('a stock delisted on its entry day has no holding period → no_price_data, not a tie', () => {
    // Ruling R5c
    const sameDay = held(1, { exitDate: '2025-01-13', exitReason: 'delisted' });
    const o = score(stance({ lastPriceDate: '2025-01-13' }), sameDay, { [SPY]: spyUp2, [STOCK]: { '2025-01-13': 100 } });
    expect(o).toEqual({ callId: 1, rule: 4, verdict: 'not_scorable', notScorableReason: 'no_price_data', ...nothingMeasured });
  });

  it("carries the call's own reason and the thread engine's", () => {
    expect(score(stance({ notScorableReason: 'conditional' }), null, {})).toEqual({
      callId: 1,
      rule: 4,
      verdict: 'not_scorable',
      notScorableReason: 'conditional',
      ...nothingMeasured,
    });
    const ann = new Map<number, Annotation>([[1, { tradeRole: 'closes', notScorable: 'closing_trade' }]]);
    expect(score(stance({ type: 'trade' }), null, {}, ann)).toMatchObject({ rule: 4, notScorableReason: 'closing_trade' });
  });
});

describe('reaffirms', () => {
  it('a reaffirm takes the outcome of the call it reaffirms', () => {
    // call 2 ("still a buy") reaffirms call 1, so it is scored on call 1's position
    const prices = { [SPY]: spyUp2, [STOCK]: { '2025-01-13': 100, '2026-01-13': 108 } };
    const ann = new Map<number, Annotation>([[2, { reaffirmsCallId: 1 }]]);
    const buy = score(stance(), held(1), prices, ann);
    const stillABuy = score(stance({ id: 2, madeAt: new Date('2025-03-05T17:00:00Z') }), held(1), prices, ann);
    expect(stillABuy).toEqual({ ...buy, callId: 2 });
  });

  it('positionFor gives a call its own position and a reaffirm the position of the call it reaffirms', () => {
    const threads = buildThreads(
      [stance(), stance({ id: 2, madeAt: new Date('2025-03-05T17:00:00Z') }), stance({ id: 3, personId: 2, direction: 'hold' })],
      cal,
      today,
    );
    expect(positionFor(1, threads)).toEqual(held(1));
    expect(positionFor(2, threads)).toEqual(held(1)); // "still a buy" reaffirms call 1
    expect(positionFor(3, threads)).toBeNull(); // a hold with no stance of its own
  });

  it('positionFor answers from the thread result it is given, call after call', () => {
    // The same call ids in two thread results: each lookup reads its own result, not the one asked before.
    const long = buildThreads([stance(), stance({ id: 2, assetId: 3 })], cal, today);
    const short = buildThreads([stance({ direction: 'bearish' })], cal, today);
    for (let round = 0; round < 2; round++) {
      expect(positionFor(1, long)).toEqual(held(1));
      expect(positionFor(2, long)).toEqual(held(1, { callId: 2 }));
      expect(positionFor(1, short)).toEqual(held(-1));
      expect(positionFor(2, short)).toBeNull();
    }
    expect(positionFor(1, long)).toBe(long.positions[0]); // the position itself, not a copy
  });

  it('a reaffirm of a buy dropped as a same-day reversal carries same_day_reversal itself', () => {
    // The annotations buildThreads gives a buy, a reaffirm and a sell made the same day (only the sell's
    // position remains).
    const ann = new Map<number, Annotation>([
      [1, { notScorable: 'same_day_reversal' }],
      [2, { notScorable: 'same_day_reversal' }],
    ]);
    expect(score(stance({ id: 2 }), null, {}, ann)).toEqual({
      callId: 2,
      rule: 4,
      verdict: 'not_scorable',
      notScorableReason: 'same_day_reversal',
      ...nothingMeasured,
    });
  });

  it("throws when given the position of a call it doesn't reaffirm: a programming error", () => {
    expect(() => score(stance({ id: 2 }), held(1), { [SPY]: spyUp2 })).toThrow('call 2 was given the position of call 1');
  });
});

describe('a calendar that ends at the latest close, as in production', () => {
  // Tonight the latest close is Thursday 2026-11-05: Friday's, today's, has not loaded. A later run has closes
  // to Tuesday 2026-11-10.
  const tonight = { cal: weekdayCalendar('2024-01-01', '2026-11-05'), today: '2026-11-06' };
  const later = { cal: weekdayCalendar('2024-01-01', '2026-11-10'), today: '2026-11-10' };
  const TRADED = 5;
  const DELISTED = 6;
  const madeThursday = new Date('2026-11-05T12:00:00-05:00');
  const calls: CallInput[] = [
    stance({ id: 1, madeAt: madeThursday }), // a stance made on the latest close's day
    trade({ id: 2, assetId: TRADED, tradeDate: '2026-03-03' }),
    trade({ id: 3, assetId: TRADED, direction: 'bearish', tradeDate: '2026-11-06' }), // a sale dated after it
    stance({ id: 4, assetId: DELISTED, lastPriceDate: '2026-06-30', madeAt: madeThursday }),
    target({ id: 5, targetValue: 6600, deadline: '2027-06-30', madeAt: madeThursday }),
  ];
  const prices: PriceTable = {
    [SPY]: { '2026-03-03': 500, '2026-11-05': 520, '2026-11-06': 525, '2026-11-10': 546 },
    [STOCK]: { '2026-11-06': 50, '2026-11-10': 55 },
    [TRADED]: { '2026-03-03': 40, '2026-11-05': 46, '2026-11-06': 48 },
    [DELISTED]: { '2026-06-30': 10 },
    [INDEX]: { '2026-11-06': 6000, '2026-11-10': 6060 },
  };

  /** Threads the calls, then scores each on the position positionFor gives it, as the nightly job does. */
  function scoreRun(run: { cal: Calendar; today: string }): Map<number, Outcome> {
    const threads = buildThreads(calls, run.cal, run.today);
    const lookup = priceLookup(prices);
    const outcomes = calls.map((c) => scoreCall(c, positionFor(c.id, threads), threads.annotations, lookup, SPY, run.cal, run.today));
    return new Map(outcomes.map((o) => [o.callId, o]));
  }

  it('calls whose entry close has not loaded are open, with nothing measured yet (ruling R5e)', () => {
    const o = scoreRun(tonight);
    expect(o.get(1)).toEqual({ callId: 1, rule: 1, verdict: 'open', ...nothingMeasured });
    expect(o.get(3)).toEqual({ callId: 3, rule: 1, verdict: 'open', ...nothingMeasured });
    expect(o.get(5)).toEqual({ callId: 5, rule: 2, verdict: 'open', ...nothingMeasured });
  });

  it('a trade dated after the latest close leaves the open position untouched (ruling R4d)', () => {
    // The purchase is still open, measured to the latest close: 46 / 40 - 1 = +15% against SPY 520 / 500 - 1 = +4%.
    const purchase = scoreRun(tonight).get(2);
    expect(purchase).toMatchObject({ rule: 1, verdict: 'open', entryDate: '2026-03-03', entryPrice: 40, exitDate: null, exitPrice: null });
    expect(purchase?.assetReturn).toBeCloseTo(0.15, 6);
    expect(purchase?.benchmarkReturn).toBeCloseTo(0.04, 6);
    expect(purchase?.excessReturn).toBeCloseTo(0.11, 6);
  });

  it('a call on an asset that stopped trading before its entry stays no_price_data', () => {
    for (const run of [tonight, later]) {
      expect(scoreRun(run).get(4)).toEqual({
        callId: 4,
        rule: 4,
        verdict: 'not_scorable',
        notScorableReason: 'no_price_data',
        ...nothingMeasured,
      });
    }
  });

  it('once the calendar has those closes, the same calls score normally', () => {
    const o = scoreRun(later);
    // The stance entered Friday at 50 and is open: 55 / 50 - 1 = +10% against SPY 546 / 525 - 1 = +4%.
    expect(o.get(1)).toMatchObject({ rule: 1, verdict: 'open', entryDate: '2026-11-06', entryPrice: 50, exitDate: null });
    expect(o.get(1)?.assetReturn).toBeCloseTo(0.1, 6);
    expect(o.get(1)?.excessReturn).toBeCloseTo(0.06, 6);
    // The sale closed the purchase at Friday's close: 48 / 40 - 1 = +20% against SPY 525 / 500 - 1 = +5%.
    expect(o.get(2)).toMatchObject({ rule: 1, verdict: 'right', exitDate: '2026-11-06', exitPrice: 48 });
    expect(o.get(2)?.excessReturn).toBeCloseTo(0.15, 6);
    expect(o.get(3)).toMatchObject({ rule: 4, verdict: 'not_scorable', notScorableReason: 'closing_trade' });
    // The target entered Friday at 6000 and is open: 6060 / 6000 - 1 = +1% so far.
    expect(o.get(5)).toMatchObject({ rule: 2, verdict: 'open', entryDate: '2026-11-06', entryPrice: 6000, exitPrice: null, missPct: null });
    expect(o.get(5)?.assetReturn).toBeCloseTo(0.01, 6);
  });

  it('context returns wait until their close has loaded', () => {
    // Entry Tuesday 2026-10-06; its 1-month date is today, 2026-11-06, whose close hasn't loaded tonight.
    const call = stance({ madeAt: new Date('2026-10-05T12:00:00-04:00') });
    const open = held(1, { entryDate: '2026-10-06', exitDate: null, exitReason: null });
    const context: PriceTable = {
      [SPY]: { '2026-10-06': 640, '2026-11-05': 650, '2026-11-06': 656 },
      [STOCK]: { '2026-10-06': 50, '2026-11-05': 54, '2026-11-06': 55 },
    };
    const scoreAt = (run: { cal: Calendar; today: string }) =>
      scoreCall(call, open, new Map(), priceLookup(context), SPY, run.cal, run.today);

    const before = scoreAt(tonight);
    expect(before).toMatchObject({ verdict: 'open', ret1m: null, benchmark1m: null, ret3m: null, benchmark3m: null });
    expect(before.assetReturn).toBeCloseTo(0.08, 6); // the window return runs to the latest close: 54 / 50 - 1

    const withTodaysClose = scoreAt({ cal: weekdayCalendar('2024-01-01', '2026-11-06'), today: '2026-11-06' });
    expect(withTodaysClose.ret1m).toBeCloseTo(0.1, 6); // 55 / 50 - 1
    expect(withTodaysClose.benchmark1m).toBeCloseTo(0.025, 6); // 656 / 640 - 1
    expect(withTodaysClose).toMatchObject({ ret3m: null, benchmark3m: null }); // 2027-01-06 is still to come
  });
});
