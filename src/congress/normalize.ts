// Turns one transaction row of a House periodic transaction report into a trade call, a skip or a draft.
import { resolveAsset, type Asset } from '../core/assets';
import { countSentences, MAX_EXCERPT_SENTENCES, type NewCall, type NewSource } from '../core/calls';
import type { NewDraft } from '../core/drafts';
import type { Direction } from '../core/types';
import type { Db } from '../db/client';
import type { person } from '../db/schema';
import { tradeMadeAt } from '../scoring/threads';
import { CONGRESS_FROM } from './members';
import { namesMatch } from './names';
import type { RawTrade } from './types';

type Person = typeof person.$inferSelect;

/** The filing a row comes from. `filedOn` is its filing date (YYYY-MM-DD), or the importer's estimate of it. */
export type Filing = { url: string; archivedUrl: string; docId: string; filedOn: string };

/** A draft that says why it needs review. */
export type ReviewDraft = NewDraft & { reason: string };

export type Normalized = { call: NewCall } | { skip: string } | { draft: ReviewDraft };

export const HOUSE_OUTLET = 'U.S. House of Representatives, Office of the Clerk';

/** The external id of a House filing, or of one of its rows: `house:<DocID>` and `house:<DocID>:<rowIndex>`. */
export const houseId = (docId: string, rowIndex?: number) =>
  rowIndex === undefined ? `house:${docId}` : `house:${docId}:${rowIndex}`;

/**
 * What a filing's asset type code means for the import. Only stocks and ETFs become calls (plan constraint), so
 * only ST and EF rows go on to the asset table; an OP row is an option on such an asset. The codes are the House
 * Clerk's (https://fd.house.gov/reference/asset-type-codes.aspx); the table of what the importer does with each
 * is in docs/decisions/congress-filings-inventory.md. Layout A filings (2014 to early 2018) carry no code: the
 * asset table alone decides.
 */
const TRADABLE_CODES = new Set([
  'ST', // stocks, ADRs included
  'EF', // exchange-traded funds
  'OP', // options: the trade is read on the underlying asset
]);
/**
 * Codes that say too little: "other" holds ETFs and options among much else, and a REIT can be listed or not. The
 * asset table decides: a row it knows as a stock or an ETF goes on, any other is skipped as `other_asset_type`.
 */
const UNDECIDED_CODES = new Set(['OT', 'RE']);
/** Codes that name a kind of asset the scorecard leaves out, by skip reason. Any other code is `other_asset_type`. */
const SKIPPED_CODES: Record<string, string> = {
  CS: 'bond', // corporate securities: bonds and notes
  GS: 'bond', // government securities and agency debt
  AB: 'bond', // asset-backed securities
  MF: 'fund', // mutual funds
  HE: 'fund', // hedge funds and private equity funds
  HN: 'fund',
  CT: 'crypto', // cryptocurrency, even when the row has a ticker
  PS: 'private_company', // stock that is not publicly traded
  OI: 'private_company', // ownership interests in a business or a holding company
  OL: 'private_company',
};

/**
 * Why a row is never imported, from the row alone, or null when it may be: an exchange, a trade before 2012, an
 * asset type other than a stock or an ETF, or an option that was written or sold. The first that applies names it.
 * An [OT] or [RE] row gets null here: resolveRow asks the asset table.
 */
export function skipReason(t: RawTrade): string | null {
  if (t.kind === 'exchange') return 'exchange';
  if (t.tradeDate < CONGRESS_FROM) return 'pre_2012';
  const code = t.assetTypeCode;
  if (code !== null && !TRADABLE_CODES.has(code) && !UNDECIDED_CODES.has(code)) {
    return SKIPPED_CODES[code] ?? 'other_asset_type';
  }
  if (t.option?.action === 'sell') return 'option_written';
  return null;
}

/**
 * skipReason, plus what only the asset table tells. A row whose asset is in the table as something other than a
 * stock or an ETF is skipped (`crypto`, else `other_asset_type`); so is an [OT] or [RE] row whose asset the table
 * does not know, which is not worth a person's look. Otherwise: the asset, or null when the table has none.
 */
export async function resolveRow(t: RawTrade, db: Db): Promise<{ skip: string } | { asset: Asset | null; byTicker: boolean }> {
  const skip = skipReason(t);
  if (skip) return { skip };
  const { asset, byTicker } = await findAsset(t, db);
  const tradable = asset !== null && (asset.type === 'stock' || asset.type === 'etf');
  if (t.assetTypeCode !== null && UNDECIDED_CODES.has(t.assetTypeCode)) return tradable ? { asset, byTicker } : { skip: 'other_asset_type' };
  if (asset && !tradable) return { skip: asset.type === 'crypto' ? 'crypto' : 'other_asset_type' };
  return { asset, byTicker };
}

/**
 * Layout A filings carry no asset type code, so an option shows only in the asset name ("S&P 500 DEC 16 1900
 * PUT"). The word alone does not say what was traded (a bond name can hold "CALL MAKE WHOLE"), so a person looks.
 */
