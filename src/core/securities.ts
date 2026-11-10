import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { asset, assetTicker } from '../db/schema';
import { getText } from '../prices/providers/http';
import type { HttpDeps } from '../prices/providers/types';

const BASE = 'https://www.nasdaqtrader.com/dynamic/symdir';
const USER_AGENT = 'dealflow-research/0.1';
const NASDAQ_HEADER = 'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares';
const OTHER_HEADER = 'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol';
const TRAILER = 'File Creation Time:';
const CHUNK = 1000;

/** Fewer kept securities than this means a broken download, not a real list (the real one has about 11,500 on 2026-11-10). */
export const MIN_SECURITIES = 3000;

export type Security = { ticker: string; name: string; type: 'stock' | 'etf' };
export type SecuritiesSummary = {
  inserted: number;
  renamed: number;
  unchanged: number;
  dropped: Record<string, number>;
};

type FileKind = 'nasdaq' | 'other';
type Row = { symbol: string; name: string; etf: boolean; test: boolean; nextShares: boolean };

/**
 * Reads one Nasdaq Trader symbol file (pipe-delimited: a header line, one row per security, a trailer line
 * "File Creation Time: ..."). Throws on a wrong header, a missing trailer or a row with the wrong number of
 * columns: a half-read file must never be imported.
 */
export function parseSymbolFile(text: string, kind: FileKind): Row[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
  const header = kind === 'nasdaq' ? NASDAQ_HEADER : OTHER_HEADER;
  if (lines[0]?.trim() !== header) throw new Error(`${kind}listed.txt: unexpected header line "${lines[0] ?? ''}"`);
  if (!lines[lines.length - 1].startsWith(TRAILER)) {
    throw new Error(`${kind}listed.txt: no "${TRAILER}" trailer line, the file is cut short`);
  }
  const width = header.split('|').length;
  const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
  return lines.slice(1, -1).map((line, i) => {
    const c = line.split('|');
    if (c.length !== width) throw new Error(`${kind}listed.txt: row ${i + 2} has ${c.length} columns, expected ${width}`);
    const symbol = c[0].trim().toUpperCase();
    return kind === 'nasdaq'
      ? { symbol, name: clean(c[1]), test: c[3] === 'Y', etf: c[6] === 'Y', nextShares: c[7] === 'Y' }
      : { symbol, name: clean(c[1]), etf: c[4] === 'Y', test: c[6] === 'Y', nextShares: false };
  });
}

/** Name keywords that mark something other than a plain share. Order only decides which reason is counted. */
const NAME_DROPS: [reason: string, pattern: RegExp][] = [
  ['preferred', /\b(preferred|preference|cumulative|perpetual)\b/i],
  ['unit', /\bunits?\b/i],
  ['warrant', /\bwarrants?\b/i],
  ['right', /\brights?\b/i],
  ['note', /\b(notes?|ETNs?)\b/i],
  ['debenture', /\bdebentures?\b/i],
  ['bond', /\bbonds?\b/i],
];
/** A listing that names a share, a stock, an ADR/ADS, partnership common units or a closed-end fund (Nasdaq's tag for BDCs such as ARCC). Used for the Nasdaq file, where every name ends in " - <what it is>". */
const SHARE_WORDS = /\b(stock|shares?|ADRs?|ADSs?|depositary|depository)\b|\b(common units|partnership units|units representing|closed end fund)\b/i;
/** Listed partnership and LLC equity (EPD, ET): "Common Units", "Limited Partnership Units" (BEP), "Units representing ... interests". Not SPAC units. */
const PARTNERSHIP_UNITS = /\b(common units|partnership units|units representing)\b/i;

