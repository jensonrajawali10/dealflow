import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { matchMember, syncMembers } from '../../src/congress/members';
import { person } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

const sample = readFileSync('tests/fixtures/congress/legislators-sample.yaml', 'utf8');

async function setup() {
  const db = await createTestDb();
  const result = await syncMembers(db, [sample]);
  const people = await db.select().from(person);
  return { db, result, people };
}

test('upserts one person per bioguide id across a House term and a Senate term', async () => {
  const { db, result, people } = await setup();
  const rows = await db.select().from(person).where(eq(person.bioguideId, 'C001095'));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: 'Tom Cotton', group: 'congress', slug: 'tom-cotton-c001095' });
  const chambers = rows[0].terms!.map((t) => t.chamber);
  expect(chambers).toContain('house');
  expect(chambers).toContain('senate');
  expect(rows[0].terms!.find((t) => t.chamber === 'house')).toEqual({
    chamber: 'house',
    state: 'AR',
    district: 4,
    start: '2013-01-03',
    end: '2015-01-03',
  });
  expect(result.upserted).toBe(people.length);

  // running again updates in place instead of duplicating
  await syncMembers(db, [sample]);
  expect(await db.select().from(person)).toHaveLength(people.length);
});

test('skips members whose last term ended before 2012', async () => {
  const { people } = await setup();
  expect(people.find((p) => p.bioguideId === 'A000363')).toBeUndefined(); // Arcuri, left in 2011
  expect(people.find((p) => p.bioguideId === 'N000002')).toBeDefined();
});

test('matchMember finds the representative by last name, state and district serving on the date', async () => {
  const { people } = await setup();
  const q = { last: 'Nadler', state: 'NY', district: '10', chamber: 'house' as const };
  expect(matchMember(people, { ...q, on: '2013-06-03' })?.bioguideId).toBe('N000002');
  expect(matchMember(people, { ...q, district: '17', on: '2013-06-03' })).toBeNull(); // Lowey's district
  expect(matchMember(people, { last: 'Lowey', state: 'NY', district: '17', chamber: 'house', on: '2013-06-03' })?.bioguideId).toBe('L000480');
  expect(matchMember(people, { ...q, on: '2012-06-03' })).toBeNull(); // Nadler was in district 8 then
  expect(matchMember(people, { ...q, chamber: 'senate', on: '2013-06-03' })).toBeNull();
});

test('matchMember matches a Senate member without a state', async () => {
  const { people } = await setup();
  const m = matchMember(people, { last: 'Boozman', chamber: 'senate', on: '2013-06-03' });
  expect(m?.bioguideId).toBe('B001236');
  expect(matchMember(people, { last: 'Boozman', first: 'John', chamber: 'senate', on: '2013-06-03' })?.bioguideId).toBe('B001236');
  expect(matchMember(people, { last: 'Cotton', chamber: 'senate', on: '2013-06-03' })).toBeNull(); // still in the House
  expect(matchMember(people, { last: 'Cotton', chamber: 'senate', on: '2016-06-03' })?.bioguideId).toBe('C001095');
});

test('matchMember returns null for an ambiguous Senate match and resolves it with a first name or state', async () => {
  const { people } = await setup();
  const base = { last: 'Udall', chamber: 'senate' as const, on: '2013-06-03' };
  expect(matchMember(people, base)).toBeNull(); // Mark and Tom Udall both served
  expect(matchMember(people, { ...base, first: 'Tom' })?.bioguideId).toBe('U000039');
  expect(matchMember(people, { ...base, first: 'Mark' })?.bioguideId).toBe('U000038');
  expect(matchMember(people, { ...base, state: 'CO' })?.bioguideId).toBe('U000038');
  expect(matchMember(people, { ...base, first: 'Jerry' })).toBeNull();
});
