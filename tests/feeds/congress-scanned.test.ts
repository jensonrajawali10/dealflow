import { readFileSync } from 'node:fs';
import path from 'node:path';
import { asc, eq, like } from 'drizzle-orm';
import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import { ModelAuthError, ModelOutputError, RateLimitedError, type ExtractionModel } from '../../src/agents/model';
import { HOUSE_OUTLET } from '../../src/congress/normalize';
import { insertDraft } from '../../src/core/drafts';
import type { Db } from '../../src/db/client';
import { asset, assetTicker, call, draft, person, source } from '../../src/db/schema';
import { extractScannedFiling } from '../../src/feeds/congress-scanned';
import { HttpError } from '../../src/prices/providers/http';
import { tradeMadeAt } from '../../src/scoring/threads';
import { createTestDb } from '../helpers/db';

const DOC = '8216060';
const PDF_URL = `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/2014/${DOC}.pdf`;
const ARCHIVED = `https://web.archive.org/web/20260101000000/${PDF_URL}`;
const FIXTURE = new Uint8Array(readFileSync(path.join(__dirname, '../fixtures/congress/house/8216060.pdf')));
const NOTE_BASE = 'Read from a scanned filing by a model.';

type Row = Record<string, unknown>;
/** One row as the model returns it: an ordinary purchase of Apple stock by the member. */
const row = (over: Row = {}): Row => ({
  page: 1,
  owner_code: '',
  asset_name: 'Apple Inc. (AAPL)',
  ticker: 'AAPL',
  asset_type_code: 'ST',
  kind: 'P',
  trade_date: '2014-02-12',
  notified_date: '2014-03-01',
  amount_range: '$1,001 - $15,000',
  row_text: 'Apple Inc. (AAPL) [ST] P 02/12/2014 03/01/2014 $1,001 - $15,000',
  unclear: false,
  ...over,
});

type Sent = { system: string; user: string; schema: object; images?: string[] };
/** A model that answers each request with the next scripted answer (a list of rows, an object, or an error to throw). */
function scripted(...answers: (Row[] | object | Error)[]) {
  const sent: Sent[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      sent.push(req);
      const next = answers[Math.min(sent.length - 1, answers.length - 1)];
      if (next instanceof Error) throw next;
      const json = Array.isArray(next) ? { rows: next } : next;
      return { json, usage: { inputTokens: 100, outputTokens: 10 } };
    },
  };
  return { model, sent };
}

/** A renderer that returns `pages` made-up page images. */
const pagesOf = (pages: number) => async () => ({
  pages: Array.from({ length: pages }, (_, i) => `data:image/png;base64,PAGE${i + 1}`),
  totalPages: pages,
});
const deps = (model: ExtractionModel, over: Record<string, unknown> = {}) => ({
  model,
  budget: new RequestBudget(100, 0),
  fetchPdf: async () => FIXTURE,
  render: pagesOf(1),
  now: () => new Date('2026-01-01T12:00:00Z'),
  ...over,
});

async function setup(opts: { filedOn?: string | null; member?: boolean; reason?: string } = {}) {
  const db = await createTestDb();
  const [member] = await db.insert(person).values({ slug: 'sample-member', name: 'Sample Member', group: 'congress' }).returning();
  for (const [name, ticker] of [
    ['Apple Inc.', 'AAPL'],
    ['Microsoft Corp.', 'MSFT'],
  ]) {
    const [a] = await db.insert(asset).values({ name, type: 'stock', ticker }).returning();
    await db.insert(assetTicker).values({ assetId: a.id, ticker });
  }
  const filedOn = opts.filedOn === undefined ? '2014-03-10' : opts.filedOn;
  const draftId = await insertDraft(db, {
    feed: 'congress',
    kind: 'unparsed_filing',
    reason: opts.reason ?? 'scanned',
    sourceUrl: PDF_URL,
    confidence: 'low',
    externalId: `house:${DOC}`,
    ...(opts.member === false ? {} : { personId: member.id }),
    agentNotes: 'Listed filer: Sample, Dana (CA12), filing year 2014.',
    source: { archivedUrl: ARCHIVED, outlet: HOUSE_OUTLET, ...(filedOn === null ? {} : { publishedAt: tradeMadeAt(filedOn) }) },
  });
  return { db, member, draftId };
}

const storedRows = (db: Db) =>
  db
    .select()
    .from(draft)
    .where(like(draft.externalId, `house:${DOC}:scan:%`))
    .orderBy(asc(draft.id));
const filingDraft = async (db: Db, id: number) => (await db.select().from(draft).where(eq(draft.id, id)))[0];

