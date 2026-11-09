// House filing inventory: how many periodic transaction reports (PTRs) per year, and how many are paper
// filings that the Clerk posts as scanned images instead of text PDFs.
// Run: npx tsx scripts/congress-inventory.ts [--from 2012] [--to 2026] [--sample 20] [--refresh]
// PTRs are listed two ways and merged by DocID: the yearly ZIP index ({YEAR}FD.xml, FilingType P) and the
// Clerk's search (one POST per filing year, rows "PTR Original" and "PTR Amendment"). The 2012 and 2013 ZIPs
// miss nearly all PTRs, so the search is the only list for those years. The Clerk rebuilds the ZIPs and a build
// can be truncated (2014's held no PTR for a time), so both lists are merged for every year.
// A sample of PDFs per year checks the paper-DocID rule (isPaperDocId) against the PDFs' text.
// Downloads are cached in .cache/congress/ (git-ignored); the current year's lists are always fetched again,
// and --refresh fetches every year's lists again (past years' cached ZIPs miss the Clerk's rebuilds otherwise).
// PDFs never change, so they are always read from the cache.
// The Senate columns are pending (the eFD site needs the owner to accept its agreement),
// so this script makes no requests to efdsearch.senate.gov.
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { strFromU8, strToU8, unzipSync } from 'fflate';
import { isPaperDocId } from '../src/congress/docid';
import { getBytes, getText, type HttpOptions } from '../src/prices/providers/http';

const SITE = 'https://disclosures-clerk.house.gov';
const CACHE = path.resolve('.cache/congress');
const SCANNED_UNDER_CHARS = 200;
const HTTP: HttpOptions = { headers: { 'User-Agent': 'dealflow-research/0.1' }, timeoutMs: 300_000 }; // the ZIPs are large

const args = process.argv.slice(2);
const arg = (name: string, dflt: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const THIS_YEAR = new Date().getFullYear();
const FROM = arg('from', 2012);
const TO = arg('to', THIS_YEAR);
const SAMPLE = arg('sample', 20);
const REFRESH = args.includes('--refresh');

let lastRequest = 0;
/** Runs one request at least a second after the previous one ended, to be polite to the Clerk's site. */
async function polite<T>(request: () => Promise<T>): Promise<T> {
  const wait = 1000 - (Date.now() - lastRequest);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  try {
    return await request();
  } finally {
    lastRequest = Date.now();
  }
}

/** Writes through a temporary file, so an interrupted run never leaves a truncated file behind. */
async function writeAtomic(file: string, bytes: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, bytes);
  await rename(tmp, file);
}

/** The cached copy of `file` when `useCache` and it exists; otherwise downloads and caches it. */
async function cached(file: string, useCache: boolean, download: () => Promise<Uint8Array>): Promise<Uint8Array> {
  if (useCache) {
    try {
      return new Uint8Array(await readFile(file));
    } catch {
      /* not cached yet */
    }
  }
  const bytes = await polite(download);
  await writeAtomic(file, bytes);
  return bytes;
}

/** DocIDs of the PTRs (FilingType P) in the year's ZIP index. */
async function zipPtrs(year: number): Promise<string[]> {
  const name = `${year}FD.zip`;
  const zip = await cached(path.join(CACHE, name), !REFRESH && year < THIS_YEAR, () =>
    getBytes('House Clerk', `${SITE}/public_disc/financial-pdfs/${name}`, name, HTTP),
  );
  const files = unzipSync(zip);
  const xml = Object.keys(files).find((n) => n.toLowerCase().endsWith('.xml'));
  if (!xml) throw new Error(`${name} has no XML index`);
  const ids: string[] = [];
  for (const member of strFromU8(files[xml]!).match(/<Member>[\s\S]*?<\/Member>/g) ?? []) {
    const field = (tag: string) => member.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim() ?? '';
    if (field('FilingType') === 'P') ids.push(field('DocID'));
  }
  return ids;
}

/** DocIDs of the PTRs that the Clerk's search lists for the filing year (waivers excluded: they are no PTRs). */
async function searchPtrs(year: number): Promise<string[]> {
  const html = await cached(path.join(CACHE, `search-${year}.html`), !REFRESH && year < THIS_YEAR, async () => {
    const body = new URLSearchParams({ FilingYear: String(year) });
    const page = await getText('House Clerk', `${SITE}/FinancialDisclosure/ViewMemberSearchResult`, `search ${year}`, {
      ...HTTP,
      method: 'POST',
      body,
    });
    return strToU8(page);
  });
  const ids: string[] = [];
  for (const row of strFromU8(html).match(/<tr role="row">[\s\S]*?<\/tr>/g) ?? []) {
    const docId = row.match(/href="public_disc\/ptr-pdfs\/\d{4}\/(\d+)\.pdf"/)?.[1];
    const filing = row.match(/<td data-label="Filing">([^<]*)<\/td>/)?.[1]?.trim() ?? '';
    if (docId && /^PTR (Original|Amendment)$/.test(filing)) ids.push(docId);
  }
  return ids;
}

