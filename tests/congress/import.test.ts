import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq, sql } from 'drizzle-orm';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { parseHousePtr } from '../../src/congress/house';
import { insertCall, takeDownCall } from '../../src/core/calls';
import { importCongress, type ImportDeps, type ImportSummary } from '../../src/congress/import';
import type { ParsedFiling } from '../../src/congress/types';
import type { Db } from '../../src/db/client';
import { asset, assetTicker, call, changeLog, draft, person, source, thread, type MemberTerm } from '../../src/db/schema';
import { filingOf } from '../helpers/congress';
import { createTestDb } from '../helpers/db';

const SITE = 'https://disclosures-clerk.house.gov';
const SEARCH = `${SITE}/FinancialDisclosure/ViewMemberSearchResult`;
const OUTLET = 'U.S. House of Representatives, Office of the Clerk';
const FIXTURES = path.join(__dirname, '../fixtures/congress/house');

/** A filing as the Clerk lists it. A null filing date: only the search lists it (the ZIP index does not yet). */
type Listed = { docId: string; year: number; filingDate: string | null; last?: string; first?: string; stateDst?: string };

const pdfUrl = (year: number, docId: string) => `${SITE}/public_disc/ptr-pdfs/${year}/${docId}.pdf`;
const zipUrl = (year: number) => `${SITE}/public_disc/financial-pdfs/${year}FD.zip`;
const snapshot = (url: string) => `https://web.archive.org/web/20260101000000/${url}`;
/** 12:00 in New York on a summer date. */
const noon = (day: string) => new Date(`${day}T16:00:00Z`);

/**
 * A stand-in for the Clerk's site and the Internet Archive. Each listed filing is in its year's search page, and in
 * the year's ZIP index when it has a filing date. A PDF is the saved fixture of that DocID, unless `made` holds a
 * made-up filing for it: then the parser stand-in returns that filing (or throws that error). A number in `made`
 * is the HTTP status the Clerk answers for that PDF.
 */
function clerk(listed: Listed[], made: Record<string, ParsedFiling | Error | number> = {}) {
  const named = listed.map((l) => ({ last: 'Sample', first: 'Dana', stateDst: 'CA12', ...l }));
  const usDate = (iso: string) => iso.split('-').map(Number).slice(1).join('/') + `/${iso.slice(0, 4)}`;
  const index = (year: number) =>
    `<FinancialDisclosure>${named
      .filter((l) => l.year === year && l.filingDate !== null)
      .map(
        (l) =>
          `<Member><Prefix>Hon.</Prefix><Last>${l.last}</Last><First>${l.first}</First><Suffix /><FilingType>P</FilingType>` +
          `<StateDst>${l.stateDst}</StateDst><Year>${year}</Year><FilingDate>${usDate(l.filingDate!)}</FilingDate><DocID>${l.docId}</DocID></Member>`,
      )
      .join('')}</FinancialDisclosure>`;
  const search = (year: number) =>
    named
      .filter((l) => l.year === year)
      .map(
        (l) =>
          `<tr role="row"><td data-label="Name" class="memberName"><a href="public_disc/ptr-pdfs/${year}/${l.docId}.pdf" target="_blank">${l.last}, Hon.. ${l.first} </a></td>` +
          `<td data-label="Office">${l.stateDst}</td><td data-label="Filing Year">${year}</td><td data-label="Filing">PTR Original</td></tr>`,
      )
      .join('\n');

  const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    const zip = /\/financial-pdfs\/(\d{4})FD\.zip$/.exec(url);
    if (zip) return new Response(zipSync({ [`${zip[1]}FD.xml`]: strToU8(index(Number(zip[1]))) }));
    if (url === SEARCH && init?.method === 'POST') {
      return new Response(search(Number(new URLSearchParams(String(init.body)).get('FilingYear'))));
    }
    const pdf = /\/ptr-pdfs\/(\d{4})\/(\d+)\.pdf$/.exec(url);
    if (pdf && named.some((l) => url === pdfUrl(l.year, l.docId))) {
      const docId = pdf[2];
      const status = made[docId];
      if (typeof status === 'number') return new Response(status === 404 ? 'Not Found' : 'Gone', { status });
      return new Response(docId in made ? strToU8(`made-up:${docId}`) : new Uint8Array(readFileSync(path.join(FIXTURES, `${docId}.pdf`))));
    }
    return new Response('Not Found', { status: 404 });
  });
  const parse = async (pdf: Uint8Array) => {
    const madeUp = /^made-up:(\d+)$/.exec(strFromU8(pdf.slice(0, 40)));
    if (!madeUp) return parseHousePtr(pdf);
    const filing = made[madeUp[1]];
    if (filing instanceof Error) throw filing;
    if (typeof filing === 'number') throw new Error('a PDF that was never served');
    return filing;
  };
  const archive = vi.fn(async (url: string) => snapshot(url));
  const pauses: number[] = [];
  const deps: ImportDeps = { fetchImpl, parse, archive, sleep: async (ms) => void pauses.push(ms) };
  const requests = () => fetchImpl.mock.calls.map(([input, init]) => `${init?.method ?? 'GET'} ${String(input)}`);
  return { deps, fetchImpl, archive, pauses, requests };
}

const term = (start: string, end: string, district = 12): MemberTerm => ({ chamber: 'house', state: 'CA', district, start, end });

async function setup() {
  const db = await createTestDb();
  const [member] = await db
    .insert(person)
    .values({
      slug: 'dana-sample-s000001',
      name: 'Dana Sample',
      group: 'congress',
      bioguideId: 'S000001',
      names: { first: 'Dana', last: 'Sample' },
      terms: [term('2013-01-03', '2027-01-03')],
    })
    .returning();
  const stocks = { AAPL: 'Apple Inc.', MSFT: 'Microsoft Corporation', ABT: 'Abbott Laboratories', ET: 'Energy Transfer LP', NGL: 'NGL Energy Partners LP' };
  const assets: Record<string, number> = {};
  for (const [ticker, name] of [...Object.entries(stocks), ['SPY', 'SPDR S&P 500 ETF']]) {
    const [row] = await db.insert(asset).values({ ticker, name, type: ticker === 'SPY' ? 'etf' : 'stock' }).returning();
    await db.insert(assetTicker).values({ assetId: row.id, ticker });
    assets[ticker] = row.id;
  }
  return { db, member, assets };
}

/** Everything the import writes. */
async function stored(db: Db) {
  return {
    calls: await db.select().from(call).orderBy(asc(call.id)),
    drafts: await db.select().from(draft).orderBy(asc(draft.id)),
    sources: await db.select().from(source).orderBy(asc(source.id)),
    changes: await db.select().from(changeLog).orderBy(asc(changeLog.id)),
  };
}

