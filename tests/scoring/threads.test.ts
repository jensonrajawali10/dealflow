import { describe, expect, it } from 'vitest';
import type { Direction } from '../../src/core/types';
import { buildThreads, type CallInput, type ThreadResult, tradeMadeAt } from '../../src/scoring/threads';
import { weekdayCalendar } from '../helpers/calendar';

const cal = weekdayCalendar('2024-01-01', '2026-12-31');
const today = '2026-11-06';
const run = (calls: CallInput[]) => buildThreads(calls, cal, today);

/** Midday in New York on the given date, so the call's New York date is that date. */
const at = (date: string) => new Date(`${date}T16:00:00Z`);

/** Positions that exit before they enter. There must never be any. */
const exitsBeforeEntry = (r: ThreadResult) => r.positions.filter((p) => p.exitDate !== null && p.exitDate < p.entryDate);

function stance(id: number, made: string, direction: Direction | null, over: Partial<CallInput> = {}): CallInput {
  return { id, personId: 1, assetId: 1, assetType: 'stock', type: 'stance', direction, madeAt: at(made), lastPriceDate: null, ...over };
}

function trade(id: number, tradeDate: string, direction: 'bullish' | 'bearish', over: Partial<CallInput> = {}): CallInput {
  return { ...stance(id, tradeDate, direction), type: 'trade', tradeDate, ...over };
}

function target(id: number, made: string, deadline: string, direction: Direction | null, over: Partial<CallInput> = {}): CallInput {
  return { ...stance(id, made, direction), assetId: 10, assetType: 'index', type: 'target', targetValue: 6000, deadline, ...over };
}

