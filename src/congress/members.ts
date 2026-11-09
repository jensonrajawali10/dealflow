import { sql } from 'drizzle-orm';
import { parse } from 'yaml';
import { z } from 'zod';
import type { Db } from '../db/client';
import { person, type MemberTerm } from '../db/schema';

type Person = typeof person.$inferSelect;

export const CONGRESS_FROM = '2012-01-01';

const legislator = z.object({
  id: z.object({ bioguide: z.string() }),
  name: z.object({ first: z.string(), last: z.string(), official_full: z.string().optional() }),
  terms: z.array(
    z.object({
      type: z.enum(['rep', 'sen']),
      start: z.string(),
      end: z.string(),
      state: z.string(),
      district: z.number().optional(),
    }),
  ),
});

const slugify = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Reads the unitedstates/congress-legislators files; keeps members with a term ending on or after 2012-01-01. */
export async function syncMembers(db: Db, yamlTexts: string[]): Promise<{ upserted: number }> {
  const rows: (typeof person.$inferInsert)[] = [];
  for (const text of yamlTexts) {
    for (const raw of z.array(legislator).parse(parse(text))) {
      const terms: MemberTerm[] = raw.terms.map((t) => ({
        chamber: t.type === 'sen' ? 'senate' : 'house',
        state: t.state,
        district: t.type === 'rep' ? (t.district ?? 0) : null,
        start: t.start,
        end: t.end,
      }));
      if (!terms.some((t) => t.end >= CONGRESS_FROM)) continue;
      const name = raw.name.official_full ?? `${raw.name.first} ${raw.name.last}`;
      const bioguide = raw.id.bioguide;
      rows.push({
        slug: `${slugify(name)}-${bioguide.toLowerCase()}`,
        name,
        group: 'congress',
        role: terms[terms.length - 1].chamber === 'senate' ? 'Senator' : 'Representative',
        bioguideId: bioguide,
        terms,
      });
    }
  }
  const byBioguide = new Map(rows.map((r) => [r.bioguideId!, r])); // the same id in both files: last wins
  const unique = [...byBioguide.values()];
  for (let i = 0; i < unique.length; i += 200) {
    await db
      .insert(person)
      .values(unique.slice(i, i + 200))
      .onConflictDoUpdate({
        target: person.bioguideId,
        set: {
          slug: sql`excluded.slug`,
          name: sql`excluded.name`,
          role: sql`excluded.role`,
          terms: sql`excluded.terms`,
        },
      });
  }
  return { upserted: unique.length };
}

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv']);
const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s-]/g, ' ')
    .split(/[\s-]+/)
    .filter((w) => w && !SUFFIXES.has(w));

function lastNameMatches(name: string, last: string): boolean {
  const n = words(name);
  const l = words(last);
  return l.length > 0 && l.every((w, i) => n[n.length - l.length + i] === w);
}

function firstNameMatches(name: string, first: string): boolean {
  const given = words(name)[0] ?? '';
  const f = words(first)[0] ?? '';
  return !!f && (given === f || given.startsWith(f) || f.startsWith(given));
}

export type MemberQuery = {
  last: string;
  first?: string;
  state?: string; // optional: Senate eFD gives none
  district?: string;
  chamber: 'house' | 'senate';
  on: string;
};

/** The member serving on `q.on`, or null when none or more than one fits. */
export function matchMember(people: Person[], q: MemberQuery): Person | null {
  const hits = people.filter((p) => {
    if (p.group !== 'congress' || !lastNameMatches(p.name, q.last)) return false;
    if (q.first && !firstNameMatches(p.name, q.first)) return false;
    return (p.terms ?? []).some(
      (t) =>
        t.chamber === q.chamber &&
        t.start <= q.on &&
        q.on <= t.end &&
        (!q.state || t.state === q.state.toUpperCase()) &&
        (q.chamber === 'senate' || !q.district || String(t.district) === String(Number(q.district))),
    );
  });
  return hits.length === 1 ? hits[0] : null;
}
