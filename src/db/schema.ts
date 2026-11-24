import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type {
  AssetType,
  CallStatus,
  CallType,
  Confidence,
  Direction,
  DraftKind,
  DraftStatus,
  FlagStatus,
  Group,
  JobStatus,
  NotScorableReason,
  TradeOwner,
  TradeRole,
  Verdict,
} from '../core/types';

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const day = (name: string) => date(name, { mode: 'string' });

export type MemberTerm = {
  chamber: 'house' | 'senate';
  state: string;
  district: number | null;
  start: string;
  end: string;
};

/** Name parts from the congress-legislators files. */
export type MemberNames = {
  first: string;
  middle?: string;
  last: string;
  suffix?: string;
  nickname?: string;
  officialFull?: string;
};

export const person = pgTable('person', {
  id: serial('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  name: text('name').notNull(),
  group: text('group').$type<Group>().notNull(),
  role: text('role'),
  organization: text('organization'),
  bioguideId: text('bioguide_id').unique(), // members of Congress
  terms: jsonb('terms').$type<MemberTerm[]>(),
  names: jsonb('names').$type<MemberNames>(), // members of Congress
});

export const asset = pgTable('asset', {
  id: serial('id').primaryKey(),
  slug: text('slug').unique(), // stable key used by config/assets.yaml
  ticker: text('ticker'), // current ticker
  name: text('name').notNull(),
  type: text('type').$type<AssetType>().notNull(),
  levelSymbol: text('level_symbol'), // symbol for raw levels (target scoring)
  returnSymbol: text('return_symbol'), // symbol for the total-return series
  returnProxyAssetId: integer('return_proxy_asset_id'),
  delistedOn: day('delisted_on'),
});

export const assetTicker = pgTable('asset_ticker', {
  id: serial('id').primaryKey(),
  assetId: integer('asset_id')
    .notNull()
    .references(() => asset.id),
  ticker: text('ticker').notNull(),
  validFrom: day('valid_from'),
  validTo: day('valid_to'),
});

export const prices = pgTable(
  'prices',
  {
    id: serial('id').primaryKey(),
    assetId: integer('asset_id')
      .notNull()
      .references(() => asset.id),
    date: day('date').notNull(),
    close: doublePrecision('close').notNull(),
    adjClose: doublePrecision('adj_close').notNull(),
  },
  (t) => [uniqueIndex('prices_asset_date_uq').on(t.assetId, t.date)],
);

export const priceGapLog = pgTable(
  'price_gap_log',
  {
    id: serial('id').primaryKey(),
    assetId: integer('asset_id')
      .notNull()
      .references(() => asset.id),
    date: day('date').notNull(),
    usedDate: day('used_date').notNull(),
  },
  // One row per gap, however many nightly runs find it.
  (t) => [uniqueIndex('price_gap_log_asset_date_uq').on(t.assetId, t.date)],
);

export const source = pgTable('source', {
  id: serial('id').primaryKey(),
  url: text('url').notNull(),
  archivedUrl: text('archived_url'),
  outlet: text('outlet'),
  publishedAt: ts('published_at'),
  excerpt: text('excerpt'), // exact quote, max 2 sentences
  linkOk: boolean('link_ok').notNull().default(true),
  checkedAt: ts('checked_at'),
});

export const thread = pgTable(
  'thread',
  {
    id: serial('id').primaryKey(),
    personId: integer('person_id')
      .notNull()
      .references(() => person.id),
    assetId: integer('asset_id').references(() => asset.id), // null for CEO claim threads
    topic: text('topic'), // claim topic for CEO threads
  },
  // A person has one thread per asset and one per claim topic.
  (t) => [
    uniqueIndex('thread_person_asset_uq')
      .on(t.personId, t.assetId)
      .where(sql`${t.topic} is null and ${t.assetId} is not null`),
    uniqueIndex('thread_person_topic_uq')
      .on(t.personId, t.topic)
      .where(sql`${t.assetId} is null and ${t.topic} is not null`),
  ],
);

export const call = pgTable(
  'call',
  {
    id: serial('id').primaryKey(),
    externalId: text('external_id').unique(),
    personId: integer('person_id')
      .notNull()
      .references(() => person.id),
    assetId: integer('asset_id').references(() => asset.id),
    madeAt: ts('made_at').notNull(),
    type: text('type').$type<CallType>().notNull(),
    direction: text('direction').$type<Direction>(),
    targetValue: doublePrecision('target_value'),
    deadline: day('deadline'),
    claimText: text('claim_text'),
    resolutionTest: text('resolution_test'),
    resolution: boolean('resolution'), // claims: true / false / null (unresolved)
    deadlineMoved: boolean('deadline_moved').notNull().default(false),
    sourceId: integer('source_id').references(() => source.id),
    threadId: integer('thread_id').references(() => thread.id),
    previousCallId: integer('previous_call_id'),
    status: text('status').$type<CallStatus>().notNull().default('open'),
    notScorableReason: text('not_scorable_reason').$type<NotScorableReason>(),
    tradeDate: day('trade_date'),
    tradeRole: text('trade_role').$type<TradeRole>(), // opens | closes | reaffirms
    reaffirmsCallId: integer('reaffirms_call_id'),
    owner: text('owner').$type<TradeOwner>(), // trades: who held the asset
    amountRange: text('amount_range'), // trades: the disclosed value range, as the filing writes it
    claimTopic: text('claim_topic'), // claims: the topic their thread is keyed by
    // A reviewer took the call off the site: when, and the public reason. Null while the call is up. Nothing else on
    // the call or its source changes, so putting it back loses nothing (takeDownCall in src/core/calls.ts).
    takenDownAt: ts('taken_down_at'),
    takenDownReason: text('taken_down_reason'),
  },
  (t) => [index('call_person_idx').on(t.personId), index('call_thread_idx').on(t.threadId)],
);

export const outcome = pgTable('outcome', {
  id: serial('id').primaryKey(),
  callId: integer('call_id')
    .notNull()
    .unique()
    .references(() => call.id),
  rule: integer('rule'),
  verdict: text('verdict').$type<Verdict>().notNull(),
  notScorableReason: text('not_scorable_reason').$type<NotScorableReason>(),
  entryDate: day('entry_date'),
  entryPrice: doublePrecision('entry_price'),
  exitDate: day('exit_date'),
  exitPrice: doublePrecision('exit_price'),
  assetReturn: doublePrecision('asset_return'),
  benchmarkReturn: doublePrecision('benchmark_return'),
  excessReturn: doublePrecision('excess_return'),
  missPct: doublePrecision('miss_pct'),
  ret1m: doublePrecision('ret_1m'),
  ret3m: doublePrecision('ret_3m'),
  benchmark1m: doublePrecision('benchmark_1m'),
  benchmark3m: doublePrecision('benchmark_3m'),
});

/** What a returned job keeps of each wrong spot-checked draft: the reviewer's decision, and the draft as collected. */
export type JobMistake = {
  draftId: number;
  decision: string | null;
  changedFields: unknown;
  note: string | null;
  quote: string | null;
  collected: Record<string, unknown>;
};

/** A unit of a job that was skipped: its key, the last failure note and the New York day it was skipped. */
export type SkippedUnit = { key: string; note: string; day: string };

export const job = pgTable(
  'job',
  {
    id: serial('id').primaryKey(),
    feed: text('feed').notNull(),
    year: integer('year'),
    day: day('day'), // a daily job's New York calendar day; a backfill job has a year and no day
    status: text('status').$type<JobStatus>().notNull().default('queued'),
    cursor: jsonb('cursor'), // where a stopped collector resumes
    mistakes: jsonb('mistakes').$type<JobMistake[]>(), // the wrong spot-checked drafts of a returned job
    // The units whose page search failed on three different days in a row and were skipped; a returned job clears it.
    skipped: jsonb('skipped').$type<SkippedUnit[]>().notNull().default([]),
    // Requests used so far and the request cap of the job: the collector's budget counts requests, not dollars.
    // A backfill job has no cap of its own (its runs are capped by config/models.ts), so its cost_cap stays null.
    costSoFar: doublePrecision('cost_so_far').notNull().default(0),
    costCap: doublePrecision('cost_cap'),
    errorRate: doublePrecision('error_rate'),
  },
  // One backfill job per feed and year, one daily job per feed and day.
  (t) => [
    uniqueIndex('job_feed_year_uq').on(t.feed, t.year).where(sql`${t.year} is not null`),
    uniqueIndex('job_feed_day_uq').on(t.feed, t.day).where(sql`${t.day} is not null`),
    check('job_year_or_day', sql`${t.year} is null or ${t.day} is null`),
  ],
);

/**
 * The pages discovery found for one unit of a backfill job (a unit is `<person slug>|<from>|<to>`), so a resumed job
 * reads the same list in the same order and never asks the model about a finished page twice. `text` is a caption
 * clip's text, which arrives with the clip; it is cleared when the page is done, to keep the table small.
 */
export const jobPage = pgTable(
  'job_page',
  {
    id: serial('id').primaryKey(),
    jobId: integer('job_id')
      .notNull()
      .references(() => job.id),
    unit: text('unit').notNull(),
    url: text('url').notNull(),
    publishedAt: day('published_at'),
    text: text('text'),
    title: text('title'),
    outlet: text('outlet'),
    done: boolean('done').notNull().default(false),
    // Done without being read: another job had really read the page for the same person. Such a row never makes a
    // third job skip the page, and a job that starts over clears it.
    skipped: boolean('skipped').notNull().default(false),
  },
  (t) => [uniqueIndex('job_page_job_unit_url_uq').on(t.jobId, t.unit, t.url), index('job_page_url_idx').on(t.url)],
);

/** Model requests made per New York calendar day, by all jobs together: the ledger the daily allowance is checked against. */
export const modelUsage = pgTable('model_usage', {
  day: day('day').primaryKey(),
  requests: integer('requests').notNull().default(0),
});

export const draft = pgTable('draft', {
  id: serial('id').primaryKey(),
  jobId: integer('job_id').references(() => job.id),
  personId: integer('person_id').references(() => person.id),
  assetId: integer('asset_id').references(() => asset.id),
  madeAt: ts('made_at'),
  type: text('type').$type<CallType>(),
  direction: text('direction').$type<Direction>(),
  targetValue: doublePrecision('target_value'),
  deadline: day('deadline'),
  claimText: text('claim_text'),
  resolutionTest: text('resolution_test'),
  deadlineMoved: boolean('deadline_moved').notNull().default(false), // claims: the statement gives a new date for an earlier promise
  sourceId: integer('source_id').references(() => source.id),
  previousCallId: integer('previous_call_id'),
  confidence: text('confidence').$type<Confidence>(),
  agentNotes: text('agent_notes'),
  kind: text('kind').$type<DraftKind>().notNull().default('call'),
  reason: text('reason'), // why it needs review, e.g. unresolved_asset
  feed: text('feed').$type<Group>(), // the group of people it was collected for
  status: text('status').$type<DraftStatus>().notNull().default('pending'),
  externalId: text('external_id').unique(), // e.g. house:<DocID>:<row>, so a rerun stores no second draft
  owner: text('owner').$type<TradeOwner>(),
  amountRange: text('amount_range'),
  tradeDate: day('trade_date'),
  notScorableReason: text('not_scorable_reason').$type<NotScorableReason>(),
  claimTopic: text('claim_topic'),
  callId: integer('call_id').references(() => call.id), // the call it was published as, or merged into
  sampled: boolean('sampled').notNull().default(false), // picked for the review spot-check
  wrong: boolean('wrong'), // set when reviewed: rejected, or a scored field was fixed; null = not judged
  fetchedTextSnippet: text('fetched_text_snippet'), // the part of the fetched source text around the quote
});

export const reviewLog = pgTable('review_log', {
  id: serial('id').primaryKey(),
  draftId: integer('draft_id')
    .notNull()
    .references(() => draft.id),
  reviewer: text('reviewer').notNull(),
  decision: text('decision').notNull(),
  changedFields: jsonb('changed_fields'),
  at: ts('at').notNull().defaultNow(),
});

/**
 * A reader's flag on a call. "visitor" is a salted hash of the sender's address (null when no secret is set, and on
 * rows from before it existed), kept only to cap how many flags one visitor can send in 24 hours (see FLAG_LIMIT in
 * src/site/queries.ts). It is never selected by a page query and never logged. "created_at" is when it was sent.
 */
export const flag = pgTable('flag', {
  id: serial('id').primaryKey(),
  callId: integer('call_id')
    .notNull()
    .references(() => call.id),
  email: text('email'),
  reason: text('reason').notNull(),
  status: text('status').$type<FlagStatus>().notNull().default('open'),
  decidedAt: ts('decided_at'), // when a reviewer upheld or dismissed it
  decisionNote: text('decision_note'), // the reviewer's reason
  visitor: text('visitor'),
  createdAt: ts('created_at').notNull().defaultNow(),
});

export const changeLog = pgTable('change_log', {
  id: serial('id').primaryKey(),
  callId: integer('call_id')
    .notNull()
    .references(() => call.id),
  changedAt: ts('changed_at').notNull().defaultNow(),
  field: text('field').notNull(),
  oldValue: text('old_value'),
  newValue: text('new_value'),
  reason: text('reason').notNull(),
});

/**
 * One row per person and trading day. The pair is the key: the nightly job replaces each person's rows, so a
 * serial id would be used up by the re-inserts.
 */
export const portfolioDaily = pgTable(
  'portfolio_daily',
  {
    personId: integer('person_id')
      .notNull()
      .references(() => person.id),
    date: day('date').notNull(),
    value: doublePrecision('value').notNull(),
    benchmarkValue: doublePrecision('benchmark_value').notNull(),
    inverseValue: doublePrecision('inverse_value').notNull(),
  },
  (t) => [primaryKey({ columns: [t.personId, t.date] })],
);

export const personStats = pgTable('person_stats', {
  personId: integer('person_id')
    .primaryKey()
    .references(() => person.id),
  group: text('group').$type<Group>().notNull(),
  cagr: doublePrecision('cagr'),
  benchmarkCagr: doublePrecision('benchmark_cagr'),
  gap: doublePrecision('gap'),
  inverseGap: doublePrecision('inverse_gap'),
  hitRate: doublePrecision('hit_rate'),
  closedScored: integer('closed_scored').notNull().default(0),
  scorableCalls: integer('scorable_calls').notNull().default(0),
  allCalls: integer('all_calls').notNull().default(0),
  scorableShare: doublePrecision('scorable_share'),
  avgMissPct: doublePrecision('avg_miss_pct'),
  deadlinesMoved: integer('deadlines_moved').notNull().default(0),
  resolvedClaims: integer('resolved_claims').notNull().default(0),
  claimWilson: doublePrecision('claim_wilson'),
  spanDays: integer('span_days'),
  eligible: boolean('eligible').notNull().default(false),
});

/**
 * One row per FAILED admin sign-in (a right password is never stored). `visitor` is a salted hash of the address,
 * never the address. The limit and the 24-hour clean-up live in src/admin/login-limit.ts.
 */
export const loginAttempt = pgTable(
  'login_attempt',
  {
    id: serial('id').primaryKey(),
    visitor: text('visitor').notNull(),
    at: ts('at').notNull().defaultNow(),
  },
  (t) => [index('login_attempt_at_idx').on(t.at)],
);
