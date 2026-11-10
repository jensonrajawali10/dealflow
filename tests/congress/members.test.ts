import { readFileSync } from 'node:fs';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { parse, stringify } from 'yaml';
import { matchMember, syncMembers, type MemberQuery } from '../../src/congress/members';
import { person } from '../../src/db/schema';
import { createTestDb } from '../helpers/db';

const sample = readFileSync('tests/fixtures/congress/legislators-sample.yaml', 'utf8');

async function setup(yamlTexts = [sample]) {
  const db = await createTestDb();
  const result = await syncMembers(db, yamlTexts);
  const people = await db.select().from(person);
  return { db, result, people };
}

type Person = typeof person.$inferSelect;
const idOf = (people: Person[], q: MemberQuery) => matchMember(people, q)?.bioguideId ?? null;

test('upserts one person per bioguide id across a House term and a Senate term', async () => {
  const { db, result, people } = await setup();
  const rows = await db.select().from(person).where(eq(person.bioguideId, 'C001095'));
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ name: 'Tom Cotton', group: 'congress', slug: 'tom-cotton-c001095', role: 'Senator' });
  expect(rows[0].names).toEqual({ first: 'Tom', last: 'Cotton', officialFull: 'Tom Cotton' });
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
  expect(result).toEqual({ upserted: people.length, skipped: 0 });

  // running again updates in place instead of duplicating
  await syncMembers(db, [sample]);
  expect(await db.select().from(person)).toHaveLength(people.length);
});

test('skips members whose last term ended before 2012', async () => {
  const { people } = await setup();
  expect(people.find((p) => p.bioguideId === 'A000363')).toBeUndefined(); // Arcuri, left in 2011
  expect(people.find((p) => p.bioguideId === 'N000002')).toBeDefined();
});

test('merges the terms of a member listed in both files, dropping identical terms', async () => {
  type Entry = { id: { bioguide: string }; terms: { type: string; start: string }[] };
  const cotton = (parse(sample) as Entry[]).find((e) => e.id.bioguide === 'C001095')!;
  const house = cotton.terms.filter((t) => t.type === 'rep');
  const senate = cotton.terms.filter((t) => t.type === 'sen');
  const { result, people } = await setup([
    stringify([{ ...cotton, terms: senate }]),
    stringify([{ ...cotton, terms: [...house, senate[0]] }]), // senate[0] is in both copies
  ]);
  expect(result.upserted).toBe(1);
  expect(people).toHaveLength(1);
  expect(people[0].terms!.map((t) => t.start)).toEqual(cotton.terms.map((t) => t.start));
  expect(people[0].role).toBe('Senator');
});

test('skips entries without a bioguide id and ignores terms that are not rep or sen', async () => {
  const odd = stringify([
    {
      id: { govtrack: 1 },
      name: { first: 'Missing', last: 'Bioguide' },
      terms: [{ type: 'rep', start: '2013-01-03', end: '2015-01-03', state: 'AR', district: 1 }],
    },
    {
      id: { bioguide: 'X000001' },
      name: { first: 'Unusual', last: 'Termtype' },
      terms: [
        { type: 'sen', start: '2013-01-03', end: '2019-01-03', state: 'AR' },
        { type: 'prez', start: '2019-01-20', end: '2023-01-20' },
      ],
    },
  ]);
  const { result, people } = await setup([sample, odd]);
  expect(result.skipped).toBe(1);
  expect(people.find((p) => p.name === 'Missing Bioguide')).toBeUndefined();
  const unusual = people.find((p) => p.bioguideId === 'X000001');
  expect(unusual?.terms).toEqual([{ chamber: 'senate', state: 'AR', district: null, start: '2013-01-03', end: '2019-01-03' }]);
  expect(unusual?.role).toBe('Senator');
});

// Filings carry stale districts: Rich McCormick still files as GA06 in 2026 after redistricting moved him to GA07.
test('matchMember falls back to the state when no one with that last name serves in the filed district (ruling R2-24)', async () => {
  const { people } = await setup();
  const q = { last: 'Nadler', state: 'NY', chamber: 'house' as const };
  expect(idOf(people, { ...q, district: '17', on: '2013-06-03' })).toBe('N000002'); // 17 was Lowey's district; one Nadler in NY
  expect(idOf(people, { ...q, district: '10', on: '2012-06-03' })).toBe('N000002'); // he sat for district 8 then
  expect(idOf(people, { ...q, state: 'NJ', district: '10', on: '2013-06-03' })).toBeNull(); // the state still has to match
  expect(idOf(people, { last: 'Nadler', district: '17', chamber: 'house', on: '2013-06-03' })).toBeNull(); // no state, no fallback
  expect(idOf(people, { last: 'Lowey', state: 'NY', district: '17', chamber: 'house', on: '2013-06-03' })).toBe('L000480'); // an exact district still wins
});

test('matchMember finds the representative by last name, state and district serving on the date', async () => {
  const { people } = await setup();
  const q = { last: 'Nadler', state: 'NY', district: '10', chamber: 'house' as const };
  expect(idOf(people, { ...q, on: '2013-06-03' })).toBe('N000002');
  expect(idOf(people, { last: 'Lowey', state: 'NY', district: '17', chamber: 'house', on: '2013-06-03' })).toBe('L000480');
  expect(idOf(people, { ...q, chamber: 'senate', on: '2013-06-03' })).toBeNull();
});