const callsWithSources = (db: Db) =>
  db.select().from(call).innerJoin(source, eq(source.id, call.sourceId)).orderBy(asc(call.id));
const changesOf = (db: Db) =>
  db
    .select({ callId: changeLog.callId, field: changeLog.field, oldValue: changeLog.oldValue, newValue: changeLog.newValue, reason: changeLog.reason })
    .from(changeLog)
    .orderBy(asc(changeLog.id));

/** An import summary with nothing in it but `over`. */
const summary = (over: Partial<ImportSummary>): ImportSummary => ({
  filings: 0,
  alreadyImported: 0,
  retried: 0,
  archiveFailed: 0,
  archiveFailedFilings: [],
  calls: 0,
  amended: 0,
  withdrawn: 0,
  skipped: {},
  drafts: 0,
  draftReasons: {},
  draftsResolved: 0,
  filingDateEstimated: 0,
  ...over,
});

const Y2024 = { from: '2024-01-01', to: '2024-12-31' };
const MSFT_SALE = { assetName: 'Microsoft Corporation (MSFT)', ticker: 'MSFT', kind: 'sale', owner: 'spouse', tradeDate: '2024-05-15', rowText: 'SP Microsoft Corporation (MSFT) [ST] S 05/15/2024 06/03/2024 $1,001 - $15,000' } as const;
const NWHR_BUY = { assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR', rowText: 'Nowhere Holdings (NWHR) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000' } as const;
const ABT_BUY = { assetName: 'Abbott Laboratories (ABT)', ticker: 'ABT', tradeDate: '2021-01-05', notifiedDate: '2021-02-08', rowText: 'Abbott Laboratories (ABT) [ST] P 01/05/2021 02/08/2021 $1,001 - $15,000' } as const;

it('imports a filing: its stock trades and bought options become trade calls, and the filing is archived once', async () => {
  const { db, member, assets } = await setup();
  const site = clerk([{ docId: '20023441', year: 2023, filingDate: '2023-08-08' }]);

  expect(await importCongress(db, { from: '2023-08-01', to: '2023-08-31' }, site.deps)).toEqual(
    summary({ filings: 1, calls: 3, skipped: { option_written: 1 } }), // the put sold in row 2
  );
  const rows = await callsWithSources(db);
  expect(rows.map((r) => r.call)).toMatchObject([
    { externalId: 'house:20023441:0', assetId: assets.ET, direction: 'bearish', tradeDate: '2023-08-04', madeAt: noon('2023-08-04') },
    { externalId: 'house:20023441:1', assetId: assets.NGL, direction: 'bullish', tradeDate: '2023-08-04', madeAt: noon('2023-08-04') },
    { externalId: 'house:20023441:3', assetId: assets.SPY, direction: 'bearish', tradeDate: '2023-07-11', madeAt: noon('2023-07-11') }, // a put bought
  ]);
  for (const { call: c } of rows) {
    expect(c).toMatchObject({ personId: member.id, type: 'trade', owner: 'self', status: 'open', notScorableReason: null });
  }
  expect(rows.map((r) => r.call.amountRange)).toEqual(['$250,001 - $500,000', '$250,001 - $500,000', '$15,001 - $50,000']);
  const url = pdfUrl(2023, '20023441');
  for (const { source: s } of rows) {
    expect(s).toMatchObject({ url, archivedUrl: snapshot(url), outlet: OUTLET, publishedAt: noon('2023-08-08') });
  }
  expect(rows[2].source.excerpt).toBe('SPDR S&P 500 (SPY) [OP] P 07/11/2023 08/04/2023 $15,001 - $50,000 13 SPY Puts strike price $440 expire 1/19/2024');
  expect(site.archive.mock.calls).toEqual([[url]]);
  expect(await db.select().from(draft)).toEqual([]);
});

it('asks the Clerk for one thing a second: the year before the window too, then each filing', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20023441', year: 2023, filingDate: '2023-08-08' }]);
  await importCongress(db, { from: '2023-08-01', to: '2023-08-31' }, site.deps);

  // a PTR filed in January can sit in the previous year's list
  expect(site.requests()).toEqual([
    `GET ${zipUrl(2022)}`,
    `POST ${SEARCH}`,
    `GET ${zipUrl(2023)}`,
    `POST ${SEARCH}`,
    `GET ${pdfUrl(2023, '20023441')}`,
  ]);
  expect(site.pauses).toEqual([1000, 1000, 1000, 1000]); // one before every request but the first
  for (const [, init] of site.fetchImpl.mock.calls) {
    expect(new Headers(init?.headers).get('User-Agent')).toBe('dealflow-research/0.1');
  }
});

it('rerunning the import inserts nothing new', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20023441', year: 2023, filingDate: '2023-08-08' },
      { docId: '8216060', year: 2023, filingDate: '2023-08-09' }, // a paper filing: one draft
      { docId: '20030003', year: 2023, filingDate: '2023-08-10' },
    ],
    { '20030003': filingOf([{ tradeDate: '2023-08-20', notifiedDate: '2023-08-21' }]) }, // dated after its filing: a draft
  );
  const window = { from: '2023-08-01', to: '2023-08-31' };
  expect(await importCongress(db, window, site.deps)).toEqual(
    summary({ filings: 3, calls: 3, skipped: { option_written: 1 }, drafts: 2, draftReasons: { scanned: 1, bad_date: 1 } }),
  );
  const first = await stored(db);
  expect([first.calls.length, first.drafts.length, first.sources.length]).toEqual([3, 2, 5]);
  site.fetchImpl.mockClear();
  site.archive.mockClear();

  expect(await importCongress(db, window, site.deps)).toEqual(summary({ filings: 3, alreadyImported: 3 }));
  expect(await stored(db)).toEqual(first);
  // known from the listing alone: no PDF is downloaded again and nothing is archived again
  expect(site.requests()).toEqual([`GET ${zipUrl(2022)}`, `POST ${SEARCH}`, `GET ${zipUrl(2023)}`, `POST ${SEARCH}`]);
  expect(site.archive).not.toHaveBeenCalled();
});

