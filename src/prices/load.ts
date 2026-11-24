import { readFileSync } from 'node:fs';
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { z } from 'zod';
import { ASSET_TYPES } from '../core/types';
import type { Db } from '../db/client';
import { asset, assetTicker, call, prices } from '../db/schema';
import { HttpError } from './providers/http';
import type { PriceBar, PriceProvider } from './providers/types';

const START = '2011-12-01';
const CHUNK = 2000; // 4 bind parameters per row, well under the Postgres limit of 65,535

const ConfigSchema = z.object({
  assets: z.array(
    z.object({
      slug: z.string(),
      name: z.string(),
      type: z.enum(ASSET_TYPES),
      ticker: z.string().optional(),
      level_symbol: z.string().optional(),
      return_symbol: z.string().optional(),
      return_proxy: z.string().optional(),
    }),
  ),
});

export type AssetConfig = z.infer<typeof ConfigSchema>['assets'][number];

/** The assets listed in config/assets.yaml, checked. */
export function readAssetsConfig(path = 'config/assets.yaml'): AssetConfig[] {
  return ConfigSchema.parse(parse(readFileSync(path, 'utf8'))).assets;
}

/** Upserts config/assets.yaml by slug, links return proxies, and gives each ETF its asset_ticker row. */
export async function syncAssetsConfig(db: Db, path = 'config/assets.yaml'): Promise<void> {
  const assets = readAssetsConfig(path);
  const idBySlug = new Map<string, number>();
  for (const a of assets) {
    const values = {
      slug: a.slug,
      name: a.name,
      type: a.type,
      ticker: a.ticker ?? null,
      levelSymbol: a.level_symbol ?? null,
      returnSymbol: a.return_symbol ?? null,
    };
    const [row] = await db
      .insert(asset)
      .values(values)
      .onConflictDoUpdate({ target: asset.slug, set: values })
      .returning();
    idBySlug.set(a.slug, row.id);
  }
  for (const a of assets) {
    const id = idBySlug.get(a.slug)!;
    let proxyId: number | null = null;
    if (a.return_proxy) {
      proxyId = idBySlug.get(a.return_proxy) ?? null;
      if (proxyId === null) throw new Error(`assets.yaml: ${a.slug} has unknown return_proxy "${a.return_proxy}"`);
    }
    await db.update(asset).set({ returnProxyAssetId: proxyId }).where(eq(asset.id, id));
    if (a.type === 'etf' && a.ticker) {
      const existing = await db
        .select({ id: assetTicker.id })
        .from(assetTicker)
        .where(
          and(
            eq(assetTicker.assetId, id),
            eq(assetTicker.ticker, a.ticker),
            isNull(assetTicker.validFrom),
            isNull(assetTicker.validTo),
          ),
        )
        .limit(1);
      if (existing.length === 0) {
        await db.insert(assetTicker).values({ assetId: id, ticker: a.ticker, validFrom: null, validTo: null });
      }
    }
  }
}

type AssetRow = typeof asset.$inferSelect;

async function symbolFor(db: Db, a: AssetRow): Promise<string | null> {
  if (a.returnSymbol) return a.returnSymbol;
  if (a.levelSymbol) return a.levelSymbol;
  if (a.type !== 'stock') return null;
  // Latest ticker: the open-ended one if any, else the one that ended last.
  const [t] = await db
    .select({ ticker: assetTicker.ticker })
    .from(assetTicker)
    .where(eq(assetTicker.assetId, a.id))
    .orderBy(sql`${assetTicker.validTo} desc nulls first`, desc(assetTicker.id))
    .limit(1);
  const ticker = t?.ticker ?? a.ticker;
  return ticker ? `${ticker}.US` : null;
}

/**
 * The assets worth downloading prices for: config assets (slug set) plus every asset at least one call refers to.
 * The asset table also holds the whole US stock and ETF list (about 11,500 rows on 2026-11-10), which nobody has called yet.
 */
export async function assetIdsInUse(db: Db): Promise<number[]> {
  const config = await db.select({ id: asset.id }).from(asset).where(isNotNull(asset.slug));
  const called = await db.selectDistinct({ id: call.assetId }).from(call).where(isNotNull(call.assetId));
  return [...new Set([...config.map((r) => r.id), ...called.map((r) => r.id!)])];
}

const REL_TOL = 1e-6;

type PriceRow = typeof prices.$inferInsert;

async function writeRows(db: Db, rows: PriceRow[], overwrite: boolean): Promise<void> {
  for (let i = 0; i < rows.length; i += CHUNK) {
    const q = db.insert(prices).values(rows.slice(i, i + CHUNK));
    if (overwrite) {
      await q.onConflictDoUpdate({
        target: [prices.assetId, prices.date],
        set: { close: sql`excluded.close`, adjClose: sql`excluded.adj_close` },
      });
    } else {
      await q.onConflictDoNothing({ target: [prices.assetId, prices.date] });
    }
  }
}

/**
 * Loads daily prices. With no `assetIds`: every asset in the asset table (config assets, SPY, called
 * assets, proxies). With `assetIds`: SPY, those assets and their return proxies. Idempotent.
 * Each run re-fetches the last stored day; if its adjusted close changed (a later split or dividend
 * re-adjusted the history) the asset is reloaded from the start and close/adj_close are overwritten.
 * `inserted` counts new dates only.
 */
