import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPeopleConfig } from '../../src/core/people';
import { person } from '../../src/db/schema';
import { syncPeople } from '../../src/jobs/sync-people';
import { createTestDb } from '../helpers/db';

function yamlFile(body: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'people-')), 'people.yaml');
  writeFileSync(path, body);
  return path;
}

const entry = (slug: string, group = 'tv') => `
  - slug: ${slug}
    name: Name ${slug}
    group: ${group}
    role: Host
    organization: Network
    aliases: [Alias ${slug}]
    active_from: 2012-01-01`;

describe('loadPeopleConfig', () => {
  it('reads entries and defaults aliases to empty', () => {
    const path = yamlFile(`people:
  - slug: a-b
    name: A B
    group: ceo
    role: CEO
    organization: Acme
    active_from: 2015-03-01
    active_to: 2020-06-30
`);
    expect(loadPeopleConfig(path)).toEqual([
      {
        slug: 'a-b',
        name: 'A B',
        group: 'ceo',
        role: 'CEO',
        organization: 'Acme',
        aliases: [],
        active_from: '2015-03-01',
        active_to: '2020-06-30',
      },
    ]);
  });

  it('rejects duplicate slugs', () => {
    const path = yamlFile(`people:${entry('same')}${entry('same', 'ceo')}\n`);
    expect(() => loadPeopleConfig(path)).toThrow(/duplicate slug.*same/i);
  });

  it('rejects an unknown group', () => {
    const path = yamlFile(`people:${entry('x', 'pundit')}\n`);
    expect(() => loadPeopleConfig(path)).toThrow();
  });

  it('rejects active_to before active_from', () => {
    const path = yamlFile(`people:${entry('x')}\n    active_to: 2011-01-01\n`);
    expect(() => loadPeopleConfig(path)).toThrow(/active_to/);
  });

  it('loads the shipped config/people.yaml', () => {
    const people = loadPeopleConfig();
    expect(people.length).toBeGreaterThan(40);
    expect(people.some((p) => p.slug === 'jim-cramer')).toBe(true);
    for (const g of ['tv', 'strategist', 'ceo']) expect(people.some((p) => p.group === g)).toBe(true);
  });
});

describe('syncPeople', () => {
  it('upserts by slug without duplicating, and updates changed fields', async () => {
    const db = await createTestDb();
    const path = yamlFile(`people:${entry('a')}${entry('b', 'ceo')}\n`);
    expect(await syncPeople(db, path)).toEqual({ upserted: 2 });
    expect(await syncPeople(db, path)).toEqual({ upserted: 2 });
    expect(await db.select().from(person)).toHaveLength(2);

    const changed = yamlFile(`people:${entry('a').replace('Host', 'Anchor')}${entry('b', 'ceo')}\n`);
    await syncPeople(db, changed);
    const rows = await db.select().from(person);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.slug === 'a')?.role).toBe('Anchor');
  });
});
