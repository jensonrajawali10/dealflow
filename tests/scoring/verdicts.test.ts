import { describe, expect, it } from 'vitest';
import type { Annotation, CallInput, Position } from '../../src/scoring/threads';
import { type Outcome, scoreCall } from '../../src/scoring/verdicts';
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

/** Held from 2025-01-13 to the 12-month exit unless told otherwise. */
function held(side: 1 | -1, over: Partial<Position> = {}): Position {
  return { callId: 1, side, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window', ...over };
}

const toDeadline = held(1, { exitDate: '2025-12-31', exitReason: 'deadline' });

function score(call: CallInput, pos: Position | null, prices: PriceTable, ann = new Map<number, Annotation>()): Outcome {
  return scoreCall(call, pos, ann, priceLookup(prices), SPY, cal, today);
}

const spyUp2 = { '2025-01-13': 500, '2026-01-13': 510 };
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
    // stock +8%, SPY +2% → excessReturn 0.06, verdict 'right'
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

  it('an open target has its level when made and nothing else yet', () => {
    const open = held(1, { exitDate: null, exitReason: null });
    const o = score(target({ deadline: '2026-12-31' }), open, { [INDEX]: { '2025-01-13': 5000, '2026-11-06': 5600 } });
    expect(o).toEqual({ callId: 1, rule: 2, verdict: 'open', ...nothingMeasured, entryDate: '2025-01-13', entryPrice: 5000 });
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

  it('a reaffirm of a buy dropped as a same-day reversal is not scorable either', () => {
    const ann = new Map<number, Annotation>([
      [1, { notScorable: 'same_day_reversal' }],
      [2, { reaffirmsCallId: 1 }],
    ]);
    expect(score(stance({ id: 2 }), null, {}, ann)).toMatchObject({
      callId: 2,
      rule: 4,
      verdict: 'not_scorable',
      notScorableReason: 'same_day_reversal',
    });
  });
});
