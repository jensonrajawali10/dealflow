import { sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Db } from '../db/client';
import { person, type MemberNames, type MemberTerm } from '../db/schema';

type Person = typeof person.$inferSelect;

export const CONGRESS_FROM = '2012-01-01';

// Parsed leniently: one odd entry or term in the real files must not fail the whole sync.
const optionalText = z
  .string()
  .nullish()
  .transform((s) => s ?? undefined);
const legislator = z.object({
  id: z.object({ bioguide: z.string().min(1) }),
  name: z.object({
    first: z.string(),
    middle: optionalText,
    last: z.string(),
    suffix: optionalText,
    nickname: optionalText,
    official_full: optionalText,
  }),
  terms: z.array(z.unknown()),
});
// Only House and Senate terms are kept; any other term is ignored.
const congressTerm = z.object({
  type: z.enum(['rep', 'sen']),
  start: z.string(),
  end: z.string(),
  state: z.string(),
  district: z.number().nullish(),
});

type Member = { names: MemberNames; terms: MemberTerm[] };

const slugify = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

const termKey = (t: MemberTerm) => [t.chamber, t.state, t.district, t.start, t.end].join('|');

/** An id listed twice: all terms of both copies in date order, identical terms once; the later copy's names. */
function mergeMembers(earlier: Member, later: Member): Member {
  const terms = new Map([...earlier.terms, ...later.terms].map((t) => [termKey(t), t]));
  return {
    names: later.names,
    terms: [...terms.values()].sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end)),
  };
}

/**
 * Reads the unitedstates/congress-legislators files and upserts every member with a term ending on or after
 * 2012-01-01. Entries that can't be read (no bioguide id, no name) are skipped and counted.
 */
export async function syncMembers(db: Db, yamlTexts: string[]): Promise<{ upserted: number; skipped: number }> {
  const members = new Map<string, Member>();
  let skipped = 0;
  for (const text of yamlTexts) {
    for (const raw of z.array(z.unknown()).parse(parse(text))) {
      const entry = legislator.safeParse(raw);
      if (!entry.success) {
        skipped++;
        continue;
      }
      const { id, name, terms } = entry.data;
      const member: Member = {
        names: {
          first: name.first,
          middle: name.middle,
          last: name.last,
          suffix: name.suffix,
          nickname: name.nickname,
          officialFull: name.official_full,
        },
        terms: terms.flatMap((rawTerm) => {
          const term = congressTerm.safeParse(rawTerm);
          if (!term.success) return [];
          const t = term.data;
          const chamber = t.type === 'sen' ? 'senate' : 'house';
          const district = chamber === 'house' ? (t.district ?? 0) : null;
          return [{ chamber, state: t.state, district, start: t.start, end: t.end } satisfies MemberTerm];
        }),
      };
      const seen = members.get(id.bioguide);
      members.set(id.bioguide, seen ? mergeMembers(seen, member) : member);
    }
  }

  const rows: (typeof person.$inferInsert)[] = [];
  for (const [bioguide, { names, terms }] of members) {
    if (!terms.some((t) => t.end >= CONGRESS_FROM)) continue;
    const name = names.officialFull ?? `${names.first} ${names.last}`;
    rows.push({
      slug: `${slugify(name)}-${bioguide.toLowerCase()}`,
      name,
      group: 'congress',
      role: terms[terms.length - 1].chamber === 'senate' ? 'Senator' : 'Representative',
      bioguideId: bioguide,
      terms,
      names,
    });
  }
  for (let i = 0; i < rows.length; i += 200) {
    await db
      .insert(person)
      .values(rows.slice(i, i + 200))
      .onConflictDoUpdate({
        target: person.bioguideId,
        set: {
          slug: sql`excluded.slug`,
          name: sql`excluded.name`,
          role: sql`excluded.role`,
          terms: sql`excluded.terms`,
          names: sql`excluded.names`,
        },
      });
  }
  return { upserted: rows.length, skipped };
}

