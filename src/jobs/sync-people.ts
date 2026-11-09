import { loadPeopleConfig } from '../core/people';
import type { Db } from '../db/client';
import { person } from '../db/schema';

/** Upserts config/people.yaml into the person table by slug. Aliases and active dates stay in the config. */
export async function syncPeople(db: Db, path = 'config/people.yaml'): Promise<{ upserted: number }> {
  const people = loadPeopleConfig(path);
  for (const p of people) {
    const values = { slug: p.slug, name: p.name, group: p.group, role: p.role, organization: p.organization };
    await db.insert(person).values(values).onConflictDoUpdate({ target: person.slug, set: values });
  }
  return { upserted: people.length };
}
