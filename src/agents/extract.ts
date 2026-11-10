import { createHash } from 'node:crypto';
import { eq, like } from 'drizzle-orm';
import { z } from 'zod';
import { MODELS } from '../../config/models';
import { archiveUrl } from '../core/archive';
import { resolveAsset } from '../core/assets';
import { countSentences, MAX_EXCERPT_SENTENCES } from '../core/calls';
import { insertDraft, type NewDraft } from '../core/drafts';
import { normalizeName, type PersonConfig } from '../core/people';
import { CONFIDENCES, type Confidence } from '../core/types';
import type { Db } from '../db/client';
import { draft, person } from '../db/schema';
import type { RequestBudget } from './budget';
import { ModelOutputError, RateLimitedError, type ExtractionModel } from './model';
import { readPage } from './page';
import { normalizeForMatch, quoteInText } from './source-check';

/** A page to read. `publishedAt` is YYYY-MM-DD when discovery knows it. */
export type PageRef = { url: string; publishedAt?: string };

/**
 * What a feed's `toDraft` gives for one call the model returned. It is a draft's call fields, plus the ticker and/or
 * name of the asset to look up (`assetId` skips the lookup). The core fills in the rest: feed, job, person, source,
 * status, snippet, external id, `madeAt` and the confidence.
 */
export type DraftFields = Partial<NewDraft> & { ticker?: string; assetName?: string };

/**
 * One feed's way of asking and reading. Every call the model returns must carry `made_at` (YYYY-MM-DD), `quote`
 * (copied from the page) and `confidence` (high, medium or low); the schema may add what the feed needs.
 */
export type FeedSpec = {
  feed: 'tv' | 'strategist' | 'ceo';
  system: string;
  callSchema: object; // JSON Schema of ONE call
  toDraft(input: unknown, person: PersonConfig): DraftFields;
};

export type ExtractDeps = {
  fetchImpl?: typeof fetch;
  /** Archives a page and returns the snapshot URL; Save Page Now by default. */
  archive?: (url: string) => Promise<string>;
  sleep?: (ms: number) => Promise<void>;
  /** The clock: a call can't have been made after it. */
  now?: () => Date;
};

export type ExtractSummary = {
  /** Pages fetched and readable (a page that mentions nobody of interest counts as read). */
  pagesRead: number;
  /** Pages not sent to the model, by reason: already_done, no_mention, archive_failed, bad_model_output, http_<status>, ... */
  pagesSkipped: Record<string, number>;
  /** Drafts stored, auto-rejected ones included. */
  drafts: number;
  autoRejected: number;
  /** Calls the model returned that were not stored: schema violation, date outside the period, quote too long. */
  invalid: number;
  stopped: null | 'budget' | 'rate_limited';
  /** The index in `pages` to resume from: the first page not finished. */
  nextPage: number;
};

const FIXED_RULES = [
  'Rules, which apply to every request:',
  '- Report only statements made by the person named in the request, not by anyone else the page quotes.',
  '- The quote must be the exact quote: copied from the page character for character, at most 2 sentences. Never paraphrase or correct it.',
  '- Write every date as YYYY-MM-DD.',
  '- When the page holds no such statement, return an empty list: {"calls": []}.',
].join('\n');

const MAX_MISTAKES = 10;
const ARCHIVE_GAP_MS = 5000;
const ARCHIVE_FAILURES_TO_STOP = 3;
const MENTION_WINDOW = 1500; // characters kept on each side of a mention when a page is cut
const CUT_MARK = '\n[...]\n';

/**
 * Reads the given pages for the calls one person made and stores them as drafts. Nothing here browses or searches:
 * the pages come from discovery, and the model only ever sees text this code fetched.
 *
 * Per page, in order: a page that already has drafts for this person is skipped (a rerun adds nothing); the page is
 * fetched (an unreadable one is skipped with its reason); a page that never names the person or an alias is skipped
 * without a model request; one model request returns the calls as JSON; each call is validated (schema, `made_at`
 * inside the period and not in the future, a quote of at most 2 sentences); each quote is looked for on the page
 * (not found → stored `auto_rejected`, never reviewable; found → `pending` with the text around it); the asset is
 * looked up (not found → confidence `low`, reason `unresolved_asset`); the page is archived once if it has a draft
 * to store; then all its drafts are stored in one transaction. A page whose archiving fails is skipped with nothing
 * stored, and three such pages in a row stop the run with an error.
 *
 * The run stops before a page when the budget is spent (`budget`), and when the provider's allowance is spent
 * (`rate_limited`; that page leaves nothing behind). `nextPage` is where to resume. Calls that were invalid and
 * pages the model found nothing on leave no draft, so a rerun asks the model about them again.
 */