it('amended filing updates the original calls with reason "Amended filing <DocID>"', async () => {
  const { db, assets } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030002', year: 2024, filingDate: '2024-07-01' },
      { docId: '20030004', year: 2024, filingDate: '2024-07-02' },
    ],
    {
      '20030001': filingOf([{}, MSFT_SALE]),
      // the Apple row again, with another amount
      '20030002': filingOf([{ status: 'amended', amountRange: '$15,001 - $50,000', rowText: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $15,001 - $50,000' }]),
      // an amended row that matches no stored call (its original was never imported) is a new call
      '20030004': filingOf([{ ...ABT_BUY, status: 'amended', tradeDate: '2024-05-20' }]),
    },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 3, calls: 3, amended: 1 }));

  const rows = await callsWithSources(db);
  expect(rows.map((r) => [r.call.externalId, r.call.assetId, r.call.amountRange])).toEqual([
    ['house:20030001:0', assets.AAPL, '$15,001 - $50,000'], // corrected in place: no second Apple call
    ['house:20030001:1', assets.MSFT, '$1,001 - $15,000'],
    ['house:20030004:0', assets.ABT, '$1,001 - $15,000'],
  ]);
  const [from, to] = [pdfUrl(2024, '20030001'), pdfUrl(2024, '20030002')];
  expect(rows[0].source).toMatchObject({ url: to, archivedUrl: snapshot(to), publishedAt: noon('2024-07-01'), excerpt: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $15,001 - $50,000' });
  expect(rows[1].source).toMatchObject({ url: from, publishedAt: noon('2024-06-05') });
  const reason = 'Amended filing 20030002';
  expect(await changesOf(db)).toEqual([
    { callId: rows[0].call.id, field: 'amount_range', oldValue: '$1,001 - $15,000', newValue: '$15,001 - $50,000', reason },
    { callId: rows[0].call.id, field: 'source.url', oldValue: from, newValue: to, reason },
    { callId: rows[0].call.id, field: 'source.archived_url', oldValue: snapshot(from), newValue: snapshot(to), reason },
    { callId: rows[0].call.id, field: 'source.published_at', oldValue: noon('2024-06-05').toISOString(), newValue: noon('2024-07-01').toISOString(), reason },
    {
      callId: rows[0].call.id,
      field: 'source.excerpt',
      oldValue: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000',
      newValue: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $15,001 - $50,000',
      reason,
    },
  ]);

  // a rerun knows the amended filing from the change log: nothing is changed or logged twice
  const first = await stored(db);
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 3, alreadyImported: 3 }));
  expect(await stored(db)).toEqual(first);
});

it('an amended row with several matches corrects the newest call, and a second identical amended row the next', async () => {
  const { db } = await setup();
  const corrected = { status: 'amended', amountRange: '$15,001 - $50,000' } as const;
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030002', year: 2024, filingDate: '2024-07-01' },
      { docId: '20030005', year: 2024, filingDate: '2024-07-03' },
    ],
    {
      '20030001': filingOf([{}, {}, {}]), // three lots bought on one day
      '20030002': filingOf([corrected]),
      '20030005': filingOf([{ ...corrected, amountRange: '$50,001 - $100,000' }, { ...corrected, amountRange: '$50,001 - $100,000' }]),
    },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 3, calls: 3, amended: 3 }));
  const rows = await callsWithSources(db);
  // 20030002 corrects the newest of the three; 20030005's two rows correct that one again, then the next
  expect(rows.map((r) => [r.call.externalId, r.call.amountRange, r.source.url])).toEqual([
    ['house:20030001:0', '$1,001 - $15,000', pdfUrl(2024, '20030001')],
    ['house:20030001:1', '$50,001 - $100,000', pdfUrl(2024, '20030005')],
    ['house:20030001:2', '$50,001 - $100,000', pdfUrl(2024, '20030005')],
  ]);
});

it('an amended filing that names its original corrects that filing\'s call, not the newest match', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030006', year: 2024, filingDate: '2024-06-06' },
      { docId: '20030007', year: 2024, filingDate: '2024-07-01' },
    ],
    {
      '20030001': filingOf([{}]),
      '20030006': filingOf([{}]), // the same trade reported in a second filing
      '20030007': filingOf([{ status: 'amended', amountRange: '$15,001 - $50,000' }], { amendsDocId: '20030001' }),
    },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 3, calls: 2, amended: 1 }));
  expect((await callsWithSources(db)).map((r) => [r.call.externalId, r.call.amountRange])).toEqual([
    ['house:20030001:0', '$15,001 - $50,000'],
    ['house:20030006:0', '$1,001 - $15,000'],
  ]);
});

it('two identical rows in one filing are both stored as separate calls', async () => {
  const { db, assets } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], { '20030001': filingOf([{}, {}]) });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, calls: 2 }));

  const calls = await db.select().from(call).orderBy(asc(call.id));
  expect(calls.map((c) => [c.externalId, c.assetId, c.direction, c.tradeDate])).toEqual([
    ['house:20030001:0', assets.AAPL, 'bullish', '2024-05-14'],
    ['house:20030001:1', assets.AAPL, 'bullish', '2024-05-14'],
  ]);
  // one thread, the second lot after the first: the scorer reads it as a reaffirm
  expect(calls[1].threadId).toBe(calls[0].threadId);
  expect(calls[1].previousCallId).toBe(calls[0].id);
  expect(site.archive).toHaveBeenCalledTimes(1);
});

it('scanned filing → one unparsed_filing draft, no calls', async () => {
  const { db, member } = await setup();
  const site = clerk(
    [
      { docId: '8216060', year: 2013, filingDate: '2014-07-23' }, // a paper DocID
      { docId: '2001518', year: 2014, filingDate: null, last: 'OTHER', first: 'PAT', stateDst: 'AL04' }, // paper, and only the search lists it
      { docId: '20030008', year: 2014, filingDate: '2014-07-24' }, // an electronic DocID whose PDF is an image all the same
    ],
    { '20030008': { scanned: true, amended: false, amendsDocId: null, trades: [] } },
  );
  expect(await importCongress(db, { from: '2014-01-01', to: '2014-12-31' }, site.deps)).toEqual(
    summary({ filings: 3, drafts: 3, draftReasons: { scanned: 3 } }),
  );
  expect(await db.select().from(call)).toEqual([]);

  const drafts = await db.select().from(draft).innerJoin(source, eq(source.id, draft.sourceId)).orderBy(asc(draft.id));
  const paper = pdfUrl(2013, '8216060');
  expect(drafts[0].draft).toMatchObject({
    kind: 'unparsed_filing',
    reason: 'scanned',
    feed: 'congress',
    status: 'pending',
    confidence: 'low',
    externalId: 'house:8216060',
    personId: member.id, // the listed filer, serving on the filing date
    assetId: null,
    type: null,
    agentNotes: 'Listed filer: Sample, Dana (CA12), filing year 2013.',
  });
  expect(drafts[0].source).toMatchObject({ url: paper, archivedUrl: snapshot(paper), outlet: OUTLET, publishedAt: noon('2014-07-23'), excerpt: null });
  expect(drafts[1].draft).toMatchObject({ externalId: 'house:20030008', kind: 'unparsed_filing', reason: 'scanned', personId: member.id });
  // no filing date is known for a scan that only the search lists, and its filer matches no member
  expect(drafts[2].draft).toMatchObject({
    externalId: 'house:2001518',
    kind: 'unparsed_filing',
    reason: 'scanned',
    personId: null,
    agentNotes: 'Listed filer: OTHER, PAT (AL04), filing year 2014.',
  });
  expect(drafts[2].source).toMatchObject({ url: pdfUrl(2014, '2001518'), archivedUrl: snapshot(pdfUrl(2014, '2001518')), publishedAt: null });

  // a paper DocID is known to be a scan without its PDF: only the electronic one was downloaded
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toEqual([`GET ${pdfUrl(2014, '20030008')}`]);
  expect(site.archive.mock.calls.map(([url]) => url).sort()).toEqual([pdfUrl(2014, '2001518'), paper, pdfUrl(2014, '20030008')].sort());
});

