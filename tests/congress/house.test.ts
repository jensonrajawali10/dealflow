import { readFileSync } from 'node:fs';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, test, vi } from 'vitest';
import { listHouseFilings, parseHousePtr } from '../../src/congress/house';
import type { ParsedFiling } from '../../src/congress/types';

const FIXTURES = path.join(__dirname, '../fixtures/congress/house');
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(FIXTURES, name)));
const expectedFiling = (docId: string): ParsedFiling =>
  JSON.parse(readFileSync(path.join(FIXTURES, `${docId}.expected.json`), 'utf8'));
const SITE = 'https://disclosures-clerk.house.gov';
const pdfUrl = (year: number, docId: string) => `${SITE}/public_disc/ptr-pdfs/${year}/${docId}.pdf`;

describe('parseHousePtr', () => {
  const FILINGS = [
    ['20005825', 'layout A: joint and spouse rows, bonds with no ticker, unpadded days, case-damaged text'],
    ['20007120', 'layout A: an amended exchange row with a row ID and a blank owner'],
    ['20010021', "layout B: a dependent child's rows, a code alone on a line, wrapped amounts"],
    ['20012572', 'layout B: 15 rows over 3 pages, case-damaged codes, detail lines continued after page breaks'],
    ['20021509', 'layout C: one deleted row with a row ID'],
    ['20023441', 'layout C: a put bought and a put sold, a name over three lines'],
    ['20025207', 'layout C: 32 rows over 4 pages, calls bought and sold, wrapped 7-figure amounts'],
    ['20034315', 'layout C: a Treasury note with its CUSIP where a ticker goes'],
    ['8216060', 'a paper filing scanned as an image: no text layer'],
  ];

  test.each(FILINGS)('%s returns its hand-filled JSON (%s)', async (docId) => {
    expect(await parseHousePtr(fixture(`${docId}.pdf`))).toEqual(expectedFiling(docId));
  });

  test('a scanned filing has no trades', async () => {
    expect(await parseHousePtr(fixture('8216060.pdf'))).toEqual({
      scanned: true,
      trades: [],
      amended: false,
      amendsDocId: null,
    });
  });

  test('a row whose Filing Status is Deleted has status deleted and is not amended, row ID or not', async () => {
    const filing = await parseHousePtr(fixture('20021509.pdf'));
    expect(filing.trades.map((t) => [t.status, t.amended])).toEqual([['deleted', false]]);
    expect(filing.amended).toBe(false);
  });

  test('a row whose Filing Status is Amended has status amended, and so has its filing', async () => {
    const filing = await parseHousePtr(fixture('20007120.pdf'));
    expect(filing.trades.map((t) => [t.status, t.amended])).toEqual([['amended', true]]);
    expect(filing.amended).toBe(true);
    expect(filing.amendsDocId).toBeNull(); // no House PTR names the filing it amends
  });

  test('a parenthesized group that is no ticker, such as a CUSIP, gives no ticker', async () => {
    const [note] = (await parseHousePtr(fixture('20034315.pdf'))).trades;
    expect(note.assetName).toBe('US Treasury Note 3.5% DUE 1/31/30 (91282CGJ4)');
    expect(note.ticker).toBeNull();
  });

  test('across the fixtures it reads every status, owner, kind and option form', async () => {
    const filings = await Promise.all(FILINGS.map(([docId]) => parseHousePtr(fixture(`${docId}.pdf`))));
    const trades = filings.flatMap((filing) => filing.trades);
    const seen = <T>(pick: (t: (typeof trades)[number]) => T) => [...new Set(trades.map(pick))].sort();
    expect(seen((t) => t.status)).toEqual(['amended', 'deleted', 'new']);
    expect(seen((t) => t.owner)).toEqual(['dependent', 'joint', 'self', 'spouse']);
    expect(seen((t) => t.kind)).toEqual(['exchange', 'partial_sale', 'purchase', 'sale']);
    expect(seen((t) => (t.option ? `${t.option.action} ${t.option.side}` : 'none'))).toEqual([
      'buy call',
      'buy put',
      'none',
      'sell call',
      'sell put',
    ]);
    for (const t of trades) expect(t.amended).toBe(t.status === 'amended');
  });
});

/**
 * A stand-in for the Clerk's site: the year's ZIP index and search page come from trimmed copies of the real
 * files. Anything else is a 404.
 */
