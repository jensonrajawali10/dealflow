# Plan 3: AI collection, review queue and the strategist, TV and CEO feeds — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Agents collect 2012–today calls for strategists, TV pundits and CEOs (plus scanned Congress filings) as drafts. A private review queue approves them by spot-check, and only reviewed work reaches the public site.

**Architecture:** One extraction core runs Claude with web search and web fetch tools, and records each call through a `record_call` tool. Every quote is checked against the fetched source page, and every source is archived. Each feed is a collector (prompt + schema + period loop) on that core. A job runner splits work by feed and year with checkpoints and spending caps. Drafts publish only through the review queue's sampling rules, which call Plan 1's `insertCall`.

**Tech Stack:** As Plan 1, plus `@anthropic-ai/sdk`, `iron-session`, `seedrandom`, `@mozilla/readability` + `jsdom`.

**Spec:** `docs/superpowers/specs/2026-11-09-market-calls-scorecard-design.md`. Depends on Plan 1 (`insertCall`, `updateCall`, `archiveUrl`, `resolveAsset`, schema) and Plan 2 (`insertDraft`, `toNewCall`, `unparsed_filing` drafts).

## Global Constraints

- Drafts never publish directly. They publish only by approval, or when their job passes its spot-check.
- Every draft has an exact quote of at most 2 sentences, a source URL, an archived URL and a confidence (`high`, `medium` or `low`).
- If the quote isn't in the fetched source text (after whitespace and quote-mark normalization), the draft is auto-rejected. If the source can't be fetched, confidence is forced to `low`.
- **Review sampling, per job:** every `low` draft, plus a random 10% (rounded up) of `medium` and `high` drafts, seeded by job ID.
  - A sampled draft is wrong if it was rejected, or a scored field was fixed (person, asset, date, direction, target, deadline or resolution test).
  - Error rate above 5% → the job is returned and its unpublished drafts stay unpublished.
  - Error rate of 5% or less → the remaining drafts publish.
- **Duplicates:** same person, same asset and type, same direction (or same target value and deadline, or same claim topic and deadline), with `made_at` within 3 days → merged, keeping the earliest source (plan decision on the 3-day window).
- **Jobs:** one per AI feed per year, 2012–2026 (45 jobs), plus one per year for scanned Congress filings. Spending caps are $20 per job and $900 in total. A capped job stops, saves its progress and reports.
- Only people in `config/people.yaml` can have calls. Drafts naming anyone else are rejected.
- **Model:** `claude-sonnet-5-5` by default, configurable per feed. Server-side web search and web fetch tools are used; look up their current tool type names on docs.claude.com before Task 5.
- Vague, conditional or untestable statements are kept as `not_scorable` drafts with a rule 4 reason.
- After launch, collectors run daily over the last 2 days.

## Review Focus

1. **The model quotes text that isn't on the source page:** the draft is auto-rejected, counted in job stats and never shown for review as valid. Test in Task 5.
2. **Source is paywalled or can't be fetched:** confidence is forced to `low`, so it's always reviewed. Test in Task 5.
3. **A job crashes mid-run:** rerunning resumes from the saved cursor with no duplicate drafts. Test in Task 10.
4. **The same call is found by two jobs** (for example on either side of a year boundary): the second publish merges into the existing call instead of creating a new one. Test in Task 2.
5. **A draft names someone not on the people list:** it's rejected at publish with a clear message. Test in Task 2.

---

### Task 1: People list

**Files:**
- Create: `config/people.yaml`, `src/core/people.ts`, `src/jobs/sync-people.ts`, `tests/core/people.test.ts`

**Interfaces:**
- Consumes: schema (Plan 1).
- Produces:
  - `loadPeopleConfig(path?): PersonConfig[]`, where `PersonConfig = { slug: string; name: string; group: 'tv' | 'strategist' | 'ceo'; role: string; organization: string; aliases: string[]; active_from: string; active_to?: string }`.
  - `syncPeople(db: Db, path?): Promise<{ upserted: number }>`

