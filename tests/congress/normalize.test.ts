import { describe, expect, it } from 'vitest';
import { skipReason, toNewCall, type Filing } from '../../src/congress/normalize';
import type { RawTrade } from '../../src/congress/types';
import { insertCall } from '../../src/core/calls';
import { insertDraft } from '../../src/core/drafts';
import type { AssetType } from '../../src/core/types';
import type { Db } from '../../src/db/client';
import { asset, assetTicker, call, draft, person } from '../../src/db/schema';
import { tradeRow as row } from '../helpers/congress';
import { createTestDb } from '../helpers/db';

const PDF = 'https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2024/20025207.pdf';
const ARCHIVED = `https://web.archive.org/web/20240606120000/${PDF}`;
const OUTLET = 'U.S. House of Representatives, Office of the Clerk';
const filing: Filing = { url: PDF, archivedUrl: ARCHIVED, docId: '20025207', filedOn: '2024-06-05' };

async function addAsset(db: Db, name: string, type: AssetType, ticker?: string): Promise<number> {
  const [row] = await db.insert(asset).values({ name, type, ticker }).returning();
  if (ticker) await db.insert(assetTicker).values({ assetId: row.id, ticker });
  return row.id;
}

async function setup() {
  const db = await createTestDb();
  const [member] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
  const assets = {
    aapl: await addAsset(db, 'Apple Inc.', 'stock', 'AAPL'),
    spy: await addAsset(db, 'SPDR S&P 500 ETF', 'etf', 'SPY'),
    preferred: await addAsset(db, 'Sample Financial Corp. Depositary Shares Series D', 'stock'),
    coin: await addAsset(db, 'Samplecoin', 'crypto', 'SMPC'),
    index: await addAsset(db, 'Sample 500 index', 'index', 'SMPX'),
  };
  return { db, member, assets };
}

/** An option row on the S&P 500 fund. */
const optionRow = (kind: RawTrade['kind'], option: RawTrade['option']): RawTrade =>
  row({ assetName: 'SPDR S&P 500 (SPY)', ticker: 'SPY', assetTypeCode: 'OP', kind, option, rowText: 'SPDR S&P 500 (SPY) [OP]' });

