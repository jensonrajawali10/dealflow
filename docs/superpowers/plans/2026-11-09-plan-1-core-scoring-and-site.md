# Plan 1: Core, scoring engine and public site — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deployed public site that scores calls by the spec's rules, builds follow-the-calls CAGR portfolios, and shows person pages, leaderboards and receipts.

**Architecture:** Scoring is pure TypeScript with no database access: threads → verdicts → portfolio → stats. Jobs read and write Postgres through Drizzle and call those pure functions. The Next.js site reads only precomputed tables (`call`, `outcome`, `portfolio_daily`, `person_stats`). Plans 2 and 3 add data only through `insertCall` and never touch scoring.

**Tech Stack:** TypeScript, Next.js (App Router), Drizzle ORM, Postgres (Supabase in production, PGlite for dev and tests), Vitest, Playwright, `date-fns` + `@date-fns/tz`, `yaml`, GitHub Actions, Vercel.

**Spec:** `docs/superpowers/specs/2026-11-09-market-calls-scorecard-design.md` (mockup: `mockups/person-page.html`)

**Plan series:** 1 of 3. Plan 2 is the Congress importer. Plan 3 is the AI collection pipeline, review queue and the strategist, TV and CEO feeds.

## Global Constraints

- History starts 2012-01-01 for every feed.
- Call dates are interpreted in America/New_York.
- Returns use split- and dividend-adjusted closes (`adj_close`); target levels use raw `close`.
- Benchmark: S&P 500 total return, using SPY's adjusted close as the proxy (plan decision).
- Entry: close of the first full trading day after the call's New York date. Congress trades use the close on the trade date.
- Missing price: use the nearest earlier trading-day close and log it.
- Stance window: until reversal on the same asset, or 12 calendar months (exit at the close on the last trading day on or before the anniversary of entry), whichever comes first.
- Targets: only the first target per person, asset and deadline counts; a target set less than 90 days before its deadline is not scorable.
- Portfolio: starts at $10,000; long if bullish, short if bearish; open positions equal-weighted and rebalanced daily; idle days hold SPY; no trading costs, taxes or borrow fees.
- Rate assets (e.g. the 10-year yield) are scored on direction and miss % but excluded from the CAGR portfolio, since a yield can't be bought (plan decision).
- CAGR = (end ÷ start)^(1 ÷ years) − 1, where years = calendar days ÷ 365.25. The S&P 500 CAGR uses identical dates.
- Leaderboards: TV pundits, strategists and Congress ranked by CAGR gap; eligible with ≥ 20 scorable calls whose `made_at` dates span ≥ 730 days. CEOs ranked by the 95% Wilson lower bound on hit rate, eligible with ≥ 20 resolved claims.
- Copy: verdicts read "Right" or "Wrong under rule N", never anything about the person. Source excerpts are at most 2 sentences. No photos; initials only. Sentence case throughout.
- Every published call has a source URL and an archived URL.
- The scoring fixture must pass before deploy; portfolio results match hand-computed values to 0.01 percentage points.

## Review Focus

1. **Call made before the asset has any price** (pre-IPO, or data starts later): the call is not scorable with reason `no_price_data`, and nothing crashes. Test in Task 5.
2. **Buy and sell on the same day by the same person on the same asset:** calls are processed in `made_at` then `id` order, and the zero-length first position is not scorable (`same_day_reversal`). Test in Task 4.
3. **Person with no scorable calls, or only open calls:** stats are `null` (never `NaN`), the page shows "Not enough scored calls yet", and the person is absent from leaderboards. Tests in Tasks 7 and 10.
4. **Call made on a weekend, a holiday or after hours:** entry is the first trading day strictly after the call's New York date. Test in Task 2.
5. **A held stock with no price mid-window** (trading halt): the price carries forward, so that day's return is 0, the gap is logged, and portfolio values stay finite. Test in Task 6.

---

### Task 1: Project, database client and schema

**Files:**
- Create: `package.json`, `tsconfig.json`, `vitest.config.ts`, `drizzle.config.ts`, `.env.example`, `src/db/schema.ts`, `src/db/client.ts`, `src/core/types.ts`, `drizzle/` (generated), `tests/helpers/db.ts`, `tests/db/schema.test.ts`

