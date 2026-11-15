// Reads a scanned House periodic transaction report (a PDF of page images, which the importer leaves as an
// `unparsed_filing` draft) with a vision model, and stores every row it reads as a DRAFT for a person to check.
// A scan has no text to check a quote against, so nothing read here is ever published or made a call.
import { readFileSync } from 'node:fs';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { MODELS } from '../../config/models';
import { renderPdfPages } from '../agents/pdf-images';
import type { RequestBudget } from '../agents/budget';
import { ModelAuthError, ModelOutputError, RateLimitedError, type ExtractionModel } from '../agents/model';
import { USER_AGENT } from '../core/archive';
import type { Conn } from '../core/calls';
import { insertDraft, type NewDraft } from '../core/drafts';
import type { Db } from '../db/client';
import { draft, person, source } from '../db/schema';
import { asDraft, HOUSE_OUTLET, toNewCall, type Filing, type ReviewDraft } from '../congress/normalize';
import type { RawTrade, TradeOwner } from '../congress/types';
import { getBytes, HttpError } from '../prices/providers/http';
import { tradeMadeAt } from '../scoring/threads';

const SYSTEM = readFileSync(new URL('./prompts/congress-scanned.md', import.meta.url), 'utf8');
const PDF_TIMEOUT_MS = 120_000;

export type ScannedDeps = {
  model: ExtractionModel;
  budget: RequestBudget;
  /** Downloads the filing's PDF; the shared HTTP helper (with its retries) by default. */
  fetchPdf?: (url: string) => Promise<Uint8Array>;
  render?: typeof renderPdfPages;
  now?: () => Date;
  /** The backfill job this reading belongs to; stored on the row drafts, so the job's spot-check covers them. */
  jobId?: number;
};

export type ScannedResult = {
  /** Row drafts stored. */
  drafts: number;
  /** Rows (or the filing) not stored, by reason. */
  skipped: Record<string, number>;
  /** Model requests made. */
  requests: number;
  stopped: null | 'budget' | 'rate_limited' | 'model_error';
};

/**
 * The shape of one row, in the JSON Schema features the feeds may use (see FeedSpec in src/agents/extract.ts).
 * Every property is required and an absent value is an empty string, which is what a strict provider schema needs.
 */
const ROW_SCHEMA = {
  type: 'object',
  properties: {
    page: { type: 'integer' },
    owner_code: { type: 'string' },
    asset_name: { type: 'string', minLength: 1 },
    ticker: { type: 'string' },
    asset_type_code: { type: 'string' },
    kind: { type: 'string', enum: ['P', 'S', 'S (partial)', 'E'] },
    trade_date: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    notified_date: { type: 'string', pattern: '^(\\d{4}-\\d{2}-\\d{2})?$' },
    amount_range: { type: 'string', minLength: 1 },
    row_text: { type: 'string', minLength: 1 },
    unclear: { type: 'boolean' },
  },
  required: [
    'page',
    'owner_code',
    'asset_name',
    'ticker',
    'asset_type_code',
    'kind',
    'trade_date',
    'notified_date',
    'amount_range',
    'row_text',
    'unclear',
  ],
  additionalProperties: false,
} as const;

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: { rows: { type: 'array', items: ROW_SCHEMA } },
  required: ['rows'],
  additionalProperties: false,
};

type ModelRow = {
  page: number;
  owner_code: string;
  asset_name: string;
  ticker: string;
  asset_type_code: string;
  kind: 'P' | 'S' | 'S (partial)' | 'E';
  trade_date: string;
  notified_date: string;
  amount_range: string;
  row_text: string;
  unclear: boolean;
};

const OWNERS: Record<string, TradeOwner> = { '': 'self', sp: 'spouse', jt: 'joint', dc: 'dependent' };
const KINDS = { P: 'purchase', S: 'sale', 'S (partial)': 'partial_sale', E: 'exchange' } as const;

