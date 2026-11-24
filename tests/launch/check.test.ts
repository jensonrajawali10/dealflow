import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Db } from '../../src/db/client';
import { call, draft, flag, job, outcome, person, prices, asset, source } from '../../src/db/schema';
import { exitCodeOf, formatReport, launchCheck, type CheckLine } from '../../src/launch/check';
import { syncPeople } from '../../src/jobs/sync-people';
import { createTestDb } from '../helpers/db';

const GOOD_ENV = { ADMIN_PASSWORD: 'a-long-test-password', SESSION_SECRET: 'x'.repeat(40), MODEL_API_KEY: 'test-key-value' };
const TODAY = '2026-11-12';

/** A folder holding a people list and a scoring fixture, so a check does not depend on the repo's own files. */
function scratch(people: string[], checkedBy: (string | undefined)[], approved = true) {
  const dir = mkdtempSync(path.join(tmpdir(), 'launch-check-'));
  const peoplePath = path.join(dir, 'people.yaml');
  writeFileSync(
    peoplePath,
    `approved: ${approved}\npeople:\n${people
      .map((slug) => `  - { slug: ${slug}, name: ${slug}, group: tv, role: Host, organization: Net, active_from: 2015-01-01 }`)
      .join('\n')}\n`,
  );
  const fixturePath = path.join(dir, 'cases.yaml');
  writeFileSync(
    fixturePath,
    `cases:\n${checkedBy.map((c, i) => `  - { name: 'case ${i}'${c === undefined ? '' : `, checked_by: '${c}'`} }`).join('\n')}\n`,
  );
  return { peoplePath, fixturePath };
}

const files = scratch(['ann', 'bob'], ['JR', 'JR']);
const opts = (over: Partial<NonNullable<Parameters<typeof launchCheck>[2]>> = {}) => ({
  env: GOOD_ENV,
  ...files,
  ...over,
});

async function run(db: Db, over = {}, today = TODAY): Promise<CheckLine[]> {
  return launchCheck(db, today, opts(over));
}
const line = (lines: CheckLine[], name: string) => {
  const found = lines.find((l) => l.name === name);
  if (!found) throw new Error(`no line "${name}" in: ${lines.map((l) => l.name).join(' | ')}`);
  return found;
};

async function addPerson(db: Db, slug: string, group: 'tv' | 'strategist' | 'ceo' | 'congress' = 'tv') {
  const [p] = await db.insert(person).values({ slug, name: slug, group }).returning();
  return p.id;
}
async function addSource(db: Db, over: Partial<typeof source.$inferInsert> = {}) {
  const [s] = await db
    .insert(source)
    .values({ url: 'https://example.com/a', archivedUrl: 'https://web.archive.org/web/1/https://example.com/a', ...over })
    .returning();
  return s.id;
}
async function addCall(db: Db, personId: number, over: Partial<typeof call.$inferInsert> = {}) {
  const [c] = await db
    .insert(call)
    .values({ personId, madeAt: new Date('2026-01-05T17:00:00Z'), type: 'stance', direction: 'bullish', ...over })
    .returning();
  return c.id;
}