/**
 * Decides whether a listing is a stock or ETF we keep. First match wins; the reason is counted.
 *
 * Dropped, in this order:
 *  1. `test_issue`: Test Issue = Y.
 *  2. `nextshares`: NextShares = Y (Nasdaq file only).
 *  3. `bad_symbol`: anything but letters, digits, "." and "$".
 *  4. `preferred`: "$" in the symbol (otherlisted writes preferreds as ABR$D).
 *  5. `unit` / `warrant` / `right`: symbol suffix .U / .W or .WS / .R (otherlisted, e.g. AAC.U).
 *  6. Name keywords, for non-ETFs: `preferred` (also "preference", "cumulative", "perpetual"), `unit` (SPAC-style
 *     "Unit", "Units, each consisting of ..."; but NOT "Common Units" or "Units representing ... interests", which are
 *     partnership and LLC equity such as EPD and ET), `warrant`, `right`, `note` (notes and ETNs), `debenture`,
 *     `bond`. ETFs only get the ETN check, because "Preferred" and "Bond" are common in honest ETF names.
 *  7. `depositary_shares`: "Depositary Shares" that are not American Depositary Shares (fractions of a preferred).
 *  8. `unrecognized_type` (Nasdaq file, non-ETF): the part after " - " names no stock, share, ADR, ADS, common units or closed-end fund.
 *     Otherlisted names often carry no type word at all (Taiwan Semiconductor Manufacturing Company Ltd.), so
 *     there the keyword list above is all that is applied.
 * Kept: ETF flag Y becomes `etf`; everything else is a `stock` (common stock, ordinary and class shares, ADRs/ADSs,
 * REITs, trusts' shares of beneficial interest, closed-end funds and BDCs such as ARCC and MAIN, and partnership common
 * units; ruling R2-23: members of Congress trade them and the NYSE file cannot tell them apart). Otherwise, when unsure,
 * the rule drops: a missing security only sends a trade to review, a wrong one mis-scores it.
 */
export function classify(row: Row, kind: FileKind): { keep: Security } | { drop: string } {
  if (row.test) return { drop: 'test_issue' };
  if (row.nextShares) return { drop: 'nextshares' };
  if (!/^[A-Z0-9.$]+$/.test(row.symbol)) return { drop: 'bad_symbol' };
  if (row.symbol.includes('$')) return { drop: 'preferred' };
  if (/\.U$/.test(row.symbol)) return { drop: 'unit' };
  if (/\.WS?$/.test(row.symbol)) return { drop: 'warrant' };
  if (/\.R$/.test(row.symbol)) return { drop: 'right' };
  const drops = row.etf ? NAME_DROPS.filter(([reason]) => reason === 'note') : NAME_DROPS;
  for (const [reason, pattern] of drops) {
    if (reason === 'unit' && PARTNERSHIP_UNITS.test(row.name)) continue;
    if (pattern.test(row.name)) return { drop: reason };
  }
  if (!row.etf) {
    if (/\bdepositary shares\b/i.test(row.name) && !/\bamerican depositary shares\b/i.test(row.name)) {
      return { drop: 'depositary_shares' };
    }
    if (kind === 'nasdaq') {
      const at = row.name.indexOf(' - ');
      if (at < 0 || !SHARE_WORDS.test(row.name.slice(at + 3))) return { drop: 'unrecognized_type' };
    }
  }
  return { keep: { ticker: row.symbol, name: row.name, type: row.etf ? 'etf' : 'stock' } };
}

/** Filters both files. A ticker present twice is kept once (`duplicate`). Pure. */
export function selectSecurities(
  nasdaqText: string,
  otherText: string,
): { securities: Security[]; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};
  const seen = new Set<string>();
  const securities: Security[] = [];
  const files: [string, FileKind][] = [
    [nasdaqText, 'nasdaq'],
    [otherText, 'other'],
  ];
  for (const [text, kind] of files) {
    for (const row of parseSymbolFile(text, kind)) {
      const verdict = classify(row, kind);
      if ('drop' in verdict) {
        dropped[verdict.drop] = (dropped[verdict.drop] ?? 0) + 1;
      } else if (seen.has(verdict.keep.ticker)) {
        dropped.duplicate = (dropped.duplicate ?? 0) + 1;
      } else {
        seen.add(verdict.keep.ticker);
        securities.push(verdict.keep);
      }
    }
  }
  return { securities, dropped };
}