it('a filing the parser cannot read → one unparsed_filing draft with the error, and the import goes on', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030009', year: 2024, filingDate: '2024-06-04' },
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
    ],
    { '20030009': new Error('House PTR row 2: unknown transaction type "X"'), '20030001': filingOf([{}]) },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 2, calls: 1, drafts: 1, draftReasons: { parse_error: 1 } }),
  );
  expect(await db.select().from(draft)).toMatchObject([
    {
      kind: 'unparsed_filing',
      reason: 'parse_error',
      externalId: 'house:20030009',
      agentNotes: 'House PTR row 2: unknown transaction type "X"\nListed filer: Sample, Dana (CA12), filing year 2024.',
    },
  ]);
  expect((await db.select().from(call)).map((c) => c.externalId)).toEqual(['house:20030001:0']);
});

it('a deleted row withdraws exactly one matching call, the newest, and a rerun withdraws no other', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20018175', year: 2021, filingDate: '2021-02-13' },
      { docId: '20021509', year: 2022, filingDate: '2022-08-13' }, // the saved filing: one Deleted Abbott purchase
    ],
    { '20018175': filingOf([ABT_BUY, ABT_BUY, { ...ABT_BUY, owner: 'spouse' }]) }, // two identical lots, and the spouse's
  );
  const window = { from: '2021-01-01', to: '2022-12-31' };
  expect(await importCongress(db, window, site.deps)).toEqual(summary({ filings: 2, calls: 3, withdrawn: 1 }));

  const calls = await db.select().from(call).orderBy(asc(call.id));
  expect(calls.map((c) => [c.externalId, c.owner, c.notScorableReason])).toEqual([
    ['house:20018175:0', 'self', null],
    ['house:20018175:1', 'self', 'withdrawn'],
    ['house:20018175:2', 'spouse', null], // another owner: not the withdrawn trade
  ]);
  expect(await changesOf(db)).toEqual([
    { callId: calls[1].id, field: 'not_scorable_reason', oldValue: null, newValue: 'withdrawn', reason: 'Withdrawn by filing 20021509' },
  ]);
  expect(await db.select().from(draft)).toEqual([]);

  const first = await stored(db);
  expect(await importCongress(db, window, site.deps)).toEqual(summary({ filings: 2, alreadyImported: 2 }));
  expect(await stored(db)).toEqual(first);
});

it('a deleted row that matches no call → draft reason unmatched_withdrawal, and no call', async () => {
  const { db, member, assets } = await setup();
  const site = clerk([{ docId: '20021509', year: 2022, filingDate: '2022-08-13' }]);
  expect(await importCongress(db, { from: '2022-01-01', to: '2022-12-31' }, site.deps)).toEqual(
    summary({ filings: 1, drafts: 1, draftReasons: { unmatched_withdrawal: 1 } }),
  );
  expect(await db.select().from(call)).toEqual([]);
  expect(await db.select().from(draft)).toMatchObject([
    {
      kind: 'call',
      reason: 'unmatched_withdrawal',
      externalId: 'house:20021509:0',
      personId: member.id,
      assetId: assets.ABT,
      direction: 'bullish',
      tradeDate: '2021-01-05',
      agentNotes: 'This row withdraws a trade reported earlier; it reports no new trade.',
    },
  ]);
});

it('a call already withdrawn is not withdrawn again: the next deleted row takes the next match, then none', async () => {
  const { db } = await setup();
  const deleted = { ...ABT_BUY, status: 'deleted' } as const;
  const site = clerk(
    [
      { docId: '20018175', year: 2021, filingDate: '2021-02-13' },
      { docId: '20030019', year: 2021, filingDate: '2021-03-01' },
      { docId: '20030020', year: 2021, filingDate: '2021-03-02' },
    ],
    { '20018175': filingOf([ABT_BUY, ABT_BUY]), '20030019': filingOf([deleted]), '20030020': filingOf([deleted, deleted]) },
  );
  expect(await importCongress(db, { from: '2021-01-01', to: '2021-12-31' }, site.deps)).toEqual(
    summary({ filings: 3, calls: 2, withdrawn: 2, drafts: 1, draftReasons: { unmatched_withdrawal: 1 } }),
  );
  expect((await changesOf(db)).map((c) => [c.callId, c.newValue, c.reason])).toEqual([
    [2, 'withdrawn', 'Withdrawn by filing 20030019'],
    [1, 'withdrawn', 'Withdrawn by filing 20030020'],
  ]);
  expect((await db.select().from(draft)).map((d) => [d.externalId, d.reason])).toEqual([['house:20030020:1', 'unmatched_withdrawal']]);
});

it('amended and deleted rows that need review say so in their drafts, and a deleted one is never a new trade', async () => {
  const { db } = await setup();
  const unknown = { assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR' };
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], {
    '20030001': filingOf([{ ...unknown, status: 'amended' }, { ...unknown, status: 'deleted' }]),
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, drafts: 2, draftReasons: { unresolved_asset: 1, unmatched_withdrawal: 1 } }),
  );
  expect((await db.select().from(draft).orderBy(asc(draft.id))).map((d) => [d.externalId, d.reason, d.agentNotes])).toEqual([
    ['house:20030001:0', 'unresolved_asset', 'This row amends a row reported earlier.'],
    [
      'house:20030001:1',
      'unmatched_withdrawal',
      'This row withdraws a trade reported earlier; it reports no new trade. Not matched to a call: unresolved_asset.',
    ],
  ]);
  expect(await db.select().from(call)).toEqual([]);
});

