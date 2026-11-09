// Compares price providers on six symbols. Usage: npx tsx --env-file-if-exists=.env scripts/price-provider-check.ts
// Keys come from POLYGON_API_KEY, EODHD_API_KEY, TIINGO_API_KEY. A missing key prints "no key" for that provider.

type Result = { rows: number; first: string; last: string; adjusted: boolean };
type Provider = {
  name: string;
  key: string | undefined;
  symbols: Record<string, string>;
  fetch: (symbol: string, key: string, from: string, to: string) => Promise<Result>;
};

const FROM = '2012-01-01';
const TO = new Date().toISOString().slice(0, 10);
const SYMBOLS = ['TWTR', 'ATVI', 'FRC', 'META', 'SPY', 'Bitcoin'] as const;

async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function summarise(dates: string[], adjusted: boolean): Result {
  const sorted = [...dates].sort();
  return { rows: sorted.length, first: sorted[0] ?? '-', last: sorted.at(-1) ?? '-', adjusted };
}

const providers: Provider[] = [
  {
    name: 'Polygon.io',
    key: process.env.POLYGON_API_KEY,
    symbols: { TWTR: 'TWTR', ATVI: 'ATVI', FRC: 'FRC', META: 'META', SPY: 'SPY', Bitcoin: 'X:BTCUSD' },
    async fetch(symbol, key, from, to) {
      // adjusted=true applies splits only; Polygon has no dividend-adjusted close field.
      const url = `https://api.polygon.io/v2/aggs/ticker/${symbol}/range/1/day/${from}/${to}?adjusted=true&sort=asc&limit=50000&apiKey=${key}`;
      const body = (await getJson(url)) as { results?: { t: number }[] };
      const dates = (body.results ?? []).map((r) => new Date(r.t).toISOString().slice(0, 10));
      return summarise(dates, false);
    },
  },
  {
    name: 'EODHD',
    key: process.env.EODHD_API_KEY,
    symbols: { TWTR: 'TWTR.US', ATVI: 'ATVI.US', FRC: 'FRC.US', META: 'META.US', SPY: 'SPY.US', Bitcoin: 'BTC-USD.CC' },
    async fetch(symbol, key, from, to) {
      const url = `https://eodhd.com/api/eod/${symbol}?api_token=${key}&fmt=json&from=${from}&to=${to}`;
      const body = (await getJson(url)) as { date: string; adjusted_close?: number }[];
      return summarise(body.map((r) => r.date), body.length > 0 && body[0].adjusted_close !== undefined);
    },
  },
  {
    name: 'Tiingo',
    key: process.env.TIINGO_API_KEY,
    symbols: { TWTR: 'twtr', ATVI: 'atvi', FRC: 'frc', META: 'meta', SPY: 'spy', Bitcoin: 'btcusd' },
    async fetch(symbol, key, from, to) {
      if (symbol === 'btcusd') {
        const url = `https://api.tiingo.com/tiingo/crypto/prices?tickers=btcusd&startDate=${from}&endDate=${to}&resampleFreq=1day&token=${key}`;
        const body = (await getJson(url)) as { priceData: { date: string }[] }[];
        return summarise((body[0]?.priceData ?? []).map((r) => r.date.slice(0, 10)), false);
      }
      const url = `https://api.tiingo.com/tiingo/daily/${symbol}/prices?startDate=${from}&endDate=${to}&token=${key}`;
      const body = (await getJson(url)) as { date: string; adjClose?: number }[];
      return summarise(body.map((r) => r.date.slice(0, 10)), body.length > 0 && body[0].adjClose !== undefined);
    },
  },
];

async function main() {
  const lines: string[] = ['| provider | symbol | data | first date | last date | adjusted field |', '|---|---|---|---|---|---|'];
  for (const p of providers) {
    for (const s of SYMBOLS) {
      if (!p.key) {
        lines.push(`| ${p.name} | ${s} | no key | - | - | - |`);
        continue;
      }
      try {
        const r = await p.fetch(p.symbols[s], p.key, FROM, TO);
        lines.push(`| ${p.name} | ${s} | ${r.rows > 0 ? 'yes' : 'no'} | ${r.first} | ${r.last} | ${r.adjusted ? 'yes' : 'no'} |`);
      } catch (err) {
        lines.push(`| ${p.name} | ${s} | error: ${err instanceof Error ? err.message : String(err)} | - | - | - |`);
      }
    }
  }
  console.log(lines.join('\n'));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