/**
 * The price provider's symbol for a ticker: `<TICKER>.US`, with a class-share dot written as a hyphen
 * (BRK.B -> BRK-B.US). This is EODHD's convention as far as we know; it is NOT verified against the live API
 * (no key exists yet). Fix it here, in this one place, if the first price run shows otherwise.
 */
export function priceSymbol(ticker: string): string {
  return `${ticker.replace(/\./g, '-')}.US`;
}

/**
 * Downloads the two Nasdaq symbol files (two requests, a second apart) and fills the asset table from them.
 * See `writeSecurities` for what is written.
 */
export async function syncSecurities(
  db: Db,
  deps: HttpDeps & { minSecurities?: number } = {},
): Promise<SecuritiesSummary> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const opts = { headers: { 'User-Agent': USER_AGENT }, fetchFn: deps.fetchFn, sleep: deps.sleep };
  const nasdaq = await getText('nasdaqtrader', `${BASE}/nasdaqlisted.txt`, 'nasdaqlisted.txt', opts);
  await sleep(1000); // at most about 1 request per second
  const other = await getText('nasdaqtrader', `${BASE}/otherlisted.txt`, 'otherlisted.txt', opts);
  return writeSecurities(db, nasdaq, other, deps.minSecurities ?? MIN_SECURITIES);
}

/**
 * Matches each kept security to an existing stock/ETF asset by its open-ended asset_ticker row. A config asset
 * (slug set) is left alone; any other has its name updated if it changed; a new ticker gets an asset (no slug,
 * price symbols from `priceSymbol`) plus its asset_ticker row. Tickers missing from the files are left alone,
 * because calls reference them. Throws, changing nothing, when fewer than `min` securities survive the filter.
 * One transaction; a second run changes nothing.
 */
export async function writeSecurities(
  db: Db,
  nasdaqText: string,
  otherText: string,
  min = MIN_SECURITIES,
): Promise<SecuritiesSummary> {
  const { securities, dropped } = selectSecurities(nasdaqText, otherText);
  if (securities.length < min) {
    throw new Error(
      `syncSecurities: only ${securities.length} securities survived the filter (need ${min}); the download looks broken, nothing changed`,
    );
  }
  let inserted = 0;
  let renamed = 0;
  let unchanged = 0;
  await db.transaction(async (tx) => {
    const existing = await tx
      .select({ id: asset.id, ticker: assetTicker.ticker, name: asset.name, slug: asset.slug })
      .from(assetTicker)
      .innerJoin(asset, eq(asset.id, assetTicker.assetId))
      .where(and(isNull(assetTicker.validTo), inArray(asset.type, ['stock', 'etf'])))
      .orderBy(asset.id);
    const byTicker = new Map<string, (typeof existing)[number]>();
    for (const e of existing) if (!byTicker.has(e.ticker.toUpperCase())) byTicker.set(e.ticker.toUpperCase(), e);

    const fresh: Security[] = [];
    for (const s of securities) {
      const found = byTicker.get(s.ticker);
      if (!found) {
        fresh.push(s);
      } else if (found.slug === null && found.name !== s.name) {
        await tx.update(asset).set({ name: s.name }).where(eq(asset.id, found.id));
        renamed++;
      } else {
        unchanged++;
      }
    }
    for (let i = 0; i < fresh.length; i += CHUNK) {
      const part = fresh.slice(i, i + CHUNK);
      const rows = await tx
        .insert(asset)
        .values(
          part.map((s) => ({
            slug: null,
            ticker: s.ticker,
            name: s.name,
            type: s.type,
            levelSymbol: priceSymbol(s.ticker),
            returnSymbol: priceSymbol(s.ticker),
          })),
        )
        .returning();
      await tx
        .insert(assetTicker)
        .values(rows.map((r) => ({ assetId: r.id, ticker: r.ticker!, validFrom: null, validTo: null })));
      inserted += rows.length;
    }
  });
  return { inserted, renamed, unchanged, dropped };
}
