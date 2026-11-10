import { readFileSync } from 'node:fs';
import path from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { describe, expect, test, vi } from 'vitest';
import { listHouseFilings, parseHousePtr, parseHousePtrText, type TextItem } from '../../src/congress/house';
import type { ParsedFiling } from '../../src/congress/types';

const FIXTURES = path.join(__dirname, '../fixtures/congress/house');
const fixture = (name: string) => new Uint8Array(readFileSync(path.join(FIXTURES, name)));
const sample = (name: string) => readFileSync(path.join(FIXTURES, name), 'utf8');
const expectedFiling = (docId: string): ParsedFiling => JSON.parse(sample(`${docId}.expected.json`));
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

/** One row of a made-up PTR; a field left out takes the value of an ordinary purchase. */
type RowSpec = {
  owner?: string;
  asset?: string;
  type?: string;
  date?: string;
  notified?: string;
  amount?: string;
  details?: string[];
};

/**
 * The text layer of a made-up one-page PTR, laid out like layout C (the positions are those of 20021509):
 * the filer, the table header, the rows with their detail lines, the footnote and the certification.
 */
function ptrText(rows: RowSpec[], { table = true } = {}): TextItem[][] {
  const at = (x: number, y: number, text: string): TextItem => ({ text, x, right: x + text.length * 4.5, y });
  const items = [at(22, 594, 'Name:'), at(99, 594, 'Hon. Made Up'), at(22, 578, 'Status:'), at(99, 578, 'Member')];
  if (table) {
    const header: [number, string][] = [
      [25, 'ID'],
      [83, 'Owner'],
      [122, 'Asset'],
      [268, 'Transaction'],
      [333, 'Date'],
      [388, 'Notification'],
      [452, 'Amount'],
      [527, 'Cap.'],
    ];
    items.push(...header.map(([x, text]) => at(x, 503, text)));
    items.push(at(268, 492, 'Type'), at(388, 492, 'Date'), at(527, 492, 'Gains >'), at(527, 481, '$200?'));
  }
  let y = 459;
  for (const row of rows) {
    const r = {
      owner: '',
      asset: 'Apple Inc. (AAPL) [ST]',
      type: 'P',
      date: '01/05/2021',
      notified: '02/08/2021',
      amount: '$1,001 - $15,000',
      details: ['Filing Status: New'],
      ...row,
    };
    if (r.owner) items.push(at(83, y, r.owner));
    items.push(at(122, y, r.asset), at(268, y, r.type), at(333, y, r.date), at(388, y, r.notified), at(452, y, r.amount));
    y -= 8;
    for (const detail of r.details) items.push(at(122, (y -= 13), detail));
    y -= 24;
  }
  items.push(
    at(25, y, '* For the complete list of asset type abbreviations, please visit the asset type codes page.'),
    at(39, y - 30, 'I CERTIFY that the statements I have made on the attached Periodic Transaction Report are true,'),
    at(22, y - 41, 'complete, and correct to the best of my knowledge and belief.'),
    at(22, y - 60, 'Digitally Signed:'),
    at(100, y - 60, 'Hon. Made Up , 08/13/2022'),
  );
  return [items];
}

describe('parseHousePtrText', () => {
  test('reads a made-up text layer like a real one', () => {
    const rows = [{}, { owner: 'sp', type: 's (partial)', details: ['Filing Status: amended'] }];
    expect(parseHousePtrText(ptrText(rows))).toEqual({
      scanned: false,
      amended: true,
      amendsDocId: null,
      trades: [
        {
          owner: 'self',
          assetName: 'Apple Inc. (AAPL)',
          ticker: 'AAPL',
          assetTypeCode: 'ST',
          kind: 'purchase',
          option: null,
          tradeDate: '2021-01-05',
          notifiedDate: '2021-02-08',
          amountRange: '$1,001 - $15,000',
          status: 'new',
          amended: false,
          rowText: 'Apple Inc. (AAPL) [ST] P 01/05/2021 02/08/2021 $1,001 - $15,000',
          rowIndex: 0,
        },
        {
          owner: 'spouse', // codes and statuses are matched whatever their case
          assetName: 'Apple Inc. (AAPL)',
          ticker: 'AAPL',
          assetTypeCode: 'ST',
          kind: 'partial_sale',
          option: null,
          tradeDate: '2021-01-05',
          notifiedDate: '2021-02-08',
          amountRange: '$1,001 - $15,000',
          status: 'amended',
          amended: true,
          rowText: 'sp Apple Inc. (AAPL) [ST] s (partial) 01/05/2021 02/08/2021 $1,001 - $15,000',
          rowIndex: 1,
        },
      ],
    });
  });

  // a filing with a row the parser can't read is never imported with that row dropped or guessed
  test.each<[string, RowSpec, string]>([
    ['an unknown Filing Status', { details: ['Filing Status: Withdrawn'] }, 'row 1: unknown filing status "Withdrawn"'],
    ['no Filing Status line', { details: ['Subholding Of: Trust 1'] }, 'row 1: no filing status'],
    ['an unknown transaction type', { type: 'X' }, 'row 1: unknown transaction type "X"'],
    ['a date that is no real date', { date: '02/30/2021' }, 'row 1: unreadable dates "02/30/2021 02/08/2021"'],
    ['an unreadable notification date', { notified: '2021-02-08' }, 'row 1: unreadable dates "01/05/2021 2021-02-08"'],
    ['an owner code that is not SP, JT or DC', { owner: 'XX' }, 'row 1: unknown owner code "XX"'],
    ['an owner written out', { owner: 'Spouse' }, 'row 1: unknown owner code "Spouse"'],
  ])('throws on %s, naming the row and the problem', (_what, bad, message) => {
    expect(() => parseHousePtrText(ptrText([{}, bad]))).toThrow(message);
  });

  test('throws on a transactions table with no rows', () => {
    expect(() => parseHousePtrText(ptrText([]))).toThrow('the transactions table has no rows');
  });

  test('throws on text with no transactions table', () => {
    expect(() => parseHousePtrText(ptrText([], { table: false }))).toThrow('the text has no transactions table');
  });

  test.each([
    ['names both sides', ['Filing Status: New', 'Description: Straddle of 5 calls and 5 puts, strike $440']],
    ['names neither side', ['Filing Status: New', 'Description: Strike price $440, expires 1/19/2024']],
    ['is missing', ['Filing Status: New']],
  ])('an [OP] row whose Description %s is returned as an option row with no option', (_what, details) => {
    const [row] = parseHousePtrText(ptrText([{ asset: 'SPDR S&P 500 (SPY) [OP]', details }])).trades;
    expect(row).toMatchObject({ assetTypeCode: 'OP', option: null, ticker: 'SPY', kind: 'purchase' });
  });
});

