import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadPeopleConfig, peopleListApproved } from '../../src/core/people';
import type { Db } from '../../src/db/client';
import { person } from '../../src/db/schema';
import { syncPeople } from '../../src/jobs/sync-people';
import { createTestDb } from '../helpers/db';

function yamlFile(body: string): string {
  const path = join(mkdtempSync(join(tmpdir(), 'people-')), 'people.yaml');
  writeFileSync(path, body);
  return path;
}

type Fields = Record<string, string | undefined>;

/** One people.yaml entry with valid defaults; a field set to undefined is left out. */
function entry(slug: string, fields: Fields = {}): string {
  const all: Fields = {
    slug,
    name: `Name ${slug}`,
    group: 'tv',
    role: 'Host',
    organization: 'Network',
    aliases: `[Alias ${slug}]`,
    active_from: '2012-01-01',
    ...fields,
  };
  const lines = Object.entries(all)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}: ${value}`);
  return `\n  - ${lines.join('\n    ')}`;
}

const config = (...entries: string[]) => yamlFile(`approved: true\npeople:${entries.join('')}\n`);
/** A list the owner has not approved: the same file with the switch left at false. */
const unapproved = (...entries: string[]) => yamlFile(`approved: false\npeople:${entries.join('')}\n`);

/** The columns config/people.yaml manages (the Congress member columns belong to sync-members). */
type PersonRow = Pick<typeof person.$inferSelect, 'slug' | 'name' | 'group' | 'role' | 'organization'>;

/** The person row that entry(slug, fields) should produce. */
const row = (slug: string, fields: Partial<PersonRow> = {}): PersonRow => ({
  slug,
  name: `Name ${slug}`,
  group: 'tv',
  role: 'Host',
  organization: 'Network',
  ...fields,
});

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

  it('accepts active_to equal to active_from', () => {
    const path = config(entry('a', { active_from: '2016-02-29', active_to: '2016-02-29' }));
    expect(loadPeopleConfig(path)[0]).toMatchObject({
      active_from: '2016-02-29',
      active_to: '2016-02-29',
    });
  });

  it('accepts an alias that matches the same person’s name once hyphens are ignored', () => {
    const path = config(
      entry('mohamed-el-erian', { name: 'Mohamed El-Erian', aliases: '[Mohamed El Erian]' }),
    );
    expect(loadPeopleConfig(path)[0].aliases).toEqual(['Mohamed El Erian']);
  });

  const rejections: [string, string[], RegExp][] = [
    ['group congress', [entry('a', { group: 'congress' })], /group must be tv, strategist or ceo/],
    ['an unknown group', [entry('a', { group: 'pundit' })], /group must be tv, strategist or ceo/],
    ['a bad slug', [entry('Jim_Cramer')], /slug must be lowercase-hyphenated/],
    [
      'a bad date format',
      [entry('a', { active_from: '2014-1-5' })],
      /active_from must be YYYY-MM-DD/,
    ],
    [
      'an impossible date',
      [entry('a', { active_to: '2025-02-30' })],
      /active_to is not a real calendar date/,
    ],
    ['a missing role', [entry('a', { role: undefined })], /role is required/],
    [
      'active_to before active_from',
      [entry('a', { active_from: '2015-06-01', active_to: '2015-05-31' })],
      /active_to must not be before active_from/,
    ],
    [
      'active_from before 2012',
      [entry('a', { active_from: '2011-12-31' })],
      /active_from must be on or after 2012-01-01/,
    ],
    [
      'active_to before 2012',
      [entry('a', { active_to: '2011-12-31' })],
      /active_to must be on or after 2012-01-01/,
    ],
    [
      'a duplicate slug',
      [
        entry('same', { name: 'First Person' }),
        entry('same', { name: 'Second Person', group: 'ceo' }),
      ],
      /duplicate slug "same"/,
    ],
    [
      'two people with the same name',
      [
        entry('pat-doe', { name: 'Pat Doe' }),
        entry('pat-doe-2', { name: 'Pat Doe' }),
      ],
      /"pat doe" is used by both "pat-doe" and "pat-doe-2"/,
    ],
    [
      "an alias equal to another person's name apart from case, accents and hyphens",
      [
        entry('a', { name: 'José Núñez-Pérez' }),
        entry('b', { aliases: '[JOSE NUNEZ PEREZ]' }),
      ],
      /"jose nunez perez" is used by both "a" and "b"/,
    ],
    [
      'two aliases that differ only in apostrophes',
      [
        entry('a', { aliases: "[Kevin O'Leary]" }),
        entry('b', { aliases: '[Kevin O’Leary]' }),
      ],
      /"kevin oleary" is used by both "a" and "b"/,
    ],
  ];

  it.each(rejections)('rejects %s', (_case, entries, message) => {
    expect(() => loadPeopleConfig(config(...entries))).toThrow(message);
  });

  it('loads the shipped config/people.yaml', () => {
    const people = loadPeopleConfig();
    const slugs = new Set(people.map((p) => p.slug));
    expect(people).toHaveLength(89);
    for (const slug of [
      'jim-cramer',
      'bob-chapek',
      'josh-damaro',
      'john-ternus',
      'vikram-pandit',
      'rex-tillerson',
      'jonathan-glionna',
      // one strategist per added bank
      'david-kostin', // Goldman Sachs
      'mike-wilson', // Morgan Stanley
      'dubravko-lakos-bujas', // JPMorgan
      'scott-chronert', // Citigroup
      'venu-krishna', // Barclays
      'savita-subramanian', // Bank of America
      'lori-calvasina', // RBC Capital Markets
      'brian-belski', // BMO Capital Markets
      'john-stoltzfus', // Oppenheimer
      'david-bianco', // Deutsche Bank
      'keith-parker', // UBS
      'jonathan-golub', // Credit Suisse (filed under Seaport)
      'chris-harvey', // Wells Fargo
      'julian-emanuel', // Evercore ISI
      'barry-bannister', // Stifel
    ])
      expect(slugs, slug).toContain(slug);
    for (const g of ['tv', 'strategist', 'ceo']) expect(people.some((p) => p.group === g)).toBe(true);
  });
});

describe('the approval switch', () => {
  const one = entry('a');

  it('a people file without the key, or with approved: false, is not approved; approved: true is; "yes" is a validation error', () => {
    expect(peopleListApproved(yamlFile(`people:${one}\n`))).toBe(false);
    expect(peopleListApproved(yamlFile(`approved: false\npeople:${one}\n`))).toBe(false);
    expect(peopleListApproved(yamlFile(`approved: true\npeople:${one}\n`))).toBe(true);
    expect(() => peopleListApproved(yamlFile(`approved: "yes"\npeople:${one}\n`))).toThrow(/approved/);
    expect(() => loadPeopleConfig(yamlFile(`approved: "yes"\npeople:${one}\n`))).toThrow(/approved/);
  });

  it('loadPeopleConfig returns the same people whatever the approval says', () => {
    const people = loadPeopleConfig(yamlFile(`people:${one}\n`));
    expect(people).toHaveLength(1);
    expect(loadPeopleConfig(unapproved(one))).toEqual(people);
    expect(loadPeopleConfig(config(one))).toEqual(people);
  });
});

describe('syncPeople', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Every person row without its id, sorted by slug. */
  const rows = async (db: Db): Promise<PersonRow[]> =>
    (await db.select().from(person))
      .map((r) => ({
        slug: r.slug,
        name: r.name,
        group: r.group,
        role: r.role,
        organization: r.organization,
      }))
      .sort((x, y) => x.slug.localeCompare(y.slug));

  it('upserts by slug without duplicating, and updates changed fields', async () => {
    const db = await createTestDb();
    const path = config(entry('a'), entry('b', { group: 'ceo' }));
    expect(await syncPeople(db, path)).toEqual({ upserted: 2, stale: [] });
    expect(await syncPeople(db, path)).toEqual({ upserted: 2, stale: [] });
    expect(await rows(db)).toEqual([row('a'), row('b', { group: 'ceo' })]);

    const changed = {
      name: 'New Name',
      group: 'strategist',
      role: 'Anchor',
      organization: 'Other Network',
    } as const;
    await syncPeople(db, config(entry('a', changed), entry('b', { group: 'ceo' })));
    expect(await rows(db)).toEqual([row('a', changed), row('b', { group: 'ceo' })]);
  });

  it('sync-people refuses an unapproved list and writes nothing (the command then exits with code 1)', async () => {
    const db = await createTestDb();
    await expect(syncPeople(db, unapproved(entry('a'), entry('b')))).rejects.toThrow(/not approved[\s\S]*approved: true/);
    expect(await rows(db)).toEqual([]);
    expect(await syncPeople(db, config(entry('a')))).toEqual({ upserted: 1, stale: [] });
  });

  it('refuses a slug that belongs to a congress member and changes nothing', async () => {
    const db = await createTestDb();
    const congressRow = row('a', {
      name: 'Rep. A',
      group: 'congress',
      role: 'Representative',
      organization: 'House',
    });
    await db.insert(person).values(congressRow);

    await expect(syncPeople(db, config(entry('a'), entry('b')))).rejects.toThrow(/congress.*"a"/);
    expect(await rows(db)).toEqual([congressRow]);
  });

  it('returns and logs rows no longer in the file as stale, keeping them and ignoring congress rows', async () => {
    const db = await createTestDb();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await db.insert(person).values(row('rep-c', { group: 'congress' }));
    await syncPeople(db, config(entry('a'), entry('b'), entry('old-name')));
    expect(warn).not.toHaveBeenCalled();

    expect(await syncPeople(db, config(entry('a'), entry('new-name')))).toEqual({
      upserted: 2,
      stale: ['b', 'old-name'],
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/not in .*people\.yaml.*: b, old-name/),
    );
    const slugsAfter = (await rows(db)).map((r) => r.slug);
    expect(slugsAfter).toEqual(['a', 'b', 'new-name', 'old-name', 'rep-c']);
  });
});
