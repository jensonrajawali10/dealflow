# Plan 2: Congress importer — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every stock trade disclosed by members of Congress from 2012 onward is imported from the official House and Senate filings as scored calls, with no AI involved.

**Architecture:** Two source clients (House Clerk, Senate eFD) each produce `RawTrade` rows from a filing. One normalizer turns rows into `NewCall`s and passes them to Plan 1's `insertCall`. Filings that can't be parsed as text (scanned paper) are queued as `unparsed_filing` drafts, which Plan 3 extracts with AI. Scoring is untouched: Plan 1's thread engine already handles purchases, sales and reaffirms.

**Tech Stack:** As Plan 1, plus `unzipper`, `fast-xml-parser`, `pdfjs-dist` (text extraction), `cheerio` (Senate HTML).

**Spec:** `docs/superpowers/specs/2026-11-09-market-calls-scorecard-design.md`. Depends on Plan 1: `insertCall`, `updateCall`, `archiveUrl`, `resolveAsset`, schema.

## Global Constraints

- Trades from 2012-01-01 onward.
- A purchase is bullish. A sale, including a partial sale, is bearish. Exchanges are skipped.
- Buying call options is bullish and buying puts is bearish, both on the underlying stock. Writing or selling options is skipped.
- Only stocks and ETFs are imported. Bonds, funds, crypto, private companies and other asset types are skipped with a logged reason.
- Each trade counts equally regardless of its disclosed value range. The range is stored and shown.
- Trades by a spouse, joint account or dependent count toward the member, and the call shows the owner (plan decision).
- No AI in this plan. Scanned filings become `unparsed_filing` drafts for Plan 3.
- Source is the filing URL. The excerpt is the transaction row as text, at most 2 sentences. Every filing is archived once.
- Legal: the Ethics in Government Act restricts using these disclosure reports for commercial purposes, other than by news media informing the public. Keep the data on the free public site, and get legal advice before any paid product uses it.

## Review Focus

1. **Amended filing:** the calls from the original filing are updated through `updateCall` with reason "Amended filing <DocID>", with no duplicates. Test in Task 5.
2. **Asset with a name but no ticker:** it's resolved by name. If unresolved, it becomes a `call` draft with reason `unresolved_asset`, never silently dropped. Test in Task 5.
3. **Member who served in both chambers:** one person record, keyed by bioguide ID. Test in Task 1.
4. **Trade date before 2012 or after the filing date:** a pre-2012 row is skipped. A date after filing is logged as `bad_date` and becomes a draft. Test in Task 5.
5. **Two identical rows in one filing** (two lots): both are stored, and the second is a reaffirm. Test in Task 5.

---

### Task 1: Members list

**Files:**
- Create: `src/congress/members.ts`, `src/jobs/sync-members.ts`, `tests/fixtures/congress/legislators-sample.yaml`, `tests/congress/members.test.ts`
- Modify: `src/db/schema.ts` (add `person.bioguide_id` unique, `person.terms` jsonb)

**Interfaces:**
- Consumes: schema (Plan 1, Task 1).
- Produces:
  - `syncMembers(db: Db, yamlTexts: string[]): Promise<{ upserted: number }>`, which takes `legislators-current.yaml` and `legislators-historical.yaml` from the `unitedstates/congress-legislators` project and keeps members with any term ending on or after 2012-01-01. Each becomes a person with `group 'congress'`, `slug` = name + bioguide, and `terms` = `[{ chamber, state, district, start, end }]`.
  - `matchMember(people: Person[], q: { last: string; first?: string; state: string; district?: string; chamber: 'house' | 'senate'; on: string }): Person | null`

- [ ] **Step 1: Write the failing tests**

```ts
it('upserts one person per bioguide id across a House term and a Senate term');   // Review Focus 3
it('skips members whose last term ended before 2012');
it('matchMember finds the representative by last name, state and district serving on the date');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/congress/members.test.ts` → FAIL.
- [ ] **Step 3: Implement** the functions and a migration (`npm run db:generate`).
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: sync members of Congress"`

---

### Task 2: Filing inventory