it('reads the scanned fixture into low-confidence drafts with their sources, and never makes a call', async () => {
  const { db, member, draftId } = await setup();
  const { model, sent } = scripted([
    row({ row_text: 'Apple  Inc. (AAPL)   [ST] P 02/12/2014 03/01/2014 $1,001 - $15,000' }),
    row({
      owner_code: 'SP',
      asset_name: 'Microsoft Corp. (MSFT)',
      ticker: 'MSFT',
      kind: 'S',
      trade_date: '2014-02-20',
      amount_range: '$15,001 - $50,000',
      row_text: 'SP Microsoft Corp. (MSFT) [ST] S 02/20/2014 03/01/2014 $15,001 - $50,000',
    }),
    row({ owner_code: 'JT', kind: 'S (partial)', trade_date: '2014-02-25', unclear: true }),
  ]);
  // the real renderer on the real scan
  const result = await extractScannedFiling(db, draftId, { ...deps(model), render: undefined });

  expect(result).toEqual({ drafts: 3, skipped: {}, requests: 1, stopped: null });
  expect(sent).toHaveLength(1);
  expect(sent[0].images).toHaveLength(1);
  expect(sent[0].images![0].startsWith('data:image/png;base64,')).toBe(true);
  expect(sent[0].system).toContain('Periodic Transaction Report');

  const rows = await storedRows(db);
  expect(rows.map((r) => r.externalId)).toEqual([`house:${DOC}:scan:0`, `house:${DOC}:scan:1`, `house:${DOC}:scan:2`]);
  for (const r of rows) {
    expect(r).toMatchObject({
      feed: 'congress',
      kind: 'call',
      status: 'pending',
      confidence: 'low',
      reason: 'scanned_row',
      type: 'trade',
      personId: member.id,
    });
  }
  expect(rows[0]).toMatchObject({
    direction: 'bullish',
    owner: 'self',
    amountRange: '$1,001 - $15,000',
    tradeDate: '2014-02-12',
    agentNotes: `${NOTE_BASE} Page 1.`,
  });
  expect(rows[1]).toMatchObject({ direction: 'bearish', owner: 'spouse', amountRange: '$15,001 - $50,000', tradeDate: '2014-02-20' });
  expect(rows[2]).toMatchObject({
    direction: 'bearish',
    owner: 'joint',
    agentNotes: `${NOTE_BASE} Page 1. The model marked this row as hard to read.`,
  });
  expect(rows[0].assetId).not.toBeNull();
  expect(rows[0].madeAt).toEqual(tradeMadeAt('2014-02-12'));

  const [src] = await db.select().from(source).where(eq(source.id, rows[0].sourceId!));
  expect(src).toMatchObject({
    url: PDF_URL,
    archivedUrl: ARCHIVED,
    outlet: HOUSE_OUTLET,
    excerpt: 'Apple Inc. (AAPL) [ST] P 02/12/2014 03/01/2014 $1,001 - $15,000', // whitespace collapsed
  });
  expect(src.publishedAt).toEqual(tradeMadeAt('2014-03-10'));

  expect(await db.select().from(call)).toHaveLength(0);
  const filing = await filingDraft(db, draftId);
  expect(filing.status).toBe('published');
  expect(filing.agentNotes).toBe('Listed filer: Sample, Dana (CA12), filing year 2014.\nRows drafted by the scanned-filing reader: 3.');
});

it('skips a bond and an exchange with their reasons, and drafts an unresolved asset', async () => {
  const { db, draftId } = await setup();
  const { model } = scripted([
    row({ asset_name: 'Sample Corp 3.5% Note 2030', ticker: '', asset_type_code: 'CS' }),
    row({ kind: 'E' }),
    row({ asset_name: 'Zeta Holdings (ZZTA)', ticker: 'ZZTA' }),
    row(),
  ]);
  const result = await extractScannedFiling(db, draftId, deps(model));

  expect(result).toMatchObject({ drafts: 2, skipped: { bond: 1, exchange: 1 }, stopped: null });
  const rows = await storedRows(db);
  expect(rows.map((r) => [r.externalId, r.reason, r.assetId === null])).toEqual([
    [`house:${DOC}:scan:2`, 'unresolved_asset', true],
    [`house:${DOC}:scan:3`, 'scanned_row', false],
  ]);
  expect(rows[0]).toMatchObject({ confidence: 'low', kind: 'call', agentNotes: `${NOTE_BASE} Page 1.` });
});