const collapse = (text: string) => text.replace(/\s+/g, ' ').trim();

function isRealDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/**
 * Reads the scanned filing behind an `unparsed_filing` draft and stores what the model reads as row drafts.
 *
 * The draft must be of kind `unparsed_filing`, status `pending` and reason `scanned`; anything else throws. The PDF
 * is downloaded from the draft's source URL, drawn as page images (src/agents/pdf-images.ts) and sent in chunks of
 * `scannedPagesPerRequest` pages, one request per chunk, each counted on the budget. A filing of more than
 * `scannedMaxPages` pages is left pending for a person (`skipped.too_long`), and one that needs more requests than
 * the budget has left is not started (`stopped: 'budget'`). A rate limit and any other model failure stop the filing
 * with nothing stored (reruns start over), and a refused key throws.
 *
 * Each row the model returns is checked against ROW_SCHEMA and the calendar (an invalid one is counted in
 * `skipped.invalid_row`), mapped to a RawTrade and run through toNewCall. A skip is counted by reason. Everything
 * else is stored as a draft with confidence `low`, because a scan can't be quote-checked: a row toNewCall would
 * make a call of gets the reason `scanned_row`, any other keeps its own reason. External ids are
 * `house:<DocID>:scan:<row position in the filing>`. A call is never inserted.
 *
 * All row drafts and the `unparsed_filing` draft turning `published` are one transaction. A filing with no valid
 * row at all stays pending (`skipped.no_rows`) for a person to look at. A PDF the Clerk no longer has
 * (`skipped.pdf_missing`) or one that is broken or password-locked (`skipped.pdf_unreadable`) leaves the draft as
 * it is; any other rendering error is an environment fault and is rethrown. The skip counts are added to the
 * published filing draft's notes. The model's page number is clamped to the pages of its chunk.
 */