- [ ] **Step 1: Write the failing tests.** Duplicate slugs are rejected. An unknown group is rejected. Syncing twice upserts without duplicates.
- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/core/people.test.ts` → FAIL.
- [ ] **Step 3: Implement**, then draft `config/people.yaml`:
  - chief US equity strategists at about 15 major banks
  - Jim Cramer plus about 20 regular TV market voices
  - about 25 of the most-quoted CEOs of large public companies
  
  Each entry gets its name aliases.
- [ ] **Step 4: Founder approves the list.** The founder reviews `people.yaml` and edits it. Nothing in Tasks 6–12 runs until it's approved.
- [ ] **Step 5: Run the tests to confirm they pass.** → PASS. Then commit: `git commit -am "feat: people list"`

---

### Task 2: Publishing drafts with dedupe

**Files:**
- Create: `src/review/publish.ts`, `tests/review/publish.test.ts`

**Interfaces:**
- Consumes: `insertCall` (Plan 1), `syncPeople` data (Task 1).
- Produces: `publishDraft(db: Db, draftId: number): Promise<{ callId: number; merged: boolean }>`. It throws `UnknownPersonError` if the draft's person isn't from the people list or Congress. Dedupe follows the Global Constraints: on a match, it keeps the call with the earlier source, and if the draft's source is earlier, it swaps that call's source in through `updateCall` with reason "Earlier source found".

- [ ] **Step 1: Write the failing tests**

```ts
it('publishes a new call and marks the draft published');
it('same call found again 2 days later (another job) merges instead of inserting');   // Review Focus 4
it('a draft with an earlier source replaces the existing call\'s source via updateCall');
it('a draft naming a person outside the list throws UnknownPersonError');            // Review Focus 5
```

- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: publish drafts with dedupe"`

---

### Task 3: Admin access and review queue

**Files:**
- Create: `src/admin/session.ts`, `src/middleware.ts`, `src/app/admin/login/page.tsx`, `src/app/admin/review/page.tsx`, `src/app/admin/review/[draftId]/page.tsx`, `src/app/admin/review/actions.ts`, `src/review/review.ts`, `tests/review/review.test.ts`, `e2e/admin-review.spec.ts`
- Modify: `src/db/schema.ts` (`draft.status` in `pending|sampled|approved|fixed|rejected|auto_rejected|published|discarded`, `draft.sampled boolean`, `draft.wrong boolean`, `draft.fetched_text_snippet`)

**Interfaces:**
- Consumes: `insertDraft` (Plan 2).
- Produces:
  - `reviewDraft(db: Db, draftId: number, decision: 'approve' | 'fix' | 'reject', patch?: Partial<NewDraft>, note?: string): Promise<void>`. It sets status, sets `wrong` (true for reject, or for a fix that changes a scored field), and writes `review_log`. For `approve` or `fix` it calls `publishDraft` (Task 2).
  - The `/admin/*` routes need an `ADMIN_PASSWORD` login and an `iron-session` cookie.
  - `/admin/review` lists jobs with progress (sampled reviewed out of sampled total) and error rate.
  - The draft page shows the editable fields beside the source excerpt, the fetched text snippet, and the source and archived links.

- [ ] **Step 1: Write the failing tests**

```ts
it('reject marks wrong = true; fixing the direction marks wrong = true; fixing only the outlet name does not');
test('admin routes redirect to login without a session');
test('approving a sampled draft publishes it and it appears on the person page');
```

- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: admin login and review queue"`

---

### Task 4: Spot-check sampling and job finalization

**Files:**
- Create: `src/review/sampling.ts`, `tests/review/sampling.test.ts`
- Modify: `src/db/schema.ts` (`job.status` in `queued|running|capped|blocked_total_cap|awaiting_review|published|returned`, `job.cursor` jsonb, `job.mistakes` jsonb, `job.error_rate`)

**Interfaces:**
- Consumes: `reviewDraft` (Task 3), `publishDraft` (Task 2).
- Produces:
  - `selectSample(drafts: { id: number; confidence: string }[], seed: string): number[]`
  - `markSample(db: Db, jobId: number): Promise<number>` (count sampled)
  - `finalizeJob(db: Db, jobId: number): Promise<'published' | 'returned' | 'pending'>`: `pending` while sampled drafts remain unreviewed. Otherwise it computes the error rate: at most 0.05 publishes every unsampled pending draft; above that sets the job to `returned`, copies the wrong drafts and their fixes into `job.mistakes`, and marks the job's unpublished drafts `discarded`.