it('counts invalid rows and impossible or future dates instead of storing them, and keeps row positions', async () => {
  const { db, draftId } = await setup();
  const noAmount = row();
  delete noAmount.amount_range;
  const { model } = scripted([
    row({ kind: 'X' }),
    row({ trade_date: '2014-02-30' }),
    row({ notified_date: '2014-13-01' }),
    row({ trade_date: '2030-01-01' }),
    noAmount,
    row({ asset_name: '   ' }),
    row({ owner_code: 'SP' }),
  ]);
  const result = await extractScannedFiling(db, draftId, deps(model));

  expect(result).toMatchObject({ drafts: 1, skipped: { invalid_row: 6 } });
  expect((await storedRows(db)).map((r) => r.externalId)).toEqual([`house:${DOC}:scan:6`]);
});

it('gives an unknown owner code no owner and flags the row as hard to read', async () => {
  const { db, draftId } = await setup();
  await extractScannedFiling(db, draftId, deps(scripted([row({ owner_code: 'XQ' })]).model));
  const [stored] = await storedRows(db);
  expect(stored.owner).toBeNull();
  expect(stored.agentNotes).toBe(`${NOTE_BASE} Page 1. The model marked this row as hard to read.`);
});

it('drafts a row of a filing with no matched member as unmatched_member', async () => {
  const { db, draftId } = await setup({ member: false });
  await extractScannedFiling(db, draftId, deps(scripted([row()]).model));
  const [stored] = await storedRows(db);
  expect(stored).toMatchObject({ reason: 'unmatched_member', personId: null, confidence: 'low' });
});

it('leaves the publication date out when the filing date is unknown', async () => {
  const { db, draftId } = await setup({ filedOn: null });
  // a trade after the other: with no filing date there is no bad_date check
  await extractScannedFiling(db, draftId, deps(scripted([row(), row({ trade_date: '2014-02-13' })]).model));
  const rows = await storedRows(db);
  expect(rows.map((r) => r.reason)).toEqual(['scanned_row', 'scanned_row']);
  for (const r of rows) {
    const [src] = await db.select().from(source).where(eq(source.id, r.sourceId!));
    expect(src.publishedAt).toBeNull();
    expect(src.archivedUrl).toBe(ARCHIVED);
  }
});

it('sends 9 pages as 3 requests of 4, 4 and 1 pages and numbers rows across the filing', async () => {
  const { db, draftId } = await setup();
  const budget = new RequestBudget(100, 0);
  const { model, sent } = scripted([row({ page: 1 }), row({ page: 2 })], [], [row({ page: 9 })]);
  const result = await extractScannedFiling(db, draftId, deps(model, { render: pagesOf(9), budget }));

  const png = (...n: number[]) => n.map((p) => `data:image/png;base64,PAGE${p}`);
  expect(sent.map((s) => s.images)).toEqual([png(1, 2, 3, 4), png(5, 6, 7, 8), png(9)]);
  expect(sent[0].user).toContain('pages 1 to 4 of 9');
  expect(sent[2].user).toContain('page 9 of 9');
  expect(result).toMatchObject({ drafts: 3, requests: 3, stopped: null });
  expect(budget.used).toBe(3);
  const rows = await storedRows(db);
  expect(rows.map((r) => [r.externalId, r.agentNotes])).toEqual([
    [`house:${DOC}:scan:0`, `${NOTE_BASE} Page 1.`],
    [`house:${DOC}:scan:1`, `${NOTE_BASE} Page 2.`],
    [`house:${DOC}:scan:2`, `${NOTE_BASE} Page 9.`],
  ]);
});

/** Nothing of the filing was stored: its draft is pending and no row draft or call exists. */
async function expectUntouched(db: Db, draftId: number) {
  expect((await filingDraft(db, draftId)).status).toBe('pending');
  expect(await storedRows(db)).toHaveLength(0);
  expect(await db.select().from(call)).toHaveLength(0);
}

it('makes no request for a filing that needs more requests than the budget has left', async () => {
  const { db, draftId } = await setup();
  const budget = new RequestBudget(1, 0);
  const { model, sent } = scripted([row()]);
  const result = await extractScannedFiling(db, draftId, deps(model, { render: pagesOf(9), budget }));
  // 3 requests are needed and 1 is left: the filing is not started
  expect(result).toMatchObject({ drafts: 0, requests: 0, stopped: 'budget' });
  expect(sent).toHaveLength(0);
  expect(budget.used).toBe(0);
  await expectUntouched(db, draftId);
});

