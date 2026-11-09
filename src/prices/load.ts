import { readFileSync } from 'node:fs';
import { and, asc, desc, eq, inArray, isNull, max, sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { z } from 'zod';
import { ASSET_TYPES } from '../core/types';
import type { Db } from '../db/client';
import { asset, assetTicker, call, prices } from '../db/schema';
import type { PriceProvider } from './providers/types';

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

/** Upserts config/assets.yaml by slug, links return proxies, and gives each ETF its asset_ticker row. */
export async function syncAssetsConfig(db: Db, path = 'config/assets.yaml'): Promise<void> {
  const { assets } = ConfigSchema.parse(parse(readFileSync(path, 'utf8')));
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

function nextDay(d: string): string {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}

/** Loads daily prices for SPY, every called asset (or `assetIds`) and every return proxy. Idempotent. */
export async function loadPrices(
  db: Db,
  deps: { provider: PriceProvider; fred: PriceProvider },
  opts: { until: string; assetIds?: number[] },
): Promise<{ inserted: number }> {
  const wanted = new Set<number>();
  const [spy] = await db
    .select({ assetId: assetTicker.assetId })
    .from(assetTicker)
    .where(sql`upper(${assetTicker.ticker}) = 'SPY'`)
    .limit(1);
  if (spy) wanted.add(spy.assetId);
  if (opts.assetIds) {
    opts.assetIds.forEach((i) => wanted.add(i));
  } else {
    const called = await db.selectDistinct({ id: call.assetId }).from(call);
    called.forEach((r) => r.id !== null && wanted.add(r.id));
  }
  if (wanted.size === 0) return { inserted: 0 };

  const chosen = await db.select().from(asset).where(inArray(asset.id, [...wanted])).orderBy(asc(asset.id));
  const proxyIds = chosen.map((a) => a.returnProxyAssetId).filter((i): i is number => i !== null && !wanted.has(i));
  const proxies = proxyIds.length ? await db.select().from(asset).where(inArray(asset.id, proxyIds)) : [];

  let inserted = 0;
  for (const a of [...chosen, ...proxies]) {
    const symbol = await symbolFor(db, a);
    if (!symbol) continue;
    const [last] = await db.select({ d: max(prices.date) }).from(prices).where(eq(prices.assetId, a.id));
    const from = last?.d ? nextDay(last.d) : START;
    if (from > opts.until) continue;
    const source = symbol.startsWith('FRED:') ? deps.fred : deps.provider;
    const bars = await source.daily(symbol, from, opts.until);
    const rows = bars.map((b) => ({ assetId: a.id, date: b.date, close: b.close, adjClose: b.adjClose }));
    for (let i = 0; i < rows.length; i += CHUNK) {
      const res = await db
        .insert(prices)
        .values(rows.slice(i, i + CHUNK))
        .onConflictDoNothing({ target: [prices.assetId, prices.date] })
        .returning();
      inserted += res.length;
    }
  }
  return { inserted };
}