**Files:**
- Create: `scripts/congress-inventory.ts`, `docs/decisions/congress-filings-inventory.md`, `tests/fixtures/congress/house/` and `tests/fixtures/congress/senate/` (saved samples)

**Interfaces:**
- Produces: the fixtures Tasks 3–4 parse, plus a decision document.

- [ ] **Step 1: Write the inventory script.**
  - **House:** for each year 2012–2026, download `https://disclosures-clerk.house.gov/public_disc/financial-pdfs/{YEAR}FD.zip` and read `{YEAR}FD.xml`. Count entries with `FilingType` `P` (periodic transaction report). Fetch 20 of their PDFs from `https://disclosures-clerk.house.gov/public_disc/ptr-pdfs/{YEAR}/{DocID}.pdf`, and count a PDF as scanned when extracted text is under 200 characters.
  - **Senate:** accept the eFD agreement, search periodic transaction reports per year, and count electronic (`/search/view/ptr/`) against paper (`/search/view/paper/`) reports.
- [ ] **Step 2: Run it.** Run: `npx tsx scripts/congress-inventory.ts` → prints a table: year, House PTRs, House scanned %, Senate electronic, Senate paper.
- [ ] **Step 3: Save fixtures and record the inventory.**
  - Save 3 House PDFs (one early text-based year, one recent year, one scanned) and their expected transactions as JSON, filled in by hand from the PDF.
  - Save 2 Senate electronic report pages and 1 paper report page.
  - Write the table and the estimated count of scanned filings into the decision doc, so the founder knows the Plan 3 review load.
- [ ] **Step 4: Commit.** `git commit -am "docs: congress filing inventory and fixtures"`

---

### Task 3: House report parser

**Files:**
- Create: `src/congress/types.ts`, `src/congress/house.ts`, `tests/congress/house.test.ts`

**Interfaces:**
- Produces:

```ts
type RawTrade = { owner: 'self' | 'spouse' | 'joint' | 'dependent' | null; assetName: string; ticker: string | null;
  assetTypeCode: string | null; kind: 'purchase' | 'sale' | 'partial_sale' | 'exchange';
  option: { side: 'call' | 'put'; action: 'buy' | 'sell' } | null; tradeDate: string; notifiedDate: string | null;
  amountRange: string; rowText: string; rowIndex: number };
type ParsedFiling = { scanned: boolean; trades: RawTrade[]; amendsDocId: string | null };
function listHouseFilings(year: number, fetchImpl?: typeof fetch): Promise<HouseFilingRef[]>   // { docId, last, first, stateDst, filingDate, url }
function parseHousePtr(pdf: Uint8Array): Promise<ParsedFiling>
```

- [ ] **Step 1: Write the failing tests.** For each saved House PDF fixture, `parseHousePtr` returns exactly the hand-filled JSON. The scanned fixture returns `{ scanned: true, trades: [] }`.
- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/congress/house.test.ts` → FAIL.
- [ ] **Step 3: Implement.** Extract text with `pdfjs-dist`, split it into transaction rows, and read the ticker from `(XXXX)` in the asset name. The `[ST]`/`[OP]` codes give the asset type, with option side and action taken from the description.
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: House periodic transaction report parser"`

---

### Task 4: Senate eFD client and parser

**Files:**
- Create: `src/congress/senate.ts`, `tests/congress/senate.test.ts`

**Interfaces:**
- Consumes: `RawTrade`, `ParsedFiling` (Task 3).
- Produces:
  - `senateSession(fetchImpl?): Promise<SenateSession>`, which accepts the agreement and keeps the CSRF token and cookies.
  - `listSenatePtrs(s: SenateSession, from: string, to: string): Promise<SenateFilingRef[]>`, giving `{ id, first, last, office, filedOn, url, paper: boolean }`.
  - `parseSenatePtr(html: string): ParsedFiling`. Paper reports return `{ scanned: true, trades: [] }`.

