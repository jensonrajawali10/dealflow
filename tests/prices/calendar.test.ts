import { expect, test } from 'vitest';
import { asset, assetTicker, prices } from '../../src/db/schema';
import { Calendar, loadCalendar, nyDate } from '../../src/prices/calendar';
import { createTestDb } from '../helpers/db';
import { weekdayCalendar } from '../helpers/calendar';

const cal = Calendar.fromDates(['2025-01-14', '2025-01-10', '2025-01-13', '2025-01-13']); // unsorted, duplicate

test('firstTradingDayAfter is strictly after the date', () => {
  expect(cal.firstTradingDayAfter('2025-01-10')).toBe('2025-01-13'); // Friday call
  expect(cal.firstTradingDayAfter('2025-01-11')).toBe('2025-01-13'); // Saturday call
  expect(cal.firstTradingDayAfter('2025-01-09')).toBe('2025-01-10');
  expect(cal.firstTradingDayAfter('2025-01-14')).toBeNull();
});

test('nyDate uses America/New_York', () => {
  expect(nyDate(new Date('2025-01-11T01:30:00Z'))).toBe('2025-01-10'); // 8:30pm Friday
  expect(nyDate(new Date('2025-07-01T03:59:00Z'))).toBe('2025-06-30'); // EDT
  expect(nyDate(new Date('2025-07-01T04:00:00Z'))).toBe('2025-07-01');
});

test('lastTradingDayOnOrBefore', () => {
  expect(cal.lastTradingDayOnOrBefore('2025-01-12')).toBe('2025-01-10');
  expect(cal.lastTradingDayOnOrBefore('2025-01-13')).toBe('2025-01-13');
  expect(cal.lastTradingDayOnOrBefore('2025-01-09')).toBeNull();
});

test('previous is strictly before', () => {
  expect(cal.previous('2025-01-13')).toBe('2025-01-10');
  expect(cal.previous('2025-01-12')).toBe('2025-01-10');
  expect(cal.previous('2025-01-10')).toBeNull();
});

test('lastDay is the latest trading day the calendar knows; null when empty', () => {
  expect(cal.lastDay()).toBe('2025-01-14');
  expect(Calendar.fromDates([]).lastDay()).toBeNull();
});

test('firstDay is the earliest trading day the calendar knows; null when empty', () => {
  expect(cal.firstDay()).toBe('2025-01-10');
  expect(Calendar.fromDates([]).firstDay()).toBeNull();
});

test('isTradingDay and between (inclusive, trading days only)', () => {
  expect(cal.isTradingDay('2025-01-13')).toBe(true);
  expect(cal.isTradingDay('2025-01-11')).toBe(false);
  expect(cal.between('2025-01-10', '2025-01-14')).toEqual(['2025-01-10', '2025-01-13', '2025-01-14']);
  expect(cal.between('2025-01-11', '2025-01-13')).toEqual(['2025-01-13']);
  expect(cal.between('2025-01-14', '2025-01-10')).toEqual([]);
});

test('weekdayCalendar helper skips weekends', () => {
  expect(weekdayCalendar('2025-01-10', '2025-01-14').between('2025-01-10', '2025-01-14')).toEqual([
    '2025-01-10',
    '2025-01-13',
    '2025-01-14',
  ]);
});

test('loadCalendar uses the dates SPY has a price', async () => {
  const db = await createTestDb();
  const [spy] = await db.insert(asset).values({ ticker: 'SPY', name: 'SPDR S&P 500', type: 'etf' }).returning();
  const [other] = await db.insert(asset).values({ ticker: 'XYZ', name: 'Other', type: 'stock' }).returning();
  await db.insert(assetTicker).values([
    { assetId: spy.id, ticker: 'SPY', validFrom: null, validTo: null },
    { assetId: other.id, ticker: 'XYZ', validFrom: null, validTo: null },
  ]);
  await db.insert(prices).values([
    { assetId: spy.id, date: '2025-01-10', close: 1, adjClose: 1 },
    { assetId: spy.id, date: '2025-01-13', close: 1, adjClose: 1 },
    { assetId: other.id, date: '2025-01-11', close: 1, adjClose: 1 },
  ]);
  const loaded = await loadCalendar(db, '2025-01-31');
  expect(loaded.between('2025-01-01', '2025-01-31')).toEqual(['2025-01-10', '2025-01-13']);
});

test('loadCalendar works as of the given day: the SPY ticker valid then, and no later dates', async () => {
  const db = await createTestDb();
  const [spy] = await db.insert(asset).values({ ticker: 'SPY', name: 'SPDR S&P 500', type: 'etf' }).returning();
  // Valid only in January 2025, so a lookup on the machine's real date would find no SPY.
  await db.insert(assetTicker).values({ assetId: spy.id, ticker: 'SPY', validFrom: '2025-01-01', validTo: '2025-01-31' });
  await db.insert(prices).values(
    ['2025-01-10', '2025-01-13', '2025-01-14', '2025-01-15'].map((date) => ({ assetId: spy.id, date, close: 1, adjClose: 1 })),
  );
  const loaded = await loadCalendar(db, '2025-01-14');
  expect(loaded.between('2025-01-01', '2025-01-31')).toEqual(['2025-01-10', '2025-01-13', '2025-01-14']);
  expect(loaded.lastDay()).toBe('2025-01-14');
  await expect(loadCalendar(db, '2025-02-03')).rejects.toThrow(/SPY/); // the ticker row has ended by then
});

test('loadCalendar throws when SPY is missing', async () => {
  await expect(loadCalendar(await createTestDb(), '2025-01-31')).rejects.toThrow(/SPY/);
});