**Interfaces:**
- Produces:
  - `getDb(url = process.env.DATABASE_URL): Db`: `pglite:memory` or `pglite:<dir>` → PGlite; anything else → postgres-js.
  - `migrate(db: Db): Promise<void>`; test helper `createTestDb(): Promise<Db>` (in-memory, migrated).
  - `src/core/types.ts`: `Group = 'tv'|'strategist'|'ceo'|'congress'`; `CallType = 'stance'|'target'|'claim'|'trade'`; `Direction = 'bullish'|'bearish'|'hold'`; `CallStatus = 'open'|'right'|'wrong'|'not_scorable'`; `AssetType = 'stock'|'etf'|'index'|'commodity'|'crypto'|'rate'`; `NotScorableReason = 'vague'|'conditional'|'untestable'|'hold_without_stance'|'late_target'|'revision'|'no_price_data'|'same_day_reversal'|'closing_trade'`.
  - Tables from spec section 3, plus these columns: `source.link_ok` (default true), `source.checked_at`; `call.trade_date`, `call.trade_role` (`opens|closes|reaffirms|null`), `call.reaffirms_call_id`, `call.resolution` (`true|false|null`), `call.deadline_moved`; `outcome.ret_1m`, `outcome.ret_3m`, `outcome.benchmark_1m`, `outcome.benchmark_3m`, `outcome.rule`; `asset.level_symbol`, `asset.return_symbol`, `asset.return_proxy_asset_id`, `asset.delisted_on`; new tables `asset_ticker(asset_id, ticker, valid_from, valid_to)`, `prices(asset_id, date, close, adj_close)` unique on `(asset_id, date)`, `price_gap_log(asset_id, date, used_date)`, `review_log(draft_id, reviewer, decision, changed_fields, at)`.

- [ ] **Step 1: Scaffold**

Run: `npx create-next-app@latest . --ts --app --eslint --src-dir --no-tailwind --import-alias "@/*"`, then `npm i drizzle-orm postgres @electric-sql/pglite yaml date-fns @date-fns/tz zod` and `npm i -D drizzle-kit vitest @playwright/test tsx`. Add scripts `test`, `db:generate`, `db:migrate`, `job:*` (one per job file, run with `tsx`).

- [ ] **Step 2: Write the failing test** in `tests/db/schema.test.ts`

```ts
test('migrates and round-trips a person', async () => {
  const db = await createTestDb();
  await db.insert(person).values({ slug: 'sample-pundit', name: 'Sample pundit', group: 'tv' });
  expect((await db.select().from(person))[0].name).toBe('Sample pundit');
});
test('prices are unique per asset and date', async () => {
  const db = await createTestDb();
  const [a] = await db.insert(asset).values({ name: 'SPDR S&P 500', type: 'etf' }).returning();
  const row = { assetId: a.id, date: '2025-01-06', close: 100, adjClose: 100 };
  await db.insert(prices).values(row);
  await expect(db.insert(prices).values(row)).rejects.toThrow();
});
```

- [ ] **Step 3: Run it to confirm it fails.** Run: `npx vitest run tests/db/schema.test.ts` → FAIL (module not found).
- [ ] **Step 4: Implement** `schema.ts`, `client.ts` and `types.ts`, then run `npm run db:generate`.
- [ ] **Step 5: Run it to confirm it passes.** Run: `npx vitest run tests/db/schema.test.ts` → PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: project scaffold and database schema"`

---

### Task 2: Trading calendar and price lookups

**Files:**
- Create: `src/prices/calendar.ts`, `src/prices/store.ts`, `src/core/assets.ts`, `tests/helpers/calendar.ts`, `tests/prices/calendar.test.ts`, `tests/prices/store.test.ts`, `tests/core/assets.test.ts`

**Interfaces:**
- Consumes: `Db` and schema (Task 1).
- Produces:
  - `nyDate(madeAt: Date): string` (`YYYY-MM-DD` in America/New_York).
  - `class Calendar { static fromDates(dates: string[]): Calendar; isTradingDay(d: string): boolean; firstTradingDayAfter(d: string): string | null; lastTradingDayOnOrBefore(d: string): string | null; previous(d: string): string | null; between(from: string, to: string): string[] }`, where trading days are the dates SPY has a price.
  - `loadCalendar(db: Db): Promise<Calendar>`.
  - `type PriceLookup = (assetId: number, date: string, field: 'close' | 'adj_close') => { date: string; value: number } | null` (nearest earlier price; `null` if none on or before the date).
  - `loadPriceLookup(db: Db, assetIds: number[]): Promise<PriceLookup>`, which writes a `price_gap_log` row whenever the returned date differs from the requested one.
  - `resolveAsset(db: Db, q: { ticker?: string; name?: string; on: string }): Promise<Asset | null>`, matching the ticker valid on that date via `asset_ticker`, else an exact case-insensitive name match.
  - Test helper `weekdayCalendar(from: string, to: string): Calendar`.

