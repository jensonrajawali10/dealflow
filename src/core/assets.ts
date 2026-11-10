import { and, asc, eq, isNull, lte, gte, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { asset, assetTicker } from '../db/schema';

export type Asset = typeof asset.$inferSelect;

/**
 * Finds the asset a ticker pointed to on a date (case-insensitive, valid_from/valid_to inclusive,
 * null = open-ended), else an exact case-insensitive name match. When several assets match a ticker: a config asset (slug set) first, then the lowest id. Null when nothing matches.
 */
export async function resolveAsset(
  db: Db,
  q: { ticker?: string; name?: string; on: string },
): Promise<Asset | null> {
  if (q.ticker) {
    const rows = await db
      .select({ asset })
      .from(assetTicker)
      .innerJoin(asset, eq(asset.id, assetTicker.assetId))
      .where(
        and(
          sql`upper(${assetTicker.ticker}) = ${q.ticker.toUpperCase()}`,
          or(isNull(assetTicker.validFrom), lte(assetTicker.validFrom, q.on)),
          or(isNull(assetTicker.validTo), gte(assetTicker.validTo, q.on)),
        ),
      )
      .orderBy(sql`${asset.slug} is null`, asc(asset.id)) // a config asset first, then the lowest id
      .limit(1);
    if (rows[0]) return rows[0].asset;
  }
  if (q.name) {
    const rows = await db
      .select()
      .from(asset)
      .where(sql`lower(${asset.name}) = ${q.name.toLowerCase()}`)
      .limit(1);
    if (rows[0]) return rows[0];
  }
  return null;
}