async function pdfTextLength(bytes: Uint8Array): Promise<number> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: bytes, verbosity: 0 }).promise;
  let n = 0;
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const tc = await page.getTextContent();
    n += tc.items.map((i) => ('str' in i ? i.str : '')).join(' ').trim().length;
  }
  await doc.cleanup?.();
  return n;
}

type YearRow = {
  year: number;
  zip: number | null; // PTRs in the ZIP index (null: no index)
  search: number | null; // PTRs in the search (null: search failed)
  ptrs: number; // both lists merged by DocID
  paper: number; // merged PTRs whose DocID is a paper filing (exact count)
  sampled: number;
  scanned: number; // sampled PDFs with under 200 characters of text
  misses: number; // sampled PDFs where "scanned" disagrees with isPaperDocId (expected 0)
  failed: number; // sampled PDFs that could not be downloaded
};

const pct = (part: number, whole: number) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : '-');

/** The result, or null after logging why it failed (a missing index or PDF must not stop the inventory). */
async function orNull<T>(what: string, work: Promise<T>): Promise<T | null> {
  try {
    return await work;
  } catch (e) {
    console.error(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

async function inventory(year: number): Promise<YearRow> {
  const zip = await orNull(`${year} ZIP index`, zipPtrs(year));
  const search = await orNull(`${year} search`, searchPtrs(year));
  const ptrs = [...new Set([...(zip ?? []), ...(search ?? [])])]; // ZIP order first, so reruns sample the same PDFs
  const picks =
    ptrs.length <= SAMPLE ? ptrs : Array.from({ length: SAMPLE }, (_, i) => ptrs[Math.floor((i * ptrs.length) / SAMPLE)]!);
  let sampled = 0;
  let scanned = 0;
  let misses = 0;
  let failed = 0;
  for (const docId of picks) {
    const url = `${SITE}/public_disc/ptr-pdfs/${year}/${docId}.pdf`;
    const pdf = await orNull(
      `${year}/${docId}.pdf`,
      cached(path.join(CACHE, 'ptr', String(year), `${docId}.pdf`), true, () => getBytes('House Clerk', url, `${year}/${docId}.pdf`, HTTP)),
    );
    if (!pdf) {
      failed++;
      continue;
    }
    sampled++;
    const isScanned = (await pdfTextLength(pdf)) < SCANNED_UNDER_CHARS;
    if (isScanned) scanned++;
    if (isScanned !== isPaperDocId(docId)) misses++;
  }
  const paper = ptrs.filter(isPaperDocId).length;
  return { year, zip: zip?.length ?? null, search: search?.length ?? null, ptrs: ptrs.length, paper, sampled, scanned, misses, failed };
}

async function main() {
  const rows: YearRow[] = [];
  for (let year = FROM; year <= TO; year++) {
    const row = await inventory(year);
    rows.push(row);
    console.error(`${year}: ${row.ptrs} PTRs (ZIP ${row.zip ?? '-'}, search ${row.search ?? '-'}), ${row.paper} paper, ${row.scanned}/${row.sampled} sampled scanned`);
  }
  await writeAtomic(path.join(CACHE, 'inventory-house.json'), strToU8(JSON.stringify(rows, null, 2)));
  const sum = (key: keyof YearRow) => rows.reduce((a, r) => a + (r[key] ?? 0), 0);
  console.log('year | ZIP PTRs | search PTRs | House PTRs (merged) | paper DocIDs (exact) | scanned % | sampled | scanned in sample | DocID-rule misses | download failures | senate electronic | senate paper');
  for (const r of rows) {
    console.log([r.year, r.zip ?? '-', r.search ?? '-', r.ptrs, r.paper, pct(r.paper, r.ptrs), r.sampled, r.scanned, r.misses, r.failed, 'pending', 'pending'].join(' | '));
  }
  console.log(['TOTAL', sum('zip'), sum('search'), sum('ptrs'), sum('paper'), pct(sum('paper'), sum('ptrs')), sum('sampled'), sum('scanned'), sum('misses'), sum('failed'), 'pending', 'pending'].join(' | '));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