- [ ] **Step 1: Write the failing tests**

```ts
const cal = Calendar.fromDates(['2025-01-10', '2025-01-13', '2025-01-14']); // Fri, Mon, Tue
expect(cal.firstTradingDayAfter('2025-01-10')).toBe('2025-01-13'); // Friday call → Monday close
expect(cal.firstTradingDayAfter('2025-01-11')).toBe('2025-01-13'); // Saturday call
expect(nyDate(new Date('2025-01-11T01:30:00Z'))).toBe('2025-01-10'); // 8:30pm Friday in New York
expect(cal.lastTradingDayOnOrBefore('2025-01-12')).toBe('2025-01-10');
// store.test.ts: with only a 2025-01-10 price, lookup(asset, '2025-01-13', 'adj_close')
//   returns { date: '2025-01-10', value } and writes exactly one price_gap_log row
// assets.test.ts: FB valid 2012-05-18..2022-06-08 and META from 2022-06-09 on one asset:
//   resolveAsset({ ticker: 'FB', on: '2021-06-01' }).id === resolveAsset({ ticker: 'META', on: '2023-01-03' }).id
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/prices tests/core/assets.test.ts` → FAIL.
- [ ] **Step 3: Implement** the signatures above. Use `@date-fns/tz` `TZDate` for `nyDate`, and a sorted array with binary search inside `Calendar`.
- [ ] **Step 4: Run them to confirm they pass.** Run: `npx vitest run tests/prices tests/core/assets.test.ts` → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: trading calendar, price lookup and asset resolution"`

---

### Task 3: Price provider choice, asset config and price loader

**Files:**
- Create: `scripts/price-provider-check.ts`, `docs/decisions/price-provider.md`, `src/prices/providers/types.ts`, `src/prices/providers/<chosen>.ts`, `src/prices/providers/fred.ts`, `config/assets.yaml`, `src/prices/load.ts`, `src/jobs/load-prices.ts`, `tests/fixtures/prices/*.json`, `tests/prices/provider.test.ts`, `tests/prices/load.test.ts`

**Interfaces:**
- Consumes: schema, `resolveAsset` (Task 2).
- Produces:
  - `interface PriceProvider { daily(symbol: string, from: string, to: string): Promise<PriceBar[]> }` and `type PriceBar = { date: string; close: number; adjClose: number }`. FRED bars set `adjClose = close`.
  - `syncAssetsConfig(db: Db, path = 'config/assets.yaml'): Promise<void>` (upsert by `slug`).
  - `loadPrices(db: Db, deps: { provider: PriceProvider; fred: PriceProvider }, opts: { until: string; assetIds?: number[] }): Promise<{ inserted: number }>`, which fetches from the day after the last stored date (or from 2011-12-01) for SPY, every asset referenced by a call, and every return proxy.

- [ ] **Step 1: Get API keys.** The founder creates free or trial keys for Polygon.io, EODHD, Tiingo and FRED, and adds them to `.env` (never committed).
- [ ] **Step 2: Write `scripts/price-provider-check.ts`.** For each provider, it requests daily adjusted prices from 2012-01-01 to today for TWTR (delisted Oct 2022), ATVI (acquired Oct 2023), FRC (failed May 2023), META (formerly FB), SPY and Bitcoin. It prints a table: symbol, data yes/no, first date, last date, adjusted field present.
- [ ] **Step 3: Run it and decide.** Run: `npx tsx scripts/price-provider-check.ts`. Pick the cheapest provider that passes all six symbols. Write `docs/decisions/price-provider.md` with the table and the monthly cost.
- [ ] **Step 4: Write `config/assets.yaml`.** It holds one entry each, as `slug`, `name`, `type`, `level_symbol` and `return_symbol`/`return_proxy`, using the chosen provider's symbols:
  - S&P 500 (index, proxy SPY)
  - Nasdaq-100 (index, proxy QQQ)
  - Dow Jones (index, proxy DIA)
  - WTI oil (commodity, level `FRED:DCOILWTICO`, proxy USO)
  - Bitcoin (crypto)
  - US 10-year yield (rate, level `FRED:DGS10`, no proxy)
  - SPY, QQQ, DIA and USO as `etf` assets