export async function extractScannedFiling(db: Db, draftId: number, deps: ScannedDeps): Promise<ScannedResult> {
  const filingDraft = await loadFilingDraft(db, draftId);
  const result: ScannedResult = { drafts: 0, skipped: {}, requests: 0, stopped: null };
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
  };

  const fetchPdf =
    deps.fetchPdf ??
    ((url: string) =>
      getBytes('House Clerk', url, `PTR ${filingDraft.docId}`, { headers: { 'User-Agent': USER_AGENT }, timeoutMs: PDF_TIMEOUT_MS }));
  let pdf: Uint8Array;
  try {
    pdf = await fetchPdf(filingDraft.url);
  } catch (err) {
    if (err instanceof HttpError && (err.status === 404 || err.status === 410)) {
      skip('pdf_missing');
      return result;
    }
    throw err;
  }
  let images: { pages: string[]; totalPages: number };
  try {
    images = await (deps.render ?? renderPdfPages)(pdf, { maxPages: MODELS.scannedMaxPages });
  } catch (err) {
    // Only a broken or locked PDF is the file's fault; anything else (a missing native module or WASM file, no
    // memory) is the environment's, and must stop the run rather than be counted as a bad filing.
    if (err instanceof Error && (err.name === 'InvalidPDFException' || err.name === 'PasswordException')) {
      skip('pdf_unreadable');
      return result;
    }
    throw err;
  }
  if (images.totalPages > images.pages.length) {
    skip('too_long'); // a person reads long filings
    return result;
  }

  // One request per chunk of pages; nothing is stored until every chunk has answered. A filing is all or nothing,
  // so one the budget cannot finish is not started.
  const perRequest = MODELS.scannedPagesPerRequest;
  if (Math.ceil(images.pages.length / perRequest) > deps.budget.remaining) return { ...result, stopped: 'budget' };
  const raw: { item: unknown; firstPage: number; lastPage: number }[] = [];
  for (let first = 0; first < images.pages.length; first += perRequest) {
    const chunk = images.pages.slice(first, first + perRequest);
    let answer: Awaited<ReturnType<ExtractionModel['extract']>>;
    try {
      answer = await deps.model.extract({
        system: SYSTEM,
        user: userMessage(first + 1, first + chunk.length, images.totalPages),
        schema: OUTPUT_SCHEMA,
        images: chunk,
      });
    } catch (err) {
      if (err instanceof RateLimitedError) return { ...result, stopped: 'rate_limited' };
      if (err instanceof ModelAuthError) throw err; // a wrong or missing key fails loudly
      if (err instanceof ModelOutputError) {
        deps.budget.add({ inputTokens: 0, outputTokens: 0 }); // the request was made and spent
        result.requests++;
      }
      return { ...result, stopped: 'model_error' };
    }
    deps.budget.add(answer.usage);
    result.requests++;
    const rows = (answer.json as { rows?: unknown } | null)?.rows;
    if (!Array.isArray(rows)) return { ...result, stopped: 'model_error' };
    for (const item of rows) raw.push({ item, firstPage: first + 1, lastPage: first + chunk.length });
  }

  // Judge every row; a row's position among all the rows read is its row index, valid or not. The model's page
  // number is only trusted inside the chunk the row came from.
  const validate = z.fromJSONSchema(ROW_SCHEMA as unknown as Parameters<typeof z.fromJSONSchema>[0]);
  const today = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);
  const rows: { read: ModelRow; trade: RawTrade; unclear: boolean }[] = [];
  for (const [rowIndex, { item, firstPage, lastPage }] of raw.entries()) {
    let read: ModelRow | null = null;
    if (validate.safeParse(item).success) {
      const parsed = item as ModelRow;
      read = { ...parsed, page: parsed.page >= firstPage && parsed.page <= lastPage ? parsed.page : firstPage };
    }
    const trade = read && toRawTrade(read, rowIndex, today);
    if (!read || !trade) skip('invalid_row');
    else rows.push({ read, trade: trade.trade, unclear: read.unclear || trade.unknownOwner });
  }
  if (rows.length === 0) {
    skip('no_rows'); // a person still has to look at the filing
    return result;
  }

  // The importer's estimate stands in for an unknown filing date: no row can be dated after it.
  const filedOn = filingDraft.filedOn ?? rows.reduce((max, r) => (r.trade.tradeDate > max ? r.trade.tradeDate : max), '');
  const filing: Filing = { url: filingDraft.url, archivedUrl: filingDraft.archivedUrl ?? '', docId: filingDraft.docId, filedOn };
  const member = filingDraft.personId === null ? null : ((await db.select().from(person).where(eq(person.id, filingDraft.personId)))[0] ?? null);

  const stored: NewDraft[] = [];
  for (const { read, trade, unclear } of rows) {
    const normalized = await toNewCall(trade, member, filing, db);
    if ('skip' in normalized) {
      skip(normalized.skip);
      continue;
    }
    const notes = `Read from a scanned filing by a model. Page ${read.page}.${unclear ? ' The model marked this row as hard to read.' : ''}`;
    const base: ReviewDraft = 'draft' in normalized ? normalized.draft : asDraft(normalized.call, 'scanned_row');
    stored.push({
      ...base,
      ...(deps.jobId === undefined ? {} : { jobId: deps.jobId }),
      confidence: 'low',
      agentNotes: notes,
      externalId: `${filingDraft.externalId}:scan:${trade.rowIndex}`,
      sourceUrl: filingDraft.url,
      source: {
        url: filingDraft.url,
        ...(filingDraft.archivedUrl === null ? {} : { archivedUrl: filingDraft.archivedUrl }),
        outlet: HOUSE_OUTLET,
        ...(filingDraft.filedOn === null ? {} : { publishedAt: tradeMadeAt(filingDraft.filedOn) }),
        excerpt: trade.rowText,
      },
    });
  }

  // One transaction: the rows and the filing draft's new status are stored together or not at all.
  const conn: Conn = db;
  await conn.transaction(async (tx) => {
    for (const d of stored) await insertDraft(tx, d);
    const skipped = Object.entries(result.skipped)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([reason, count]) => `${reason} ${count}`)
      .join(', ');
    const note = `Rows drafted by the scanned-filing reader: ${stored.length}.${skipped === '' ? '' : ` Rows skipped: ${skipped}.`}`;
    const agentNotes = [filingDraft.agentNotes, note].filter(Boolean).join('\n');
    await tx
      .update(draft)
      .set({ status: 'published', agentNotes })
      .where(and(eq(draft.id, draftId), eq(draft.status, 'pending')));
  });
  result.drafts = stored.length;
  return result;
}

