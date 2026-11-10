import type { ParsedFiling, RawTrade } from '../../src/congress/types';

/** One row of a made-up filing: an ordinary purchase of Apple stock by the member, unless `over` says otherwise. */
export const tradeRow = (over: Partial<RawTrade> = {}): RawTrade => ({
  owner: 'self',
  assetName: 'Apple Inc. (AAPL)',
  ticker: 'AAPL',
  assetTypeCode: 'ST',
  kind: 'purchase',
  option: null,
  tradeDate: '2024-05-14',
  notifiedDate: '2024-06-03',
  amountRange: '$1,001 - $15,000',
  status: 'new',
  amended: false,
  rowText: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000',
  rowIndex: 0,
  ...over,
});

/** A made-up filing as the parser returns it: the rows in order, each with its index. */
export function filingOf(rows: Partial<RawTrade>[], over: Partial<ParsedFiling> = {}): ParsedFiling {
  const trades = rows.map((r, rowIndex) => tradeRow({ ...r, rowIndex, amended: r.status === 'amended' }));
  return { scanned: false, amended: trades.some((t) => t.amended), amendsDocId: null, trades, ...over };
}