- [ ] **Step 5: Write the failing tests.** Save one real provider response per asset type in `tests/fixtures/prices/`. Assert the adapter parses each into a `PriceBar[]` whose first bar's `adjClose` equals the value in the fixture. Assert `loadPrices` with a fake provider inserts N bars, and a second run inserts 0.
- [ ] **Step 6: Run them to confirm they fail.** Run: `npx vitest run tests/prices/provider.test.ts tests/prices/load.test.ts` → FAIL.
- [ ] **Step 7: Implement** the chosen adapter, the FRED adapter, `syncAssetsConfig`, `loadPrices` and the job entry point.
- [ ] **Step 8: Run them to confirm they pass.** → PASS.
- [ ] **Step 9: Commit.** `git commit -am "feat: price provider, asset config and price loader"`

---

### Task 4: Thread engine

**Files:**
- Create: `src/scoring/threads.ts`, `tests/scoring/threads.test.ts`

**Interfaces:**
- Consumes: `Calendar`, `nyDate` (Task 2); types (Task 1).
- Produces:

```ts
type CallInput = { id: number; personId: number; assetId: number | null; assetType: AssetType | null;
  type: CallType; direction: Direction | null; madeAt: Date; tradeDate?: string;
  targetValue?: number; deadline?: string; resolution?: 'true' | 'false' | null;
  notScorableReason?: NotScorableReason; lastPriceDate: string | null };
type Position = { callId: number; side: 1 | -1; entryDate: string; exitDate: string | null;
  exitReason: 'reversal' | 'window' | 'deadline' | 'delisted' | 'closing_trade' | null };
type ThreadResult = { positions: Position[];
  annotations: Map<number, { tradeRole?: 'opens' | 'closes' | 'reaffirms'; reaffirmsCallId?: number; notScorable?: NotScorableReason }> };
function buildThreads(calls: CallInput[], cal: Calendar, today: string): ThreadResult
```

Rules, applied per person and asset in `madeAt`, then `id`, order:
- **Stance:** bullish or bearish opens a position. The opposite direction closes it at the new call's entry date (`reversal`) and opens a new one. The same direction, or `hold`, while a position is open is a reaffirm (no new position). `hold` with nothing open is `hold_without_stance`.
- **Window:** exit at `lastTradingDayOnOrBefore(entry + 12 months)` if that date is ≤ `today`, otherwise the position stays open.
- **Delisted:** if `lastPriceDate` is before the exit (or the position is still open), exit at `lastPriceDate` with reason `delisted`.
- **Trade:** entry at `lastTradingDayOnOrBefore(tradeDate)`.
  - Purchase with an open bullish position → reaffirm.
  - Purchase with an open bearish position → reversal.
  - Sale with an open bullish position → closes it (`closing_trade`); the sale itself is `not_scorable: closing_trade` with `tradeRole: closes`.
  - Sale with nothing open → opens a bearish position.
- **Target:** one counted target per person, asset and deadline; later ones are `revision`. A target made fewer than 90 days before its deadline is `late_target`. The window runs from entry to `lastTradingDayOnOrBefore(deadline)`, with exit reason `deadline`.
- **Same day:** if a reversal's entry date equals the open position's entry date, the earlier position is dropped and marked `same_day_reversal`.
- **Claims** produce no positions.

- [ ] **Step 1: Write the failing tests.** Use `weekdayCalendar('2024-01-01', '2026-12-31')` and `today = '2026-11-06'`.

```ts
it('reversal closes the buy at the sell call entry and opens a short', () => {
  // buy made 2025-01-10, sell made 2025-02-12
  expect(r.positions).toEqual([
    { callId: 1, side: 1, entryDate: '2025-01-13', exitDate: '2025-02-13', exitReason: 'reversal' },
    { callId: 2, side: -1, entryDate: '2025-02-13', exitDate: '2026-02-13', exitReason: 'window' }]);
});
it('"still a buy" does not restart the window');   // reaffirm annotated, exit unchanged
it('caps at 12 months on the last trading day before a weekend anniversary');
  // entry 2024-03-01 → exit '2025-02-28' (2025-03-01 is a Saturday)
it('hold after a buy keeps the buy open; hold alone is hold_without_stance');
it('congress sale closes an open purchase and opens nothing');
it('congress second purchase reaffirms; sale with no purchase opens a short');
it('target revision is not scored; 89 days before deadline is late_target, 90 days counts');
it('delisted stock exits at its last price date');
it('same-day buy then sell marks the buy same_day_reversal');   // Review Focus 2
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/scoring/threads.test.ts` → FAIL.
- [ ] **Step 3: Implement `buildThreads`.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: thread engine for reversals, windows, trades and targets"`

---