- [ ] **Step 1: Write the failing tests.** The two electronic fixtures parse to their expected JSON. The paper fixture comes back scanned. `listSenatePtrs`, run against a recorded search response, returns refs with `paper` set correctly.
- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/congress/senate.test.ts` → FAIL.
- [ ] **Step 3: Implement** with `cheerio`. The table columns are: transaction date, owner, ticker, asset name, asset type, type, amount, comment.
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: Senate eFD client and parser"`

---

### Task 5: Normalizer and import job

**Files:**
- Create: `src/congress/normalize.ts`, `src/congress/import.ts`, `src/core/drafts.ts`, `src/jobs/import-congress.ts`, `.github/workflows/congress.yml`, `tests/congress/normalize.test.ts`, `tests/congress/import.test.ts`
- Modify: `src/db/schema.ts` (`call.owner`, `call.amount_range`; `draft.kind` in `call|unparsed_filing`, `draft.reason`, `draft.feed`, `draft.job_id` nullable), `src/core/calls.ts` (add `owner?: 'self' | 'spouse' | 'joint' | 'dependent'` and `amountRange?: string` to `NewCall`)

**Interfaces:**
- Consumes: `insertCall`, `updateCall`, `archiveUrl`, `resolveAsset` (Plan 1); `matchMember` (Task 1); parsers (Tasks 3–4).
- Produces:
  - `insertDraft(db: Db, d: NewDraft): Promise<number>`, where `NewDraft = Partial<NewCall> & { feed: Group; kind: 'call' | 'unparsed_filing'; reason?: string; sourceUrl: string; confidence: 'high' | 'medium' | 'low'; jobId?: number }`. Plan 3 reuses this.
  - `toNewCall(t: RawTrade, member: Person, filing: { url: string; archivedUrl: string; docId: string; filedOn: string }, db: Db): Promise<{ call: NewCall } | { skip: string } | { draft: NewDraft }>`
  - `importCongress(db: Db, opts: { from: string; to: string; chambers?: ('house' | 'senate')[] }, deps): Promise<{ calls: number; skipped: Record<string, number>; drafts: number }>`, with `externalId` = `house:<DocID>:<rowIndex>` or `senate:<id>:<rowIndex>`.

- [ ] **Step 1: Write the failing tests**

```ts
it('purchase → bullish trade call; partial sale → bearish; exchange → skip "exchange"');
it('buying a put → bearish on the underlying; selling a call → skip "option_written"');
it('bond and mutual fund rows → skip with reason');
it('name without ticker resolves by name; unresolvable → draft reason unresolved_asset');   // Review Focus 2
it('trade before 2012 → skip "pre_2012"; trade after filing date → draft reason bad_date'); // Review Focus 4
it('rerunning the import inserts nothing new');
it('amended filing updates the original calls with reason "Amended filing <DocID>"');       // Review Focus 1
it('two identical rows in one filing are both stored as separate calls');                    // Review Focus 5
it('scanned filing → one unparsed_filing draft, no calls');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/congress/normalize.test.ts tests/congress/import.test.ts` → FAIL.
- [ ] **Step 3: Implement** with a migration. Archive each filing URL once with `archiveUrl`. The workflow runs daily at 12:00 UTC to import the last 14 days of filings.
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: congress normalizer and import job"`

---

### Task 6: Backfill 2012 to today and verify

**Files:**
- Create: `docs/decisions/congress-backfill-report.md`

- [ ] **Step 1: Sync members.** Run: `npx tsx src/jobs/sync-members.ts` → prints the members upserted.
- [ ] **Step 2: Import each year.** Run: `npx tsx src/jobs/import-congress.ts --from 2012-01-01 --to <today>` one year at a time → prints calls, skips by reason, and drafts per year.
- [ ] **Step 3: Score.** Run: `npx tsx src/jobs/load-prices.ts && npx tsx src/jobs/score-all.ts` → completes with no errors.
- [ ] **Step 4: Spot-check.** The founder checks 20 random imported calls against their filings: date, ticker, direction, owner. Expected: 20 of 20 match. Any mismatch is a bug: fix it, add a test, rerun.
- [ ] **Step 5: Report and commit.** Write the counts per year, the skip reasons, the unparsed-filing count and the spot-check results in the report, then `git commit -am "docs: congress backfill report"`.