it('starts a filing when the budget has exactly the requests it needs', async () => {
  const { db, draftId } = await setup();
  const { model, sent } = scripted([row()]);
  const result = await extractScannedFiling(db, draftId, deps(model, { render: pagesOf(9), budget: new RequestBudget(3, 0) }));
  expect(result).toMatchObject({ drafts: 3, requests: 3, stopped: null });
  expect(sent).toHaveLength(3);
});

it('makes no request when the budget is already spent', async () => {
  const { db, draftId } = await setup();
  const { model, sent } = scripted([row()]);
  const result = await extractScannedFiling(db, draftId, deps(model, { budget: new RequestBudget(5, 5) }));
  expect(result).toMatchObject({ drafts: 0, requests: 0, stopped: 'budget' });
  expect(sent).toHaveLength(0);
  await expectUntouched(db, draftId);
});

it('stores nothing when the provider rate limits mid-filing', async () => {
  const { db, draftId } = await setup();
  const { model } = scripted([row()], new RateLimitedError('slow down'));
  const result = await extractScannedFiling(db, draftId, deps(model, { render: pagesOf(9) }));
  expect(result).toMatchObject({ drafts: 0, requests: 1, stopped: 'rate_limited' });
  await expectUntouched(db, draftId);
});

it('stops with model_error, storing nothing, on a failed request, an unusable answer or an answer with no row list', async () => {
  for (const failure of [new Error('boom'), new ModelOutputError('not JSON'), { somethingElse: [] }]) {
    const { db, draftId } = await setup();
    const result = await extractScannedFiling(db, draftId, deps(scripted([row()], failure).model, { render: pagesOf(9) }));
    expect(result).toMatchObject({ drafts: 0, stopped: 'model_error' });
    await expectUntouched(db, draftId);
  }
});

it('lets a refused key fail loudly', async () => {
  const { db, draftId } = await setup();
  await expect(extractScannedFiling(db, draftId, deps(scripted(new ModelAuthError('no key')).model))).rejects.toThrow('no key');
  await expectUntouched(db, draftId);
});

it('stores a filing whole or not at all: a failure on the last insert leaves nothing behind', async () => {
  const { db, draftId } = await setup();
  // another draft already holds the id of the last row, so the third insert is refused
  await insertDraft(db, {
    feed: 'congress',
    kind: 'call',
    sourceUrl: 'https://example.test/other',
    confidence: 'low',
    externalId: `house:${DOC}:scan:2`,
  });
  const sources = (await db.select().from(source)).length;
  const { model } = scripted([row(), row(), row()]);
  await expect(extractScannedFiling(db, draftId, deps(model))).rejects.toThrow('already used');

  expect((await filingDraft(db, draftId)).status).toBe('pending');
  expect((await storedRows(db)).map((r) => r.externalId)).toEqual([`house:${DOC}:scan:2`]); // only the one that was there
  expect(await db.select().from(source)).toHaveLength(sources);
});

it('refuses a filing that is already published, and a draft that is not a pending scanned filing', async () => {
  const { db, draftId } = await setup();
  await extractScannedFiling(db, draftId, deps(scripted([row()]).model));
  await expect(extractScannedFiling(db, draftId, deps(scripted([row()]).model))).rejects.toThrow(/must be pending/);
  expect(await storedRows(db)).toHaveLength(1);

  const parseError = await setup({ reason: 'parse_error' });
  await expect(extractScannedFiling(parseError.db, parseError.draftId, deps(scripted([]).model))).rejects.toThrow(/scanned/);

  const other = await setup();
  await other.db.update(draft).set({ kind: 'call' }).where(eq(draft.id, other.draftId));
  await expect(extractScannedFiling(other.db, other.draftId, deps(scripted([]).model))).rejects.toThrow(/unparsed_filing/);
  await expect(extractScannedFiling(other.db, 999_999, deps(scripted([]).model))).rejects.toThrow(/no draft/i);
});

it('keeps the filing pending and says so when the model returns no valid rows', async () => {
  for (const rows of [[], [row({ kind: 'X' })]]) {
    const { db, draftId } = await setup();
    const result = await extractScannedFiling(db, draftId, deps(scripted(rows).model));
    expect(result.drafts).toBe(0);
    expect(result.skipped.no_rows).toBe(1);
    expect(result.stopped).toBeNull();
    await expectUntouched(db, draftId);
  }
});

it('publishes the filing draft when its rows were all skipped, since nothing is left for a person to check', async () => {
  const { db, draftId } = await setup();
  const result = await extractScannedFiling(db, draftId, deps(scripted([row({ kind: 'E' })]).model));
  expect(result).toMatchObject({ drafts: 0, skipped: { exchange: 1 } });
  expect((await filingDraft(db, draftId)).status).toBe('published');
});