const OPTION_WORD = /\b(?:put|call)s?\b/i;

/** Every importer draft waits for a person: low confidence is always reviewed. */
const DRAFT = { feed: 'congress', kind: 'call', confidence: 'low' } as const;

/** A call (or what is known of one) as a draft to review, for the given reason. */
export function asDraft(
  fields: Partial<Omit<NewCall, 'source'>> & { source: NewSource },
  reason: string,
  agentNotes?: string,
): ReviewDraft {
  return { ...DRAFT, reason, sourceUrl: fields.source.url, ...fields, ...(agentNotes === undefined ? {} : { agentNotes }) };
}

/**
 * The trade call a row states, for the member who filed it.
 * - Skipped, with the reason: see skipReason and resolveRow.
 * - A draft for a person to look at, with the first reason that applies: `unmatched_member` (no member given),
 *   `unclear_option` (an option row that names no single side, or a row with no asset type code whose name says
 *   PUT or CALL: never read as a stock trade), `unresolved_asset`
 *   (neither the ticker on the trade date nor the name is in the asset table; no asset is created here),
 *   `asset_name_mismatch` (the asset was found by ticker, but the filing's company name shares no significant word
 *   with the asset's name: the ticker may belong to another company now; a name match is never checked),
 *   `bad_date` (traded after the filing date), `long_excerpt` (the row is more than two sentences; it is kept
 *   whole, not cut).
 * - Else the call: a purchase or a bought call option is bullish, a sale, partial sale or bought put bearish
 *   (options on the underlying), made at 12:00 New York on the trade date (ruling R2-4), with the filing as its
 *   source and the row as the excerpt.
 */
export async function toNewCall(t: RawTrade, member: Person | null, filing: Filing, db: Db): Promise<Normalized> {
  const resolved = await resolveRow(t, db);
  if ('skip' in resolved) return resolved;
  const { asset, byTicker } = resolved;
  const unclearOption = t.assetTypeCode === 'OP' ? t.option === null : t.assetTypeCode === null && OPTION_WORD.test(t.assetName);

  const fields = {
    ...(member ? { personId: member.id } : {}),
    ...(asset ? { assetId: asset.id } : {}),
    type: 'trade' as const,
    ...(unclearOption ? {} : { direction: directionOf(t) }),
    madeAt: tradeMadeAt(t.tradeDate),
    tradeDate: t.tradeDate,
    ...(t.owner ? { owner: t.owner } : {}),
    amountRange: t.amountRange,
    externalId: houseId(filing.docId, t.rowIndex),
    source: {
      url: filing.url,
      archivedUrl: filing.archivedUrl,
      outlet: HOUSE_OUTLET,
      publishedAt: tradeMadeAt(filing.filedOn), // noon in New York, so the site shows the filing date
      excerpt: t.rowText,
    },
  };

  if (!member) return { draft: asDraft(fields, 'unmatched_member') };
  if (unclearOption) return { draft: asDraft(fields, 'unclear_option') };
  if (!asset) return { draft: asDraft(fields, 'unresolved_asset') };
  // asset_ticker rows carry no dates, so a ticker a different company took over since resolves to today's company.
  if (byTicker && !namesMatch(t.assetName, asset.name)) {
    const note = `The filing names "${t.assetName}"; ticker ${t.ticker} now belongs to "${asset.name}".`;
    return { draft: asDraft(fields, 'asset_name_mismatch', note) };
  }
  if (t.tradeDate > filing.filedOn) return { draft: asDraft(fields, 'bad_date') };
  if (countSentences(t.rowText) > MAX_EXCERPT_SENTENCES) return { draft: asDraft(fields, 'long_excerpt') };
  return { call: { ...fields, personId: member.id, assetId: asset.id } };
}

/** A bought option counts on its underlying: a call like a purchase, a put like a sale. */
function directionOf(t: RawTrade): Direction {
  if (t.option) return t.option.side === 'call' ? 'bullish' : 'bearish';
  return t.kind === 'purchase' ? 'bullish' : 'bearish';
}

/**
 * The asset a row names: by its ticker on the trade date, else by its name, else by its name without the
 * parenthesized group that ends it ("... Series D (SCHW$D)": a preferred-share symbol is no ticker).
 */
async function findAsset(t: RawTrade, db: Db): Promise<{ asset: Asset | null; byTicker: boolean }> {
  const on = t.tradeDate;
  const byTicker = t.ticker ? await resolveAsset(db, { ticker: t.ticker, on }) : null;
  if (byTicker) return { asset: byTicker, byTicker: true };
  const found = await resolveAsset(db, { name: t.assetName, on });
  if (found) return { asset: found, byTicker: false };
  const bare = t.assetName.replace(/\s*\([^()]*\)$/, '');
  return { asset: bare !== t.assetName && bare !== '' ? await resolveAsset(db, { name: bare, on }) : null, byTicker: false };
}
