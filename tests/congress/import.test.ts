import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq } from 'drizzle-orm';
import { strFromU8, strToU8, zipSync } from 'fflate';
import { expect, it, vi } from 'vitest';
import { parseHousePtr } from '../../src/congress/house';
import { importCongress, type ImportDeps, type ImportSummary } from '../../src/congress/import';
import type { ParsedFiling } from '../../src/congress/types';
import type { Db } from '../../src/db/client';
import { asset, assetTicker, call, changeLog, draft, person, source, type MemberTerm } from '../../src/db/schema';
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
 * made-up filing for it: then the parser stand-in returns that filing (or throws that error).
 */
function clerk(listed: Listed[], made: Record<string, ParsedFiling | Error> = {}) {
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
      return new Response(docId in made ? strToU8(`made-up:${docId}`) : new Uint8Array(readFileSync(path.join(FIXTURES, `${docId}.pdf`))));
    }
    return new Response('Not Found', { status: 404 });
  });
  const parse = async (pdf: Uint8Array) => {
    const madeUp = /^made-up:(\d+)$/.exec(strFromU8(pdf.slice(0, 40)));
    if (!madeUp) return parseHousePtr(pdf);
    const filing = made[madeUp[1]];
    if (filing instanceof Error) throw filing;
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
  calls: 0,
  amended: 0,
  withdrawn: 0,
  skipped: {},
  drafts: 0,
  draftReasons: {},
  filingDateEstimated: 0,
  ...over,
});

const Y2024 = { from: '2024-01-01', to: '2024-12-31' };
const MSFT_SALE = { assetName: 'Microsoft Corporation (MSFT)', ticker: 'MSFT', kind: 'sale', owner: 'spouse', tradeDate: '2024-05-15', rowText: 'SP Microsoft Corporation (MSFT) [ST] S 05/15/2024 06/03/2024 $1,001 - $15,000' } as const;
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
    { '20030003': filingOf([{ assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR', tradeDate: '2023-08-01', notifiedDate: '2023-08-02' }]) },
  );
  const window = { from: '2023-08-01', to: '2023-08-31' };
  expect(await importCongress(db, window, site.deps)).toEqual(
    summary({ filings: 3, calls: 3, skipped: { option_written: 1 }, drafts: 2, draftReasons: { scanned: 1, unresolved_asset: 1 } }),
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

it('a filing that fails while it is being stored leaves nothing of itself behind, and stops the import', async () => {
  const { db } = await setup();
  const site = clerk(
    [
      { docId: '20030001', year: 2024, filingDate: '2024-06-05' },
      { docId: '20030017', year: 2024, filingDate: '2024-06-06' },
      { docId: '20030018', year: 2024, filingDate: '2024-06-07' },
    ],
    {
      '20030001': filingOf([{}]),
      // a draft first (unknown ticker), then a call that insertCall refuses: the archive stand-in gave no web link
      '20030017': filingOf([{ assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR' }, MSFT_SALE]),
      '20030018': filingOf([{}]),
    },
  );
  site.archive.mockImplementation(async (url) => (url.includes('20030017') ? 'not a link' : snapshot(url)));
  await expect(importCongress(db, Y2024, site.deps)).rejects.toThrow('The archived URL must be an http or https link');

  const after = await stored(db);
  expect(after.calls.map((c) => c.externalId)).toEqual(['house:20030001:0']); // the filing before it stays
  expect(after.drafts).toEqual([]);
  expect(after.sources).toHaveLength(1);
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
