import { getText } from './http';
import type { HttpDeps, PriceBar, PriceProvider } from './types';

type EodhdRow = { date: string; close: number; adjusted_close: number | null };

export function eodhdProvider(opts: HttpDeps & { apiKey?: string } = {}): PriceProvider {
  const apiKey = opts.apiKey ?? process.env.EODHD_API_KEY;
  if (!apiKey) throw new Error('EODHD_API_KEY is not set');
  return {
    async daily(symbol, from, to): Promise<PriceBar[]> {
      const url =
        `https://eodhd.com/api/eod/${encodeURIComponent(symbol)}` +
        `?api_token=${encodeURIComponent(apiKey)}&fmt=json&from=${from}&to=${to}`;
      const text = await getText('EODHD', url, `${symbol} ${from}..${to}`, opts);
      let rows: EodhdRow[];
      try {
        rows = JSON.parse(text);
      } catch {
        throw new Error(`EODHD returned invalid JSON for ${symbol}: ${text.slice(0, 100)}`);
      }
      if (!Array.isArray(rows)) throw new Error(`EODHD returned an unexpected response for ${symbol}`);
      return rows.map((r) => ({
        date: r.date,
        close: r.close,
        adjClose: r.adjusted_close ?? r.close,
        adjusted: r.adjusted_close != null,
      }));
    },
  };
}
