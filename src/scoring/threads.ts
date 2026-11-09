import { TZDate } from '@date-fns/tz';
import { addMonths, differenceInCalendarDays, format, parseISO } from 'date-fns';
import type { AssetType, CallType, Direction, NotScorableReason, TradeRole } from '../core/types';
import { type Calendar, nyDate } from '../prices/calendar';

export type CallInput = {
  id: number;
  personId: number;
  assetId: number | null;
  assetType: AssetType | null;
  type: CallType;
  /** Trades: bullish = purchase, bearish = sale. Targets: set by the caller from the level when made. */
  direction: Direction | null;
  madeAt: Date;
  tradeDate?: string;
  targetValue?: number;
  deadline?: string;
  resolution?: 'true' | 'false' | null;
  deadlineMoved?: boolean;
  notScorableReason?: NotScorableReason;
  /** The asset's last price date if it stopped trading (delisted); null while it still trades. */
  lastPriceDate: string | null;
  /** Rule 1 on an index, commodity, crypto asset or rate: the asset whose adj_close gives returns. */
  returnProxyAssetId?: number | null;
  /** A fund that tracks the S&P 500 (SP500_TRACKERS): judged on its own return, not against SPY (ruling R5f). */
  benchmarkTracker?: boolean;
};

export type ExitReason = 'reversal' | 'window' | 'deadline' | 'delisted' | 'closing_trade';

export type Position = {
  callId: number;
  side: 1 | -1;
  entryDate: string;
  exitDate: string | null;
  exitReason: ExitReason | null;
};

export type Annotation = { tradeRole?: TradeRole; reaffirmsCallId?: number; notScorable?: NotScorableReason };

export type ThreadResult = { positions: Position[]; annotations: Map<number, Annotation> };

const TARGET_MIN_LEAD_DAYS = 90;
const WINDOW_MONTHS = 12;

const sideOf = (d: Direction | null): 1 | -1 | null => (d === 'bullish' ? 1 : d === 'bearish' ? -1 : null);

/** When a trade call is made (Plan 2 ruling R2-4): 12:00 New York time on its trade date. */
export function tradeMadeAt(tradeDate: string): Date {
  const [year, month, day] = tradeDate.split('-').map(Number);
  return new Date(new TZDate(year, month - 1, day, 12, 'America/New_York').getTime());
}

/** The New York date a call's entry is found from: a trade's trade date, any other call's made date. */
function callDay(call: CallInput): string | null {
  return call.type === 'trade' ? (call.tradeDate ?? null) : nyDate(call.madeAt);
}

/**
 * Whether the call's entry lies past `day`, so a calendar ending on `day` can't place it. A call other than a
 * trade enters at the close of the first trading day after the day it was made: past `day` once made on or
 * after it. A trade enters at the close on its trade date, or the trading day before when markets were shut:
 * past `day` once dated after it, since only a calendar that covers the trade date shows whether it traded.
 */
function entryPast(call: CallInput, day: string): boolean {
  const own = callDay(call);
  return own !== null && (call.type === 'trade' ? own > day : own >= day);
}

/**
 * Ruling R5e: the call's entry lies past the latest close the calendar knows (a stance, target or hold made on
 * or after its last day, or a trade dated after it), so it is pending until a later run loads that close.
 * Not when the entry also lies past the last price date of a delisted asset: such a call never gets a holding
 * period, so it stays no_price_data.
 */
export function entryPending(call: CallInput, cal: Calendar): boolean {
  const lastDay = cal.lastDay();
  if (call.type === 'claim' || call.assetId === null || lastDay === null) return false;
  return entryPast(call, lastDay) && (call.lastPriceDate === null || !entryPast(call, call.lastPriceDate));
}

/**
 * Turns calls into scoring positions (Rules 1 and 2 of the spec). Stance calls and trades share one
 * thread per person and asset; targets form their own thread per deadline and never touch stances.
 * Positions come out in the order they were opened.
 *
 * Each thread runs in order of entry date, then `madeAt`, then `id` (ruling R4c). A call closes the open
 * position at its own entry date, so in `madeAt` order a trade filed after a later trade, or a trade that
 * enters on the day a stance is made, would close a position before it entered. Entry order keeps every
 * exit on or after its entry. It matches `madeAt` order only in a stance-only or target-only thread, and in a
 * trade-only thread whose trades are made at 12:00 New York on their trade date (tradeMadeAt).
 */