- [ ] **Step 1: Write the failing tests**

```ts
it('samples every low draft plus ceil(10%) of the rest, the same way every time for a job');
  // 10 low + 30 high → 13 sampled; same seed → same ids
it('1 wrong of 13 (7.7%) returns the job and publishes nothing else');
it('0 wrong of 13 publishes the 27 unsampled drafts');
it('auto_rejected drafts are never sampled or published');
it('finalizeJob is pending while any sampled draft is unreviewed');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/review/sampling.test.ts` → FAIL.
- [ ] **Step 3: Implement** with `seedrandom(String(jobId))`.
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: spot-check sampling and job finalization"`

---

### Task 5: Extraction core

**Files:**
- Create: `config/models.ts`, `src/agents/cost.ts`, `src/agents/source-check.ts`, `src/agents/extract.ts`, `tests/agents/source-check.test.ts`, `tests/agents/extract.test.ts`, `tests/fixtures/agents/` (recorded transcripts and pages)

**Interfaces:**
- Consumes: `archiveUrl` (Plan 1), `insertDraft` (Plan 2).
- Produces:
  - `config/models.ts`: `{ default: 'claude-sonnet-5-5', perFeed: {}, pricePerMTok: { input: number; output: number }, webSearchPerUse: number }`. The values are copied from the current pricing page at docs.claude.com in Step 1.
  - `class CostMeter { constructor(capUsd: number, spentUsd: number); add(usage: { input_tokens: number; output_tokens: number }, searches: number): void; get spent(): number; get capped(): boolean }`
  - `checkSource(url: string, quote: string, fetchImpl?): Promise<{ fetched: boolean; found: boolean; snippet: string | null }>`, which extracts text with Readability and normalizes whitespace and quote marks.
  - `type FeedSpec = { feed: 'tv' | 'strategist' | 'ceo'; system: string; callSchema: JSONSchema; toDraft(input: unknown, person: PersonConfig): NewDraft }`
  - `extractCalls(args: { spec: FeedSpec; person: PersonConfig; period: { from: string; to: string }; jobId: number; client: Anthropic; meter: CostMeter; mistakes?: unknown[] }, db: Db): Promise<{ drafts: number; autoRejected: number }>`. It runs a tool loop with the server search and fetch tools plus a client `record_call` tool. For each `record_call`, it validates the input against `callSchema`, checks that `made_at` falls inside the period, runs `checkSource`, archives the URL, and calls `insertDraft` with the right status and confidence. It stops when the model finishes or `meter.capped` is true.

- [ ] **Step 1: Set up model config.** Look up the current tool type strings for web search and web fetch, and the prices for the default model, on docs.claude.com. Fill in `config/models.ts`.
- [ ] **Step 2: Write the failing tests** (fake Anthropic client replaying recorded transcripts)

```ts
it('quote not in fetched page → auto_rejected, counted in autoRejected');   // Review Focus 1
it('source returns 403 → draft kept with confidence low');                    // Review Focus 2
it('made_at outside the period → rejected by validation');
it('CostMeter stops the loop once spend reaches the cap');
it('mistakes from a returned job are included in the system prompt');
```

- [ ] **Step 3: Run them to confirm they fail.** Run: `npx vitest run tests/agents` → FAIL.
- [ ] **Step 4: Implement.**
- [ ] **Step 5: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: extraction core with source checks and cost meter"`

---

### Task 6: Strategist collector

**Files:**
- Create: `src/feeds/strategist.ts`, `src/feeds/prompts/strategist.md`, `tests/feeds/strategist.test.ts`, `tests/fixtures/feeds/strategist/` (saved article texts)

**Interfaces:**
- Consumes: `FeedSpec`, `extractCalls` (Task 5); assets from `config/assets.yaml` (Plan 1).
- Produces: `strategistSpec: FeedSpec` and `strategistPeriods(year: number): { from: string; to: string }[]`, which returns Oct 1 of the previous year through Dec 31 of the year. The schema covers: asset slug (from `assets.yaml`), target value, deadline, `made_at`, quote, source URL, outlet, and whether it's a revision.