it('rows of a filer who matches no member → one draft per row with reason unmatched_member', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05', last: 'Nobody', first: 'Alex', stateDst: 'TX07' }], {
    '20030001': filingOf([{}, MSFT_SALE, { assetTypeCode: 'GS' }]),
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, skipped: { bond: 1 }, drafts: 2, draftReasons: { unmatched_member: 2 } }),
  );
  expect(await db.select().from(call)).toEqual([]);
  expect(await db.select().from(draft)).toMatchObject([
    { kind: 'call', reason: 'unmatched_member', externalId: 'house:20030001:0', personId: null, direction: 'bullish' },
    { kind: 'call', reason: 'unmatched_member', externalId: 'house:20030001:1', personId: null, direction: 'bearish' },
  ]);
});

it('matches the filer serving on the filing date, else on the trade date', async () => {
  const { db } = await setup();
  const [former] = await db
    .insert(person)
    .values({ slug: 'lee-former-f000001', name: 'Lee Former', group: 'congress', bioguideId: 'F000001', names: { first: 'Lee', last: 'Former' }, terms: [term('2019-01-03', '2024-05-31', 30)] })
    .returning();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05', last: 'Former', first: 'Lee', stateDst: 'CA30' }], {
    '20030001': filingOf([{}]), // traded on 2024-05-14, in office; filed after leaving
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, calls: 1 }));
  expect((await db.select().from(call))[0].personId).toBe(former.id);
});

it('a filing only the search lists has no filing date: the latest notification date stands in, and is counted', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: null },
      { docId: '20030010', year: 2024, filingDate: null },
    ],
    {
      '20030001': filingOf([{ notifiedDate: '2024-06-03' }, { ...MSFT_SALE, notifiedDate: '2024-06-10' }]),
      // no notification dates either: the latest trade date
      '20030010': filingOf([{ ...MSFT_SALE, notifiedDate: null, tradeDate: '2024-05-16' }, { notifiedDate: null }]),
    },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 2, calls: 4, filingDateEstimated: 2 }));
  const rows = await callsWithSources(db);
  expect(rows.map((r) => [r.call.externalId, r.source.publishedAt])).toEqual([
    ['house:20030001:0', noon('2024-06-10')],
    ['house:20030001:1', noon('2024-06-10')],
    ['house:20030010:0', noon('2024-05-16')],
    ['house:20030010:1', noon('2024-05-16')],
  ]);
});

it('imports the filings filed in the window; an undated one by the year it is listed under', async () => {
  const { db } = await setup();
  const one = filingOf([{ tradeDate: '2023-12-20', notifiedDate: '2023-12-28' }]);
  const site = clerk(
    [
      { docId: '20030011', year: 2023, filingDate: '2024-01-05' }, // listed under the year before
      { docId: '20030012', year: 2024, filingDate: '2024-01-31' }, // the window's last day
      { docId: '20030013', year: 2024, filingDate: '2024-02-01' }, // after the window
      { docId: '20030014', year: 2023, filingDate: '2023-12-31' }, // before it
      { docId: '20030015', year: 2023, filingDate: null }, // undated, listed under another year
      { docId: '20030016', year: 2024, filingDate: null }, // undated, listed under the window's year
    ],
    { '20030011': one, '20030012': one, '20030013': one, '20030014': one, '20030015': one, '20030016': one },
  );
  expect(await importCongress(db, { from: '2024-01-01', to: '2024-01-31' }, site.deps)).toEqual(
    summary({ filings: 3, calls: 3, filingDateEstimated: 1 }),
  );
  expect((await db.select().from(call).orderBy(asc(call.id))).map((c) => c.externalId)).toEqual([
    'house:20030011:0', // in filing-date order, the undated one last
    'house:20030012:0',
    'house:20030016:0',
  ]);
});

it('a filing whose rows are all skipped is counted, and neither archived nor stored', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20034315', year: 2026, filingDate: '2026-02-10' }]); // the saved filing: one Treasury note
  expect(await importCongress(db, { from: '2026-02-01', to: '2026-02-28' }, site.deps)).toEqual(
    summary({ filings: 1, skipped: { bond: 1 } }),
  );
  expect(site.archive).not.toHaveBeenCalled();
  expect(await stored(db)).toEqual({ calls: [], drafts: [], sources: [], changes: [] });
});

it('a filing whose rows are skipped only once the asset table is asked is not archived either', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], {
    '20030001': filingOf([{ ...NWHR_BUY, assetTypeCode: 'OT' }, { assetTypeCode: 'GS' }]),
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, skipped: { other_asset_type: 1, bond: 1 } }));
  expect(site.archive).not.toHaveBeenCalled();
  expect(await stored(db)).toEqual({ calls: [], drafts: [], sources: [], changes: [] });
});

it('a filing that fails while it is being stored leaves nothing of itself behind, and stops the import', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030017', year: 2024, filingDate: '2024-06-06' },
      { docId: '20030018', year: 2024, filingDate: '2024-06-07' },
    ],
    {
      '20030001': filingOf([{ tradeDate: '2024-05-20' }]), // Apple, bought on 20 May
      // Apple bought on 14 May (its call goes before the stored one in their thread), a Microsoft sale (a new
      // thread), then a row whose draft the database refuses
      '20030017': filingOf([{}, MSFT_SALE, NWHR_BUY]),
      '20030018': filingOf([{}]),
    },
  );
  await db.execute(sql`alter table draft add constraint refuse_one_row check (external_id <> 'house:20030017:2')`);
  await expect(importCongress(db, Y2024, site.deps)).rejects.toMatchObject({
    cause: { message: expect.stringContaining('refuse_one_row') },
  });

  // the two calls stored before the failing row are gone, with their sources, the new thread and the link
  const after = await stored(db);
  expect(after.calls.map((c) => [c.externalId, c.previousCallId])).toEqual([['house:20030001:0', null]]); // the filing before it stays
  expect(after.sources.map((s) => s.url)).toEqual([pdfUrl(2024, '20030001')]);
  expect(await db.select().from(thread)).toHaveLength(1);
  expect(after.drafts).toEqual([]);
  expect(after.changes).toEqual([]);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toHaveLength(2); // the filing after it was never read
});

it('a download that keeps failing stops the import with the reason', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], { '20030001': filingOf([{}]) });
  const working = site.fetchImpl.getMockImplementation()!;
  site.fetchImpl.mockImplementation(async (input, init) =>
    String(input).endsWith('.pdf') ? new Response('down for maintenance', { status: 503 }) : working(input, init),
  );
  await expect(importCongress(db, Y2024, site.deps)).rejects.toThrow('House Clerk request for PTR 20030001 failed: HTTP 503');
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toHaveLength(4); // retried with backoff
  expect(await stored(db)).toEqual({ calls: [], drafts: [], sources: [], changes: [] });
});

