// Single source of the allowed values. The database schema derives from these.
export const GROUPS = ['tv', 'strategist', 'ceo', 'congress'] as const;
export const CALL_TYPES = ['stance', 'target', 'claim', 'trade'] as const;
export const DIRECTIONS = ['bullish', 'bearish', 'hold'] as const;
export const CALL_STATUSES = ['open', 'right', 'wrong', 'not_scorable'] as const;
export const ASSET_TYPES = ['stock', 'etf', 'index', 'commodity', 'crypto', 'rate'] as const;
export const NOT_SCORABLE_REASONS = [
  'vague',
  'conditional',
  'untestable',
  'hold_without_stance',
  'late_target',
  'revision',
  'no_price_data',
  'same_day_reversal',
  'closing_trade',
  'split',
] as const;
export const TRADE_ROLES = ['opens', 'closes', 'reaffirms'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export const FLAG_STATUSES = ['open', 'upheld', 'dismissed'] as const;
export const VERDICTS = ['open', 'right', 'wrong', 'not_scorable'] as const;

export type Group = (typeof GROUPS)[number];
export type CallType = (typeof CALL_TYPES)[number];
export type Direction = (typeof DIRECTIONS)[number];
export type CallStatus = (typeof CALL_STATUSES)[number];
export type AssetType = (typeof ASSET_TYPES)[number];
export type NotScorableReason = (typeof NOT_SCORABLE_REASONS)[number];
export type TradeRole = (typeof TRADE_ROLES)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type FlagStatus = (typeof FLAG_STATUSES)[number];
export type Verdict = (typeof VERDICTS)[number];
