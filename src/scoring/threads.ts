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
  notScorableReason?: NotScorableReason;
  /** The asset's last price date if it stopped trading (delisted); null while it still trades. */
  lastPriceDate: string | null;
  /** Rule 1 on an index, commodity, crypto asset or rate: the asset whose adj_close gives returns. */
  returnProxyAssetId?: number | null;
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

/**
 * Turns calls into scoring positions (Rules 1 and 2 of the spec). Calls are threaded per person and
 * asset in `madeAt`, then `id`, order. Stance calls and trades share one thread; targets form their
 * own thread per deadline and never touch stances. Positions come out in the order they were opened.
 */
export function buildThreads(calls: CallInput[], cal: Calendar, today: string): ThreadResult {
  const positions: Position[] = [];
  const annotations = new Map<number, Annotation>();
  const annotate = (id: number, a: Annotation): void => {
    annotations.set(id, { ...annotations.get(id), ...a });
  };

  const latest = new Map<string, Position>(); // last stance/trade position per person and asset
  const countedTargets = new Set<string>(); // person, asset and deadline that already have their first target

  /** Entry date, or null when there is no price for it (Task 5 marks the call no_price_data). */
  function entryOf(call: CallInput): string | null {
    let entry: string | null;
    if (call.type !== 'trade') entry = cal.firstTradingDayAfter(nyDate(call.madeAt));
    else entry = call.tradeDate ? cal.lastTradingDayOnOrBefore(call.tradeDate) : null;
    if (entry === null || (call.lastPriceDate !== null && call.lastPriceDate < entry)) return null;
    return entry;
  }

  /** Opens a position that ends on `end` (or later) unless something closes it first. */
  function open(call: CallInput, side: 1 | -1, entry: string, end: string, reason: 'window' | 'deadline'): Position {
    // `entry` is a trading day on or before `end` and `lastPriceDate`, so these lookups always find a day.
    const scheduled = cal.lastTradingDayOnOrBefore(end) ?? entry;
    const position: Position =
      scheduled <= today
        ? { callId: call.id, side, entryDate: entry, exitDate: scheduled, exitReason: reason }
        : { callId: call.id, side, entryDate: entry, exitDate: null, exitReason: null };
    if (call.lastPriceDate !== null && (position.exitDate === null || call.lastPriceDate < position.exitDate)) {
      position.exitDate = cal.lastTradingDayOnOrBefore(call.lastPriceDate) ?? entry;
      position.exitReason = 'delisted';
    }
    positions.push(position);
    return position;
  }

  /** Closes `p` at `date`; a position closed on its own entry date is dropped as a same-day reversal. */
  function close(p: Position, date: string, reason: 'reversal' | 'closing_trade') {
    if (p.entryDate === date) {
      positions.splice(positions.indexOf(p), 1);
      annotate(p.callId, { notScorable: 'same_day_reversal' });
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

  const ordered = [...calls].sort((a, b) => a.madeAt.getTime() - b.madeAt.getTime() || a.id - b.id);
  for (const call of ordered) {
    if (call.notScorableReason) annotate(call.id, { notScorable: call.notScorableReason });
    else if (call.type === 'target' && call.assetId !== null) target(call, call.assetId);
    else if (call.type !== 'claim' && call.assetId !== null) stanceOrTrade(call, call.assetId);
    // Claims, and calls without an asset, produce no positions.
  }
  return { positions, annotations };
}
