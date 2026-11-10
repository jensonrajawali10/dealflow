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
  'withdrawn', // a filed trade its filer later withdrew (a Deleted row in a later filing)
] as const;
export const TRADE_ROLES = ['opens', 'closes', 'reaffirms'] as const;
/** Who held a traded asset: the member (self), a spouse, a joint account or a dependent child. */
export const TRADE_OWNERS = ['self', 'spouse', 'joint', 'dependent'] as const;
export const CONFIDENCES = ['high', 'medium', 'low'] as const;
export const FLAG_STATUSES = ['open', 'upheld', 'dismissed'] as const;
/** A draft is a call waiting for review, or a filing that could not be read (it holds no call fields yet). */
export const DRAFT_KINDS = ['call', 'unparsed_filing'] as const;
/** Where a collection job stands: collecting (queued, running), stopped by a cap, waiting for its spot-check, or decided. */
export const JOB_STATUSES = ['queued', 'running', 'capped', 'blocked_total_cap', 'awaiting_review', 'published', 'returned'] as const;
export const DRAFT_STATUSES = [
  'pending',
  'sampled',
  'approved',
  'fixed',
  'rejected',
  'auto_rejected',
  'published',
  'discarded',
] as const;
export const VERDICTS = ['open', 'right', 'wrong', 'not_scorable'] as const;

export type Group = (typeof GROUPS)[number];
export type CallType = (typeof CALL_TYPES)[number];
export type Direction = (typeof DIRECTIONS)[number];
export type CallStatus = (typeof CALL_STATUSES)[number];
export type AssetType = (typeof ASSET_TYPES)[number];
export type NotScorableReason = (typeof NOT_SCORABLE_REASONS)[number];
export type TradeRole = (typeof TRADE_ROLES)[number];
export type TradeOwner = (typeof TRADE_OWNERS)[number];
export type Confidence = (typeof CONFIDENCES)[number];
export type FlagStatus = (typeof FLAG_STATUSES)[number];
export type DraftKind = (typeof DRAFT_KINDS)[number];
export type JobStatus = (typeof JOB_STATUSES)[number];
export type DraftStatus = (typeof DRAFT_STATUSES)[number];
export type Verdict = (typeof VERDICTS)[number];