export async function extractCalls(
  args: {
    spec: FeedSpec;
    person: PersonConfig;
    period: { from: string; to: string };
    jobId: number;
    pages: PageRef[];
    model: ExtractionModel;
    budget: RequestBudget;
    mistakes?: unknown[];
    deps?: ExtractDeps;
  },
  db: Db,
): Promise<ExtractSummary> {
  const { spec, person: who, period, jobId, pages, model, budget } = args;
  const deps = args.deps ?? {};
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const capture = deps.archive ?? ((url: string) => archiveUrl(url, fetchImpl, sleep));
  const today = (deps.now ?? (() => new Date()))().toISOString().slice(0, 10);

  const [row] = await db.select({ id: person.id }).from(person).where(eq(person.slug, who.slug)).limit(1);
  if (!row) throw new Error(`${who.slug} has no row in the person table: run the people sync first`);

  const validate = z.fromJSONSchema(spec.callSchema as Parameters<typeof z.fromJSONSchema>[0]);
  const outputSchema = {
    type: 'object',
    properties: { calls: { type: 'array', items: spec.callSchema } },
    required: ['calls'],
    additionalProperties: false,
  };
  const system = [spec.system, FIXED_RULES, mistakeBlock(args.mistakes)].filter(Boolean).join('\n\n');
  const names = [who.name, ...who.aliases];
  const labels = [...new Set(names.map(normalizeName).filter(Boolean))];

  const summary: ExtractSummary = {
    pagesRead: 0,
    pagesSkipped: {},
    drafts: 0,
    autoRejected: 0,
    invalid: 0,
    stopped: null,
    nextPage: 0,
  };
  const skip = (reason: string) => void (summary.pagesSkipped[reason] = (summary.pagesSkipped[reason] ?? 0) + 1);
  const stop = (why: 'budget' | 'rate_limited', at: number) => {
    summary.stopped = why;
    summary.nextPage = at;
    return summary;
  };
  let archives = 0;
  let archiveFailuresInARow = 0;

  for (let i = 0; i < pages.length; i++) {
    if (budget.exhausted) return stop('budget', i);
    const ref = pages[i];
    const idPrefix = `ai:${spec.feed}:${who.slug}:${createHash('sha256').update(ref.url).digest('hex').slice(0, 16)}:`;

    const [existing] = await db.select({ id: draft.id }).from(draft).where(like(draft.externalId, `${idPrefix}%`)).limit(1);
    if (existing) {
      skip('already_done');
      continue;
    }
    const page = await readPage(ref.url, { fetchImpl, sleep });
    if (!page.ok) {
      skip(page.reason);
      continue;
    }
    summary.pagesRead++;
    const haystack = normalizeName(page.text);
    if (!labels.some((label) => haystack.includes(label))) {
      skip('no_mention');
      continue;
    }

    let answer: Awaited<ReturnType<ExtractionModel['extract']>>;
    try {
      answer = await model.extract({ system, user: userMessage(who, period, ref, page, names), schema: outputSchema });
    } catch (err) {
      if (err instanceof RateLimitedError) return stop('rate_limited', i);
      if (!(err instanceof ModelOutputError)) throw err;
      budget.add({ inputTokens: 0, outputTokens: 0 }); // the request was made and spent
      skip('bad_model_output');
      continue;
    }
    budget.add(answer.usage);
    const returned = (answer.json as { calls?: unknown } | null)?.calls;
    if (!Array.isArray(returned)) {
      skip('bad_model_output');
      continue;
    }

    // Judge every call of the page first; nothing is counted or stored until the whole page is.
    let invalid = 0;
    const toStore: NewDraft[] = [];
    for (const [index, raw] of returned.entries()) {
      const call = readCall(raw, validate, period, today);
      if (!call) {
        invalid++;
        continue;
      }
      const hit = quoteInText(page.text, call.quote);
      const fields = spec.toDraft(raw, who);
      const { ticker, assetName, source: sourceFields, ...rest } = fields;
      let assetId = rest.assetId;
      let unresolved = false;
      if (hit.found && assetId === undefined) {
        if (ticker || assetName) {
          assetId = (await resolveAsset(db, { ticker, name: assetName, on: call.madeAt }))?.id;
          unresolved = assetId === undefined;
        } else {
          unresolved = needsAsset(rest);
        }
      }
      toStore.push({
        ...rest,
        assetId,
        feed: spec.feed,
        kind: 'call',
        jobId,
        personId: row.id,
        madeAt: new Date(`${call.madeAt}T16:00:00Z`),
        sourceUrl: ref.url,
        source: {
          ...sourceFields,
          outlet: sourceFields?.outlet ?? new URL(ref.url).hostname,
          publishedAt: new Date(`${call.madeAt}T16:00:00Z`),
          excerpt: call.quote,
        },
        confidence: unresolved ? 'low' : call.confidence,
        reason: unresolved ? 'unresolved_asset' : rest.reason,
        status: hit.found ? 'pending' : 'auto_rejected',
        fetchedTextSnippet: hit.snippet ?? undefined,
        externalId: `${idPrefix}${index}`,
      });
    }
    if (toStore.length === 0) {
      summary.invalid += invalid;
      continue;
    }

    let archivedUrl: string;
    try {
      if (archives++ > 0) await sleep(ARCHIVE_GAP_MS);
      archivedUrl = await capture(ref.url);
      archiveFailuresInARow = 0;
    } catch (err) {
      skip('archive_failed');
      if (++archiveFailuresInARow >= ARCHIVE_FAILURES_TO_STOP) {
        throw new Error(
          `Save Page Now failed for ${archiveFailuresInARow} pages in a row (last: ${err instanceof Error ? err.message : String(err)}). ` +
            'Nothing of them was stored; run the collector again later.',
        );
      }
      continue;
    }
    await db.transaction(async (tx) => {
      for (const d of toStore) await insertDraft(tx, { ...d, source: { ...d.source, archivedUrl } });
    });
    summary.invalid += invalid;
    summary.drafts += toStore.length;
    summary.autoRejected += toStore.filter((d) => d.status === 'auto_rejected').length;
  }
  summary.nextPage = pages.length;
  return summary;
}