it('the Senate is not available yet: asking for it fails before any request', async () => {
  const { db } = await setup();
  const site = clerk([]);
  await expect(importCongress(db, { ...Y2024, chambers: ['house', 'senate'] }, site.deps)).rejects.toThrow(
    'Senate import is not available yet',
  );
  expect(site.fetchImpl).not.toHaveBeenCalled();
});

it('refuses a window that is no pair of dates in order', async () => {
  const { db } = await setup();
  const site = clerk([]);
  await expect(importCongress(db, { from: '2024-02-01', to: '2024-01-31' }, site.deps)).rejects.toThrow('from 2024-02-01 is after to 2024-01-31');
  await expect(importCongress(db, { from: '1/1/2024', to: '2024-01-31' }, site.deps)).rejects.toThrow('from must be a date as YYYY-MM-DD');
  expect(site.fetchImpl).not.toHaveBeenCalled();
});

it('a listed filing whose PDF is gone → one unparsed_filing draft with reason pdf_missing, and the import goes on', async () => {
  const { db, member } = await setup();
  const site = clerk(
    [
      { docId: '20030021', year: 2024, filingDate: '2024-06-03' },
      { docId: '20030022', year: 2024, filingDate: '2024-06-04' },
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
    ],
    { '20030021': 404, '20030022': 410, '20030001': filingOf([{}]) },
  );
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 3, calls: 1, drafts: 2, draftReasons: { pdf_missing: 2 } }),
  );
  const drafts = await db.select().from(draft).innerJoin(source, eq(source.id, draft.sourceId)).orderBy(asc(draft.id));
  expect(drafts.map((d) => d.draft)).toMatchObject([
    {
      kind: 'unparsed_filing',
      reason: 'pdf_missing',
      status: 'pending',
      confidence: 'low',
      externalId: 'house:20030021',
      personId: member.id,
      agentNotes: 'House Clerk request for PTR 20030021 failed: HTTP 404 Not Found\nListed filer: Sample, Dana (CA12), filing year 2024.',
    },
    { kind: 'unparsed_filing', reason: 'pdf_missing', externalId: 'house:20030022' },
  ]);
  // nothing to capture: the draft's source is the filing's link, with no archived copy
  expect(drafts[0].source).toMatchObject({ url: pdfUrl(2024, '20030021'), archivedUrl: null, outlet: OUTLET, publishedAt: noon('2024-06-03') });
  expect(site.archive.mock.calls).toEqual([[pdfUrl(2024, '20030001')]]);
  expect((await db.select().from(call)).map((c) => c.externalId)).toEqual(['house:20030001:0']);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toHaveLength(3); // a missing PDF is asked for once

  // the draft marks the filing as handled: the next run does not ask for it again
  const first = await stored(db);
  site.fetchImpl.mockClear();
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 3, alreadyImported: 3 }));
  expect(await stored(db)).toEqual(first);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toEqual([]);
});

async function addStock(db: Db, ticker: string, type: 'stock' | 'crypto' = 'stock') {
  const [row] = await db.insert(asset).values({ ticker, name: `Nowhere ${ticker} Inc.`, type }).returning();
  await db.insert(assetTicker).values({ assetId: row.id, ticker });
  return row.id;
}

it('a row drafted for an unknown ticker is read again on a rerun: once the asset is known it is a call and the draft is discarded', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], {
    // a call, a row with an unknown ticker, and a row dated after the filing (a draft no rerun retries)
    '20030001': filingOf([{}, NWHR_BUY, { ...MSFT_SALE, tradeDate: '2024-06-20' }]),
  });
  const url = pdfUrl(2024, '20030001');
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, calls: 1, drafts: 2, draftReasons: { unresolved_asset: 1, bad_date: 1 } }),
  );
  const first = await stored(db);
  site.archive.mockClear();
  site.fetchImpl.mockClear();

  // nothing has changed: the filing is read again (one download, no archiving) and nothing is written
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, retried: 1 }));
  expect(await stored(db)).toEqual(first);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toEqual([`GET ${url}`]);

  const nwhr = await addStock(db, 'NWHR');
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, retried: 1, calls: 1, draftsResolved: 1 }));
  const second = await stored(db);
  expect(second.calls.map((c) => [c.externalId, c.assetId, c.direction])).toEqual([
    ['house:20030001:0', expect.any(Number), 'bullish'],
    ['house:20030001:1', nwhr, 'bullish'],
  ]);
  const newCall = second.calls[1];
  // the new call rests on the archived copy the first run made
  expect(second.sources.find((s) => s.id === newCall.sourceId)).toMatchObject({ url, archivedUrl: snapshot(url), publishedAt: noon('2024-06-05') });
  expect(site.archive).not.toHaveBeenCalled();
  expect(second.drafts.map((d) => [d.externalId, d.reason, d.status, d.agentNotes])).toEqual([
    ['house:20030001:1', 'unresolved_asset', 'discarded', `Resolved on a rerun of the import: stored as call ${newCall.id}.`],
    ['house:20030001:2', 'bad_date', 'pending', null],
  ]);
  // nothing else changed: the first call, the other draft and the sources of the first run are as they were
  expect(second.calls[0]).toEqual(first.calls[0]);
  expect(second.drafts[1]).toEqual(first.drafts[1]);
  expect(second.sources.slice(0, first.sources.length)).toEqual(first.sources);
  expect(second.sources).toHaveLength(first.sources.length + 1);
  expect(second.changes).toEqual([]);

  // a third run finds nothing left to retry: no download, nothing written
  site.fetchImpl.mockClear();
  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, alreadyImported: 1 }));
  expect(await stored(db)).toEqual(second);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toEqual([]);
});

it('rows drafted for an unmatched filer are read again once the member is known; a draft that still drafts keeps its place, with its new reason', async () => {
  const { db, assets } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05', last: 'Newcomer', first: 'Robin', stateDst: 'TX07' }], {
    '20030001': filingOf([{}, NWHR_BUY]),
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, drafts: 2, draftReasons: { unmatched_member: 2 } }),
  );
  const [newcomer] = await db
    .insert(person)
    .values({
      slug: 'robin-newcomer-n000001',
      name: 'Robin Newcomer',
      group: 'congress',
      bioguideId: 'N000001',
      names: { first: 'Robin', last: 'Newcomer' },
      terms: [{ chamber: 'house', state: 'TX', district: 7, start: '2023-01-03', end: '2027-01-03' }],
    })
    .returning();

  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, retried: 1, calls: 1, draftsResolved: 1 }));
  const calls = await db.select().from(call);
  expect(calls.map((c) => [c.externalId, c.personId, c.assetId])).toEqual([['house:20030001:0', newcomer.id, assets.AAPL]]);
  expect((await db.select().from(draft).orderBy(asc(draft.id))).map((d) => [d.externalId, d.reason, d.status, d.personId])).toEqual([
    ['house:20030001:0', 'unmatched_member', 'discarded', null],
    ['house:20030001:1', 'unresolved_asset', 'pending', newcomer.id], // the filer is known now; the ticker still is not
  ]);
  expect(await db.select().from(draft)).toHaveLength(2); // no second draft for the row that still drafts
});