export async function loadPrices(
  db: Db,
  deps: { provider: PriceProvider; fred: PriceProvider },
  opts: { until: string; assetIds?: number[] },
): Promise<PriceLoadResult> {
  let chosen: AssetRow[];
  if (opts.assetIds) {
    const wanted = new Set(opts.assetIds);
    const [spy] = await db
      .select({ assetId: assetTicker.assetId })
      .from(assetTicker)
      .where(sql`upper(${assetTicker.ticker}) = 'SPY'`)
      .limit(1);
    if (spy) wanted.add(spy.assetId);
    if (wanted.size === 0) return { inserted: 0, attempted: 0, failed: [], withoutAdjusted: [] };
    chosen = await db.select().from(asset).where(inArray(asset.id, [...wanted])).orderBy(asc(asset.id));
    const proxyIds = chosen.map((a) => a.returnProxyAssetId).filter((i): i is number => i !== null && !wanted.has(i));
    if (proxyIds.length) chosen.push(...(await db.select().from(asset).where(inArray(asset.id, proxyIds))));
  } else {
    chosen = await db.select().from(asset).orderBy(asc(asset.id));
  }

  let inserted = 0;
  let attempted = 0;
  const failed: PriceLoadFailure[] = [];
  const withoutAdjusted: { symbol: string; rows: number }[] = [];
  for (const a of chosen) {
    const symbol = await symbolFor(db, a);
    if (!symbol) {
      console.warn(`loadPrices: no price symbol for asset ${a.slug ?? a.id} (${a.name}); skipped`);
      continue;
    }
    attempted++;
    try {
      const loaded = await loadAsset(db, a, symbol, symbol.startsWith('FRED:') ? deps.fred : deps.provider, opts.until);
      inserted += loaded.inserted;
      if (loaded.withoutAdjusted > 0) withoutAdjusted.push({ symbol, rows: loaded.withoutAdjusted });
    } catch (err) {
      // A wrong or missing key fails every symbol the same way: stop at once instead of repeating it thousands of times.
      if (isAuthFailure(err)) throw err;
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`loadPrices: ${symbol} failed, carrying on with the next asset: ${message}`);
      failed.push({ symbol, message });
    }
  }
  return { inserted, attempted, failed, withoutAdjusted };
}

export type PriceLoadFailure = { symbol: string; message: string };
export type PriceLoadResult = {
  inserted: number;
  /** Assets that had a price symbol and were tried. */
  attempted: number;
  /** Symbols whose download or storage failed; the rest of the load went on. */
  failed: PriceLoadFailure[];
  /** Symbols with rows the provider sent without an adjusted price: the plain close was stored for them. */
  withoutAdjusted: { symbol: string; rows: number }[];
};

/** 401 and 403 are a wrong or missing key, 402 a plan that is used up: none of them gets better with the next symbol. */
function isAuthFailure(err: unknown): boolean {
  return err instanceof HttpError && (err.status === 401 || err.status === 402 || err.status === 403);
}

/** The lines the job prints, and whether every asset failed (a provider outage or a bad key: the job must then fail). */
export function summarizePriceLoad(r: PriceLoadResult): { lines: string[]; allFailed: boolean } {
  const lines = [`Inserted ${r.inserted} price rows`];
  if (r.failed.length > 0) {
    lines.push(`Failed symbols (${r.failed.length} of ${r.attempted}); the other assets were loaded:`);
    for (const f of r.failed) lines.push(`  ${f.symbol}: ${f.message}`);
  }
  for (const w of r.withoutAdjusted) {
    lines.push(`${w.symbol}: ${w.rows} rows came without an adjusted price; the plain close was stored`);
  }
  if (r.withoutAdjusted.length > 0) {
    lines.push(`${r.withoutAdjusted.reduce((n, w) => n + w.rows, 0)} rows in total came without an adjusted price`);
  }
  return { lines, allFailed: r.attempted > 0 && r.failed.length === r.attempted };
}

/** One asset: how many new dates were stored, and how many of the rows written came without an adjusted price. */
async function loadAsset(
  db: Db,
  a: AssetRow,
  symbol: string,
  source: PriceProvider,
  until: string,
): Promise<{ inserted: number; withoutAdjusted: number }> {
  const [lastRow] = await db
    .select({ date: prices.date, adjClose: prices.adjClose })
    .from(prices)
    .where(eq(prices.assetId, a.id))
    .orderBy(desc(prices.date))
    .limit(1);
  const write = async (bars: PriceBar[], overwrite: boolean): Promise<number> => {
    const rows: PriceRow[] = bars.map((b) => ({ assetId: a.id, date: b.date, close: b.close, adjClose: b.adjClose }));
    await writeRows(db, rows, overwrite);
    return bars.filter((b) => !b.adjusted).length;
  };

  if (!lastRow) {
    const bars = await source.daily(symbol, START, until);
    return { inserted: bars.length, withoutAdjusted: await write(bars, false) };
  }
  if (lastRow.date > until) return { inserted: 0, withoutAdjusted: 0 };
  let bars = await source.daily(symbol, lastRow.date, until);
  const overlap = bars.find((b) => b.date === lastRow.date);
  const changed =
    overlap !== undefined &&
    Math.abs(overlap.adjClose - lastRow.adjClose) / Math.max(Math.abs(lastRow.adjClose), 1e-12) > REL_TOL;
  let withoutAdjusted: number;
  if (changed) {
    bars = await source.daily(symbol, START, until);
    withoutAdjusted = await write(bars, true);
  } else {
    withoutAdjusted = await write(bars.filter((b) => b.date > lastRow.date), false);
  }
  return { inserted: bars.filter((b) => b.date > lastRow.date).length, withoutAdjusted };
}
