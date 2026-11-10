// House Clerk periodic transaction reports (PTRs): the list of a year's filings, and the parser that reads a
// filing's transaction rows from its PDF text. Layouts, lists and their gaps: docs/decisions/congress-filings-inventory.md.
import { XMLParser } from 'fast-xml-parser';
import { strFromU8, unzipSync } from 'fflate';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { getBytes, getText, type HttpOptions } from '../prices/providers/http';
import type { ParsedFiling, RawTrade, TradeOwner, TradeStatus } from './types';

const SITE = 'https://disclosures-clerk.house.gov';
const USER_AGENT = 'dealflow-research/0.1';
const PAUSE_MS = 1000; // at most about one request a second to the Clerk's site
const LONG_TIMEOUT_MS = 300_000; // the yearly ZIP and the search page are large, and the site can be slow

/** A PTR that the House Clerk lists for a filing year. */
export type HouseFilingRef = {
  docId: string;
  last: string;
  first: string;
  stateDst: string; // state and district, e.g. "MI01"
  filingDate: string | null; // YYYY-MM-DD from the ZIP index; null for a filing that only the search lists
  year: number; // the filing year the Clerk lists it under, which is also its PDF's folder
  amendment: boolean; // "PTR Amendment" in the search, the only list that marks it
  url: string; // the filing's PDF
};

/**
 * The PTRs of a filing year: the FilingType P entries of the yearly ZIP's index, merged by DocID with the PTRs
 * of the Clerk's search. Neither list is complete on its own: the ZIPs hold none of 2012's PTRs and 8 of 2013's
 * 786, and the Clerk rebuilds them, so a build can lag the search or be cut short. A filing in both lists keeps
 * the index's fields. The search has no filing dates, so a filing that only it lists has none.
 */
export async function listHouseFilings(
  year: number,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = pause,
): Promise<HouseFilingRef[]> {
  const http: HttpOptions = {
    fetchFn: fetchImpl,
    sleep,
    headers: { 'User-Agent': USER_AGENT },
    timeoutMs: LONG_TIMEOUT_MS,
  };
  const url = (docId: string) => `${SITE}/public_disc/ptr-pdfs/${year}/${docId}.pdf`;
  const refs = new Map<string, HouseFilingRef>();

  const zipName = `${year}FD.zip`;
  const zip = await getBytes('House Clerk', `${SITE}/public_disc/financial-pdfs/${zipName}`, zipName, http);
  for (const entry of indexPtrs(zip)) {
    if (!refs.has(entry.docId)) refs.set(entry.docId, { ...entry, year, amendment: false, url: url(entry.docId) });
  }

  await sleep(PAUSE_MS);
  const page = await getText('House Clerk', `${SITE}/FinancialDisclosure/ViewMemberSearchResult`, `search ${year}`, {
    ...http,
    method: 'POST',
    body: new URLSearchParams({ FilingYear: String(year) }),
  });
  for (const entry of searchPtrs(page)) {
    const listed = refs.get(entry.docId);
    if (listed) listed.amendment ||= entry.amendment;
    else refs.set(entry.docId, { ...entry, filingDate: null, year, url: url(entry.docId) });
  }
  return [...refs.values()];
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The PTRs (FilingType P) in the ZIP's XML index, in index order. */
function indexPtrs(zip: Uint8Array): Pick<HouseFilingRef, 'docId' | 'last' | 'first' | 'stateDst' | 'filingDate'>[] {
  const xml = Object.values(unzipSync(zip, { filter: (file) => file.name.toLowerCase().endsWith('.xml') }))[0];
  if (!xml) throw new Error('The House Clerk ZIP holds no XML index');
  const parsed = new XMLParser({ parseTagValue: false, isArray: (tag) => tag === 'Member' }).parse(
    strFromU8(xml).replace(/^\uFEFF/, ''),
  );
  const members: Record<string, unknown>[] = parsed?.FinancialDisclosure?.Member ?? [];
  const field = (member: Record<string, unknown>, tag: string) => String(member[tag] ?? '').trim();
  return members
    .filter((m) => field(m, 'FilingType') === 'P')
    .map((m) => ({
      docId: field(m, 'DocID'),
      last: field(m, 'Last'),
      first: field(m, 'First'),
      stateDst: field(m, 'StateDst'),
      filingDate: isoDate(field(m, 'FilingDate')),
    }));
}

/** The PTRs in the search's results table: rows "PTR Original" and "PTR Amendment" ("PTR Waiver" holds no trades). */
function searchPtrs(html: string): Pick<HouseFilingRef, 'docId' | 'last' | 'first' | 'stateDst' | 'amendment'>[] {
  const ptrs: ReturnType<typeof searchPtrs> = [];
  for (const [, row] of html.matchAll(/<tr role="row">([\s\S]*?)<\/tr>/g)) {
    const link = /<a href="public_disc\/ptr-pdfs\/\d{4}\/(\d+)\.pdf"[^>]*>([^<]*)<\/a>/.exec(row);
    const filing = cell(row, 'Filing');
    if (!link || (filing !== 'PTR Original' && filing !== 'PTR Amendment')) continue;
    // the office is "MI01" or "Former Member (NJ01)"
    const office = cell(row, 'Office');
    const stateDst = (/\(([^)]*)\)/.exec(office)?.[1] ?? office).trim();
    ptrs.push({ docId: link[1], ...searchName(decodeHtml(link[2])), stateDst, amendment: filing === 'PTR Amendment' });
  }
  return ptrs;
}

