import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadPeopleConfig, peopleListApproved } from '../core/people';
import { type Db, getDb } from '../db/client';
import { person } from '../db/schema';

/**
 * Upserts config/people.yaml into the person table by slug, once the owner has approved the list (`approved: true`);
 * until then it throws and writes nothing. Aliases and active dates stay in the config.
 * Refuses (changing nothing) when a slug belongs to a congress member. Rows no longer in the file are kept,
 * because calls reference person.id; they are returned and logged as `stale`. The congress check and the
 * upserts run in one transaction.
 */
export async function syncPeople(
  db: Db,
  path = 'config/people.yaml',
): Promise<{ upserted: number; stale: string[] }> {
  if (!peopleListApproved(path)) {
    throw new Error(
      `The people list is not approved yet (${path}, approved: false), so nothing was synced. Check every entry in docs/decisions/people-list.md, then set approved: true.`,
    );
  }
  const people = loadPeopleConfig(path);
  const slugs = new Set(people.map((p) => p.slug));

  const stale = await db.transaction(async (tx) => {
    const existing = await tx.select({ slug: person.slug, group: person.group }).from(person);
    const clashes = existing
      .filter((r) => r.group === 'congress' && slugs.has(r.slug))
      .map((r) => r.slug);
    if (clashes.length > 0) {
      throw new Error(
        `people.yaml slug clashes with a congress member: ${clashes.map((s) => `"${s}"`).join(', ')}. Rename it.`,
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
      await tx.insert(person).values(values).onConflictDoUpdate({ target: person.slug, set: values });
    }

    return existing
      .filter((r) => r.group !== 'congress' && !slugs.has(r.slug))
      .map((r) => r.slug)
      .sort();
  });

  if (stale.length > 0) {
    console.warn(`syncPeople: person rows not in ${path}, kept: ${stale.join(', ')}`);
  }
  return { upserted: people.length, stale };
}

async function main() {
  const { upserted, stale } = await syncPeople(getDb());
  console.log(`Synced ${upserted} people from config/people.yaml${stale.length > 0 ? `; ${stale.length} rows no longer in the file were kept` : ''}`);
}

/**
 * Whether node was started with this file (npm run job:sync-people), not a test that imports syncPeople. Node gives an
 * entry script its real path as import.meta.url, so argv[1] is resolved through any symlinks before comparing.
 */
function isScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false; // argv[1] is no file on disk, so it is not this one
  }
}

if (isScript()) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