function clerkSite(year: number) {
  const zip = zipSync({
    [`${year}FD.txt`]: strToU8('the same index as tab-separated text'),
    [`${year}FD.xml`]: fixture(`${year}FD.sample.xml`),
  });
  const search = readFileSync(path.join(FIXTURES, `search-${year}.sample.html`), 'utf8');
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url === `${SITE}/public_disc/financial-pdfs/${year}FD.zip`) return new Response(zip);
    if (url === `${SITE}/FinancialDisclosure/ViewMemberSearchResult` && init?.method === 'POST') {
      return new URLSearchParams(String(init.body)).get('FilingYear') === String(year)
        ? new Response(search)
        : new Response('wrong year', { status: 400 });
    }
    return new Response('Not Found', { status: 404 });
  });
}

const requestsOf = (fetchImpl: ReturnType<typeof clerkSite>) =>
  fetchImpl.mock.calls.map(([input, init]) => [init?.method ?? 'GET', String(input)]);

describe('listHouseFilings', () => {
  test("a year whose PTRs are all in the ZIP: the index's FilingType P entries, and no search", async () => {
    const fetchImpl = clerkSite(2019);
    const pauses: number[] = [];
    const refs = await listHouseFilings(2019, fetchImpl, async (ms) => {
      pauses.push(ms);
    });
    // the index's termination report (FilingType T) is no PTR
    expect(refs).toEqual([
      {
        docId: '20011095',
        last: 'Rothfus',
        first: 'Keith J.',
        stateDst: 'PA12',
        filingDate: '2019-02-04', // "2/4/2019" in the index
        year: 2019,
        amendment: false,
        url: pdfUrl(2019, '20011095'),
      },
    ]);
    expect(requestsOf(fetchImpl)).toEqual([['GET', `${SITE}/public_disc/financial-pdfs/2019FD.zip`]]);
    expect(pauses).toEqual([]);
  });

  test('2013, whose PTRs are missing from the ZIP: the search adds them, with no filing date and no duplicates', async () => {
    // the real 2013 index holds 8 PTRs (filed in 2014) and the search 786
    const fetchImpl = clerkSite(2013);
    const pauses: number[] = [];
    const refs = await listHouseFilings(2013, fetchImpl, async (ms) => {
      pauses.push(ms);
    });
    expect(refs).toEqual([
      // in the index (and in the search too): the index's names, district and filing date
      {
        docId: '8214491',
        last: 'Pelosi',
        first: 'Nancy',
        stateDst: 'CA12',
        filingDate: '2014-04-16',
        year: 2013,
        amendment: false,
        url: pdfUrl(2013, '8214491'),
      },
      {
        docId: '8216060',
        last: 'Scott',
        first: 'Robert C. "Bobby"',
        stateDst: 'VA03',
        filingDate: '2014-07-23',
        year: 2013,
        amendment: false,
        url: pdfUrl(2013, '8216060'),
      },
      // only in the search, which has no filing date; the name comes without its title
      {
        docId: '2001518',
        last: 'ADERHOLT',
        first: 'ROBERT B.',
        stateDst: 'AL04',
        filingDate: null,
        year: 2013,
        amendment: false,
        url: pdfUrl(2013, '2001518'),
      },
      {
        docId: '2003003',
        last: 'BENISHEK',
        first: 'DAN',
        stateDst: 'MI01',
        filingDate: null,
        year: 2013,
        amendment: true, // "PTR Amendment" in the search
        url: pdfUrl(2013, '2003003'),
      },
    ]);
    // the search's waiver and annual report are no PTRs
    expect(new Set(refs.map((r) => r.docId)).size).toBe(refs.length);
    // one request a second: the ZIP, a pause, then the search form
    expect(requestsOf(fetchImpl)).toEqual([
      ['GET', `${SITE}/public_disc/financial-pdfs/2013FD.zip`],
      ['POST', `${SITE}/FinancialDisclosure/ViewMemberSearchResult`],
    ]);
    expect(pauses).toEqual([1000]);
  });

  test('every request names the project in its User-Agent', async () => {
    const fetchImpl = clerkSite(2013);
    await listHouseFilings(2013, fetchImpl, async () => {});
    expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('user-agent'))).toEqual([
      'dealflow-research/0.1',
      'dealflow-research/0.1',
    ]);
  });
});