### Task 5: Verdicts and the scoring fixture

**Files:**
- Create: `src/scoring/verdicts.ts`, `tests/scoring/verdicts.test.ts`, `tests/fixtures/scoring-cases.yaml`, `tests/scoring/fixture.test.ts`

**Interfaces:**
- Consumes: `CallInput`, `Position`, `ThreadResult` (Task 4); `PriceLookup`, `Calendar` (Task 2).
- Produces:

```ts
type Outcome = { callId: number; rule: 1 | 2 | 3 | 4; verdict: CallStatus; notScorableReason?: NotScorableReason;
  entryDate: string | null; entryPrice: number | null; exitDate: string | null; exitPrice: number | null;
  assetReturn: number | null; benchmarkReturn: number | null; excessReturn: number | null; missPct: number | null;
  ret1m: number | null; ret3m: number | null; benchmark1m: number | null; benchmark3m: number | null };
function scoreCall(call: CallInput, pos: Position | null, ann: ThreadResult['annotations'],
  prices: PriceLookup, spyAssetId: number, cal: Calendar, today: string): Outcome
```

Rules:
- **Rule 1 (stocks, ETFs):** right if `side·(assetReturn − benchmarkReturn) > 0`, with returns from `adj_close`. A tie counts as wrong.
- **Rule 1 (index, commodity, crypto, rate):** right if `side·assetReturn > 0`, using the return proxy's `adj_close` where one exists, otherwise the level.
- **Rule 2:** levels come from `close`. Right if `sign(target − level0) === sign(levelEnd − level0)`. `missPct = |levelEnd − target| / levelEnd`.
- **Rule 3:** the verdict comes from `resolution`; `null` means `open`.
- **Rule 4:** carries `notScorableReason` through.
- **Open positions** get verdict `open`, with returns measured to `today`.
- **No price on or before entry** → `not_scorable: no_price_data`.

- [ ] **Step 1: Write the failing unit tests**

```ts
it('buy beats the index → right under rule 1');  // stock +8%, SPY +2% → excessReturn 0.06, verdict 'right'
it('sell while stock outruns the index → wrong'); // stock +40%, SPY +10% → 'wrong'
it('bitcoin bullish judged on absolute return');  // BTC −5% → 'wrong', benchmarkReturn null
it('target with the right direction but a miss');  // level0 5000, target 5500, end 6000 → 'right', missPct 0.083333
it('target with the wrong direction');             // level0 5000, target 5500, end 4500 → 'wrong', missPct 0.222222
it('call before the asset has prices → no_price_data');  // Review Focus 1
```

- [ ] **Step 2: Write `tests/fixtures/scoring-cases.yaml`.** It needs about 50 cases. Each case gives calls, prices and the expected `Outcome` fields. Cover:
  - every rule
  - reversal, reaffirm, hold
  - congress open, close, reaffirm and sale-first
  - options mapped to direction
  - a delisting
  - a split (adjusted prices)
  - a ticker change
  - a late target and a revision
  - claims true and false, and a moved deadline
  - weekend and after-hours calls
  - a price gap

`fixture.test.ts` runs `buildThreads` + `scoreCall` on each case and compares the results to 6 decimal places.
- [ ] **Step 3: Founder check.** The founder picks 10 cases at random and checks the expected answers against a price chart, then initials them in the YAML (`checked_by`).
- [ ] **Step 4: Run them to confirm they fail.** Run: `npx vitest run tests/scoring/verdicts.test.ts tests/scoring/fixture.test.ts` → FAIL.
- [ ] **Step 5: Implement `scoreCall`.**
- [ ] **Step 6: Run them to confirm they pass.** → PASS.
- [ ] **Step 7: Commit.** `git commit -am "feat: verdicts for rules 1-4 with hand-checked fixture"`

---

### Task 6: Follow-the-calls portfolio and CAGR

**Files:**
- Create: `src/scoring/portfolio.ts`, `tests/scoring/portfolio.test.ts`

**Interfaces:**
- Consumes: `Position` (Task 4), `PriceLookup`, `Calendar` (Task 2).
- Produces:

```ts
type PortfolioDay = { date: string; value: number; benchmarkValue: number; inverseValue: number };
type PortfolioResult = { days: PortfolioDay[]; cagr: number; benchmarkCagr: number; gap: number; inverseGap: number };
function cagr(start: number, end: number, startDate: string, endDate: string): number
function buildPortfolio(positions: (Position & { returnAssetId: number })[], prices: PriceLookup,
  spyAssetId: number, cal: Calendar, endDate: string): PortfolioResult | null   // null if no positions
```

