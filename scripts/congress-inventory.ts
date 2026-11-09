// House filing inventory: how many periodic transaction reports (PTRs) per year,
// and what share are scanned images instead of text PDFs.
// Run: npx tsx scripts/congress-inventory.ts [--from 2012] [--to 2026] [--sample 20]
// A PTR whose DocID does not start with 2 is a paper filing (scanned image); the sample checks that rule.
// The Senate columns are pending (the eFD site needs the owner to accept its agreement),
// so this script makes no requests to efdsearch.senate.gov.
import { mkdir, readFile, writeFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';

const BASE = 'https://disclosures-clerk.house.gov/public_disc';
const CACHE = path.resolve('.cache/congress');
const UA = 'dealflow-research/0.1';
const SCANNED_UNDER_CHARS = 200;

const arg = (name: string, dflt: number) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? Number(process.argv[i + 1]) : dflt;
};
const FROM = arg('from', 2012);
const TO = arg('to', new Date().getFullYear());
const SAMPLE = arg('sample', 20);

let last = 0;
async function politeFetch(url: string): Promise<Uint8Array | null> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const wait = 1000 - (Date.now() - last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (res.status === 404) return null;
    if (res.ok) return new Uint8Array(await res.arrayBuffer());
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 2000 * 2 ** attempt));
      continue;
    }
    throw new Error(`${res.status} for ${url}`);
  }
  throw new Error(`gave up on ${url}`);
}

async function cached(file: string, url: string): Promise<Uint8Array | null> {
  try {
    await stat(file);
    return new Uint8Array(await readFile(file));
  } catch {
    /* not cached yet */
  }
  const bytes = await politeFetch(url);
  if (bytes) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  return bytes;
}

type Member = { docId: string; last: string; first: string; stateDst: string; filingDate: string; type: string };

function parseXml(xml: string): Member[] {
  const out: Member[] = [];
  for (const block of xml.match(/<Member>[\s\S]*?<\/Member>/g) ?? []) {
    const f = (tag: string) => block.match(new RegExp(`<${tag}>([^<]*)</${tag}>`))?.[1]?.trim() ?? '';
    out.push({
      docId: f('DocID'), last: f('Last'), first: f('First'),
      stateDst: f('StateDst'), filingDate: f('FilingDate'), type: f('FilingType'),
    });
  }
  return out;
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

export type YearRow = {
  year: number; ptrs: number | null; sampled: number; scanned: number;
  scannedPct: number | null; estScanned: number | null;
  /** Exact count of PTRs whose DocID does not start with 2 (paper filings, which are scanned images). */
  paperIds: number | null;
  /** Sampled PDFs where "scanned" disagrees with the DocID rule (expected 0). */
  idRuleMisses: number; note?: string;
};

async function main() {
  const rows: YearRow[] = [];
  for (let year = FROM; year <= TO; year++) {
    const zip = await cached(path.join(CACHE, `${year}FD.zip`), `${BASE}/financial-pdfs/${year}FD.zip`);
    if (!zip) { rows.push({ year, ptrs: null, sampled: 0, scanned: 0, scannedPct: null, estScanned: null, paperIds: null, idRuleMisses: 0, note: 'no zip' }); continue; }
    const files = unzipSync(zip);
    const name = Object.keys(files).find((n) => n.toLowerCase().endsWith('.xml'));
    if (!name) { rows.push({ year, ptrs: null, sampled: 0, scanned: 0, scannedPct: null, estScanned: null, paperIds: null, idRuleMisses: 0, note: 'no xml' }); continue; }
    const ptrs = parseXml(strFromU8(files[name]!).replace(/^﻿/, '')).filter((m) => m.type === 'P');
    // evenly spaced deterministic sample
    const picks = ptrs.length <= SAMPLE ? ptrs : Array.from({ length: SAMPLE }, (_, i) => ptrs[Math.floor((i * ptrs.length) / SAMPLE)]!);
    let sampled = 0, scanned = 0, idRuleMisses = 0;
    for (const m of picks) {
      const pdf = await cached(path.join(CACHE, 'ptr', String(year), `${m.docId}.pdf`), `${BASE}/ptr-pdfs/${year}/${m.docId}.pdf`);
      if (!pdf) continue;
      sampled++;
      const isScanned = (await pdfTextLength(pdf)) < SCANNED_UNDER_CHARS;
      if (isScanned) scanned++;
      if (isScanned !== !m.docId.startsWith('2')) idRuleMisses++;
    }
    const pct = sampled ? scanned / sampled : null;
    const paperIds = ptrs.filter((m) => !m.docId.startsWith('2')).length;
    rows.push({ year, ptrs: ptrs.length, sampled, scanned, scannedPct: pct, estScanned: pct === null ? null : Math.round(pct * ptrs.length), paperIds, idRuleMisses });
    console.error(`${year}: ${ptrs.length} PTRs, ${scanned}/${sampled} sampled scanned, ${paperIds} paper DocIDs`);
  }
  await mkdir(CACHE, { recursive: true });
  await writeFile(path.join(CACHE, 'inventory-house.json'), JSON.stringify(rows, null, 2));
  console.log('year | house PTRs | sampled | scanned in sample | scanned % (sample) | est. scanned (sample) | paper DocIDs (exact) | DocID-rule misses | senate electronic | senate paper');
  for (const r of rows) {
    console.log([r.year, r.ptrs ?? '-', r.sampled, r.scanned, r.scannedPct === null ? '-' : `${Math.round(r.scannedPct * 100)}%`, r.estScanned ?? '-', r.paperIds ?? '-', r.idRuleMisses, 'pending', 'pending'].join(' | '));
  }
  const tot = rows.reduce((a, r) => a + (r.ptrs ?? 0), 0);
  const est = rows.reduce((a, r) => a + (r.estScanned ?? 0), 0);
  const paper = rows.reduce((a, r) => a + (r.paperIds ?? 0), 0);
  console.log(`TOTAL | ${tot} | | | | ${est} | ${paper} | | pending | pending`);
}

main().catch((e) => { console.error(e); process.exit(1); });
