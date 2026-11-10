import { inArray } from 'drizzle-orm';
import type { Db } from '../db/client';
import { priceGapLog, prices } from '../db/schema';

export type PriceField = 'close' | 'adj_close';

/**
 * Nearest earlier price on or before `date`; null if none. `flush()` writes the price_gap_log rows
 * collected so far (one per asset and requested date; a gap already logged, by this or an earlier run,
 * is kept as it is) and must be awaited before the db is closed.
 */
export type PriceLookup = {
  (assetId: number, date: string, field: PriceField): { date: string; value: number } | null;
  flush(): Promise<void>;
};

type Row = { date: string; close: number; adjClose: number };

/** Gap rows per insert: 3 bind parameters each, well under the Postgres limit of 65,535. */
const GAP_CHUNK = 5000;

/** Loads all prices for the assets into memory once. The returned lookup is synchronous. */
export async function loadPriceLookup(db: Db, assetIds: number[]): Promise<PriceLookup> {
  const byAsset = new Map<number, Row[]>();
  if (assetIds.length > 0) {
    const rows = await db.select().from(prices).where(inArray(prices.assetId, assetIds));
    for (const r of rows) {
      const list = byAsset.get(r.assetId) ?? [];
      list.push({ date: r.date, close: r.close, adjClose: r.adjClose });
      byAsset.set(r.assetId, list);
    }
    for (const list of byAsset.values()) list.sort((a, b) => (a.date < b.date ? -1 : 1));
  }

  const pending = new Map<string, { assetId: number; date: string; usedDate: string }>();
  const logged = new Set<string>();

  const lookup = ((assetId, date, field) => {
    const list = byAsset.get(assetId);
    if (!list) return null;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].date <= date) lo = mid + 1;
      else hi = mid;
    }
    const row = list[lo - 1];
    if (!row) return null;
    if (row.date !== date) {
      const key = `${assetId}|${date}`;
      if (!logged.has(key)) {
        logged.add(key);
        pending.set(key, { assetId, date, usedDate: row.date });
      }
    }
    return { date: row.date, value: field === 'close' ? row.close : row.adjClose };
  }) as PriceLookup;

  lookup.flush = async () => {
    const batch = [...pending];
    for (let i = 0; i < batch.length; i += GAP_CHUNK) {
      const chunk = batch.slice(i, i + GAP_CHUNK);
      await db
        .insert(priceGapLog)
        .values(chunk.map(([, row]) => row))
        .onConflictDoNothing({ target: [priceGapLog.assetId, priceGapLog.date] });
      for (const [key] of chunk) pending.delete(key); // only once written: a failed insert keeps its rows pending
    }
  };
  return lookup;
}
