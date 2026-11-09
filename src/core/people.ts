import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const PEOPLE_GROUPS = ['tv', 'strategist', 'ceo'] as const; // congress members are imported, not listed
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');

const PersonSchema = z
  .object({
    slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'slug must be lowercase-hyphenated'),
    name: z.string().min(1),
    group: z.enum(PEOPLE_GROUPS),
    role: z.string().min(1),
    organization: z.string().min(1),
    aliases: z.array(z.string().min(1)).default([]),
    active_from: Day,
    active_to: Day.optional(),
  })
  .refine((p) => p.active_to === undefined || p.active_to >= p.active_from, {
    message: 'active_to must not be before active_from',
    path: ['active_to'],
  });

const ConfigSchema = z.object({ people: z.array(PersonSchema) });

export type PersonConfig = z.infer<typeof PersonSchema>;

/** Reads and validates config/people.yaml. Throws on a duplicate slug, unknown group or bad date. */
export function loadPeopleConfig(path = 'config/people.yaml'): PersonConfig[] {
  const { people } = ConfigSchema.parse(parse(readFileSync(path, 'utf8')));
  const seen = new Set<string>();
  for (const p of people) {
    if (seen.has(p.slug)) throw new Error(`people.yaml: duplicate slug "${p.slug}"`);
    seen.add(p.slug);
  }
  return people;
}
