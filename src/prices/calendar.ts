import { TZDate } from '@date-fns/tz';
import { and, eq, lte } from 'drizzle-orm';
import { resolveAsset } from '../core/assets';
import type { Db } from '../db/client';
import { prices } from '../db/schema';

const NY = 'America/New_York';

/** The calendar date (`YYYY-MM-DD`) of an instant in America/New_York. */
export function nyDate(madeAt: Date): string {
  const d = new TZDate(madeAt, NY);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export class Calendar {
  private constructor(private readonly days: string[]) {}

  static fromDates(dates: string[]): Calendar {
    return new Calendar([...new Set(dates)].sort());
  }

  /** Index of the first trading day strictly greater than d (days.length if none). */
  private upperBound(d: string): number {
    let lo = 0;
    let hi = this.days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.days[mid] <= d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Index of the first trading day on or after d (days.length if none). */
  private lowerBound(d: string): number {
    let lo = 0;
    let hi = this.days.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.days[mid] < d) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  isTradingDay(d: string): boolean {
    return this.days[this.lowerBound(d)] === d;
  }

  /** First trading day strictly after d's date; null if none. */
  firstTradingDayAfter(d: string): string | null {
    return this.days[this.upperBound(d)] ?? null;
  }

  lastTradingDayOnOrBefore(d: string): string | null {
    return this.days[this.upperBound(d) - 1] ?? null;
  }

  /** The trading day strictly before d; null if none. */
  previous(d: string): string | null {
    return this.days[this.lowerBound(d) - 1] ?? null;
  }

  /** The earliest trading day the calendar knows (from real prices: the first close loaded); null if empty. */
  firstDay(): string | null {
    return this.days[0] ?? null;
  }

  /** The latest trading day the calendar knows (from real prices: the latest close); null if empty. */
  lastDay(): string | null {
    return this.days[this.days.length - 1] ?? null;
  }

  /** Trading days from `from` to `to`, inclusive of both ends. */
  between(from: string, to: string): string[] {
    return this.days.slice(this.lowerBound(from), this.upperBound(to));
  }
}

/**
 * The trading days as of `today` (a New York date): the dates up to `today` on which SPY has a price.
 * SPY is the asset whose asset_ticker row for "SPY" is valid on `today`.
 */
export async function loadCalendar(db: Db, today: string): Promise<Calendar> {
  const spy = await resolveAsset(db, { ticker: 'SPY', on: today });
  if (!spy) throw new Error(`SPY asset not found on ${today}: load prices before building the calendar`);
  const rows = await db
    .select({ date: prices.date })
    .from(prices)
    .where(and(eq(prices.assetId, spy.id), lte(prices.date, today)));
  return Calendar.fromDates(rows.map((r) => r.date));
}