it('a retried row that the asset table now says is no stock is skipped, and its draft discarded', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], { '20030001': filingOf([NWHR_BUY]) });
  await importCongress(db, Y2024, site.deps);
  await addStock(db, 'NWHR', 'crypto');

  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, retried: 1, skipped: { crypto: 1 }, draftsResolved: 1 }),
  );
  expect(await db.select().from(call)).toEqual([]);
  expect((await db.select().from(draft)).map((d) => [d.status, d.agentNotes])).toEqual([
    ['discarded', 'On a rerun of the import the row was skipped: crypto.'],
  ]);
});

it('a retried row that is a stored call already is left alone, and so is its draft', async () => {
  const { db, member } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], { '20030001': filingOf([NWHR_BUY]) });
  await importCongress(db, Y2024, site.deps);
  const nwhr = await addStock(db, 'NWHR');
  // the row was published some other way (a reviewer's approval, say) and its draft was left pending
  await db.insert(call).values({ externalId: 'house:20030001:0', personId: member.id, assetId: nwhr, type: 'trade', direction: 'bullish', tradeDate: '2024-05-14', madeAt: noon('2024-05-14') });
  const first = await stored(db);

  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, retried: 1 }));
  expect(await stored(db)).toEqual(first);
});

it('drafts with another reason or status are never touched: a filing with only such drafts is not read again', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030023', year: 2024, filingDate: '2024-06-06' },
    ],
    {
      '20030001': filingOf([NWHR_BUY]), // unresolved_asset, then rejected by a reviewer
      '20030023': filingOf([{ assetTypeCode: 'OP', option: null, ...NWHR_BUY }]), // unclear_option: for a person only
    },
  );
  await importCongress(db, Y2024, site.deps);
  await db.update(draft).set({ status: 'rejected' }).where(eq(draft.externalId, 'house:20030001:0'));
  await addStock(db, 'NWHR');
  const first = await stored(db);
  site.fetchImpl.mockClear();

  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 2, alreadyImported: 2 }));
  expect(await stored(db)).toEqual(first);
  expect(site.requests().filter((r) => r.endsWith('.pdf'))).toEqual([]);
});

it('waits at least 5 seconds between two Save Page Now captures', async () => {
  const { db } = await setup();
  const site = clerk([
    { docId: '8216060', year: 2014, filingDate: '2014-07-23' }, // paper filings: no PDF is downloaded, each is archived
    { docId: '8216061', year: 2014, filingDate: '2014-07-24' },
    { docId: '8216062', year: 2014, filingDate: '2014-07-25' },
  ]);
  await importCongress(db, { from: '2014-07-01', to: '2014-07-31' }, site.deps);
  expect(site.archive).toHaveBeenCalledTimes(3);
  // the two listings (1 s between the Clerk's requests), then a pause before the second and third capture
  expect(site.pauses).toEqual([1000, 1000, 1000, 5000, 5000]);
});

it('a filing that cannot be archived is not stored and is counted; the import goes on, and a later run stores it', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030024', year: 2024, filingDate: '2024-06-06' },
      { docId: '8216060', year: 2024, filingDate: '2024-06-07' }, // a paper filing
      { docId: '20030025', year: 2024, filingDate: '2024-06-08' },
    ],
    { '20030001': filingOf([{}]), '20030024': filingOf([MSFT_SALE, { assetTypeCode: 'GS' }]), '20030025': filingOf([{}]) },
  );
  const down = (docId: string) => async (url: string) => {
    if (url.includes(docId)) throw new Error(`Save Page Now failed for ${url}: HTTP 429`);
    return snapshot(url);
  };
  site.archive.mockImplementation(down('20030024'));
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({
      filings: 4,
      archiveFailed: 1,
      // named, not only counted: after 14 days nobody could tell which filing was never imported
      archiveFailedFilings: [{ docId: '20030024', url: 'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2024/20030024.pdf' }],
      calls: 2,
      drafts: 1,
      draftReasons: { scanned: 1 },
    }), // its bond row is not counted either
  );
  expect((await db.select().from(call).orderBy(asc(call.id))).map((c) => c.externalId)).toEqual(['house:20030001:0', 'house:20030025:0']);

  // Save Page Now answers again: the next run stores the filing that was left out
  site.archive.mockImplementation(async (url) => snapshot(url));
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 4, alreadyImported: 3, calls: 1, skipped: { bond: 1 } }),
  );
  expect((await db.select().from(call).orderBy(asc(call.id))).map((c) => c.externalId)).toEqual([
    'house:20030001:0',
    'house:20030025:0',
    'house:20030024:0',
  ]);
});

it('three filings in a row that cannot be archived stop the run: Save Page Now is down', async () => {
  const { db } = await setup();
  const one = filingOf([{}]);
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-01' },
      { docId: '20030026', year: 2024, filingDate: '2024-06-02' },
      { docId: '20030027', year: 2024, filingDate: '2024-06-03' },
      { docId: '20030028', year: 2024, filingDate: '2024-06-04' },
      { docId: '8216060', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030029', year: 2024, filingDate: '2024-06-06' },
      { docId: '20030030', year: 2024, filingDate: '2024-06-07' },
    ],
    { '20030001': one, '20030026': one, '20030027': one, '20030028': one, '20030029': one, '20030030': one },
  );
  // one failure, a success (the count starts again), then three failures: two filings and a scan
  const failing = ['20030001', '20030027', '20030028', '8216060'];
  site.archive.mockImplementation(async (url) => {
    if (failing.some((docId) => url.includes(docId))) throw new Error(`Save Page Now failed for ${url}: HTTP 503`);
    return snapshot(url);
  });
  await expect(importCongress(db, Y2024, site.deps)).rejects.toThrow(
    'Save Page Now failed for 3 filings in a row (last: Save Page Now failed for https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2024/8216060.pdf: HTTP 503). Nothing of them was stored; run the import again later. Filings left unstored so far: 20030001, 20030027, 20030028, 8216060.',
  );
  expect(site.archive).toHaveBeenCalledTimes(5); // the filings after the third failure are not tried
  expect((await db.select().from(call)).map((c) => c.externalId)).toEqual(['house:20030026:0']);
  expect(await db.select().from(draft)).toEqual([]);
});