const cell = (row: string, label: string) =>
  decodeHtml(new RegExp(`<td data-label="${label}"[^>]*>([^<]*)</td>`).exec(row)?.[1] ?? '').trim();

/** "BENISHEK, HON. DAN" (2012-2013) or "Andrews, Mr.. Robert E." (from 2014): the given names follow the title. */
function searchName(name: string): { last: string; first: string } {
  const comma = name.indexOf(',');
  if (comma < 0) return { last: name.trim(), first: '' };
  const given = name.slice(comma + 1);
  const title = /(?:^|[\s,])(?:hon|mrs|mr|ms|dr)\.+\s*/i.exec(given);
  return { last: name.slice(0, comma).trim(), first: given.slice(title ? title.index + title[0].length : 0).trim() };
}

const ENTITIES: Record<string, string> = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
const decodeHtml = (s: string) =>
  s.replace(/&(?:#x([\da-f]+)|#(\d+)|([a-z]+));/gi, (match, hex: string, dec: string, name: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : (ENTITIES[name.toLowerCase()] ?? match),
  );

/** "8/8/2016" or "08/08/2016" as "2016-08-08"; null when it is no real date. */
function isoDate(text: string): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text.trim());
  if (!m) return null;
  const iso = `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(iso) ? iso : null;
}

// ---- The PDF's text layer ----

/** A piece of text on a PDF page: its left and right edges and its baseline, in points from the page's bottom left. */
export type TextItem = { text: string; x: number; right: number; y: number };
type Line = { y: number; items: TextItem[] }; // items left to right

const SAME_LINE = 2; // points: the items of one text line share a baseline
const WORD_GAP = 1; // points: items further apart than this are separate words

/** The text of each page of a PDF. */
async function readPages(pdf: Uint8Array): Promise<TextItem[][]> {
  // A copy, because pdf.js may take over the buffer.
  const task = getDocument({ data: pdf.slice(), verbosity: 0 });
  try {
    const doc = await task.promise;
    const pages: TextItem[][] = [];
    for (let n = 1; n <= doc.numPages; n++) {
      const { items } = await (await doc.getPage(n)).getTextContent();
      pages.push(
        items.flatMap((i) =>
          'str' in i && i.str.trim()
            ? [{ text: i.str, x: i.transform[4], right: i.transform[4] + i.width, y: i.transform[5] }]
            : [],
        ),
      );
    }
    return pages;
  } finally {
    await task.destroy();
  }
}

/** A page's text as lines, top to bottom. */
function toLines(items: TextItem[]): Line[] {
  const lines: Line[] = [];
  for (const item of [...items].sort((a, b) => b.y - a.y || a.x - b.x)) {
    const line = lines.at(-1);
    if (line && line.y - item.y <= SAME_LINE) line.items.push(item);
    else lines.push({ y: item.y, items: [item] });
  }
  for (const line of lines) line.items.sort((a, b) => a.x - b.x);
  return lines;
}

const collapse = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The items' text, with a space between items that stand apart. Small-caps words come in pieces that touch. */
function joinText(items: TextItem[]): string {
  let text = '';
  let right = -Infinity;
  for (const item of items) {
    text += (text && item.x - right > WORD_GAP ? ' ' : '') + item.text;
    right = item.right;
  }
  return collapse(text);
}

// ---- The transactions table ----

// Every electronic PTR has the columns ID, Owner, Asset, Transaction Type, Date, Notification Date and Amount, and
// from April 2018 Cap. Gains > $200?. Their positions vary by filing, so they are read from the header, which repeats
// on every page the table runs over.
type Columns = { owner: number; type: number; date: number; notified: number; amount: number; capGains: number | null };
type Column = 'id' | 'asset' | 'type' | 'date' | 'notified' | 'amount' | 'capGains';
const EDGE = 3; // points a cell's text may start left of its column's header

function headerColumns(line: Line): Columns | null {
  const at = (header: RegExp) => line.items.find((i) => header.test(i.text.trim()))?.x;
  const [id, owner, type, date, notified, amount] = [/^id$/i, /^owner\b/i, /^transaction$/i, /^date$/i, /^notification$/i, /^amount$/i].map(at);
  if (id === undefined || owner === undefined || type === undefined || date === undefined) return null;
  if (notified === undefined || amount === undefined) return null;
  return { owner, type, date, notified, amount, capGains: at(/^cap\.$/i) ?? null };
}

/** The header's second and third lines: "Type", "Date" (of Notification Date), "Gains >" and "$200?". */
const isHeaderTail = (line: Line) => line.items.every((i) => /^(type|date|gains\s*>|\$200\?)$/i.test(i.text.trim()));

function columnOf(item: TextItem, c: Columns): Column {
  if (item.x < c.owner - EDGE) return 'id';
  if (item.x < c.type - EDGE) return 'asset'; // the owner code too: it sits at the start of this span
  if (item.x < c.date - EDGE) return 'type';
  if (item.x < c.notified - EDGE) return 'date';
  if (item.x < c.amount - EDGE) return 'notified';
  return c.capGains === null || item.x < c.capGains - EDGE ? 'amount' : 'capGains';
}

const DATE_AT_START = /^\d{1,2}\/\d{1,2}\/\d{4}\b/;

/** One transaction row: each cell's text by line, and its detail lines (Filing Status, Description and so on). */
type Row = {
  owner: string;
  asset: string[];
  type: string[];
  date: string[];
  notified: string[];
  amount: string[];
  details: { label: DetailLabel; text: string }[];
};

// Detail lines sit under the asset name. Layouts A and B write their labels in small caps, and the text layer
// changes the letters' case ("FIlINg sTaTus: New"). Layout C keeps each word's first letter followed by NULs
// ("F\0\0\0\0\0 S\0\0\0\0\0: New").
const DETAIL_LABELS = ['Filing Status', 'Subholding Of', 'Description', 'Comments', 'Location'] as const;
type DetailLabel = (typeof DETAIL_LABELS)[number];
const DETAIL_PATTERNS = DETAIL_LABELS.map((label) => {
  const words = label.split(' ').map((w) => `(?:${w}|${w[0]}\\0{${w.length - 1}})`);
  return { label, pattern: new RegExp(`^${words.join(' ')}\\s*:\\s*`, 'i') };
});

function detailOf(text: string): { label: DetailLabel; text: string } | null {
  for (const { label, pattern } of DETAIL_PATTERNS) {
    const m = pattern.exec(text);
    if (m) return { label, text: text.slice(m[0].length) };
  }
  return null;
}

/**
 * The table's rows in PDF order, or null when the text has no transactions table. A row starts where the Date
 * column holds a date (asset names can hold dates too) and runs, across page breaks, to the next row. The table
 * ends at the first line that starts left of the Owner column with no row ID: the footnote or the next section.
 */
function tableRows(pages: Line[][]): Row[] | null {
  let columns: Columns | null = null;
  let row: Row | null = null;
  const rows: Row[] = [];
  for (const lines of pages) {
    let start = lines.findIndex((line) => headerColumns(line) !== null);
    if (start >= 0) {
      columns = headerColumns(lines[start]);
      for (start++; start < lines.length && isHeaderTail(lines[start]); start++);
    } else if (columns) start = 0; // the table goes on without a header
    else continue; // the table has not begun
    const c = columns!;

    for (const line of lines.slice(start)) {
      const cells = new Map<Column, TextItem[]>();
      for (const item of line.items) cells.set(columnOf(item, c), [...(cells.get(columnOf(item, c)) ?? []), item]);
      const first = line.items[0];
      if (columnOf(first, c) === 'id' && !/^\d+(\s|$)/.test(first.text.trim())) return rows;

      const detail = columnOf(first, c) === 'asset' ? detailOf(joinText(line.items)) : null;
      if (detail) {
        row?.details.push(detail);
      } else if (DATE_AT_START.test(cells.get('date')?.[0]?.text.trim() ?? '')) {
        row = newRow(cells, c);
        rows.push(row);
      } else if (row && row.details.length > 0) {
        row.details[row.details.length - 1].text += ` ${joinText(line.items)}`; // a detail wrapped onto this line
      } else if (row) {
        for (const column of ['asset', 'type', 'date', 'notified', 'amount'] as const) {
          const items = cells.get(column);
          if (items) row[column].push(joinText(items)); // a cell wrapped onto this line
        }
      }
    }
  }
  return columns ? rows : null;
}

/** A row's first line. pdf.js can join text across neighbouring columns there, which is split again here. */
function newRow(cells: Map<Column, TextItem[]>, c: Columns): Row {
  const text = (column: Column) => {
    const items = cells.get(column);
    return items ? [joinText(items)] : [];
  };
  const asset = [...(cells.get('asset') ?? [])];
  // The owner code (SP, JT, DC) starts the Owner column, left of the asset name, or is joined to the row ID
  // before it ("2000021195 JT"). Whatever text stands there is the owner cell, a known code or not.
  let owner = /^\d+\s+(\S.*)$/.exec(cells.get('id')?.[0]?.text.trim() ?? '')?.[1] ?? '';
  if (asset[0] && Math.abs(asset[0].x - c.owner) <= EDGE) owner = asset.shift()!.text.trim();
  // A long asset name can be joined to the type after it ("align Technology, Inc. (aLgN) [ST] P").
  let type = text('type');
  const last = asset.at(-1);
  const joined = !type.length && last && last.right > c.type - EDGE ? /^(.*\S)\s+(s \(partial\)|[pse])$/i.exec(last.text.trim()) : null;
  if (joined) {
    asset[asset.length - 1] = { ...last!, text: joined[1] };
    type = [joined[2]];
  }
  return {
    owner,
    asset: asset.length ? [joinText(asset)] : [],
    type,
    date: text('date'),
    notified: text('notified'),
    amount: text('amount'),
    details: [],
  };
}

// ---- Rows to trades ----

const OWNERS: Record<string, TradeOwner> = { '': 'self', sp: 'spouse', jt: 'joint', dc: 'dependent' };
const KINDS: Record<string, RawTrade['kind']> = { p: 'purchase', s: 'sale', 's (partial)': 'partial_sale', e: 'exchange' };
const STATUSES: Record<string, TradeStatus> = { new: 'new', amended: 'amended', deleted: 'deleted' };

/**
 * The trade a row states. Throws when a cell can't be read, so a filing is never imported with a row silently
 * dropped or misread.
 */
function toTrade(row: Row, rowIndex: number): RawTrade {
  const fail = (what: string) => new Error(`House PTR row ${rowIndex}: ${what}`);
  const detail = (label: DetailLabel) => collapse(row.details.find((d) => d.label === label)?.text ?? '');

  // The status comes from the Filing Status line alone: Amended and Deleted rows both carry a row ID.
  const statusText = detail('Filing Status');
  const status = STATUSES[statusText.toLowerCase()];
  if (!status) throw fail(statusText ? `unknown filing status "${statusText}"` : 'no filing status');

  const assetText = collapse(row.asset.join(' '));
  const code = /\s*\[([a-z0-9]{2})\]$/i.exec(assetText);
  const assetName = code ? assetText.slice(0, code.index) : assetText;
  if (!assetName) throw fail('no asset name');
  const assetTypeCode = code ? code[1].toUpperCase() : null;
  // The ticker is the parenthesized group ending the name when it looks like one: letters, optionally a dot and a
  // class letter (BRK.B). A CUSIP in that place, as in "US Treasury Note 3.5% DUE 1/31/30 (91282CGJ4)", is none.
  const ticker = /\(([a-z]{1,5}(?:\.[a-z])?)\)$/i.exec(assetName)?.[1].toUpperCase() ?? null;

  const typeText = collapse(row.type.join(' '));
  const kind = KINDS[typeText.toLowerCase()];
  if (!kind) throw fail(`unknown transaction type "${typeText}"`);

  // Both dates sit in their own columns, or together in the Date column.
  const dateTexts = collapse([...row.date, ...row.notified].join(' ')).split(' ');
  const dates = dateTexts.map(isoDate);
  if (dates.length > 2 || dates.some((d) => d === null)) throw fail(`unreadable dates "${dateTexts.join(' ')}"`);

  const amountRange = collapse(row.amount.join(' '));
  if (!amountRange) throw fail('no amount');

  const owner = OWNERS[row.owner.toLowerCase()];
  if (!owner) throw fail(`unknown owner code "${row.owner}"`);

  // An option row trades the underlying stock: the Description names the side, the type column buys or sells.
  // When the Description names both sides or neither, the row stays an [OP] row with no option.
  const description = assetTypeCode === 'OP' ? detail('Description') : '';
  const sides = [...new Set([...description.matchAll(/\b(call|put)s?\b/gi)].map((m) => m[1].toLowerCase()))];
  const action = kind === 'purchase' ? ('buy' as const) : kind === 'exchange' ? null : ('sell' as const);
  const option =
    assetTypeCode === 'OP' && sides.length === 1 && action ? { side: sides[0] as 'call' | 'put', action } : null;

  return {
    owner,
    assetName,
    ticker,
    assetTypeCode,
    kind,
    option,
    tradeDate: dates[0]!,
    notifiedDate: dates[1] ?? null,
    amountRange,
    status,
    amended: status === 'amended',
    rowText: collapse([row.owner, assetText, typeText, ...row.date, ...row.notified, amountRange, description].join(' ')),
    rowIndex,
  };
}

const SCANNED_UNDER_CHARS = 200; // a scanned page's text layer is empty or nearly so

/**
 * Reads the transactions of a House PTR from its PDF. A paper filing, posted as a scanned image, has no text:
 * it comes back as scanned with no trades. Throws when the text has no readable transactions table.
 */
export async function parseHousePtr(pdf: Uint8Array): Promise<ParsedFiling> {
  return parseHousePtrText(await readPages(pdf));
}

/** parseHousePtr for a text layer already read from the PDF, one array of text items per page. */
export function parseHousePtrText(text: TextItem[][]): ParsedFiling {
  const pages = text.map(toLines);
  const chars = pages.flat().reduce((n, line) => n + line.items.reduce((m, i) => m + i.text.trim().length, 0), 0);
  if (chars < SCANNED_UNDER_CHARS) return { scanned: true, amended: false, amendsDocId: null, trades: [] };
  const rows = tableRows(pages);
  if (rows === null) throw new Error('House PTR: the text has no transactions table');
  if (rows.length === 0) throw new Error('House PTR: the transactions table has no rows');
  const trades = rows.map(toTrade);
  // No House PTR names the filing it amends (the inventory's finding 3): amended rows carry their own flag.
  return { scanned: false, amended: trades.some((t) => t.amended), amendsDocId: null, trades };
}
