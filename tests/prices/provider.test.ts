import { readFileSync } from 'node:fs';
import { expect, test, vi } from 'vitest';
import { eodhdProvider } from '../../src/prices/providers/eodhd';
import { fredProvider } from '../../src/prices/providers/fred';

const fixture = (name: string) => readFileSync(`tests/fixtures/prices/${name}`, 'utf8');
const reply = (body: string, status = 200) => new Response(body, { status });
const noSleep = async () => {};

function eodhdWith(body: string) {
  const fetchFn = vi.fn<typeof fetch>(async () => reply(body));
  return { fetchFn, provider: eodhdProvider({ apiKey: 'k', fetchFn, sleep: noSleep }) };
}

test.each([
  ['stock', 'eodhd-stock-AAPL.US.json', 'AAPL.US'],
  ['index', 'eodhd-index-GSPC.INDX.json', 'GSPC.INDX'],
  ['etf', 'eodhd-etf-SPY.US.json', 'SPY.US'],
  ['crypto', 'eodhd-crypto-BTC-USD.CC.json', 'BTC-USD.CC'],
])('EODHD parses a %s response into price bars', async (_type, file, symbol) => {
  const raw = JSON.parse(fixture(file));
  const { provider } = eodhdWith(fixture(file));
  const bars = await provider.daily(symbol, '2012-01-01', '2012-12-31');
  expect(bars).toHaveLength(raw.length);
  expect(bars[0]).toEqual({ date: raw[0].date, close: raw[0].close, adjClose: raw[0].adjusted_close, adjusted: true });
});

test('EODHD flags a row with no adjusted_close and falls back to the plain close', async () => {
  const body = JSON.stringify([
    { date: '2012-01-03', close: 50, adjusted_close: null },
    { date: '2012-01-04', close: 51, adjusted_close: 40 },
  ]);
  const { provider } = eodhdWith(body);
  expect(await provider.daily('AAPL.US', '2012-01-01', '2012-01-31')).toEqual([
    { date: '2012-01-03', close: 50, adjClose: 50, adjusted: false },
    { date: '2012-01-04', close: 51, adjClose: 40, adjusted: true },
  ]);
});

test('EODHD builds the documented request URL', async () => {
  const { fetchFn, provider } = eodhdWith('[]');
  await provider.daily('SPY.US', '2012-01-01', '2012-02-01');
  expect(String(fetchFn.mock.calls[0][0])).toBe(
    'https://eodhd.com/api/eod/SPY.US?api_token=k&fmt=json&from=2012-01-01&to=2012-02-01',
  );
});

test('EODHD retries 429 and 5xx, then succeeds', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reply('slow down', 429))
    .mockResolvedValueOnce(reply('oops', 503))
    .mockResolvedValueOnce(reply(fixture('eodhd-etf-SPY.US.json')));
  const provider = eodhdProvider({ apiKey: 'k', fetchFn, sleep: noSleep });
  expect(await provider.daily('SPY.US', '2012-01-01', '2012-01-31')).toHaveLength(3);
  expect(fetchFn).toHaveBeenCalledTimes(3);
});

test('EODHD gives up after repeated transient errors', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => reply('down', 500));
  const provider = eodhdProvider({ apiKey: 'k', fetchFn, sleep: noSleep });
  await expect(provider.daily('SPY.US', '2012-01-01', '2012-01-31')).rejects.toThrow(/500/);
  expect(fetchFn).toHaveBeenCalledTimes(4);
});

test('EODHD throws a clear error on other failures and when the key is missing', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => reply('Unauthorized', 401));
  const provider = eodhdProvider({ apiKey: 'bad', fetchFn, sleep: noSleep });
  await expect(provider.daily('SPY.US', '2012-01-01', '2012-01-31')).rejects.toThrow(/EODHD.*SPY\.US.*401/);
  expect(fetchFn).toHaveBeenCalledTimes(1);
  const saved = process.env.EODHD_API_KEY;
  delete process.env.EODHD_API_KEY;
  try {
    expect(() => eodhdProvider({ fetchFn })).toThrow(/EODHD_API_KEY/);
  } finally {
    if (saved !== undefined) process.env.EODHD_API_KEY = saved;
  }
});

test('.env.example lists the price key the provider reads, with no value', () => {
  const lines = readFileSync('.env.example', 'utf8').split(/\r?\n/);
  expect(lines.filter((l) => /^(EODHD|TIINGO|POLYGON)_API_KEY/.test(l))).toEqual(['EODHD_API_KEY=']);
});

test('FRED parses the CSV, skips missing values and sets adjClose = close', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => reply(fixture('fred-DGS10.csv')));
  const provider = fredProvider({ fetchFn, sleep: noSleep });
  const bars = await provider.daily('FRED:DGS10', '2012-01-01', '2012-01-31');
  expect(String(fetchFn.mock.calls[0][0])).toBe(
    'https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10&cosd=2012-01-01&coed=2012-01-31',
  );
  expect(bars).toHaveLength(13); // 14 data rows, one blank (MLK day)
  expect(bars.map((b) => b.date)).not.toContain('2012-01-16');
  expect(bars[0]).toEqual({ date: '2012-01-03', close: 1.97, adjClose: 1.97, adjusted: true });
});

test('FRED skips "." values and fails clearly on HTTP errors', async () => {
  const csv = 'observation_date,DCOILWTICO\n2012-01-03,.\n2012-01-04,101.5\n';
  const ok = fredProvider({ fetchFn: vi.fn<typeof fetch>(async () => reply(csv)), sleep: noSleep });
  expect(await ok.daily('FRED:DCOILWTICO', '2012-01-01', '2012-01-31')).toEqual([
    { date: '2012-01-04', close: 101.5, adjClose: 101.5, adjusted: true },
  ]);
  const bad = fredProvider({ fetchFn: vi.fn<typeof fetch>(async () => reply('nope', 404)), sleep: noSleep });
  await expect(bad.daily('FRED:NOPE', '2012-01-01', '2012-01-31')).rejects.toThrow(/FRED.*404/);
});