describe('stance calls', () => {
  it('reversal closes the buy at the sell call entry and opens a short', () => {
    // buy made 2025-01-10, sell made 2025-02-12
    const r = run([stance(1, '2025-01-10', 'bullish'), stance(2, '2025-02-12', 'bearish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2025-02-13', exitReason: 'reversal' },
      { callId: 2, side: -1, entryDate: '2025-02-13', exitDate: '2026-02-13', exitReason: 'window' }]);
    expect(r.annotations.size).toBe(0);
  });

  it('"still a buy" does not restart the window', () => {
    const r = run([stance(1, '2025-01-10', 'bullish'), stance(2, '2025-03-05', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ reaffirmsCallId: 1 });
  });

  it('caps at 12 months on the last trading day before a weekend anniversary', () => {
    // entry 2024-03-01 → exit '2025-02-28' (2025-03-01 is a Saturday)
    const r = run([stance(1, '2024-02-29', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2024-03-01', exitDate: '2025-02-28', exitReason: 'window' }]);
  });

  it('a leap-day entry has its anniversary on February 28', () => {
    const r = run([stance(1, '2024-02-28', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2024-02-29', exitDate: '2025-02-28', exitReason: 'window' }]);
  });

  it('a window that ends after today stays open', () => {
    const r = run([stance(1, '2026-03-02', 'bearish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: -1, entryDate: '2026-03-03', exitDate: null, exitReason: null }]);
  });

  it('hold after a buy keeps the buy open; hold alone is hold_without_stance', () => {
    const r = run([
      stance(1, '2025-01-10', 'bullish'),
      stance(2, '2025-04-01', 'hold'),
      stance(3, '2025-04-01', 'hold', { personId: 2 }), // same asset, different person: nothing open for them
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ reaffirmsCallId: 1 });
    expect(r.annotations.get(3)).toEqual({ notScorable: 'hold_without_stance' });
  });

  it('a hold entering on the day the window exits finds nothing open (hold_without_stance)', () => {
    // The buy's window exits at the 2026-01-13 close; the hold, made Monday 2026-01-12, enters at that close.
    const r = run([stance(1, '2025-01-10', 'bullish'), stance(2, '2026-01-12', 'hold')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ notScorable: 'hold_without_stance' });
  });

  it('after a window ends, the next call opens a fresh position whichever its direction', () => {
    const r = run([
      stance(1, '2024-01-10', 'bullish'), // window ends 2025-01-10
      stance(2, '2025-03-03', 'bullish'), // not a reaffirm: nothing is open
      stance(3, '2026-06-01', 'bearish'), // not a reversal: call 2's window ended 2026-03-04
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2024-01-11', exitDate: '2025-01-10', exitReason: 'window' },
      { callId: 2, side: 1, entryDate: '2025-03-04', exitDate: '2026-03-04', exitReason: 'window' },
      { callId: 3, side: -1, entryDate: '2026-06-02', exitDate: null, exitReason: null }]);
    expect(r.annotations.size).toBe(0);
  });

  it('a call that is already not scorable opens nothing and leaves the thread alone', () => {
    const r = run([
      stance(1, '2025-01-10', 'bullish'),
      stance(2, '2025-02-12', 'bearish', { notScorableReason: 'conditional' }),
      stance(3, '2025-03-05', 'bullish'),
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ notScorable: 'conditional' });
    expect(r.annotations.get(3)).toEqual({ reaffirmsCallId: 1 });
  });

  it('different people on the same asset have separate threads', () => {
    const r = run([stance(1, '2025-01-10', 'bullish'), stance(2, '2025-02-12', 'bearish', { personId: 2 })]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' },
      { callId: 2, side: -1, entryDate: '2025-02-13', exitDate: '2026-02-13', exitReason: 'window' }]);
  });

  it('a call made, or a trade dated, before the calendar starts gets no position', () => {
    // The calendar starts Monday 2024-01-01, so it can't place an entry for either call.
    const r = run([stance(1, '2023-12-29', 'bullish'), trade(2, '2023-12-29', 'bullish', { assetId: 2 })]);
    expect(r.positions).toEqual([]);
    expect(r.annotations.size).toBe(0);
  });
});

describe('congress trades', () => {
  it('congress sale closes an open purchase and opens nothing', () => {
    const r = run([
      trade(1, '2025-03-03', 'bullish', { madeAt: at('2025-03-20') }), // filed later; entry is the trade date
      trade(2, '2025-06-14', 'bearish', { madeAt: at('2025-06-30') }), // traded on a Saturday
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-03-03', exitDate: '2025-06-13', exitReason: 'closing_trade' }]);
    expect(r.annotations.get(1)).toEqual({ tradeRole: 'opens' });
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'closes', notScorable: 'closing_trade' });
  });

  it('congress second purchase reaffirms; sale with no purchase opens a short', () => {
    const r = run([
      trade(1, '2025-03-03', 'bullish'),
      trade(2, '2025-05-01', 'bullish'),
      trade(3, '2025-04-02', 'bearish', { assetId: 2 }),
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-03-03', exitDate: '2026-03-03', exitReason: 'window' },
      { callId: 3, side: -1, entryDate: '2025-04-02', exitDate: '2026-04-02', exitReason: 'window' }]);
    expect(r.annotations.get(1)).toEqual({ tradeRole: 'opens' });
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'reaffirms', reaffirmsCallId: 1 });
    expect(r.annotations.get(3)).toEqual({ tradeRole: 'opens' });
  });

  it('a purchase while a short is open reverses it', () => {
    const r = run([trade(1, '2025-04-02', 'bearish'), trade(2, '2025-05-01', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: -1, entryDate: '2025-04-02', exitDate: '2025-05-01', exitReason: 'reversal' },
      { callId: 2, side: 1, entryDate: '2025-05-01', exitDate: '2026-05-01', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'opens' });
  });

  it('a purchase and a sale on the same trade date leave no position', () => {
    const r = run([trade(1, '2025-03-03', 'bullish'), trade(2, '2025-03-03', 'bearish')]);
    expect(r.positions).toEqual([]);
    expect(r.annotations.get(1)).toEqual({ tradeRole: 'opens', notScorable: 'same_day_reversal' });
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'closes', notScorable: 'closing_trade' });
  });
});

describe('price targets', () => {
  it('target revision is not scored; 89 days before deadline is late_target, 90 days counts', () => {
    const r = run([
      target(1, '2025-01-10', '2025-12-31', 'bullish'),
      target(2, '2025-03-03', '2025-12-31', 'bearish'), // same person, asset and deadline
      target(3, '2026-10-03', '2026-12-31', 'bullish'), // 89 days before
      target(4, '2026-10-02', '2026-12-31', 'bullish', { personId: 2 }), // 90 days before
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2025-12-31', exitReason: 'deadline' },
      { callId: 4, side: 1, entryDate: '2026-10-05', exitDate: null, exitReason: null }]);
    expect(r.annotations.get(2)).toEqual({ notScorable: 'revision' });
    expect(r.annotations.get(3)).toEqual({ notScorable: 'late_target' });
    expect(r.annotations.has(1)).toBe(false);
    expect(r.annotations.has(4)).toBe(false);
  });

  it('a counted target without a direction gets no position but still makes later ones revisions', () => {
    const r = run([target(1, '2025-01-10', '2025-12-31', null), target(2, '2025-03-03', '2025-12-31', 'bullish')]);
    expect(r.positions).toEqual([]);
    expect(r.annotations.has(1)).toBe(false);
    expect(r.annotations.get(2)).toEqual({ notScorable: 'revision' });
  });

  it('targets never reverse, reaffirm or close a stance', () => {
    const r = run([
      stance(1, '2025-01-10', 'bullish', { assetId: 10, assetType: 'index' }),
      target(2, '2025-02-12', '2025-12-31', 'bearish'),
      stance(3, '2025-03-03', 'hold', { assetId: 10, assetType: 'index' }),
      target(4, '2025-01-10', '2025-12-31', 'bullish', { personId: 2 }),
      stance(5, '2025-03-03', 'hold', { personId: 2, assetId: 10, assetType: 'index' }),
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' },
      { callId: 4, side: 1, entryDate: '2025-01-13', exitDate: '2025-12-31', exitReason: 'deadline' },
      { callId: 2, side: -1, entryDate: '2025-02-13', exitDate: '2025-12-31', exitReason: 'deadline' }]);
    expect(r.annotations.get(3)).toEqual({ reaffirmsCallId: 1 });
    expect(r.annotations.get(5)).toEqual({ notScorable: 'hold_without_stance' });
  });
});

describe('delistings', () => {
  it('delisted stock exits at its last price date', () => {
    const r = run([
      stance(1, '2025-01-10', 'bullish', { lastPriceDate: '2025-06-20' }),
      stance(2, '2026-03-02', 'bearish', { assetId: 2, lastPriceDate: '2026-09-30' }), // would still be open
      stance(3, '2025-01-10', 'bullish', { assetId: 3, lastPriceDate: '2025-06-21' }), // a Saturday
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2025-06-20', exitReason: 'delisted' },
      { callId: 3, side: 1, entryDate: '2025-01-13', exitDate: '2025-06-20', exitReason: 'delisted' },
      { callId: 2, side: -1, entryDate: '2026-03-03', exitDate: '2026-09-30', exitReason: 'delisted' }]);
  });

  it('a last price date after the window changes nothing', () => {
    const r = run([stance(1, '2025-01-10', 'bullish', { lastPriceDate: '2026-02-02' })]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
  });

  it('a call after the last price date gets no position', () => {
    const r = run([stance(1, '2025-07-01', 'bullish', { lastPriceDate: '2025-06-20' })]);
    expect(r.positions).toEqual([]);
    expect(r.annotations.size).toBe(0);
  });
});

describe('same-day reversals and ordering', () => {
  it('same-day buy then sell marks the buy same_day_reversal', () => {
    // Review Focus 2
    const r = run([
      stance(1, '2025-01-10', 'bullish', { madeAt: new Date('2025-01-10T15:00:00Z') }),
      stance(2, '2025-01-10', 'bearish', { madeAt: new Date('2025-01-10T19:00:00Z') }),
    ]);
    expect(r.positions).toEqual([
      { callId: 2, side: -1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(1)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.has(2)).toBe(false);
  });

  it('on one entry day the call made later survives, even when its id is lower', () => {
    const r = run([
      stance(2, '2025-01-10', 'bullish', { madeAt: new Date('2025-01-10T10:00:00-05:00') }),
      stance(1, '2025-01-10', 'bearish', { madeAt: new Date('2025-01-10T14:00:00-05:00') }),
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: -1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(2)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.has(1)).toBe(false);
  });

  it('calls made at the same instant are ordered by id', () => {
    const madeAt = new Date('2025-01-10T15:00:00Z');
    const r = run([stance(4, '2025-01-10', 'bullish', { madeAt }), stance(3, '2025-01-10', 'bearish', { madeAt })]);
    expect(r.positions).toEqual([
      { callId: 4, side: 1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(3)).toEqual({ notScorable: 'same_day_reversal' });
  });

  it('a weekend buy and sell share an entry date, so the buy is a same-day reversal', () => {
    const r = run([stance(1, '2025-01-11', 'bullish'), stance(2, '2025-01-12', 'bearish')]);
    expect(r.positions).toEqual([
      { callId: 2, side: -1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(1)).toEqual({ notScorable: 'same_day_reversal' });
  });

  it('reaffirms and holds of a buy reversed the same day are same_day_reversal too', () => {
    const r = run([
      stance(1, '2025-01-10', 'bullish', { madeAt: new Date('2025-01-10T10:00:00-05:00') }),
      stance(2, '2025-01-10', 'bullish', { madeAt: new Date('2025-01-10T11:00:00-05:00') }), // still a buy
      stance(3, '2025-01-10', 'hold', { madeAt: new Date('2025-01-10T12:00:00-05:00') }),
      stance(4, '2025-01-10', 'bearish', { madeAt: new Date('2025-01-10T14:00:00-05:00') }),
    ]);
    expect(r.positions).toEqual([
      { callId: 4, side: -1, entryDate: '2025-01-13', exitDate: '2026-01-13', exitReason: 'window' }]);
    expect(r.annotations.get(1)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.get(2)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.get(3)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.has(4)).toBe(false);
  });

  it('dropping a same-day position leaves reaffirms of other positions untouched', () => {
    const t = (hour: number) => new Date(`2025-01-10T${hour}:00:00-05:00`);
    const r = run([
      stance(1, '2025-01-10', 'bullish', { madeAt: t(10) }),
      stance(2, '2025-01-10', 'bullish', { madeAt: t(11) }), // reaffirms call 1, which survives
      stance(3, '2025-01-10', 'bullish', { personId: 2, madeAt: t(10) }),
      stance(4, '2025-01-10', 'bullish', { personId: 2, madeAt: t(11) }), // reaffirms call 3
      stance(5, '2025-01-10', 'bearish', { personId: 2, madeAt: t(14) }), // reverses call 3 the same day
      stance(6, '2025-01-10', 'bullish', { assetId: 2, madeAt: t(10) }),
      stance(7, '2025-01-10', 'bullish', { assetId: 2, madeAt: t(11) }), // reaffirms call 6, another asset
    ]);
    expect(r.annotations.get(2)).toEqual({ reaffirmsCallId: 1 });
    expect(r.annotations.get(7)).toEqual({ reaffirmsCallId: 6 });
    expect(r.annotations.get(3)).toEqual({ notScorable: 'same_day_reversal' });
    expect(r.annotations.get(4)).toEqual({ notScorable: 'same_day_reversal' });
  });

  it('a second purchase of a purchase sold the same day keeps its trade role and is same_day_reversal', () => {
    const r = run([trade(1, '2025-03-03', 'bullish'), trade(2, '2025-03-03', 'bullish'), trade(3, '2025-03-03', 'bearish')]);
    expect(r.positions).toEqual([]);
    expect(r.annotations.get(1)).toEqual({ tradeRole: 'opens', notScorable: 'same_day_reversal' });
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'reaffirms', notScorable: 'same_day_reversal' });
    expect(r.annotations.get(3)).toEqual({ tradeRole: 'closes', notScorable: 'closing_trade' });
  });

  it('trades thread by trade date, not filing date: a sale traded first but filed last opens the short', () => {
    // The purchase (traded Thursday 2025-05-01) was filed before the sale (traded Monday 2025-04-21).
    const r = run([
      trade(1, '2025-05-01', 'bullish', { madeAt: at('2025-05-10') }),
      trade(2, '2025-04-21', 'bearish', { madeAt: at('2025-05-15') }),
    ]);
    expect(r.positions).toEqual([
      { callId: 2, side: -1, entryDate: '2025-04-21', exitDate: '2025-05-01', exitReason: 'reversal' },
      { callId: 1, side: 1, entryDate: '2025-05-01', exitDate: '2026-05-01', exitReason: 'window' }]);
    expect(exitsBeforeEntry(r)).toEqual([]);
    expect(r.annotations.get(1)).toEqual({ tradeRole: 'opens' });
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'opens' });
  });

  it('a trade that enters before a stance made earlier the same day comes first in the thread', () => {
    // Monday 2025-03-03: the buy is made at 10:00 and enters Tuesday; the sale is traded that Monday and
    // made at 12:00 (ruling R2-4), so it enters Monday.
    const r = run([
      stance(1, '2025-03-03', 'bullish', { madeAt: new Date('2025-03-03T10:00:00-05:00') }),
      trade(2, '2025-03-03', 'bearish', { madeAt: new Date('2025-03-03T12:00:00-05:00') }),
    ]);
    expect(r.positions).toEqual([
      { callId: 2, side: -1, entryDate: '2025-03-03', exitDate: '2025-03-04', exitReason: 'reversal' },
      { callId: 1, side: 1, entryDate: '2025-03-04', exitDate: '2026-03-04', exitReason: 'window' }]);
    expect(exitsBeforeEntry(r)).toEqual([]);
    expect(r.annotations.get(2)).toEqual({ tradeRole: 'opens' });
    expect(r.annotations.has(1)).toBe(false);
  });
});

describe('a calendar that ends at the latest close, as in production', () => {
  // The production calendar is SPY's price dates, so it has no days after the latest close.
  const latestCloseCal = weekdayCalendar('2024-01-01', today);
  const runAt = (calls: CallInput[], c = latestCloseCal) => buildThreads(calls, c, today);

  it('a 12-month window that ends after today stays open, unless the stock was delisted', () => {
    const r = runAt([
      stance(1, '2026-03-02', 'bullish'),
      stance(2, '2026-03-02', 'bearish', { assetId: 2, lastPriceDate: '2026-09-30' }),
    ]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: null, exitReason: null },
      { callId: 2, side: -1, entryDate: '2026-03-03', exitDate: '2026-09-30', exitReason: 'delisted' }]);
  });

  it('a target whose deadline is after today stays open', () => {
    const r = runAt([target(1, '2026-03-02', '2026-12-31', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: null, exitReason: null }]);
  });

  it('a window ending today stays open until the calendar has that close', () => {
    const call = stance(1, '2025-11-05', 'bearish'); // enters 2025-11-06; the anniversary 2026-11-06 is today
    const beforeTodaysClose = runAt([call], weekdayCalendar('2024-01-01', '2026-11-05'));
    expect(beforeTodaysClose.positions).toEqual([
      { callId: 1, side: -1, entryDate: '2025-11-06', exitDate: null, exitReason: null }]);
    expect(runAt([call]).positions).toEqual([
      { callId: 1, side: -1, entryDate: '2025-11-06', exitDate: '2026-11-06', exitReason: 'window' }]);
  });

  it('a window that ended last week closes on the last trading day on or before its anniversary', () => {
    // Enters Friday 2025-10-31; the anniversary 2026-10-31 is a Saturday, so it exits Friday 2026-10-30.
    const r = runAt([stance(1, '2025-10-30', 'bullish')]);
    expect(r.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-10-31', exitDate: '2026-10-30', exitReason: 'window' }]);
  });

  it('an end on a weekend after the latest close waits until the calendar passes it', () => {
    // Enters Friday 2025-11-07; the anniversary 2026-11-07 is a Saturday. The position stays open while the
    // calendar ends on Friday 2026-11-06, even on Saturday; Monday's run closes it at Friday's close.
    const call = stance(1, '2025-11-06', 'bullish');
    const stillOpen = { callId: 1, side: 1, entryDate: '2025-11-07', exitDate: null, exitReason: null };
    expect(buildThreads([call], latestCloseCal, '2026-11-06').positions).toEqual([stillOpen]);
    expect(buildThreads([call], latestCloseCal, '2026-11-07').positions).toEqual([stillOpen]);
    expect(buildThreads([call], weekdayCalendar('2024-01-01', '2026-11-09'), '2026-11-09').positions).toEqual([
      { callId: 1, side: 1, entryDate: '2025-11-07', exitDate: '2026-11-06', exitReason: 'window' }]);
  });

  it('a trade dated after the latest close waits for it: until then it enters, closes and reverses nothing', () => {
    // Ruling R4d. Tonight the calendar ends Thursday 2026-11-05: Friday's close, today's, is not loaded yet.
    const calls = [
      trade(1, '2026-03-03', 'bullish'),
      trade(2, '2026-11-06', 'bearish'), // would close the purchase
      trade(3, '2026-04-01', 'bearish', { assetId: 2 }),
      trade(4, '2026-11-06', 'bullish', { assetId: 2 }), // would reverse the short
    ];
    const tonight = runAt(calls, weekdayCalendar('2024-01-01', '2026-11-05'));
    expect(tonight.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: null, exitReason: null },
      { callId: 3, side: -1, entryDate: '2026-04-01', exitDate: null, exitReason: null }]);
    expect(tonight.annotations.has(2)).toBe(false);
    expect(tonight.annotations.has(4)).toBe(false);

    const withTodaysClose = runAt(calls);
    expect(withTodaysClose.positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: '2026-11-06', exitReason: 'closing_trade' },
      { callId: 3, side: -1, entryDate: '2026-04-01', exitDate: '2026-11-06', exitReason: 'reversal' },
      { callId: 4, side: 1, entryDate: '2026-11-06', exitDate: null, exitReason: null }]);
    expect(withTodaysClose.annotations.get(2)).toEqual({ tradeRole: 'closes', notScorable: 'closing_trade' });
    expect(withTodaysClose.annotations.get(4)).toEqual({ tradeRole: 'opens' });
  });

  it('a trade dated on the weekend after the latest close waits until the calendar passes that day', () => {
    const calls = [trade(1, '2026-03-03', 'bullish'), trade(2, '2026-11-07', 'bearish')]; // a Saturday sale
    expect(buildThreads(calls, latestCloseCal, '2026-11-07').positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: null, exitReason: null }]);
    // Once Monday is on the calendar, the Saturday sale uses Friday's close, as any weekend trade does.
    expect(buildThreads(calls, weekdayCalendar('2024-01-01', '2026-11-09'), '2026-11-09').positions).toEqual([
      { callId: 1, side: 1, entryDate: '2026-03-03', exitDate: '2026-11-06', exitReason: 'closing_trade' }]);
  });

  it('of two targets for one deadline the earlier counts, though the later one is pending and has the lower id', () => {
    const r = runAt([
      target(1, '2026-11-06', '2027-06-30', 'bullish'), // made on the latest close's day: no entry yet
      target(2, '2026-03-02', '2027-06-30', 'bearish'),
    ]);
    expect(r.positions).toEqual([
      { callId: 2, side: -1, entryDate: '2026-03-03', exitDate: null, exitReason: null }]);
    expect(r.annotations.get(1)).toEqual({ notScorable: 'revision' });
    expect(r.annotations.has(2)).toBe(false);
  });
});

describe('tradeMadeAt', () => {
  it('makes a trade at 12:00 New York time on its trade date (ruling R2-4)', () => {
    expect(tradeMadeAt('2025-01-10').toISOString()).toBe('2025-01-10T17:00:00.000Z'); // winter, UTC-5
    expect(tradeMadeAt('2025-07-01').toISOString()).toBe('2025-07-01T16:00:00.000Z'); // summer, UTC-4
  });
});

describe('claims', () => {
  it('claims produce no positions, and no annotations unless already not scorable', () => {
    const claim = (id: number, over: Partial<CallInput> = {}): CallInput =>
      ({ ...stance(id, '2025-01-10', null), assetId: null, assetType: null, type: 'claim', deadline: '2026-01-01', resolution: null, ...over });
    const r = run([claim(1), claim(2, { notScorableReason: 'vague' })]);
    expect(r.positions).toEqual([]);
    expect([...r.annotations]).toEqual([[2, { notScorable: 'vague' }]]);
  });
});
