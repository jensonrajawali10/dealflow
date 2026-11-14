import { readFileSync } from 'node:fs';
import { asc, eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import { extractCalls } from '../../src/agents/extract';
import type { ExtractionModel } from '../../src/agents/model';
import type { PersonConfig } from '../../src/core/people';
import { asset, draft, job, person, source } from '../../src/db/schema';
import { strategistPeriods, strategistSpec } from '../../src/feeds/strategist';
import { readAssetsConfig, syncAssetsConfig } from '../../src/prices/load';
import { createTestDb } from '../helpers/db';
import { pagesFetch } from '../helpers/agents';

const page = (name: string) => readFileSync(`tests/fixtures/feeds/strategist/${name}`, 'utf8');
const pageUrl = (n: string) => `https://wire.example.com/${n}`;

const JANE: PersonConfig = {
  slug: 'jane-doe',
  name: 'Jane Doe',
  group: 'strategist',
  role: 'Chief equity strategist',
  organization: 'Example Securities',
  aliases: [],
  active_from: '2012-01-01',
};

const PAGES = Object.fromEntries(
  ['outlook', 'conditional', 'range', 'outside', 'revision'].map((n) => [pageUrl(n), { body: page(`${n}.html`) }]),
);

const call = (over: Record<string, unknown> = {}) => ({
  made_at: '2024-12-10',
  quote: 'We forecast the S&P 500 will end next year at 6,500.',
  confidence: 'high',
  asset_slug: 'sp500',
  target_value: 6500,
  deadline: '2025-12-31',
  is_revision: false,
  ...over,
});

async function run(pageName: string, calls: unknown[]) {
  const db = await createTestDb();
  await syncAssetsConfig(db);
  await db.insert(person).values({ slug: JANE.slug, name: JANE.name, group: 'strategist' });
  const [{ id: jobId }] = await db.insert(job).values({ feed: 'strategist', year: 2025 }).returning();
  const requests: { system: string; schema: object }[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      requests.push(req);
      return { json: { calls }, usage: { inputTokens: 100, outputTokens: 20 } };
    },
  };
  const web = pagesFetch(PAGES);
  const summary = await extractCalls(
    {
      spec: strategistSpec,
      person: JANE,
      period: strategistPeriods(2025)[0],
      jobId,
      pages: [{ url: pageUrl(pageName) }],
      model,
      budget: new RequestBudget(10, 0),
      deps: { fetchImpl: web.fetchImpl, archive: async (u) => `https://web.archive.org/web/2025/${u}`, sleep: async () => {} },
    },
    db,
  );
  const rows = await db
    .select({ d: draft, s: source, assetName: asset.name })
    .from(draft)
    .innerJoin(source, eq(source.id, draft.sourceId))
    .leftJoin(asset, eq(asset.id, draft.assetId))
    .orderBy(asc(draft.id));
  return { summary, rows, requests };
}

const day = (d: Date | null) => d?.toISOString().slice(0, 10);

it('a year-end outlook gives a target draft with deadline Dec 31 and made_at the publication date', async () => {
  const { summary, rows } = await run('outlook', [call()]);
  expect(summary).toMatchObject({ drafts: 1, autoRejected: 0, invalid: 0, stopped: null });
  expect(rows).toHaveLength(1);
  const { d, s, assetName } = rows[0];
  expect(d).toMatchObject({
    feed: 'strategist',
    kind: 'call',
    status: 'pending',
    type: 'target',
    direction: null,
    targetValue: 6500,
    deadline: '2025-12-31',
    notScorableReason: null,
    reason: null,
    agentNotes: null,
    confidence: 'high',
  });
  expect(day(d.madeAt)).toBe('2024-12-10');
  expect(assetName).toBe('S&P 500');
  expect(s.excerpt).toBe('We forecast the S&P 500 will end next year at 6,500.');
});

it('a conditional target is stored not_scorable: conditional, keeping its other fields', async () => {
  const { rows } = await run('conditional', [
    call({
      made_at: '2025-05-20',
      quote: 'If the Fed cuts twice this summer, the S&P 500 should finish the year at 6,800.',
      target_value: 6800,
      not_scorable_reason: 'conditional',
    }),
  ]);
  expect(rows).toHaveLength(1);
  expect(rows[0].d).toMatchObject({ status: 'pending', type: 'target', notScorableReason: 'conditional', targetValue: 6800 });
  expect(rows[0].assetName).toBe('S&P 500');
});