The caller passes only scorable positions on non-rate assets, with `returnAssetId` set to the proxy where one exists. The algorithm:

```
start = earliest entryDate; value = benchmark = inverse = 10000
for each trading day t after start through endDate:
  open = positions where entryDate < t and (exitDate is null or t <= exitDate)
  dr(a, t) = P(a, t) / P(a, previous(t)) − 1     // P = PriceLookup adj_close, nearest earlier (carry forward)
  if open is empty: r = rInv = dr(SPY, t)
  else: r = mean(side · dr(asset, t)); rInv = mean(−side · dr(asset, t))
  value *= 1 + r; inverse *= 1 + rInv; benchmark *= 1 + dr(SPY, t)
cagr = cagr(10000, value, start, endDate), likewise for benchmark and inverse
gap = cagr − benchmarkCagr; inverseGap = inverseCagr − benchmarkCagr
```

- [ ] **Step 1: Write the failing tests.** Use the calendar 2025-01-06, 07, 08, 09, 10, 13.
  - SPY: 100, 101, 100, 102, 103, 104
  - A: 50, (no price on 07, a halt), 52, 51, 53, 54
  - B: 20, 20, 19, 19.5, 20, 20
  - C: 10, 10, 10, 10, 11, (no price on 13, delisted)
  - Positions: A long 06→08; B short 07→09; C long 09→10. Nothing is open on the 13th.

```ts
expect(round2(days.map(d => d.value))).toEqual([10000, 10450, 10175, 11192.5, 11301.17]);
expect(round2(days.map(d => d.benchmarkValue))).toEqual([10100, 10000, 10200, 10300, 10400]);
expect(round2(days.map(d => d.inverseValue))).toEqual([10000, 9550, 9801.32, 8821.18, 8906.83]);
expect(days.every(d => Number.isFinite(d.value))).toBe(true);           // Review Focus 5
expect(cagr(10000, 20000, '2012-01-03', '2022-01-03')).toBeCloseTo(0.071763, 5);  // 7.18% to 0.01 pts
expect(buildPortfolio([], ...)).toBeNull();
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/scoring/portfolio.test.ts` → FAIL.
- [ ] **Step 3: Implement** `cagr` and `buildPortfolio`.
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: follow-the-calls portfolio and CAGR"`

---

### Task 7: Person stats and leaderboard ranking

**Files:**
- Create: `src/scoring/stats.ts`, `tests/scoring/stats.test.ts`

**Interfaces:**
- Consumes: `CallInput` (Task 4), `Outcome` (Task 5), `PortfolioResult` (Task 6).
- Produces:

```ts
function wilsonLowerBound(successes: number, n: number, z = 1.96): number | null   // null when n = 0
type PersonStats = { personId: number; group: Group; cagr: number | null; benchmarkCagr: number | null;
  gap: number | null; inverseGap: number | null; hitRate: number | null; closedScored: number;
  scorableCalls: number; allCalls: number; scorableShare: number | null; avgMissPct: number | null;
  deadlinesMoved: number; resolvedClaims: number; claimWilson: number | null; spanDays: number; eligible: boolean };
function computePersonStats(personId: number, group: Group, calls: CallInput[], outcomes: Outcome[],
  portfolio: PortfolioResult | null): PersonStats
function rankLeaderboard(stats: PersonStats[], board: Group | 'overall'): PersonStats[]
```

- **Hit rate:** right ÷ closed scorable calls.
- **Eligibility:** for CEOs, `resolvedClaims ≥ 20`. For everyone else, `scorableCalls ≥ 20 && spanDays ≥ 730`.
- **Ranking:** `overall` combines TV, strategists and Congress, sorted by `gap` descending. CEOs sort by `claimWilson` descending. Ineligible people are excluded.

- [ ] **Step 1: Write the failing tests**

```ts
expect(wilsonLowerBound(70, 100)).toBeCloseTo(0.6041, 4);
expect(wilsonLowerBound(3, 3)).toBeCloseTo(0.4385, 4);
expect(wilsonLowerBound(0, 0)).toBeNull();
it('19 scorable calls → not eligible; 20 spanning 729 days → not eligible; 20 spanning 730 → eligible');
it('only open calls → hitRate null, no NaN anywhere, not eligible');   // Review Focus 3
it('overall board excludes CEOs; CEO board ranks by claimWilson');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/scoring/stats.test.ts` → FAIL.
- [ ] **Step 3: Implement the stats functions.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: person stats, Wilson bound and leaderboards"`