The prompt asks for each strategist's year-end targets and revisions for the assets in `assets.yaml`, dated by when they were published.

- [ ] **Step 1: Write the failing tests.** Each saved outlook article, with a scripted fake model, gives the expected draft: target, deadline Dec 31, and `made_at` the publication date. A conditional ("if the Fed cuts") becomes `not_scorable: conditional`.
- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: strategist collector"`

---

### Task 7: TV pundit collector

**Files:**
- Create: `src/feeds/tv.ts`, `src/feeds/prompts/tv.md`, `tests/feeds/tv.test.ts`, `tests/fixtures/feeds/tv/`

**Interfaces:**
- Consumes: Task 5.
- Produces: `tvSpec: FeedSpec` and `tvPeriods(year: number)`, which returns 12 monthly periods. The schema covers: ticker, direction (`bullish|bearish|hold`), `made_at` (air date), quote, source URL, outlet.

The prompt prefers written recaps published by the network and captions of clips the network posted, over third-party summaries.

- [ ] **Step 1: Write the failing tests.** A saved recap with three calls gives three drafts with the right tickers and directions. "Still like it" maps to `bullish`. "I'd stay away" maps to `bearish`. A segment with no specific stock gives no drafts.
- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: TV pundit collector"`

---

### Task 8: CEO collector and claim threading

**Files:**
- Create: `src/feeds/ceo.ts`, `src/feeds/prompts/ceo.md`, `tests/feeds/ceo.test.ts`, `tests/fixtures/feeds/ceo/`
- Modify: `src/db/schema.ts` (`call.claim_topic`), `src/core/calls.ts` (add `claimTopic?: string` to `NewCall`; claims thread by `personId` + `claim_topic`; publishing a claim with `deadlineMoved` while the previous claim on that topic is unresolved calls `updateCall(prev, { resolution: 'false' }, 'Deadline moved by a later statement')`)

**Interfaces:**
- Consumes: Task 5; `insertCall`, `updateCall` (Plan 1).
- Produces: `ceoSpec: FeedSpec` and `ceoPeriods(year)`, which returns 4 quarterly periods. The schema covers: claim text, claim topic (a short stable phrase such as "robotaxi launch"), proposed resolution test, deadline, `deadline_moved`, `made_at`, quote, source URL, outlet.

A deadline of "next year" becomes Dec 31 of the following year, and the prompt says so.

- [ ] **Step 1: Write the failing tests**

```ts
it('"we\'ll launch X next year" said 2019-04-22 → claim with deadline 2020-12-31 and a resolution test');
it('a vague claim with no deadline → not_scorable: untestable');
it('a later claim moving the deadline marks the earlier claim false and links them');
```

- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: CEO collector and claim threading"`

---

### Task 9: Scanned Congress filings

**Files:**
- Create: `src/feeds/congress-scanned.ts`, `tests/feeds/congress-scanned.test.ts`

**Interfaces:**
- Consumes: `unparsed_filing` drafts and `toNewCall` (Plan 2); `CostMeter` (Task 5).
- Produces: `extractScannedFiling(db: Db, draftId: number, deps: { client; meter }): Promise<{ drafts: number }>`. It sends the filing PDF to Claude as a document, with a `record_trade` tool whose schema matches `RawTrade`. It turns each row into drafts through `toNewCall`. Confidence is `low` whenever the model flags a row as unclear. The excerpt is the model's transcription of the row. The `unparsed_filing` draft is marked `published` once all its rows are drafted.

- [ ] **Step 1: Write the failing tests.** The scanned fixture from Plan 2 Task 2, with a scripted fake model, gives drafts matching the hand-filled JSON. A row flagged unclear gets `low` confidence.
- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: AI extraction for scanned congress filings"`

---

### Task 10: Backfill job runner

**Files:**
- Create: `src/agents/runner.ts`, `src/jobs/backfill.ts`, `.github/workflows/backfill.yml`, `tests/agents/runner.test.ts`

