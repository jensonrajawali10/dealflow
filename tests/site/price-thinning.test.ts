import { sql } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { insertCall, type NewCall } from '../../src/core/calls';
import type { Db } from '../../src/db/client';
import { asset, person } from '../../src/db/schema';
import { CHART_LIMIT, getPersonPage, loadChartPrices } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

const TODAY = '2026-11-24'; // a Tuesday
const YEAR_AGO = '2025-11-24';

async function setup() {
  const db = await createTestDb();
  const [p] = await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' }).returning();
  return { db, p };
}

const stance = (personId: number, assetId: number, day: string): NewCall => ({
  personId,
  assetId,
  type: 'stance',
  direction: 'bullish',
  madeAt: new Date(`${day}T17:00:00Z`),
  source: { url: 'https://example.com/recap', archivedUrl: 'https://web.archive.org/web/2024/https://example.com/recap', outlet: 'Example News', publishedAt: new Date('2024-01-10T17:00:00Z'), excerpt: 'Buy.' },
});

/** A close on every weekday from `from` to `to` for every asset in the table (weekdays stand in for trading days). */
async function fillWeekdays(db: Db, from: string, to: string) {
  await db.execute(sql`
    insert into prices (asset_id, date, close, adj_close)
    select a.id, d::date, 100 + extract(doy from d), 100 + extract(doy from d)
    from asset a, generate_series(${from}::date, ${to}::date, interval '1 day') d
    where extract(dow from d) between 1 and 5`);
}

const asset1 = async (db: Db, ticker = 'AAPL') =>
  (await db.insert(asset).values({ ticker, name: `${ticker} Inc.`, type: 'stock' }).returning())[0];

const dates = (rows: { date: string }[]) => rows.map((r) => r.date);

it('a ten-year thread gets daily rows for the last 365 days and one row a week before that', async () => {
  const { db, p } = await setup();
  const a = await asset1(db);
  await fillWeekdays(db, '2016-11-01', TODAY);
  await insertCall(db, stance(p.id, a.id, '2016-12-14'));

  const page = await getPersonPage(db, 'sample-pundit', TODAY);
  const days = dates(page!.threads[0].prices);

  const recent = days.filter((d) => d > YEAR_AGO);
  const weekdaysInYear = 261; // every weekday after 2025-11-24 up to and with 2026-11-24
  expect(recent).toHaveLength(weekdaysInYear);
  const old = days.filter((d) => d <= YEAR_AGO);
  // One row per calendar week: no two old rows in the same Monday-to-Sunday week, and the Friday is the one kept.
  const weeks = new Set(old.map((d) => Math.floor((Date.parse(`${d}T00:00:00Z`) - Date.parse('2016-10-31T00:00:00Z')) / (7 * 86400000))));
  expect(weeks.size).toBeGreaterThanOrEqual(old.length - 4); // calls, first and latest rows may share a week with a Friday
  expect(old.length).toBeLessThan(10 * 53 + 10);
  expect(days.length).toBeLessThan(1000); // from about 2,600 daily rows
});

it('the chart day and the entry day of every call are in the series, also in the weekly part', async () => {
  const { db, p } = await setup();
  const a = await asset1(db);
  await fillWeekdays(db, '2016-11-01', TODAY);
  // A Wednesday (mid-week, not the week's last row), and a Saturday (no price that day).
  await insertCall(db, stance(p.id, a.id, '2017-03-15'));
  await insertCall(db, stance(p.id, a.id, '2018-06-09'));

  const page = await getPersonPage(db, 'sample-pundit', TODAY);
  const days = dates(page!.threads[0].prices);
  expect(days).toContain('2017-03-15'); // chart day
  expect(days).toContain('2017-03-16'); // entry day: the next trading day
  expect(days).toContain('2018-06-08'); // Saturday call: the Friday before it
  expect(days).toContain('2018-06-11'); // and the Monday after it
  expect(days).not.toContain('2017-03-14'); // other mid-week days are thinned away
});

