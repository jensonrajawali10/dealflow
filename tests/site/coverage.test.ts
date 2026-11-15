import { expect, it } from 'vitest';
import { call, person } from '../../src/db/schema';
import { coverageGaps, getCoverage, yearRanges } from '../../src/site/queries';
import { createTestDb } from '../helpers/db';

it('getCoverage lists, for each group, the years that have a call (a New York year; a trade by its trade date)', async () => {
  const db = await createTestDb();
  const [tv, rep] = await db
    .insert(person)
    .values([
      { slug: 'ann', name: 'Ann', group: 'tv' },
      { slug: 'rep', name: 'Rep', group: 'congress' },
    ])
    .returning();
  await db.insert(call).values([
    { personId: tv.id, madeAt: new Date('2015-05-05T17:00:00Z'), type: 'stance', direction: 'bullish' },
    { personId: tv.id, madeAt: new Date('2015-09-05T17:00:00Z'), type: 'stance', direction: 'bearish' },
    { personId: tv.id, madeAt: new Date('2018-01-01T03:00:00Z'), type: 'stance', direction: 'bullish' }, // still 2017 in New York
    { personId: rep.id, madeAt: new Date('2021-02-01T12:00:00Z'), type: 'trade', direction: 'bullish', tradeDate: '2019-12-30' },
  ]);
  expect(await getCoverage(db)).toEqual({ tv: [2015, 2017], strategist: [], ceo: [], congress: [2019] });
});

it('coverageGaps and yearRanges work out the years with no call and write runs of years', () => {
  expect(coverageGaps([2013, 2014, 2017], 2012, 2018)).toEqual([2012, 2015, 2016, 2018]);
  expect(coverageGaps([], 2012, 2013)).toEqual([2012, 2013]);
  expect(yearRanges([2012, 2013, 2014, 2016, 2018, 2019])).toBe('2012-2014, 2016, 2018-2019');
  expect(yearRanges([])).toBe('');
});