test('matchMember counts the first and the last day of a term', async () => {
  const { people } = await setup();
  const house = { last: 'Cotton', state: 'AR', district: '4', chamber: 'house' as const }; // 2013-01-03..2015-01-03
  expect(idOf(people, { ...house, on: '2013-01-02' })).toBeNull();
  expect(idOf(people, { ...house, on: '2013-01-03' })).toBe('C001095');
  expect(idOf(people, { ...house, on: '2015-01-03' })).toBe('C001095');
  expect(idOf(people, { ...house, on: '2015-01-04' })).toBeNull();
  const senate = { last: 'Cotton', chamber: 'senate' as const }; // from 2015-01-06
  expect(idOf(people, { ...senate, on: '2015-01-05' })).toBeNull();
  expect(idOf(people, { ...senate, on: '2015-01-06' })).toBe('C001095');
});

test('matchMember reads districts written as 10, NY10, NY-10, AR-04, 00 or AK00', async () => {
  const { people } = await setup();
  const nadler = { last: 'Nadler', state: 'NY', chamber: 'house' as const, on: '2013-06-03' };
  expect(['10', 'NY10', 'NY-10', 'ny-10'].map((district) => idOf(people, { ...nadler, district }))).toEqual(Array(4).fill('N000002'));
  const cotton = { last: 'Cotton', state: 'AR', chamber: 'house' as const, on: '2014-01-02' };
  expect(['4', '04', 'AR04', 'AR-04'].map((district) => idOf(people, { ...cotton, district }))).toEqual(Array(4).fill('C001095'));
  // at-large is district 0; the letters are ignored, `state` names the state
  const peltola = { last: 'Peltola', state: 'AK', chamber: 'house' as const, on: '2023-06-01' };
  expect(['0', '00', 'AK00', 'AL00'].map((district) => idOf(people, { ...peltola, district }))).toEqual(Array(4).fill('P000619'));
  // anything unparseable fails the match instead of being ignored
  expect(['', 'NY', 'ten', '1O', 'NY-10-1', '100'].map((district) => idOf(people, { ...nadler, district }))).toEqual(Array(6).fill(null));
});

test('matchMember matches a Senate member without a state', async () => {
  const { people } = await setup();
  expect(idOf(people, { last: 'Boozman', chamber: 'senate', on: '2013-06-03' })).toBe('B001236');
  expect(idOf(people, { last: 'Boozman', first: 'John', chamber: 'senate', on: '2013-06-03' })).toBe('B001236');
  expect(idOf(people, { last: 'Cotton', chamber: 'senate', on: '2013-06-03' })).toBeNull(); // still in the House
  expect(idOf(people, { last: 'Cotton', chamber: 'senate', on: '2016-06-03' })).toBe('C001095');
});

test('matchMember finds a senator filed under a legal first name that is not the one on record', async () => {
  const { people } = await setup();
  // the legislators file has "Tommy"; Senate filings say "Thomas"
  expect(idOf(people, { last: 'Tuberville', first: 'Thomas', chamber: 'senate', on: '2022-03-01' })).toBe('T000278');
  expect(idOf(people, { last: 'Tuberville', first: 'Thomas H', chamber: 'senate', on: '2022-03-01' })).toBe('T000278');
});

test('matchMember breaks a Senate tie on the same last name by first name, nickname or initial', async () => {
  const { people } = await setup();
  const scott = { last: 'Scott', chamber: 'senate' as const, on: '2020-06-01' }; // Rick Scott (FL) and Tim Scott (SC)
  expect(idOf(people, scott)).toBeNull();
  expect(idOf(people, { ...scott, first: 'Richard' })).toBe('S001217');
  expect(idOf(people, { ...scott, first: 'Rick' })).toBe('S001217');
  expect(idOf(people, { ...scott, first: 'R.' })).toBe('S001217');
  expect(idOf(people, { ...scott, first: 'Tim' })).toBe('S001184');
  expect(idOf(people, { ...scott, first: 'Timothy E.' })).toBe('S001184');
  expect(idOf(people, { ...scott, first: 'Jerry' })).toBeNull();
  expect(idOf(people, { ...scott, state: 'FL' })).toBe('S001217');
  // before Rick Scott took office there is no tie, so the first name doesn't matter
  expect(idOf(people, { ...scott, on: '2017-06-01' })).toBe('S001184');
  expect(idOf(people, { ...scott, first: 'Richard', on: '2017-06-01' })).toBe('S001184');
});

test('matchMember returns null for an ambiguous Senate match and resolves it with a first name or state', async () => {
  const { people } = await setup();
  const base = { last: 'Udall', chamber: 'senate' as const, on: '2013-06-03' };
  expect(idOf(people, base)).toBeNull(); // Mark and Tom Udall both served
  expect(idOf(people, { ...base, first: 'Tom' })).toBe('U000039');
  expect(idOf(people, { ...base, first: 'Thomas' })).toBe('U000039');
  expect(idOf(people, { ...base, first: 'Mark' })).toBe('U000038');
  expect(idOf(people, { ...base, state: 'CO' })).toBe('U000038');
  expect(idOf(people, { ...base, first: 'Jerry' })).toBeNull();
});

test('matchMember ignores suffixes, case, hyphens and spaces in last names', async () => {
  const { people } = await setup();
  const senate = { chamber: 'senate' as const, on: '2022-03-01' };
  const idsFor = (lasts: string[]) => lasts.map((last) => idOf(people, { ...senate, last }));
  expect(idsFor(['Barrasso', 'Barrasso, M.D.', 'BARRASSO JR.', 'Barrasso III', 'Barrasso, Ph.D.'])).toEqual(Array(5).fill('B001261'));
  expect(idsFor(['Hyde-Smith', 'Hyde Smith', 'HydeSmith'])).toEqual(Array(3).fill('H001079'));
  expect(idsFor(['Cortez Masto', 'CortezMasto', 'Cortez-Masto'])).toEqual(Array(3).fill('C001113'));
  expect(idsFor(['Smith', 'Masto', 'Jr.'])).toEqual([null, null, null]);
});