it('the first and the latest row of the range are always there', async () => {
  const { db, p } = await setup();
  const a = await asset1(db);
  const b = await asset1(db, 'MSFT');
  await fillWeekdays(db, '2016-11-01', TODAY);
  await insertCall(db, stance(p.id, a.id, '2016-12-14')); // range starts 2016-11-14, a Monday: not a week's last row

  const days = dates((await getPersonPage(db, 'sample-pundit', TODAY))!.threads[0].prices);
  expect(days[0]).toBe('2016-11-14');
  expect(days[days.length - 1]).toBe(TODAY);

  // The latest row of a thread whose prices stop before the last year is kept too, even on a Wednesday.
  await db.execute(sql`delete from prices where asset_id = ${b.id} and date > '2020-03-04'`);
  await insertCall(db, stance(p.id, b.id, '2020-01-15'));
  const msft = (await getPersonPage(db, 'sample-pundit', TODAY))!.threads.find((t) => t.asset?.ticker === 'MSFT')!;
  expect(msft.prices[msft.prices.length - 1].date).toBe('2020-03-04');
});

it('a short thread (under a year) is unchanged: every daily row', async () => {
  const { db, p } = await setup();
  const a = await asset1(db);
  await fillWeekdays(db, '2026-04-01', TODAY);
  await insertCall(db, stance(p.id, a.id, '2026-05-13'));

  const days = dates((await getPersonPage(db, 'sample-pundit', TODAY))!.threads[0].prices);
  const all = (await db.execute(sql`select count(*)::int as n from prices where date >= '2026-04-13'`)) as unknown as
    | { rows: { n: number }[] }
    | { n: number }[];
  const n = Array.isArray(all) ? all[0].n : all.rows[0].n;
  expect(days).toHaveLength(n);
  expect(days[0]).toBe('2026-04-13');
});

async function threeHundredThreads() {
  const { db, p } = await setup();
  await db.execute(sql`
    insert into asset (ticker, name, type)
    select 'T' || g, 'Asset ' || g, 'stock' from generate_series(1, 300) g`);
  await fillWeekdays(db, '2024-11-01', TODAY);
  const ids = (await db.select({ id: asset.id }).from(asset).orderBy(asset.id)).map((r) => r.id);
  // Asset i is called on a day that moves later with i, so the highest ids have the most recent calls.
  const base = Date.parse('2025-01-02T00:00:00Z');
  for (const [i, id] of ids.entries()) {
    const day = new Date(base + i * 86400000).toISOString().slice(0, 10);
    await insertCall(db, stance(p.id, id, day));
  }
  return { db, ids };
}

it('a person with 300 asset threads gets prices for the 30 with the most recent calls only, and far fewer rows than before', async () => {
  const { db, ids } = await threeHundredThreads();
  const page = await getPersonPage(db, 'sample-pundit', TODAY);
  expect(page!.threads).toHaveLength(300);
  const withPrices = page!.threads.filter((t) => t.prices.length > 0);
  expect(CHART_LIMIT).toBe(30);
  expect(withPrices.map((t) => t.asset!.id).sort((x, y) => x - y)).toEqual(ids.slice(-30));

  // The database call itself returns the thinned set, not everything. Before: 300 threads x about 580 rows each.
  const specs = ids.slice(-30).map((assetId) => ({ assetId, start: '2024-12-02', days: ['2025-06-02'] }));
  const rows = await loadChartPrices(db, specs, TODAY);
  const before = 30 * 580;
  expect(rows.length).toBeGreaterThan(30 * 260);
  expect(rows.length).toBeLessThan(30 * 261 + 30 * 60); // a year of daily rows plus about a row a week before it
  expect(rows.length).toBeLessThan(before / 1.5);
}, 120_000);

it('threads beyond the 30 keep their calls and get no prices', async () => {
  const { db, ids } = await threeHundredThreads();
  const page = await getPersonPage(db, 'sample-pundit', TODAY);
  const rest = page!.threads.filter((t) => !ids.slice(-30).includes(t.asset!.id));
  expect(rest).toHaveLength(270);
  for (const t of rest) {
    expect(t.calls).toHaveLength(1);
    expect(t.prices).toEqual([]);
    expect(t.charted).toBe(false);
  }
  expect(page!.threads.filter((t) => t.charted)).toHaveLength(30);
}, 120_000);