describe('launchCheck', () => {
  it('has the thirteen checks, coverage one line per group', async () => {
    const db = await createTestDb();
    const lines = await run(db);
    expect(lines.map((l) => l.name)).toEqual([
      'Sources',
      'Coverage: tv',
      'Coverage: strategist',
      'Coverage: ceo',
      'Coverage: congress',
      'Scoring',
      'Prices',
      'Waiting for a person',
      'Collectors',
      'Skipped searches',
      'People list',
      'People list approved',
      'Scoring cases',
      'Admin login',
      'Model key',
      'Tests',
    ]);
  });

  it('sources: passes when every call has a link and an archived copy', async () => {
    const db = await createTestDb();
    const p = await addPerson(db, 'ann');
    await addCall(db, p, { sourceId: await addSource(db) });
    expect(line(await run(db), 'Sources')).toEqual({ name: 'Sources', level: 'PASS', detail: 'every published call has a source link and an archived copy (1 checked)' });
  });

  it('sources: fails with the count and the call ids when a link or archived copy is missing', async () => {
    const db = await createTestDb();
    const p = await addPerson(db, 'ann');
    const good = await addCall(db, p, { sourceId: await addSource(db) });
    const noSource = await addCall(db, p);
    const noArchive = await addCall(db, p, { sourceId: await addSource(db, { archivedUrl: null }) });
    const l = line(await run(db), 'Sources');
    expect(l.level).toBe('FAIL');
    expect(l.detail).toBe(`2 of 3 published calls lack a source link or an archived copy (call ids ${noSource}, ${noArchive})`);
    expect(l.detail).not.toContain(String(good) + ')');
  });

  it('sources: names only five call ids', async () => {
    const db = await createTestDb();
    const p = await addPerson(db, 'ann');
    for (let i = 0; i < 7; i++) await addCall(db, p);
    expect(line(await run(db), 'Sources').detail).toMatch(/^7 of 7 .*\(call ids 1, 2, 3, 4, 5 and 2 more\)$/);
  });

  it('coverage: passes with every year, notes missing years, fails when a group has no calls', async () => {
    const db = await createTestDb();
    const tv = await addPerson(db, 'ann', 'tv');
    const strat = await addPerson(db, 'bob', 'strategist');
    for (const y of [2012, 2013, 2014]) await addCall(db, tv, { madeAt: new Date(`${y}-06-10T17:00:00Z`) });
    for (const y of [2013, 2014]) await addCall(db, strat, { madeAt: new Date(`${y}-06-10T17:00:00Z`) });
    const lines = await run(db, {}, '2014-09-01');
    expect(line(lines, 'Coverage: tv')).toEqual({ name: 'Coverage: tv', level: 'PASS', detail: 'calls in every year, 2012-2014' });
    expect(line(lines, 'Coverage: strategist')).toEqual({
      name: 'Coverage: strategist',
      level: 'NOTE',
      detail: 'calls in 2013-2014; none in 2012',
    });
    expect(line(lines, 'Coverage: ceo')).toEqual({ name: 'Coverage: ceo', level: 'FAIL', detail: 'no calls yet' });
    expect(line(lines, 'Coverage: congress').level).toBe('FAIL');
  });

  it('coverage: reads a trade in the year of its trade date and a call in its New York year', async () => {
    const db = await createTestDb();
    const c = await addPerson(db, 'rep', 'congress');
    const t = await addPerson(db, 'ann', 'tv');
    await addCall(db, c, { type: 'trade', tradeDate: '2012-03-01', madeAt: new Date('2013-01-20T12:00:00Z') });
    await addCall(db, t, { madeAt: new Date('2014-01-01T03:00:00Z') }); // 22:00 on 31 Dec 2013 in New York
    const lines = await run(db, {}, '2014-02-01');
    expect(line(lines, 'Coverage: congress').detail).toBe('calls in 2012; none in 2013-2014');
    expect(line(lines, 'Coverage: tv').detail).toBe('calls in 2013; none in 2012, 2014');
  });

  it('scoring: passes when every call has an outcome, fails with the count when some have none', async () => {
    const db = await createTestDb();
    const p = await addPerson(db, 'ann');
    const a = await addCall(db, p);
    expect(line(await run(db), 'Scoring')).toEqual({ name: 'Scoring', level: 'FAIL', detail: '1 of 1 calls have no outcome: run the scoring job (npm run job:score-all)' });
    await db.insert(outcome).values({ callId: a, verdict: 'open' });
    expect(line(await run(db), 'Scoring')).toEqual({ name: 'Scoring', level: 'PASS', detail: 'every call has an outcome (1 checked)' });
    // a call a reviewer took down is not scored, so it needs no outcome
    await addCall(db, p, { takenDownAt: new Date('2026-11-01T12:00:00Z'), takenDownReason: 'Misattributed.' });
    expect(line(await run(db), 'Scoring')).toEqual({ name: 'Scoring', level: 'PASS', detail: 'every call has an outcome (1 checked)' });
  });

  async function addSpyPrice(db: Db, date: string) {
    const [a] = await db.insert(asset).values({ ticker: 'SPY', name: 'SPY', type: 'etf' }).returning();
    await db.insert(prices).values({ assetId: a.id, date, close: 1, adjClose: 1 });
  }

  it('prices: passes within 5 days, fails beyond that or with none', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'Prices')).toEqual({ name: 'Prices', level: 'FAIL', detail: 'no prices are loaded: run the price job (npm run job:load-prices)' });
    await addSpyPrice(db, '2026-11-07');
    expect(line(await run(db, {}, '2026-11-12'), 'Prices')).toEqual({ name: 'Prices', level: 'PASS', detail: 'newest price day is 2026-11-07, 5 days before 2026-11-12' });
    const late = line(await run(db, {}, '2026-11-13'), 'Prices');
    expect(late).toEqual({ name: 'Prices', level: 'FAIL', detail: 'newest price day is 2026-11-07, 6 days before 2026-11-13: run the price job (npm run job:load-prices)' });
  });

  it('waiting for a person: passes at zero, notes the three counts otherwise', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'Waiting for a person')).toEqual({
      name: 'Waiting for a person',
      level: 'PASS',
      detail: 'no drafts waiting for review, no open flags, no claims past their deadline without a resolution',
    });
    const p = await addPerson(db, 'ann');
    await db.insert(draft).values({ status: 'sampled', kind: 'call' });
    await db.insert(draft).values({ status: 'published', kind: 'call' }); // not waiting
    const callId = await addCall(db, p);
    await db.insert(flag).values({ callId, reason: 'wrong date' });
    await addCall(db, p, { type: 'claim', claimText: 'Robotaxis by 2020', deadline: '2020-12-31' });
    await addCall(db, p, { type: 'claim', claimText: 'Resolved one', deadline: '2020-12-31', resolution: false });
    expect(line(await run(db), 'Waiting for a person')).toEqual({
      name: 'Waiting for a person',
      level: 'NOTE',
      detail: '1 draft waiting for review, 1 open flag, 1 claim past its deadline without a resolution',
    });
  });

  it('collectors: notes the jobs by status and a paused job’s note', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'Collectors')).toEqual({ name: 'Collectors', level: 'NOTE', detail: 'no jobs yet' });
    await db.insert(job).values([
      { feed: 'tv', year: 2024, status: 'published' },
      { feed: 'ceo', year: 2024, status: 'published' },
      { feed: 'strategist', year: 2024, status: 'capped', cursor: { note: 'the model provider said slow down' } },
      { feed: 'tv', year: 2023, status: 'queued' },
    ]);
    const l = line(await run(db), 'Collectors');
    expect(l.level).toBe('NOTE');
    expect(l.detail).toBe('4 jobs: 1 queued, 1 capped, 2 published; strategist 2024 is paused: the model provider said slow down');
  });

  it('collectors: lists a note only for a capped or blocked job, not a published one with a leftover note', async () => {
    const db = await createTestDb();
    await db.insert(job).values([
      { feed: 'tv', year: 2024, status: 'published', cursor: { note: 'an old pause' } },
      { feed: 'ceo', year: 2024, status: 'blocked_total_cap', cursor: { note: 'allowance spent' } },
    ]);
    expect(line(await run(db), 'Collectors').detail).toBe('2 jobs: 1 blocked_total_cap, 1 published; ceo 2024 is paused: allowance spent');
  });

  it('skipped searches: passes at zero, notes the total and the jobs otherwise', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'Skipped searches')).toEqual({ name: 'Skipped searches', level: 'PASS', detail: 'no search was skipped' });
    await db.insert(job).values([
      { feed: 'tv', year: 2024, status: 'published', skipped: [{ key: 'ann|2024-01-01|2024-01-31', note: 'x', day: '2026-11-10' }] },
      { feed: 'ceo', year: 2024, status: 'capped', skipped: [{ key: 'bob|2024-01-01|2024-12-31', note: 'y', day: '2026-11-11' }, { key: 'cy|2024-01-01|2024-12-31', note: 'z', day: '2026-11-11' }] },
    ]);
    expect(line(await run(db), 'Skipped searches')).toEqual({
      name: 'Skipped searches',
      level: 'NOTE',
      detail: '3 units were skipped because their page search kept failing for 3 days in a row (ceo 2024: 2, tv 2024: 1)',
    });
  });

  it('people list: passes when config and table match, fails when either has someone the other lacks', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'People list').level).toBe('FAIL');
    await syncPeople(db, files.peoplePath);
    expect(line(await run(db), 'People list')).toEqual({ name: 'People list', level: 'PASS', detail: 'all 2 people in config/people.yaml are in the database, and no others' });
    await addPerson(db, 'carl'); // in the table, not in the file
    await addPerson(db, 'a-member', 'congress'); // members of Congress are not in the file and do not count
    const l = line(await run(db), 'People list');
    expect(l.level).toBe('FAIL');
    expect(l.detail).toBe('in the database but not in config/people.yaml: carl: run the people sync (npm run job:sync-people)');
  });

  it('the launch check line is FAIL until approved and PASS after', async () => {
    const db = await createTestDb();
    const waiting = scratch(['ann', 'bob'], ['JR', 'JR'], false);
    expect(line(await run(db, waiting), 'People list approved')).toEqual({
      name: 'People list approved',
      level: 'FAIL',
      detail: 'set approved: true in config/people.yaml after checking docs/decisions/people-list.md',
    });
    expect(line(await run(db), 'People list approved')).toEqual({
      name: 'People list approved',
      level: 'PASS',
      detail: 'approved: true in config/people.yaml',
    });
  });

  it('people list: names who is missing from the database', async () => {
    const db = await createTestDb();
    await addPerson(db, 'ann');
    const l = line(await run(db), 'People list');
    expect(l.detail).toBe('in config/people.yaml but not in the database: bob: run the people sync (npm run job:sync-people)');
  });

  it('scoring cases: needs at least ten checked cases (or all of them when there are fewer)', async () => {
    const db = await createTestDb();
    const cases = (checked: number, total: number) =>
      scratch(['ann'], Array.from({ length: total }, (_, i) => (i < checked ? 'JR' : i % 2 ? '' : undefined)));
    const check = async (checked: number, total: number) =>
      line(await run(db, { fixturePath: cases(checked, total).fixturePath }), 'Scoring cases');
    expect(await check(3, 56)).toEqual({ name: 'Scoring cases', level: 'FAIL', detail: 'only 3 of 56 cases were checked by a person; at least 10 needed' });
    expect(await check(9, 56)).toMatchObject({ level: 'FAIL' });
    expect(await check(10, 56)).toEqual({ name: 'Scoring cases', level: 'PASS', detail: '10 of 56 cases were checked by a person (at least 10 needed)' });
    expect(await check(12, 56)).toEqual({ name: 'Scoring cases', level: 'PASS', detail: '12 of 56 cases were checked by a person (at least 10 needed)' });
    // A short fixture needs all of its cases checked.
    expect(await check(2, 2)).toEqual({ name: 'Scoring cases', level: 'PASS', detail: '2 of 2 cases were checked by a person (at least 2 needed)' });
    expect(await check(1, 2)).toMatchObject({ level: 'FAIL' });
    // Blank names do not count.
    const blank = scratch(['ann'], ['  ']);
    expect(line(await run(db, { fixturePath: blank.fixturePath }), 'Scoring cases').level).toBe('FAIL');
  });

  it('scoring cases: an empty fixture is a FAIL of its own', async () => {
    const db = await createTestDb();
    const empty = scratch(['ann'], []);
    expect(line(await run(db, { fixturePath: empty.fixturePath }), 'Scoring cases')).toEqual({
      name: 'Scoring cases',
      level: 'FAIL',
      detail: 'the scoring fixture has no cases',
    });
  });

  it('admin login: passes when both settings are set, fails otherwise, never shows a value', async () => {
    const db = await createTestDb();
    const ok = line(await run(db), 'Admin login');
    expect(ok.level).toBe('PASS');
    const shown = JSON.stringify(ok);
    expect(shown).not.toContain(GOOD_ENV.ADMIN_PASSWORD);
    expect(shown).not.toContain(GOOD_ENV.SESSION_SECRET);
    const bad = line(await run(db, { env: { ...GOOD_ENV, SESSION_SECRET: 'short' } }), 'Admin login');
    expect(bad.level).toBe('FAIL');
    expect(JSON.stringify(bad)).not.toContain('short');
    expect(bad.detail).toContain('ADMIN_PASSWORD');
  });

  it('admin login: fails when the password is shorter than 16 characters, passes at 16, never shows it', async () => {
    const db = await createTestDb();
    const short = 'abcdefghijklmno'; // 15 characters
    const bad = line(await run(db, { env: { ...GOOD_ENV, ADMIN_PASSWORD: short } }), 'Admin login');
    expect(bad.level).toBe('FAIL');
    expect(bad.detail).toContain('at least 16 random characters');
    expect(JSON.stringify(bad)).not.toContain(short);
    const exact = 'abcdefghijklmnop'; // 16 characters
    const ok = line(await run(db, { env: { ...GOOD_ENV, ADMIN_PASSWORD: exact } }), 'Admin login');
    expect(ok.level).toBe('PASS');
    expect(JSON.stringify(ok)).not.toContain(exact);
  });

  it('model key: only says whether it is set', async () => {
    const db = await createTestDb();
    const set = line(await run(db), 'Model key');
    expect(set).toEqual({ name: 'Model key', level: 'NOTE', detail: 'MODEL_API_KEY is set' });
    expect(line(await run(db, { env: {} }), 'Model key')).toEqual({ name: 'Model key', level: 'NOTE', detail: 'MODEL_API_KEY is not set' });
  });

  it('tests: not run without the flag; with it, the exit code decides', async () => {
    const db = await createTestDb();
    expect(line(await run(db), 'Tests')).toEqual({ name: 'Tests', level: 'NOTE', detail: 'not run; use --with-tests' });
    expect(line(await run(db, { withTests: true, runTests: async () => 0 }), 'Tests')).toEqual({ name: 'Tests', level: 'PASS', detail: 'npx vitest run passed' });
    expect(line(await run(db, { withTests: true, runTests: async () => 1 }), 'Tests')).toEqual({ name: 'Tests', level: 'FAIL', detail: 'npx vitest run failed (exit code 1)' });
  });

  it('a check that throws becomes a FAIL line and the others still run', async () => {
    const db = await createTestDb();
    const lines = await run(db, { peoplePath: path.join(tmpdir(), 'no-such-folder', 'people.yaml') });
    const l = line(lines, 'People list');
    expect(l.level).toBe('FAIL');
    expect(l.detail).toContain('ENOENT');
    expect(lines).toHaveLength(16);
    expect(line(lines, 'Admin login').level).toBe('PASS');
  });
});

describe('the command’s output', () => {
  const lines: CheckLine[] = [
    { name: 'A', level: 'PASS', detail: 'fine' },
    { name: 'B', level: 'NOTE', detail: 'look' },
    { name: 'C', level: 'FAIL', detail: 'broken' },
  ];

  it('exits 1 when any line is FAIL, else 0', () => {
    expect(exitCodeOf(lines)).toBe(1);
    expect(exitCodeOf(lines.slice(0, 2))).toBe(0);
    expect(exitCodeOf([])).toBe(0);
  });

  it('prints one line per check and a one-line total', () => {
    expect(formatReport(lines)).toBe(
      ['PASS  A: fine', 'NOTE  B: look', 'FAIL  C: broken', '1 PASS, 1 NOTE, 1 FAIL'].join('\n'),
    );
  });
});