---

### Task 8: Nightly scoring job

**Files:**
- Create: `src/scoring/run.ts`, `src/jobs/score-all.ts`, `.github/workflows/nightly.yml`, `tests/jobs/score-all.test.ts`

**Interfaces:**
- Consumes: Tasks 2–7.
- Produces: `scoreAll(db: Db, today: string): Promise<{ calls: number; people: number }>`. It writes `call.status`, `call.trade_role`, `call.reaffirms_call_id`; upserts `outcome` by `call_id`; replaces each person's `portfolio_daily` rows; and upserts `person_stats`.

- [ ] **Step 1: Write the failing test.** Seed two people, eight calls (a reversal, a reaffirm, a congress close, a target, a claim) and prices. Assert the expected statuses and one person's `gap` to 4 decimal places. Run `scoreAll` twice and assert the table contents are identical, so the job is idempotent.
- [ ] **Step 2: Run it to confirm it fails.** Run: `npx vitest run tests/jobs/score-all.test.ts` → FAIL.
- [ ] **Step 3: Implement `scoreAll` and add the workflow.** The workflow runs weekdays at 23:30 UTC: `npm run job:load-prices && npm run job:score-all`, with `DATABASE_URL` and the provider keys as secrets.
- [ ] **Step 4: Run it to confirm it passes.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: nightly scoring job"`

---

### Task 9: Writing calls, change log, archiving and link checks

**Files:**
- Create: `src/core/calls.ts`, `src/core/archive.ts`, `src/jobs/check-links.ts`, `.github/workflows/links.yml`, `tests/core/calls.test.ts`, `tests/core/archive.test.ts`, `tests/jobs/check-links.test.ts`

**Interfaces:**
- Consumes: schema (Task 1).
- Produces:

```ts
type NewSource = { url: string; archivedUrl: string; outlet: string; publishedAt: Date; excerpt: string };
type NewCall = { personId: number; assetId?: number; type: CallType; direction?: Direction; madeAt: Date;
  tradeDate?: string; targetValue?: number; deadline?: string; claimText?: string; resolutionTest?: string;
  deadlineMoved?: boolean; notScorableReason?: NotScorableReason; externalId?: string; source: NewSource };
function insertCall(db: Db, c: NewCall): Promise<number>
function updateCall(db: Db, callId: number, patch: Partial<NewCall>, reason: string): Promise<void>
function findPreviousCall(db: Db, personId: number, assetId: number, before: Date): Promise<number | null>
function archiveUrl(url: string, fetchImpl?: typeof fetch): Promise<string>   // Internet Archive Save Page Now
function checkLinks(db: Db, fetchImpl?: typeof fetch): Promise<{ checked: number; broken: number }>
```

- **`insertCall` validation** (it throws on failure):
  - The excerpt must be at most 2 sentences.
  - `archivedUrl` must be present.
  - Targets need `targetValue` and `deadline`.
  - Claims need `claimText`, `resolutionTest` and `deadline`.
  - `externalId` must be unique.
- **Threading:** `insertCall` sets `thread_id` and `previous_call_id` via `findPreviousCall`.
- **Change log:** `updateCall` writes one `change_log` row per changed field.
- **`archiveUrl`:** retries 3 times with backoff and returns a `web.archive.org` URL.

- [ ] **Step 1: Write the failing tests**

```ts
it('links a new call to the same person\'s previous call on the asset');
it('rejects a three-sentence excerpt and a missing archived URL');
it('updateCall writes one change_log row per changed field with the reason');
it('archiveUrl returns the snapshot URL from the Save Page Now response');   // fake fetch
it('checkLinks marks a 404 source link_ok = false and sets checked_at');      // fake fetch
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/core tests/jobs/check-links.test.ts` → FAIL.
- [ ] **Step 3: Implement the functions and add the daily link-check workflow** (06:00 UTC).
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: call writes, change log, archiving and link checks"`

---

### Task 10: Person and call pages, with flagging

**Files:**
- Create: `src/site/queries.ts`, `src/site/components/{StatTiles,GrowthChart,ThreadChart,CallCard,CallRow}.tsx`, `src/app/people/[slug]/page.tsx`, `src/app/calls/[id]/page.tsx`, `src/app/calls/[id]/actions.ts`, `scripts/seed-demo.ts`, `playwright.config.ts`, `tests/site/queries.test.ts`, `e2e/person-and-call.spec.ts`