/** Lowercase words without accents or punctuation: "Hyde-Smith, M.D." -> ["hydesmith", "md"]. */
const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[\s,]+/)
    .map((w) => w.replace(/[^a-z]/g, ''))
    .filter(Boolean);

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'md', 'dds', 'phd']);

/** "Hyde-Smith", "Hyde Smith" and "HydeSmith" all give "hydesmith"; suffixes such as Jr. or M.D. are dropped. */
const lastNameKey = (s: string) =>
  words(s)
    .filter((w) => !SUFFIXES.has(w))
    .join('');

const NICKNAMES = [
  'thomas tom tommy',
  'richard rick dick rich',
  'william bill will billy',
  'robert bob rob bobby',
  'charles chuck charlie',
  'james jim jimmy jamie',
  'john jack johnny jon',
  'edward ted ed',
  'theodore ted ed',
  'michael mike',
  'daniel dan danny',
  'joseph joe',
  'christopher chris',
  'timothy tim',
  'ronald ron',
  'donald don',
  'jeffrey jeff',
  'stephen steve',
  'steven steve',
  'david dave',
  'patrick pat',
  'benjamin ben',
  'gerald jerry',
  'jerrold jerry',
  'kenneth ken',
].map((group) => group.split(' '));

/** Equal, a known nickname pair (Thomas and Tom), or a bare initial ("J" or "J.") of the name. */
function sameGivenName(query: string, name: string): boolean {
  if (query.length === 1) return name.startsWith(query);
  return query === name || NICKNAMES.some((group) => group.includes(query) && group.includes(name));
}

/** First, nickname and middle names, plus the first word of the official name ("Tommy Tuberville"). */
const givenNames = (n: MemberNames) => [
  ...words(n.first),
  ...words(n.nickname ?? ''),
  ...words(n.middle ?? ''),
  ...words(n.officialFull ?? '').slice(0, 1),
];

/** "10", "NY10", "NY-10", "AL-01", "00" or "AK00" give the district number (at-large is 0); anything else null. */
function parseDistrict(s: string): number | null {
  const m = /^\s*(?:[a-z]{2})?-?(\d{1,2})\s*$/i.exec(s);
  return m ? Number(m[1]) : null;
}

export type MemberQuery = {
  last: string;
  first?: string;
  state?: string; // optional: Senate eFD gives none
  district?: string; // House only; the letters in "NY10" are ignored, `state` names the state
  chamber: 'house' | 'senate';
  on: string; // YYYY-MM-DD; a term's first and last days both count
};

/**
 * The member serving on `q.on`, or null when none or more than one fits. Chamber, date and last name must
 * match, and the state when given. A House district is tried first; when nobody with that last name serves
 * in it and a state is given, the district is dropped (ruling R2-24: filings carry stale districts after
 * redistricting, e.g. GA06 for a member now in GA07). The first name only breaks a tie between members with
 * the same last name.
 */
export function matchMember(people: Person[], q: MemberQuery): Person | null {
  const last = lastNameKey(q.last);
  const district = q.chamber === 'house' && q.district !== undefined ? parseDistrict(q.district) : undefined;
  if (!last || district === null) return null;
  const state = q.state?.toUpperCase();
  const servingIn = (inDistrict: number | undefined) =>
    people.filter(
      (p) =>
        p.group === 'congress' &&
        (p.terms ?? []).some(
          (t) =>
            t.chamber === q.chamber &&
            t.start <= q.on &&
            q.on <= t.end &&
            (!state || t.state === state) &&
            (inDistrict === undefined || t.district === inDistrict),
        ) &&
        !!p.names &&
        lastNameKey(p.names.last) === last,
    );
  let serving = servingIn(district);
  if (serving.length === 0 && district !== undefined && state) serving = servingIn(undefined);
  if (serving.length <= 1) return serving[0] ?? null;

  const first = words(q.first ?? '')[0];
  if (!first) return null;
  const named = serving.filter((p) => givenNames(p.names!).some((name) => sameGivenName(first, name)));
  return named.length === 1 ? named[0] : null;
}