type FilingDraft = {
  url: string;
  archivedUrl: string | null;
  externalId: string;
  docId: string;
  personId: number | null;
  agentNotes: string | null;
  filedOn: string | null; // YYYY-MM-DD, when the draft's source has the filing date
};

/** The pending `unparsed_filing` draft with reason `scanned`, and its source; throws for anything else. */
async function loadFilingDraft(db: Db, draftId: number): Promise<FilingDraft> {
  const [found] = await db
    .select({ d: draft, s: source })
    .from(draft)
    .leftJoin(source, eq(source.id, draft.sourceId))
    .where(eq(draft.id, draftId));
  if (!found) throw new Error(`There is no draft ${draftId}`);
  const { d, s } = found;
  if (d.kind !== 'unparsed_filing') throw new Error(`Draft ${draftId} is a ${d.kind} draft, not an unparsed_filing draft`);
  if (d.status !== 'pending') throw new Error(`Draft ${draftId} must be pending to be read, but is ${d.status}`);
  if (d.reason !== 'scanned') throw new Error(`Draft ${draftId} is not a scanned filing (reason: ${d.reason ?? 'none'})`);
  const docId = /^house:([^:]+)$/.exec(d.externalId ?? '')?.[1];
  if (!docId || !s) throw new Error(`Draft ${draftId} is not a House filing draft with a source`);
  return {
    url: s.url,
    archivedUrl: s.archivedUrl,
    externalId: d.externalId!,
    docId,
    personId: d.personId,
    agentNotes: d.agentNotes,
    filedOn: s.publishedAt ? s.publishedAt.toISOString().slice(0, 10) : null,
  };
}

function userMessage(from: number, to: number, total: number): string {
  const which = from === to ? `page ${from} of ${total}` : `pages ${from} to ${to} of ${total}`;
  return `The images are ${which} of the filing, in order. Page numbers count from 1 across the whole filing. List every transaction row on them.`;
}

/** The row as a RawTrade, or null when a field is not what it must be (an impossible or future date, a blank text). */
function toRawTrade(r: ModelRow, rowIndex: number, today: string): { trade: RawTrade; unknownOwner: boolean } | null {
  const assetName = collapse(r.asset_name);
  const rowText = collapse(r.row_text);
  if (assetName === '' || rowText === '' || collapse(r.amount_range) === '') return null;
  if (!isRealDay(r.trade_date) || r.trade_date > today) return null;
  if (r.notified_date !== '' && !isRealDay(r.notified_date)) return null;
  const owner = OWNERS[collapse(r.owner_code).toLowerCase()];
  const ticker = collapse(r.ticker).toUpperCase();
  const typeCode = collapse(r.asset_type_code).toUpperCase();
  return {
    unknownOwner: owner === undefined,
    trade: {
      owner: owner ?? null,
      assetName,
      ticker: ticker === '' ? null : ticker,
      assetTypeCode: typeCode === '' ? null : typeCode,
      kind: KINDS[r.kind],
      option: null,
      tradeDate: r.trade_date,
      notifiedDate: r.notified_date === '' ? null : r.notified_date,
      amountRange: collapse(r.amount_range),
      status: 'new',
      amended: false,
      rowText,
      rowIndex,
    },
  };
}