it('among several matches a deleted or amended row prefers the call with its own disclosed range', async () => {
  const { db } = await setup();
  const larger = { ...ABT_BUY, amountRange: '$15,001 - $50,000' };
  const site = clerk(
    [
      { docId: '20018175', year: 2021, filingDate: '2021-02-13' },
      { docId: '20030031', year: 2021, filingDate: '2021-03-01' },
      { docId: '20030032', year: 2021, filingDate: '2021-03-02' },
    ],
    {
      '20018175': filingOf([ABT_BUY, larger, larger, ABT_BUY]), // two trades of each range on one day
      '20030031': filingOf([{ ...larger, status: 'deleted' }]),
      '20030032': filingOf([{ ...larger, status: 'amended' }, { ...ABT_BUY, amountRange: '$50,001 - $100,000', status: 'amended' }]),
    },
  );
  expect(await importCongress(db, { from: '2021-01-01', to: '2021-12-31' }, site.deps)).toEqual(
    summary({ filings: 3, calls: 4, withdrawn: 1, amended: 2 }),
  );
  const rows = await callsWithSources(db);
  expect(rows.map((r) => [r.call.externalId, r.call.amountRange, r.call.notScorableReason, r.source.url.slice(-12)])).toEqual([
    ['house:20018175:0', '$1,001 - $15,000', null, '20018175.pdf'],
    ['house:20018175:1', '$15,001 - $50,000', null, '20030032.pdf'], // amended by the row with its range: the other is withdrawn
    ['house:20018175:2', '$15,001 - $50,000', 'withdrawn', '20018175.pdf'], // the newest of the two with the deleted row's range, not the newest call
    ['house:20018175:3', '$50,001 - $100,000', null, '20030032.pdf'], // no call has the new range: the newest match
  ]);
});

it('a row whose external id is a taken-down call inserts nothing on a rerun', async () => {
  const { db } = await setup();
  const site = clerk([{ docId: '20023441', year: 2023, filingDate: '2023-08-08' }]);
  const window = { from: '2023-08-01', to: '2023-08-31' };
  await importCongress(db, window, site.deps);
  for (const c of await db.select().from(call).orderBy(asc(call.id))) await takeDownCall(db, c.id, 'Taken down for the test.');
  const first = await stored(db);
  site.archive.mockClear();

  expect(await importCongress(db, window, site.deps)).toEqual(summary({ filings: 1, alreadyImported: 1 }));
  expect(await stored(db)).toEqual(first);
  expect(first.calls).toHaveLength(3);
  expect(site.archive).not.toHaveBeenCalled();
});

it('an amended row whose only match is a taken-down call becomes a draft and changes nothing', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030002', year: 2024, filingDate: '2024-07-01' },
    ],
    {
      '20030001': filingOf([{}]),
      '20030002': filingOf([{ status: 'amended', amountRange: '$15,001 - $50,000', rowText: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $15,001 - $50,000' }]),
    },
  );
  await importCongress(db, { from: '2024-06-01', to: '2024-06-30' }, site.deps);
  const [apple] = await db.select().from(call);
  await takeDownCall(db, apple.id, 'Wrong filer.');
  const before = await stored(db);

  expect(await importCongress(db, { from: '2024-07-01', to: '2024-07-31' }, site.deps)).toEqual(
    summary({ filings: 1, drafts: 1, draftReasons: { matches_taken_down_call: 1 } }),
  );
  const after = await stored(db);
  expect(after.calls).toEqual(before.calls); // no new call, and the taken-down one is as it was
  expect(after.changes).toEqual(before.changes);
  expect(after.sources.slice(0, before.sources.length)).toEqual(before.sources);
  expect(after.drafts).toMatchObject([{ reason: 'matches_taken_down_call', externalId: 'house:20030002:0', status: 'pending' }]);
});

it('a deleted row whose only match is a taken-down call becomes a draft and withdraws nothing', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20018175', year: 2021, filingDate: '2021-02-13' },
      { docId: '20021509', year: 2022, filingDate: '2022-08-13' }, // the saved filing: one Deleted Abbott purchase
    ],
    { '20018175': filingOf([ABT_BUY]) },
  );
  await importCongress(db, { from: '2021-01-01', to: '2021-12-31' }, site.deps);
  const [abbott] = await db.select().from(call);
  await takeDownCall(db, abbott.id, 'Wrong filer.');
  const before = await stored(db);

  expect(await importCongress(db, { from: '2022-01-01', to: '2022-12-31' }, site.deps)).toEqual(
    summary({ filings: 1, drafts: 1, draftReasons: { matches_taken_down_call: 1 } }),
  );
  const after = await stored(db);
  expect(after.calls).toEqual(before.calls);
  expect(after.changes).toEqual(before.changes);
  expect(after.drafts).toMatchObject([{ reason: 'matches_taken_down_call', externalId: 'house:20021509:0' }]);
});

it('row by row: a pending row whose external id is a taken-down call inserts nothing, and the other rows are imported', async () => {
  const { db, member, assets } = await setup();
  const site = clerk([{ docId: '20030001', year: 2024, filingDate: '2024-06-05' }], {
    '20030001': filingOf([{}, NWHR_BUY, NWHR_BUY]), // rows 1 and 2 wait for an unknown ticker
  });
  expect(await importCongress(db, Y2024, site.deps)).toEqual(
    summary({ filings: 1, calls: 1, drafts: 2, draftReasons: { unresolved_asset: 2 } }),
  );
  // Row 1 became a call by another route, and a reviewer took it down.
  const downId = await insertCall(db, {
    personId: member.id,
    assetId: assets.AAPL,
    type: 'trade',
    direction: 'bullish',
    madeAt: noon('2024-05-14'),
    tradeDate: '2024-05-14',
    externalId: 'house:20030001:1',
    source: { url: pdfUrl(2024, '20030001'), archivedUrl: snapshot(pdfUrl(2024, '20030001')), outlet: OUTLET, publishedAt: noon('2024-06-05'), excerpt: 'Nowhere Holdings (NWHR) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000' },
  });
  await takeDownCall(db, downId, 'Wrong filer.');
  const before = await stored(db);
  await addStock(db, 'NWHR');

  expect(await importCongress(db, Y2024, site.deps)).toEqual(summary({ filings: 1, retried: 1, calls: 1, draftsResolved: 1 }));
  const after = await stored(db);
  expect(after.calls.map((c) => c.externalId)).toEqual(['house:20030001:0', 'house:20030001:1', 'house:20030001:2']);
  expect(after.calls[1]).toEqual(before.calls[1]); // the taken-down call is as it was
  expect(after.drafts.map((d) => [d.externalId, d.status])).toEqual([
    ['house:20030001:1', 'pending'], // left for a person
    ['house:20030001:2', 'discarded'],
  ]);
});
