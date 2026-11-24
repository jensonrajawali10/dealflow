import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const PEOPLE_GROUPS = ['tv', 'strategist', 'ceo'] as const; // congress members are imported, not listed
const FLOOR = '2012-01-01'; // the scorecard starts here

const required = (field: string) =>
  z.string({ error: `${field} is required` }).min(1, `${field} is required`);

function realDay(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const day = (field: string) =>
  z
    .string({ error: `${field} must be YYYY-MM-DD` })
    .regex(/^\d{4}-\d{2}-\d{2}$/, `${field} must be YYYY-MM-DD`)
    .refine(realDay, `${field} is not a real calendar date`)
    .refine((s) => s >= FLOOR, `${field} must be on or after ${FLOOR}`);

const PersonSchema = z
  .object({
    slug: z
      .string({ error: 'slug is required' })
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'slug must be lowercase-hyphenated'),
    name: required('name'),
    group: z.enum(PEOPLE_GROUPS, { error: 'group must be tv, strategist or ceo' }),
    role: required('role'),
    organization: required('organization'),
    aliases: z.array(z.string().min(1)).default([]),
    active_from: day('active_from'),
    active_to: day('active_to').optional(),
  })
  .refine((p) => p.active_to === undefined || p.active_to >= p.active_from, {
    message: 'active_to must not be before active_from',
    path: ['active_to'],
  });

const ConfigSchema = z.object({
  /** The owner's switch: collection waits until it is true. A missing key means not approved. */
  approved: z.boolean({ error: 'approved must be true or false' }).default(false),
  people: z.array(PersonSchema),
});

export type PersonConfig = z.infer<typeof PersonSchema>;

/** Lowercase, no accents, no apostrophes, hyphens as spaces: how names are compared for collisions. */
export function normalizeName(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/-/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reads and validates config/people.yaml. Throws on a duplicate slug, unknown group, bad or impossible date,
 * a date before 2012-01-01, or a name or alias shared by two different people.
 */
export function loadPeopleConfig(path = 'config/people.yaml'): PersonConfig[] {
  return readConfig(path).people;
}

/** Whether the owner has set `approved: true` in config/people.yaml (a missing key is false). Throws like loadPeopleConfig. */
export function peopleListApproved(path = 'config/people.yaml'): boolean {
  return readConfig(path).approved;
}

function readConfig(path: string): { approved: boolean; people: PersonConfig[] } {
  const parsed = ConfigSchema.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`people.yaml: ${issues.join('; ')}`);
  }
  const { people } = parsed.data;
  const slugs = new Set<string>();
  const owners = new Map<string, string>();
  for (const p of people) {
    if (slugs.has(p.slug)) throw new Error(`people.yaml: duplicate slug "${p.slug}"`);
    slugs.add(p.slug);
    for (const label of new Set([p.name, ...p.aliases].map(normalizeName))) {
      const other = owners.get(label);
      if (other !== undefined) {
        throw new Error(
          `people.yaml: the name or alias "${label}" is used by both "${other}" and "${p.slug}"`,
        );
      }
      owners.set(label, p.slug);
    }
  }
  return parsed.data;
}
