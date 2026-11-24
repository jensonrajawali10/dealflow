import { getText } from './http';
import type { HttpDeps, PriceBar, PriceProvider } from './types';

/** Keyless FRED CSV endpoint. Symbols look like `FRED:DGS10`. adjClose = close, and the bars count as adjusted (these series have no adjustment). */
export function fredProvider(opts: HttpDeps = {}): PriceProvider {
  return {
    async daily(symbol, from, to): Promise<PriceBar[]> {
      const series = symbol.replace(/^FRED:/, '');
      const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${encodeURIComponent(series)}&cosd=${from}&coed=${to}`;
      const text = await getText('FRED', url, `${series} ${from}..${to}`, opts);
      const bars: PriceBar[] = [];
      for (const line of text.split(/\r?\n/).slice(1)) {
        const [date, raw] = line.split(',');
        const value = raw?.trim();
        if (!date || !value || value === '.') continue;
        const close = Number(value);
        if (Number.isFinite(close)) bars.push({ date, close, adjClose: close, adjusted: true });
      }
      return bars;
    },
  };
}
