/** Who held the asset: the member (self), a spouse, a joint account or a dependent child. */
export type TradeOwner = 'self' | 'spouse' | 'joint' | 'dependent';

/**
 * A row's Filing Status. An amended row replaces a row reported earlier, and a deleted row withdraws one: it
 * describes the withdrawn transaction and reports no new trade.
 */
export type TradeStatus = 'new' | 'amended' | 'deleted';

/**
 * One transaction row of a periodic transaction report, as the filing states it.
 *
 * `option` is null for a row that is no option, and also for an option row (assetTypeCode 'OP') whose
 * description names both a call and a put, or neither. Such a row is not a plain stock trade: check
 * `assetTypeCode` before reading a null `option` as one.
 */
export type RawTrade = {
  owner: TradeOwner | null; // null: the filing names no owner. The House parser never returns it: an unknown code throws
  assetName: string; // the filing's own text, whitespace collapsed, case not repaired
  ticker: string | null; // uppercased; null when the name ends in no ticker-shaped group
  assetTypeCode: string | null; // uppercased filing code such as ST or OP; null when the filing gives none
  kind: 'purchase' | 'sale' | 'partial_sale' | 'exchange';
  option: { side: 'call' | 'put'; action: 'buy' | 'sell' } | null; // on the underlying stock; null as described above
  tradeDate: string; // YYYY-MM-DD
  notifiedDate: string | null; // YYYY-MM-DD
  amountRange: string; // the disclosed value range as written, e.g. "$1,001 - $15,000"
  status: TradeStatus; // the row's Filing Status
  amended: boolean; // status is 'amended'
  rowText: string; // the row as one line of text, for the call's excerpt
  rowIndex: number; // the row's position in the filing, from 0
};

export type ParsedFiling = {
  scanned: boolean; // a paper filing posted as an image: no text to parse, no trades
  amended: boolean; // any row is amended
  amendsDocId: string | null; // the original filing's ID, when the filing names it
  trades: RawTrade[];
};