describe('toNewCall', () => {
  it('purchase → bullish trade call; partial sale → bearish; exchange → skip "exchange"', async () => {
    const { db, member, assets } = await setup();
    const purchase = await toNewCall(row({ owner: 'spouse', rowIndex: 3 }), member, filing, db);
    expect(purchase).toEqual({
      call: {
        personId: member.id,
        assetId: assets.aapl,
        type: 'trade',
        direction: 'bullish',
        madeAt: new Date('2024-05-14T16:00:00Z'), // 12:00 in New York on the trade date (ruling R2-4)
        tradeDate: '2024-05-14',
        owner: 'spouse',
        amountRange: '$1,001 - $15,000',
        externalId: 'house:20025207:3',
        source: {
          url: PDF,
          archivedUrl: ARCHIVED,
          outlet: OUTLET,
          publishedAt: new Date('2024-06-05T16:00:00Z'), // the filing date
          excerpt: 'Apple Inc. (AAPL) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000',
        },
      },
    });
    // insertCall takes it as it is
    if (!('call' in purchase)) throw new Error('expected a call');
    await insertCall(db, purchase.call);
    expect(await db.select().from(call)).toHaveLength(1);

    const winter = await toNewCall(row({ tradeDate: '2024-01-10' }), member, filing, db);
    expect(winter).toMatchObject({ call: { madeAt: new Date('2024-01-10T17:00:00Z'), tradeDate: '2024-01-10' } });

    expect(await toNewCall(row({ kind: 'sale' }), member, filing, db)).toMatchObject({ call: { direction: 'bearish' } });
    expect(await toNewCall(row({ kind: 'partial_sale' }), member, filing, db)).toMatchObject({ call: { direction: 'bearish' } });
    expect(await toNewCall(row({ kind: 'exchange' }), member, filing, db)).toEqual({ skip: 'exchange' });
  });

  it('buying a put → bearish on the underlying; selling a call → skip "option_written"', async () => {
    const { db, member, assets } = await setup();
    const call_ = (kind: RawTrade['kind'], option: RawTrade['option']) => toNewCall(optionRow(kind, option), member, filing, db);

    expect(await call_('purchase', { side: 'put', action: 'buy' })).toMatchObject({
      call: { assetId: assets.spy, type: 'trade', direction: 'bearish' },
    });
    expect(await call_('purchase', { side: 'call', action: 'buy' })).toMatchObject({
      call: { assetId: assets.spy, direction: 'bullish' },
    });
    expect(await call_('sale', { side: 'call', action: 'sell' })).toEqual({ skip: 'option_written' });
    expect(await call_('partial_sale', { side: 'put', action: 'sell' })).toEqual({ skip: 'option_written' });
  });

  it('an option row that names no single side is a draft with reason unclear_option, never a stock trade', async () => {
    const { db, member, assets } = await setup();
    for (const kind of ['purchase', 'sale'] as const) {
      const result = await toNewCall(optionRow(kind, null), member, filing, db);
      expect(result).toMatchObject({ draft: { kind: 'call', reason: 'unclear_option', assetId: assets.spy, type: 'trade' } });
      if (!('draft' in result)) throw new Error('expected a draft');
      expect(result.draft.direction).toBeUndefined();
    }
  });

  it('bond and mutual fund rows → skip with reason', async () => {
    const { db, member } = await setup();
    const coded = (assetTypeCode: string | null, over: Partial<RawTrade> = {}) =>
      toNewCall(row({ assetTypeCode, ...over }), member, filing, db);
    const noTicker = { assetName: 'US Treasury Note 3.5% DUE 1/31/30 (91282CGJ4)', ticker: null };

    expect(await coded('CS', noTicker)).toEqual({ skip: 'bond' }); // corporate bonds and notes
    expect(await coded('GS', noTicker)).toEqual({ skip: 'bond' }); // government securities
    expect(await coded('MF')).toEqual({ skip: 'fund' }); // mutual funds
    expect(await coded('HN')).toEqual({ skip: 'fund' }); // hedge and private equity funds
    expect(await coded('PS')).toEqual({ skip: 'private_company' }); // stock that is not publicly traded
    // crypto is skipped by its code even when the row has a ticker the asset table knows as a stock
    expect(await coded('CT')).toEqual({ skip: 'crypto' });
    expect(await coded('RP')).toEqual({ skip: 'other_asset_type' }); // real property: any code not listed
    // exchange-traded funds and stocks go on to the asset table
    expect(await coded('EF', { assetName: 'SPDR S&P 500 (SPY)', ticker: 'SPY' })).toMatchObject({ call: { direction: 'bullish' } });
  });

  it('"other" and REIT rows are decided by the asset table: a known stock or ETF is a call, the rest is skipped, not drafted', async () => {
    const { db, member, assets } = await setup();
    const coded = (assetTypeCode: string, over: Partial<RawTrade> = {}) => toNewCall(row({ assetTypeCode, ...over }), member, filing, db);

    // an ETF filed as [OT], a listed REIT filed as [RE]
    expect(await coded('OT', { assetName: 'SPDR S&P 500 (SPY)', ticker: 'SPY' })).toMatchObject({ call: { assetId: assets.spy, direction: 'bullish' } });
    expect(await coded('RE', { kind: 'sale' })).toMatchObject({ call: { assetId: assets.aapl, direction: 'bearish' } });
    for (const code of ['OT', 'RE']) {
      expect(await coded(code, { assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR' })).toEqual({ skip: 'other_asset_type' });
      expect(await coded(code, { assetName: 'Private note due 2030', ticker: null })).toEqual({ skip: 'other_asset_type' });
      expect(await coded(code, { assetName: 'Samplecoin (SMPC)', ticker: 'SMPC' })).toEqual({ skip: 'other_asset_type' });
      expect(await toNewCall(row({ assetTypeCode: code, assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR' }), null, filing, db)).toEqual({
        skip: 'other_asset_type', // skipped whoever filed it
      });
    }
  });

  it('a row with no code whose name says PUT or CALL is a draft with reason unclear_option, never a stock trade', async () => {
    const { db, member, assets } = await setup();
    const uncoded = (assetName: string, over: Partial<RawTrade> = {}) =>
      toNewCall(row({ assetTypeCode: null, assetName, ...over }), member, filing, db);

    for (const name of ['Apple Inc JAN 17 150 CALL (AAPL)', 'apple inc 10 calls (AAPL)', 'Apple Inc Put (AAPL)', 'AAPL DEC 16 PUTS (AAPL)']) {
      const result = await uncoded(name, { kind: 'sale' });
      expect(result, name).toMatchObject({ draft: { kind: 'call', reason: 'unclear_option', assetId: assets.aapl, type: 'trade' } });
      if (!('draft' in result)) throw new Error('expected a draft');
      expect(result.draft.direction).toBeUndefined();
    }
    // a bond that can be called goes to review too, rather than risk a wrong trade
    expect(await uncoded('Sample Corp 5% 2030 CALL MAKE WHOLE', { ticker: null })).toMatchObject({ draft: { reason: 'unclear_option' } });
    // the word must stand alone, and a row with a code is read by its code
    expect(await uncoded('Apple Callaway Computer (AAPL)')).toMatchObject({ call: { assetId: assets.aapl, direction: 'bullish' } });
    expect(await uncoded('Apple Inc (AAPL)')).toMatchObject({ call: { assetId: assets.aapl, direction: 'bullish' } });
    expect(await toNewCall(row({ assetName: 'Apple Inc Call (AAPL)' }), member, filing, db)).toMatchObject({ call: { direction: 'bullish' } });
  });

  it('a row with no code is decided by the asset it resolves to: only stocks and ETFs become calls', async () => {
    const { db, member, assets } = await setup();
    const uncoded = (assetName: string, ticker: string) => toNewCall(row({ assetTypeCode: null, assetName, ticker }), member, filing, db);

    expect(await uncoded('Apple Inc (AAPL)', 'AAPL')).toMatchObject({ call: { assetId: assets.aapl } });
    expect(await uncoded('Samplecoin (SMPC)', 'SMPC')).toEqual({ skip: 'crypto' });
    expect(await uncoded('Sample 500 index (SMPX)', 'SMPX')).toEqual({ skip: 'other_asset_type' });
    // a stock code does not make an index a stock either
    expect(await toNewCall(row({ assetName: 'Sample 500 index (SMPX)', ticker: 'SMPX' }), member, filing, db)).toEqual({
      skip: 'other_asset_type',
    });
  });

  it('name without ticker resolves by name; unresolvable → draft reason unresolved_asset', async () => {
    const { db, member, assets } = await setup();
    // a preferred-share symbol is no ticker: the name before it is looked up, whatever its case
    const preferred = row({
      assetName: 'sample Financial Corp. Depositary shares Series D (SMPF$D)',
      ticker: null,
      rowText: 'sample Financial Corp. Depositary shares Series D (SMPF$D) [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000',
    });
    expect(await toNewCall(preferred, member, filing, db)).toMatchObject({ call: { assetId: assets.preferred, direction: 'bullish' } });

    const unknownName = row({ assetName: 'Nowhere Holdings Class A', ticker: null, rowText: 'Nowhere Holdings Class A [ST] S', kind: 'sale', owner: 'joint', rowIndex: 7 });
    const result = await toNewCall(unknownName, member, filing, db);
    expect(result).toEqual({
      draft: {
        feed: 'congress',
        kind: 'call',
        reason: 'unresolved_asset',
        sourceUrl: PDF,
        confidence: 'low',
        personId: member.id,
        type: 'trade',
        direction: 'bearish',
        madeAt: new Date('2024-05-14T16:00:00Z'),
        tradeDate: '2024-05-14',
        owner: 'joint',
        amountRange: '$1,001 - $15,000',
        externalId: 'house:20025207:7',
        source: { url: PDF, archivedUrl: ARCHIVED, outlet: OUTLET, publishedAt: new Date('2024-06-05T16:00:00Z'), excerpt: 'Nowhere Holdings Class A [ST] S' },
      },
    });
    // insertDraft takes it as it is, and no call is made
    if (!('draft' in result)) throw new Error('expected a draft');
    await insertDraft(db, result.draft);
    expect(await db.select().from(draft)).toHaveLength(1);
    expect(await db.select().from(call)).toEqual([]);

    // a ticker the asset table doesn't know is a draft too: the importer creates no assets
    expect(await toNewCall(row({ assetName: 'Nowhere Holdings (NWHR)', ticker: 'NWHR' }), member, filing, db)).toMatchObject({
      draft: { reason: 'unresolved_asset' },
    });
    expect(await db.select().from(asset)).toHaveLength(Object.keys(assets).length);
  });

  it('trade before 2012 → skip "pre_2012"; trade after filing date → draft reason bad_date', async () => {
    const { db, member, assets } = await setup();
    const dated = (tradeDate: string) => toNewCall(row({ tradeDate }), member, filing, db);

    expect(await dated('2011-12-31')).toEqual({ skip: 'pre_2012' });
    expect(await dated('2012-01-01')).toMatchObject({ call: { tradeDate: '2012-01-01' } });
    expect(await dated('2024-06-05')).toMatchObject({ call: { tradeDate: '2024-06-05' } }); // on the filing date
    expect(await dated('2024-06-06')).toMatchObject({
      draft: { kind: 'call', reason: 'bad_date', personId: member.id, assetId: assets.aapl, direction: 'bullish', tradeDate: '2024-06-06' },
    });
  });

  it('a row longer than two sentences → draft reason long_excerpt, with the whole row kept', async () => {
    const { db, member } = await setup();
    const rowText = 'Apple Inc. (AAPL) [OP] P 05/14/2024 06/03/2024 $1,001 - $15,000 Bought 10 calls. Strike $225. Rolled from May.';
    const long = row({ assetTypeCode: 'OP', option: { side: 'call', action: 'buy' }, rowText });
    expect(await toNewCall(long, member, filing, db)).toMatchObject({
      draft: { reason: 'long_excerpt', direction: 'bullish', source: { excerpt: rowText } },
    });
    // an abbreviation's period ends no sentence: this row is two sentences
    const abbreviated = row({ ...long, rowText: 'Apple Inc. (AAPL) [OP] P 05/14/2024 06/03/2024 $1,001 - $15,000 Bought 10 calls. Strike $225, Exp. 11/15/24' });
    expect(await toNewCall(abbreviated, member, filing, db)).toMatchObject({ call: { direction: 'bullish' } });
  });

  it('a row of a filer who matches no member → draft reason unmatched_member, unless the row is skipped anyway', async () => {
    const { db, assets } = await setup();
    const result = await toNewCall(row(), null, filing, db);
    expect(result).toMatchObject({ draft: { kind: 'call', reason: 'unmatched_member', assetId: assets.aapl, direction: 'bullish' } });
    if (!('draft' in result)) throw new Error('expected a draft');
    expect(result.draft.personId).toBeUndefined();
    expect(await toNewCall(row({ assetTypeCode: 'GS' }), null, filing, db)).toEqual({ skip: 'bond' });
  });
});

describe('skipReason', () => {
  it('names why a row is never imported, from the row alone', () => {
    expect(skipReason(row())).toBeNull();
    expect(skipReason(row({ assetTypeCode: null }))).toBeNull();
    expect(skipReason(optionRow('purchase', null))).toBeNull(); // unclear, so a person looks at it
    // an exchange is skipped as one, whatever else is true of it
    expect(skipReason(row({ kind: 'exchange', tradeDate: '2011-06-01', assetTypeCode: 'CS' }))).toBe('exchange');
    expect(skipReason(row({ tradeDate: '2011-06-01', assetTypeCode: 'CS' }))).toBe('pre_2012');
    expect(skipReason(row({ assetTypeCode: 'CS' }))).toBe('bond');
    expect(skipReason(row({ assetTypeCode: 'OT' }))).toBeNull(); // the asset table decides
    expect(skipReason(row({ assetTypeCode: 'RE' }))).toBeNull();
    expect(skipReason(optionRow('sale', { side: 'put', action: 'sell' }))).toBe('option_written');
  });
});

describe('toNewCall: the company name must match the ticker', () => {
  const traded = (assetName: string, ticker: string | null, over: Partial<RawTrade> = {}) =>
    row({ assetName, ticker, rowText: `${assetName} [ST] P 05/14/2024 06/03/2024 $1,001 - $15,000`, ...over });

  it('the same company with Inc./Corp. noise still becomes a call', async () => {
    const { db, member, assets } = await setup();
    expect(await toNewCall(traded('APPLE INCORPORATED (AAPL)', 'AAPL'), member, filing, db)).toMatchObject({ call: { assetId: assets.aapl } });
    expect(await toNewCall(traded('Apple Corp. Common Stock (AAPL)', 'AAPL'), member, filing, db)).toMatchObject({ call: { assetId: assets.aapl } });
  });

  it('a clearly different company goes to review as asset_name_mismatch, with the asset it resolved to', async () => {
    const { db, member, assets } = await setup();
    const result = await toNewCall(traded('Sears Holdings Corporation (AAPL)', 'AAPL'), member, filing, db);
    expect(result).toMatchObject({
      draft: { reason: 'asset_name_mismatch', confidence: 'low', personId: member.id, assetId: assets.aapl, direction: 'bullish' },
    });
    expect('call' in result).toBe(false);
    if (!('draft' in result)) throw new Error('expected a draft');
    expect(result.draft.agentNotes).toBe('The filing names "Sears Holdings Corporation (AAPL)"; ticker AAPL now belongs to "Apple Inc.".');
    await insertDraft(db, result.draft);
    expect(await db.select().from(call)).toEqual([]);
  });

  it('AT&T, Coca-Cola and JPMorgan are written many ways and still match', async () => {
    const { db, member } = await setup();
    const att = await addAsset(db, 'AT&T Inc.', 'stock', 'T');
    const ko = await addAsset(db, 'Coca-Cola Co', 'stock', 'KO');
    const jpm = await addAsset(db, 'JP Morgan Chase & Co', 'stock', 'JPM');
    expect(await toNewCall(traded('AT&T (T)', 'T'), member, filing, db)).toMatchObject({ call: { assetId: att } });
    expect(await toNewCall(traded('Coca Cola (KO)', 'KO'), member, filing, db)).toMatchObject({ call: { assetId: ko } });
    expect(await toNewCall(traded('JPMorgan (JPM)', 'JPM'), member, filing, db)).toMatchObject({ call: { assetId: jpm } });
  });

  it('a name with only noise words is not flagged', async () => {
    const { db, member, assets } = await setup();
    expect(await toNewCall(traded('The Company Inc. (AAPL)', 'AAPL'), member, filing, db)).toMatchObject({ call: { assetId: assets.aapl } });
  });

  it('an asset resolved by name is not checked', async () => {
    const { db, member } = await setup();
    const byName = await addAsset(db, 'Zenith Widgets Ltd', 'stock'); // no ticker row: found by its exact name only
    expect(await toNewCall(traded('Zenith Widgets Ltd', null), member, filing, db)).toMatchObject({ call: { assetId: byName } });
    // the ticker is unknown, the name is the asset's: still a call, however unlike the ticker's company
    expect(await toNewCall(traded('Zenith Widgets Ltd', 'ZZZZ'), member, filing, db)).toMatchObject({ call: { assetId: byName } });
  });
});