function mistakeBlock(mistakes: unknown[] | undefined): string {
  if (!mistakes || mistakes.length === 0) return '';
  const lines = mistakes.slice(0, MAX_MISTAKES).map((m) => `- ${JSON.stringify(m)}`);
  return `A reviewer corrected these answers from an earlier attempt. Do not repeat the mistakes:\n${lines.join('\n')}`;
}

function userMessage(
  who: PersonConfig,
  period: { from: string; to: string },
  ref: PageRef,
  page: { text: string; title: string | null },
  names: string[],
): string {
  const aliases = who.aliases.length > 0 ? `Also written as: ${who.aliases.join('; ')}` : null;
  return [
    `Person: ${who.name} (${who.role}, ${who.organization})`,
    aliases,
    `Period: calls made from ${period.from} to ${period.to}`,
    `Page URL: ${ref.url}`,
    `Page date: ${ref.publishedAt ?? 'unknown'}`,
    page.title ? `Page title: ${page.title}` : null,
    '',
    'Page text:',
    cutPage(page.text, names, MODELS.maxPageChars),
  ]
    .filter((line) => line !== null)
    .join('\n');
}

/** The page text, cut to `max` characters by keeping the windows around the person's mentions when it is longer. */
function cutPage(text: string, names: string[], max: number): string {
  if (text.length <= max) return text;
  const folded = foldForSearch(text);
  const wanted = [...new Set(names.flatMap((n) => [normalizeName(n), normalizeForMatch(n).toLowerCase()]))].filter(Boolean);
  const ranges: [number, number][] = [];
  if (folded) {
    for (const label of wanted) {
      for (let at = folded.text.indexOf(label); at >= 0; at = folded.text.indexOf(label, at + label.length)) {
        const start = folded.starts[at];
        ranges.push([Math.max(0, start - MENTION_WINDOW), Math.min(text.length, start + label.length + MENTION_WINDOW)]);
      }
    }
  }
  if (ranges.length === 0) return text.slice(0, max);
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  const parts: string[] = [];
  let left = max;
  for (const [a, b] of merged) {
    if (left <= 0) break;
    const piece = text.slice(a, b).slice(0, left);
    parts.push(piece);
    left -= piece.length + CUT_MARK.length;
  }
  return parts.join(CUT_MARK);
}

type Validator = ReturnType<typeof z.fromJSONSchema>;
type ReadCall = { madeAt: string; quote: string; confidence: Confidence };

/** The call's own fields the core needs, or null when the call is invalid (counted, never stored). */
function readCall(raw: unknown, validate: Validator, period: { from: string; to: string }, today: string): ReadCall | null {
  if (!validate.safeParse(raw).success) return null;
  const c = raw as Record<string, unknown>;
  const { made_at: madeAt, quote } = c;
  if (typeof madeAt !== 'string' || !isRealDay(madeAt)) return null;
  if (madeAt < period.from || madeAt > period.to || madeAt > today) return null;
  if (typeof quote !== 'string' || quote.trim() === '') return null;
  if (countSentences(quote) > MAX_EXCERPT_SENTENCES) return null;
  const confidence = CONFIDENCES.find((x) => x === c.confidence) ?? 'low';
  return { madeAt, quote, confidence };
}

function isRealDay(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** A call about a market needs an asset; a claim and a statement too vague to score do not. */
function needsAsset(d: Partial<NewDraft>): boolean {
  return d.type !== undefined && d.type !== 'claim' && d.notScorableReason === undefined;
}

/** Lowercase search text with a map to the original positions; null when lowercasing changed its length. */
function foldForSearch(text: string): { text: string; starts: number[] } | null {
  const starts: number[] = [];
  let out = '';
  let at = 0;
  for (const ch of text) {
    const here = at;
    at += ch.length;
    const lower = (/\s/.test(ch) ? ' ' : ch === '-' ? ' ' : ch).toLowerCase();
    if (lower.length !== ch.length) return null;
    if (lower === ' ' && out.endsWith(' ')) continue;
    out += lower;
    for (let k = 0; k < lower.length; k++) starts.push(here + k);
  }
  return { text: out, starts };
}
