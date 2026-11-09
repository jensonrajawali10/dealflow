import type { PriceField, PriceLookup } from '../../src/prices/store';

/** Prices per asset id: `{ date: price }` when close = adj_close, or `{ date: [close, adjClose] }`. */
export type PriceTable = Record<number, Record<string, number | [number, number]>>;

/** In-memory PriceLookup with the store's rule: the nearest price on or before the date, else null. */
export function priceLookup(table: PriceTable): PriceLookup {
  const lookup = (assetId: number, date: string, field: PriceField) => {
    const earlier = Object.keys(table[assetId] ?? {}).filter((d) => d <= date).sort();
    const used = earlier[earlier.length - 1];
    if (used === undefined) return null;
    const price = table[assetId][used];
    const [close, adjClose] = Array.isArray(price) ? price : [price, price];
    return { date: used, value: field === 'close' ? close : adjClose };
  };
  return Object.assign(lookup, { flush: async () => {} });
}