/**
 * A stand-in for the Clerk's site: the year's ZIP index and search page come from trimmed copies of the real
 * files. Anything else is a 404.
 */
function clerkSite(year: number, search = sample(`search-${year}.sample.html`)) {
  const zip = zipSync({
    [`${year}FD.txt`]: strToU8('the same index as tab-separated text'),
    [`${year}FD.xml`]: fixture(`${year}FD.sample.xml`),
  });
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
  test('merges the ZIP index with the search: a PTR the ZIP lacks comes from the search, with no filing date', async () => {
    // the sample index leaves out two of the search's 2019 PTRs, as a ZIP build that lags or was cut short does
    const fetchImpl = clerkSite(2019);
    const pauses: number[] = [];
    const refs = await listHouseFilings(2019, fetchImpl, async (ms) => {
      pauses.push(ms);
    });
    expect(refs).toEqual([
      // in both lists: the index's fields. Its termination report (FilingType T) is no PTR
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
      // only in the search, which has no filing date; the name comes without its title
      {
        docId: '20012572',
        last: 'Phillips',
        first: 'Dean',
        stateDst: 'MN03',
        filingDate: null,
        year: 2019,
        amendment: false,
        url: pdfUrl(2019, '20012572'),
      },
      {
        docId: '20010972',
        last: 'Smith',
        first: 'Lamar',
        stateDst: 'TX21', // the search's office "Former Member (TX21)"
        filingDate: null,
        year: 2019,
        amendment: false,
        url: pdfUrl(2019, '20010972'),
      },
    ]);
    // one request a second: the ZIP, a pause, then the search form
    expect(requestsOf(fetchImpl)).toEqual([
      ['GET', `${SITE}/public_disc/financial-pdfs/2019FD.zip`],
      ['POST', `${SITE}/FinancialDisclosure/ViewMemberSearchResult`],
    ]);
    expect(pauses).toEqual([1000]);
  });

  test('2013, whose PTRs are nearly all missing from the ZIP: no duplicates, amendments marked by the search', async () => {
    // the real 2013 index holds 8 PTRs (filed in 2014) and the search 786
    const refs = await listHouseFilings(2013, clerkSite(2013), async () => {});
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
      // only in the search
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
  });

  test("a PTR in both lists keeps the index's fields and takes the search's PTR Amendment label", async () => {
    // No real filing is both in a ZIP and labelled an amendment so far, so the sample search page is changed
    // here: its last row, Scott's 8216060, becomes a PTR Amendment.
    const page = sample('search-2013.sample.html');
    const last = page.lastIndexOf('PTR Original');
    const search = `${page.slice(0, last)}PTR Amendment${page.slice(last + 'PTR Original'.length)}`;
    const refs = await listHouseFilings(2013, clerkSite(2013, search), async () => {});
    expect(refs.map((r) => [r.docId, r.amendment])).toEqual([
      ['8214491', false],
      ['8216060', true],
      ['2001518', false],
      ['2003003', true],
    ]);
    expect(refs[1]).toEqual({
      docId: '8216060',
      last: 'Scott',
      first: 'Robert C. "Bobby"',
      stateDst: 'VA03',
      filingDate: '2014-07-23',
      year: 2013,
      amendment: true,
      url: pdfUrl(2013, '8216060'),
    });
  });

  test('every request names the project in its User-Agent', async () => {
    const fetchImpl = clerkSite(2019);
    await listHouseFilings(2019, fetchImpl, async () => {});
    expect(fetchImpl.mock.calls.map(([, init]) => new Headers(init?.headers).get('user-agent'))).toEqual([
      'dealflow-research/0.1',
      'dealflow-research/0.1',
    ]);
  });
});
