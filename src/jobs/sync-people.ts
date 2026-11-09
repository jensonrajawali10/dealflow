import { loadPeopleConfig } from "../core/people";
import type { Db } from "../db/client";
import { person } from "../db/schema";

/**
 * Upserts config/people.yaml into the person table by slug. Aliases and active dates stay in the config.
 * Refuses (changing nothing) when a slug belongs to a congress member. Rows no longer in the file are kept,
 * because calls reference person.id; they are returned and logged as `stale`.
 */
export async function syncPeople(
  db: Db,
  path = "config/people.yaml",
): Promise<{ upserted: number; stale: string[] }> {
  const people = loadPeopleConfig(path);
  const existing = await db
    .select({ slug: person.slug, group: person.group })
    .from(person);

  const slugs = new Set(people.map((p) => p.slug));
  const clashes = existing
    .filter((r) => r.group === "congress" && slugs.has(r.slug))
    .map((r) => r.slug);
  if (clashes.length > 0) {
    throw new Error(
      `people.yaml slug clashes with a congress member: ${clashes.map((s) => `"${s}"`).join(", ")}. Rename it.`,
    );
  }

  for (const p of people) {
    const values = {
      slug: p.slug,
      name: p.name,
      group: p.group,
      role: p.role,
      organization: p.organization,
    };
    await db
      .insert(person)
      .values(values)
      .onConflictDoUpdate({ target: person.slug, set: values });
  }

  const stale = existing
    .filter((r) => r.group !== "congress" && !slugs.has(r.slug))
    .map((r) => r.slug)
    .sort();
  if (stale.length > 0) {
    console.warn(
      `syncPeople: person rows not in ${path}, kept: ${stale.join(", ")}`,
    );
  }
  return { upserted: people.length, stale };
}