**Interfaces:**
- Consumes: Tasks 4 and 5–9.
- Produces:
  - `createJobs(db: Db, feeds: Feed[], years: number[]): Promise<number[]>`, where `Feed = 'tv' | 'strategist' | 'ceo' | 'congress_scanned'`.
  - `runJob(db: Db, jobId: number, deps): Promise<JobStatus>`:
    - It refuses to start (`blocked_total_cap`) when the total spent across jobs is at least $900.
    - It loops over people (or unparsed filings) × periods from `job.cursor`, saving the cursor and `cost_so_far` after each period.
    - It stops with `capped` at $20.
    - On completion it sets `awaiting_review` and calls `markSample`.
    - For a `returned` job, it reruns from a reset cursor with `job.mistakes`.
  - The workflow is `workflow_dispatch`, with inputs `feeds`, `years` and `max_parallel` (default 10). It runs a matrix of feed × year, with a 360-minute timeout per job.

- [ ] **Step 1: Write the failing tests**

```ts
it('resumes from the saved cursor after a crash without duplicating drafts');   // Review Focus 3
it('stops at the $20 job cap with status capped and progress saved');
it('refuses to start once $900 total has been spent');
it('completing a job marks its sample and sets awaiting_review');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/agents/runner.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: backfill job runner with caps and resume"`

---

### Task 11: Daily collectors, claim resolution and flags

**Files:**
- Create: `src/jobs/daily-collect.ts`, `.github/workflows/daily-collect.yml`, `src/app/admin/claims/page.tsx`, `src/app/admin/flags/page.tsx`, `src/admin/actions.ts`, `tests/admin/claims-flags.test.ts`

**Interfaces:**
- Consumes: Tasks 2–10; `updateCall` (Plan 1).
- Produces:
  - `dailyCollect(db: Db, today: string)` runs each collector for every active person over the last 2 days, under one daily job per feed.
  - `/admin/claims` lists claims past their deadline with no resolution. `resolveClaim(db, callId, resolution: 'true' | 'false', note)` goes through `updateCall`.
  - `/admin/flags` lists open flags. `upholdFlag(db, flagId, patch, reason)` applies `updateCall` and sets the flag to `upheld`. `dismissFlag(db, flagId, reason)` sets it to `dismissed`.

- [ ] **Step 1: Write the failing tests.** A claim past its deadline appears in the claims list, and resolving it writes a change-log row. Upholding a flag edits the call and logs the reason. Dismissing a flag removes "Under review" from the call page.
- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement.** The workflow runs daily at 13:00 UTC.
- [ ] **Step 4: Run them to confirm they pass.** → PASS. Then commit: `git commit -am "feat: daily collectors, claim resolution and flag handling"`

---

### Task 12: Pilot, full backfill and launch check

**Files:**
- Create: `scripts/launch-check.ts`, `docs/decisions/backfill-pilot.md`, `docs/decisions/launch-check.md`

- [ ] **Step 1: Pilot.** Run the 2024 jobs only for `strategist`, `tv`, `ceo` and `congress_scanned`. The founder reviews every sample in `/admin/review`. Record the cost per job, error rate, draft counts and prompt fixes in `backfill-pilot.md`. If a 2024 job came close to $20, adjust the per-job cap in config (the total stays $900 unless the founder raises it).
- [ ] **Step 2: Full run.** Trigger `backfill.yml` for all feeds and years 2012–2026, then review until every job is `published` or rerun after `returned`.
- [ ] **Step 3: Write the launch check.** `scripts/launch-check.ts` checks the spec's launch criteria and prints PASS/FAIL per line:
  - every published call has a source URL and an archived URL
  - each of the 4 feeds has published calls in every year from 2012 to the current year
  - no job is `running`, `capped` or `awaiting_review`
  - `npm test` passes
- [ ] **Step 4: Run it.** Run: `npx tsx scripts/launch-check.ts` → all lines PASS. Save the output to `docs/decisions/launch-check.md`.
- [ ] **Step 5: Commit.** `git commit -am "docs: pilot results and launch check"`. The founder decides when to launch.