it('reports a missing PDF without touching the draft, and counts an unreadable one', async () => {
  const { db, draftId } = await setup();
  const { model, sent } = scripted([row()]);
  const gone = await extractScannedFiling(
    db,
    draftId,
    deps(model, {
      fetchPdf: async () => {
        throw new HttpError('House Clerk: PTR 8216060 not found', 404);
      },
    }),
  );
  expect(gone).toEqual({ drafts: 0, skipped: { pdf_missing: 1 }, requests: 0, stopped: null });
  for (const name of ['InvalidPDFException', 'PasswordException']) {
    const unreadable = await extractScannedFiling(
      db,
      draftId,
      deps(model, {
        render: async () => {
          throw Object.assign(new Error('Invalid PDF structure'), { name });
        },
      }),
    );
    expect(unreadable).toEqual({ drafts: 0, skipped: { pdf_unreadable: 1 }, requests: 0, stopped: null });
  }
  expect(sent).toHaveLength(0);
  await expectUntouched(db, draftId);

  // any other download failure is the caller's to see
  const down = async () => {
    throw new HttpError('House Clerk is down', 503);
  };
  await expect(extractScannedFiling(db, draftId, deps(model, { fetchPdf: down }))).rejects.toThrow('House Clerk is down');
});

it('rethrows a rendering fault that is not a broken PDF, so the run fails loudly', async () => {
  const { db, draftId } = await setup();
  for (const err of [new Error('Cannot find native binding'), new Error('Invalid wasm file'), Object.assign(new Error('x'), { name: 'UnknownErrorException' })]) {
    const render = async () => {
      throw err;
    };
    await expect(extractScannedFiling(db, draftId, deps(scripted([row()]).model, { render }))).rejects.toBe(err);
  }
  await expectUntouched(db, draftId);
});

it('adds the skip counts to the published filing notes, reason by reason in a fixed order', async () => {
  const { db, draftId } = await setup();
  const { model } = scripted([
    row({ kind: 'E' }),
    row({ asset_name: 'Sample Corp 3.5% Note 2030', ticker: '', asset_type_code: 'CS' }),
    row({ kind: 'X' }),
    row({ asset_name: 'Sample Corp 4% Note 2031', ticker: '', asset_type_code: 'CS' }),
    row(),
  ]);
  await extractScannedFiling(db, draftId, deps(model));
  expect((await filingDraft(db, draftId)).agentNotes).toBe(
    'Listed filer: Sample, Dana (CA12), filing year 2014.\nRows drafted by the scanned-filing reader: 1. Rows skipped: bond 2, exchange 1, invalid_row 1.',
  );
});

it("clamps a row's page to the pages of the chunk it came from", async () => {
  const { db, draftId } = await setup();
  // chunk 1 covers pages 1-4, chunk 2 pages 5-8, chunk 3 page 9
  const { model } = scripted(
    [row({ page: 3 }), row({ page: 7 }), row({ page: 0 })],
    [row({ page: 6 }), row({ page: 2 }), row({ page: 40 })],
    [row({ page: 9 }), row({ page: 12 })],
  );
  await extractScannedFiling(db, draftId, deps(model, { render: pagesOf(9) }));
  const pages = (await storedRows(db)).map((r) => /Page (\d+)\./.exec(r.agentNotes ?? '')?.[1]);
  expect(pages).toEqual(['3', '1', '1', '6', '5', '5', '9', '9']);
});

it('renders at most 20 pages by default, and leaves a longer filing pending for a person without any request', async () => {
  const { db, draftId } = await setup();
  const { model, sent } = scripted([row()]);
  let asked: unknown;
  const render = async (_pdf: Uint8Array, opts?: { maxPages?: number }) => {
    asked = opts?.maxPages;
    return { pages: Array.from({ length: 20 }, (_, i) => `data:image/png;base64,PAGE${i + 1}`), totalPages: 21 };
  };
  const result = await extractScannedFiling(db, draftId, deps(model, { render }));
  expect(asked).toBe(20);
  expect(result).toEqual({ drafts: 0, skipped: { too_long: 1 }, requests: 0, stopped: null });
  expect(sent).toHaveLength(0);
  await expectUntouched(db, draftId);

  // a filing of exactly 20 pages is read
  const ok = await extractScannedFiling(db, draftId, deps(scripted([row()]).model, { render: pagesOf(20) }));
  expect(ok).toMatchObject({ drafts: 5, requests: 5 });
});