export function buildThreads(calls: CallInput[], cal: Calendar, today: string): ThreadResult {
  const positions: Position[] = [];
  const annotations = new Map<number, Annotation>();
  const annotate = (id: number, a: Annotation): void => {
    annotations.set(id, { ...annotations.get(id), ...a });
  };

  const latest = new Map<string, Position>(); // last stance/trade position per person and asset
  const countedTargets = new Set<string>(); // person, asset and deadline that already have their first target
  const firstDay = cal.firstDay(); // the earliest close the calendar knows
  const lastDay = cal.lastDay(); // the latest close the calendar knows

  /**
   * The trading day the call enters on, before any delisting check. Null when the calendar can't place it:
   * the call is dated before the calendar's first day, or its entry lies past the last day (pending, rulings
   * R5e and R4d: until that close loads, the call opens, closes and reverses nothing).
   */
  function calendarEntry(call: CallInput): string | null {
    const day = callDay(call);
    if (day === null || firstDay === null || lastDay === null) return null;
    if (day < firstDay || entryPast(call, lastDay)) return null;
    return call.type === 'trade' ? cal.lastTradingDayOnOrBefore(day) : cal.firstTradingDayAfter(day);
  }

  /**
   * Entry date, or null: the calendar can't place it, or the asset stopped trading before it. scoreCall then
   * marks the call open when its entry is still to come (entryPending), and no_price_data otherwise.
   */
  function entryOf(call: CallInput): string | null {
    const entry = calendarEntry(call);
    if (entry === null || (call.lastPriceDate !== null && call.lastPriceDate < entry)) return null;
    return entry;
  }

  /** Opens a position that ends on `end` unless something closes it first; it stays open until `end` has passed. */
  function open(call: CallInput, side: 1 | -1, entry: string, end: string, reason: 'window' | 'deadline'): Position {
    const position: Position = { callId: call.id, side, entryDate: entry, exitDate: null, exitReason: null };
    // `end` has passed once it is on or before both today and the calendar's last day. A calendar built
    // from real prices stops at the latest close, so an `end` after that close is still to come, even on a
    // non-trading day: a Saturday anniversary stays open while the calendar ends on Friday, and the first
    // run whose calendar passes it closes it at Friday's close. That accepted boundary rule lets a later run
    // relabel a call that met the position in between (a Friday sale that closed it opens a short instead).
    // `entry` is a trading day on or before `end` and `lastPriceDate`, so these lookups always find a day.
    if (lastDay !== null && end <= lastDay && end <= today) {
      position.exitDate = cal.lastTradingDayOnOrBefore(end) ?? entry;
      position.exitReason = reason;
    }
    if (call.lastPriceDate !== null && (position.exitDate === null || call.lastPriceDate < position.exitDate)) {
      position.exitDate = cal.lastTradingDayOnOrBefore(call.lastPriceDate) ?? entry;
      position.exitReason = 'delisted';
    }
    positions.push(position);
    return position;
  }

  /**
   * Closes `p` at `date`. A position closed on its own entry date is dropped as a same-day reversal, and so
   * are the calls that reaffirmed it: in entry order they entered that same day, so they reaffirmed a stance
   * reversed the day it began. A reaffirming trade keeps its `reaffirms` role.
   */
  function close(p: Position, date: string, reason: 'reversal' | 'closing_trade') {
    if (p.entryDate === date) {
      positions.splice(positions.indexOf(p), 1);
      annotate(p.callId, { notScorable: 'same_day_reversal' });
      for (const [id, { reaffirmsCallId, ...rest }] of annotations) {
        if (reaffirmsCallId === p.callId) annotations.set(id, { ...rest, notScorable: 'same_day_reversal' });
      }
    } else {
      p.exitDate = date;
      p.exitReason = reason;
    }
  }

  function target(call: CallInput, assetId: number) {
    if (!call.deadline) return;
    const key = `${call.personId}:${assetId}:${call.deadline}`;
    if (countedTargets.has(key)) return annotate(call.id, { notScorable: 'revision' });
    countedTargets.add(key);
    const lead = differenceInCalendarDays(parseISO(call.deadline), parseISO(nyDate(call.madeAt)));
    if (lead < TARGET_MIN_LEAD_DAYS) return annotate(call.id, { notScorable: 'late_target' });
    const side = sideOf(call.direction);
    const entry = entryOf(call);
    if (side !== null && entry !== null) open(call, side, entry, call.deadline, 'deadline');
  }

  function stanceOrTrade(call: CallInput, assetId: number) {
    const entry = entryOf(call);
    if (entry === null) return;
    const key = `${call.personId}:${assetId}`;
    const last = latest.get(key);
    const live = last && (last.exitDate === null || last.exitDate > entry) ? last : undefined;
    const isTrade = call.type === 'trade';

    if (call.direction === 'hold') {
      return annotate(call.id, live ? { reaffirmsCallId: live.callId } : { notScorable: 'hold_without_stance' });
    }
    const side = sideOf(call.direction);
    if (side === null) return;
    if (live?.side === side) {
      return annotate(call.id, isTrade ? { tradeRole: 'reaffirms', reaffirmsCallId: live.callId } : { reaffirmsCallId: live.callId });
    }
    if (live && isTrade && side === -1) {
      close(live, entry, 'closing_trade');
      latest.delete(key);
      return annotate(call.id, { tradeRole: 'closes', notScorable: 'closing_trade' });
    }
    if (live) close(live, entry, 'reversal');
    const anniversary = format(addMonths(parseISO(entry), WINDOW_MONTHS), 'yyyy-MM-dd');
    latest.set(key, open(call, side, entry, anniversary, 'window'));
    if (isTrade) annotate(call.id, { tradeRole: 'opens' });
  }

  // Thread order (see above). A call with no entry day on the calendar opens nothing and sorts by its own
  // date: the trade date for a trade, the New York date of `madeAt` otherwise.
  const orderDay = (call: CallInput) => calendarEntry(call) ?? callDay(call) ?? nyDate(call.madeAt);
  const ordered = calls
    .map((call) => ({ call, day: orderDay(call), time: call.madeAt.getTime() }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : a.time - b.time || a.call.id - b.call.id))
    .map(({ call }) => call);
  for (const call of ordered) {
    if (call.notScorableReason) annotate(call.id, { notScorable: call.notScorableReason });
    else if (call.type === 'target' && call.assetId !== null) target(call, call.assetId);
    else if (call.type !== 'claim' && call.assetId !== null) stanceOrTrade(call, call.assetId);
    // Claims, and calls without an asset, produce no positions.
  }
  return { positions, annotations };
}