**Interfaces:**
- Consumes: tables written by Tasks 8–9.
- Produces:
  - `getPersonPage(db, slug)` → `{ person, stats, portfolio: PortfolioDay[], latestCalls, threads: { asset, calls, prices }[] }`
  - `getCallPage(db, id)` → `{ call, source, outcome, thread, changeLog, openFlag }`
  - `submitFlag(db, { callId, email, reason })`, a server action that validates the email and a reason of at least 10 characters.
  - `seed-demo.ts`, which loads made-up demo data labeled "Demo" (for dev and e2e only, never production).

Layout follows `mockups/person-page.html`:
- CAGR tiles, then the secondary stats line
- growth of $10,000 (server-rendered SVG)
- latest calls
- one thread chart and cards per asset

The call page shows the receipt, the verdict copy ("Right" or "Wrong under rule N"), source and archived links, the 1- and 3-month context returns, the public change log and the flag form. A broken source link (`link_ok = false`) shows only the archived copy.

- [ ] **Step 1: Write the failing tests**

```ts
// queries.test.ts
it('getPersonPage returns stats, portfolio days and threads ordered newest first');
it('person with no scorable calls returns stats with null CAGR and hitRate');   // Review Focus 3
// e2e (with seed-demo data; Next dev server on DATABASE_URL=pglite:.pglite-e2e)
test('person page shows CAGR tiles, growth chart and thread cards with source and archived links');
test('call page shows "Wrong under rule 1" and the change log');
test('submitting a flag shows "Under review" on the call');
test('broken source link falls back to the archived copy');
test('person with no scorable calls shows "Not enough scored calls yet"');
```

- [ ] **Step 2: Run them to confirm they fail.** Run: `npx vitest run tests/site && npx playwright test e2e/person-and-call.spec.ts` → FAIL.
- [ ] **Step 3: Implement the queries, components, pages, server action and seed script.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: person and call pages with flagging"`

---

### Task 11: Leaderboards, compare, asset pages, methodology and home

**Files:**
- Create: `src/app/page.tsx`, `src/app/leaderboards/[board]/page.tsx`, `src/app/compare/page.tsx`, `src/app/assets/[id]/page.tsx`, `src/app/methodology/page.tsx`
- Modify: `src/site/queries.ts`
- Test: `tests/site/boards.test.ts`, `e2e/browse.spec.ts`

**Interfaces:**
- Consumes: `rankLeaderboard` (Task 7), queries (Task 10).
- Produces:
  - `getLeaderboard(db, board: Group | 'overall')`
  - `getCompare(db, slugA, slugB)`
  - `getAssetPage(db, assetId)`, which lists every call on the asset with person, verdict and returns

The methodology page states rules 1–4, the portfolio method, the no-costs note and the eligibility minimums in plain English. It uses the spec's Stock X worked example.

- [ ] **Step 1: Write the failing tests**

```ts
it('overall board excludes CEOs and ineligible people, sorted by gap');
test('home links to each board; empty board shows "No one has enough scored calls yet"');
test('compare page shows two people\'s CAGR, gap and hit rate side by side');
test('asset page lists calls on that asset with verdicts');
test('methodology page contains rules 1 to 4 and the 20-call, 2-year minimum');
```

- [ ] **Step 2: Run them to confirm they fail.** → FAIL.
- [ ] **Step 3: Implement the pages and queries.**
- [ ] **Step 4: Run them to confirm they pass.** → PASS.
- [ ] **Step 5: Commit.** `git commit -am "feat: leaderboards, compare, asset and methodology pages"`

---

### Task 12: Deploy

**Files:**
- Create: `docs/runbook.md` (where secrets live, how to rerun jobs)

- [ ] **Step 1: Set up the database.** The founder creates a Supabase project and puts its connection string in `DATABASE_URL`. Run: `npm run db:migrate` → all migrations applied.
- [ ] **Step 2: Set up hosting and secrets.** The founder imports the GitHub repo into Vercel and sets `DATABASE_URL` and the price keys. They also add the same secrets to GitHub Actions.
- [ ] **Step 3: Load the base data.** Run: `npx tsx src/jobs/load-prices.ts` locally against production once, using `syncAssetsConfig` first. Expected: SPY and the config assets have prices from 2011-12-01.
- [ ] **Step 4: Check the deployment.** Trigger the nightly and link-check workflows by hand → both green. Open the production `/methodology` and `/leaderboards/overall` → they render, the board shows the empty state, and there's no demo data.
- [ ] **Step 5: Document and commit.** Write `docs/runbook.md`, then `git commit -am "docs: runbook"`.