it('a range target is stored at its midpoint, with confidence medium', async () => {
  const { rows } = await run('range', [
    call({
      made_at: '2025-08-12',
      quote: 'We see the S&P 500 finishing the year between 5,800 and 6,000.',
      target_value: 5900,
      confidence: 'medium',
    }),
  ]);
  expect(rows[0].d).toMatchObject({ targetValue: 5900, confidence: 'medium', status: 'pending' });
});

it('a target for an asset outside config/assets.yaml is counted invalid when a provider ignores the slug enum', async () => {
  const { summary, rows } = await run('outside', [
    call({
      made_at: '2025-06-03',
      quote: 'Our target for gold is $3,200 an ounce by the end of the year.',
      asset_slug: 'gold',
      target_value: 3200,
    }),
  ]);
  expect(summary).toMatchObject({ drafts: 0, invalid: 1 });
  expect(rows).toHaveLength(0);
});

it('a revision carries the note "model: revision" and no direction', async () => {
  const { rows } = await run('revision', [
    call({
      made_at: '2025-07-15',
      quote: 'We are raising our year-end S&P 500 target to 6,200 from 5,900.',
      target_value: 6200,
      is_revision: true,
    }),
  ]);
  expect(rows[0].d).toMatchObject({ type: 'target', targetValue: 6200, agentNotes: 'model: revision', direction: null });
});

it('the model is asked with the prompt, and a schema whose asset slugs are the config slugs', async () => {
  const { requests } = await run('outlook', [call()]);
  expect(requests[0].system).toContain('December 31 of the next year');
  const slugs = (requests[0].schema as { properties: { calls: { items: { properties: { asset_slug: { enum: string[] } } } } } }).properties.calls.items.properties.asset_slug.enum;
  expect(slugs).toEqual(readAssetsConfig().map((a) => a.slug));
});

it('the system text lists every config asset, one line each as "slug: name (type)"', () => {
  const assets = readAssetsConfig();
  expect(assets.length).toBeGreaterThan(0);
  const lines = strategistSpec.system.split('\n');
  for (const a of assets) expect(lines).toContain(`${a.slug}: ${a.name} (${a.type})`);
  expect(strategistSpec.system).not.toContain('the list below'); // the prompt points at the list that is really there
});

it('toDraft calls a target with no number vague and one with no deadline untestable, unless the model gave a reason', () => {
  const reasonOf = (over: Record<string, unknown>) => strategistSpec.toDraft(call(over), JANE).notScorableReason;
  expect(reasonOf({})).toBeUndefined();
  expect(reasonOf({ target_value: undefined })).toBe('vague');
  expect(reasonOf({ target_value: undefined, deadline: undefined })).toBe('vague');
  expect(reasonOf({ deadline: undefined })).toBe('untestable');
  expect(reasonOf({ target_value: undefined, not_scorable_reason: 'conditional' })).toBe('conditional');
  expect(reasonOf({ deadline: undefined, not_scorable_reason: 'conditional' })).toBe('conditional');
});

it('a target the model gave no number for is stored as a vague draft', async () => {
  const { rows } = await run('outlook', [call({ target_value: undefined })]);
  expect(rows).toHaveLength(1);
  expect(rows[0].d).toMatchObject({ type: 'target', targetValue: null, deadline: '2025-12-31', notScorableReason: 'vague', status: 'pending' });
  expect(rows[0].assetName).toBe('S&P 500');
});

it('toDraft maps an outlet and leaves the asset name empty for an unknown slug', () => {
  const fields = strategistSpec.toDraft({ ...call(), outlet: ' Example Wire ' }, JANE);
  expect(fields).toMatchObject({ assetName: 'S&P 500', source: { outlet: 'Example Wire' } });
  expect(strategistSpec.toDraft(call({ asset_slug: 'nope' }), JANE).assetName).toBeUndefined();
});

it('strategistPeriods is one period from Oct 1 of the previous year to Dec 31', () => {
  expect(strategistPeriods(2025)).toEqual([{ from: '2024-10-01', to: '2025-12-31' }]);
  expect(strategistPeriods(2012)).toEqual([{ from: '2011-10-01', to: '2012-12-31' }]);
});
