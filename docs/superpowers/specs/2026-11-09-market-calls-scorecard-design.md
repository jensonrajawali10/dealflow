# Market calls scorecard: design spec

Working name: **Receipts** (can be renamed later without affecting the design)
Date: 2026-11-09
Status: approved in brainstorming, awaiting written-spec review

## 1. Purpose

A public, free-to-view website that scores the market calls of the people whose words move markets: TV pundits, bank strategists, big-company CEOs, and members of Congress. Every score links to the exact quote and source, so anyone can check it.

**What makes it different.** Existing trackers each cover one slice: Cramer and CNBC hosts (Quiver Quant, Stocknear), stock finfluencers (Zingfin, TraderBro), Wall Street analysts (TipRanks), or congressional trades (Capitol Trades, Quiver, Unusual Whales). This puts all four groups in one place, scores them by the same published rules, and makes them comparable on one page.

### Understanding (stated vs assumed)

Stated by the founder:
- Public, free to view; a real product, not a side project
- Markets and finance only
- Four feeds at launch: TV pundits (Cramer and peers), bank strategists, CEOs' claims, members of Congress' trades
- History from 2012 to today for all four feeds, collected by parallel agents
- Person pages work like Seeking Alpha's rating history: calls are linked when someone changes their mind, and each call shows what happened afterwards
- Agents draft, a person approves (approach A)
- The headline score is the CAGR you'd have earned by following someone's calls, compared with the S&P 500

Assumed (confirmed by approving the design sections):
- Built by the founder with an AI coding agent, so the stack stays simple and managed
- US markets and English-language sources first
- How it makes money is decided after launch

### Success criteria for launch

- All four feeds cover Jan 1, 2012 to the present and have passed review
- Every published call has a working source link and an archived copy
- Every scored call can be re-derived by hand from the published rules and public prices
- No fixed launch date: launch when the criteria above are met

### Non-goals (for launch)

- Monetization, paywalls, ads
- Non-US markets, non-English sources
- Mobile apps (the site is responsive)
- Public user accounts (flagging a call needs only an email address; the only login is the admin review queue)
- Pre-2012 history

## 2. Architecture

One record type, the **call**, flows through six parts. Each part has one job and talks to the others only through the database.

| Part | Job | Reads | Writes |
|---|---|---|---|
| Collectors (4) | Find calls of one kind and turn them into call drafts | Sources (news, transcripts, filings) | `drafts` |
| Backfill agents | Run the three AI collectors over history in parallel slices | People list, sources | `drafts`, `jobs` |
| Congress importer | Read official House and Senate filings | Filings | `calls` (published directly), `drafts` (only on parse failure) |
| Review queue | Admin page to approve, fix or reject drafts | `drafts` | `calls`, `review_log` |
| Scorer | Close calls and compute outcomes and person stats | `calls`, `prices` | `outcomes`, `person_stats` |
| Public site | Person, leaderboard, compare, ticker and call pages | `calls`, `outcomes`, `person_stats` | `flags` |
| Price loader | Daily adjusted prices back to 2012, incl. delisted stocks | Price provider | `prices` |

### Stack

- **Site and admin:** Next.js (TypeScript), hosted on Vercel
- **Database:** Postgres on Supabase
- **Agents, importer, scorer, price loader:** TypeScript scripts using the Anthropic SDK, run on a schedule with GitHub Actions
- **Price data:** a provider with split- and dividend-adjusted daily prices from 2012 that includes delisted companies. The first build task picks the provider by testing three known delisted tickers against Polygon.io, EODHD and Tiingo.
- **Archiving:** Internet Archive "Save Page Now" for every source URL

## 3. Data model

- **person**: id, name, group (`tv`, `strategist`, `ceo`, `congress`), role, organization (no photos; the site shows initials)
- **asset**: stable id, current ticker, past tickers with date ranges, name, type (`stock`, `index`, `commodity`, `crypto`, `rate`)
- **source**: url, archived_url, outlet, published_at, excerpt (the exact quote, max 2 sentences)
- **call**: id, person_id, asset_id, made_at, type (`stance`, `target`, `claim`, `trade`), direction (`bullish`, `bearish`) or target value and deadline or claim text and resolution test, source_id, thread_id, previous_call_id, status (`open`, `right`, `wrong`, `not_scorable`), not_scorable_reason
- **thread**: one per person per asset (stance and trade calls) or per person per claim topic (CEO claims)
- **outcome**: call_id, entry_date, entry_price, exit_date, exit_price, asset_return, benchmark_return, excess_return, miss_pct (targets), verdict
- **draft**: like call, plus job_id, confidence (`high`, `medium`, `low`), agent_notes
- **job**: feed, year, status, cost_so_far, cost_cap, error_rate
- **flag**: call_id, email, reason, status (`open`, `upheld`, `dismissed`)
- **change_log**: call_id, changed_at, field, old_value, new_value, reason (public)
- **portfolio_daily**: person_id, date, value, benchmark_value, inverse_value (the follow-the-calls, S&P 500 and opposite portfolios, each starting at $10,000)
- **person_stats**: recomputed nightly from `outcomes` and `portfolio_daily` (section 4.5)

## 4. Scoring rules

All prices are split- and dividend-adjusted closes, so returns are total returns. The benchmark is the S&P 500 total return.

**Entry price.** The close of the first full trading day after the call was made, which is what a viewer acting on it could actually have gotten. Exception: congressional trades use the close on the trade date.

### 4.1 Rule 1: stance calls and trades

Applies to TV pundits' buy/sell calls and members of Congress' trades.

- **Stocks and ETFs:** a bullish call (buy) is right if the stock's return beat the S&P 500 over the window. A bearish call (sell) is right if it trailed it.
- **Other assets** (index, commodity, crypto, rate): a bullish call is right if the asset's return over the window was positive, a bearish call if it was negative.
- **Window:** from entry until the person reverses on the same asset, or 12 calendar months (exit at the close on the last trading day on or before the anniversary), whichever comes first.
- **Reversal:** a bearish call after a bullish one (or the reverse) closes the old call and opens a new one, linked by `previous_call_id`.
- **Reaffirming** ("still a buy") is added to the thread but doesn't restart the window.
- **Hold:** after an existing stance, "hold" keeps that stance and doesn't close it. A hold with no earlier stance is not scorable.
- **Congress:** a purchase is bullish; a sale is bearish. Any sale of a stock with an open purchase closes that purchase, including partial sales, since amounts are only disclosed as ranges. A second purchase while one is open counts as a reaffirm. A sale with no recorded purchase opens a bearish call. Buying call options counts as bullish and buying puts as bearish, measured on the underlying stock. Each trade counts equally regardless of its disclosed value range.
- **Open calls** show their return so far. They count in the follow-the-calls portfolio (4.5) from their entry date, but not in hit rate until closed.
- 1- and 3-month returns are shown on each call for context; only the window above counts.

### 4.2 Rule 2: price targets

Applies to strategists' targets for an index, commodity, crypto asset or rate.

- Only the **first** target a person sets for a given deadline (for example, year-end 2026) counts. Revisions are added to the thread with what happened next but aren't scored.
- A target set less than 90 days before its deadline is not scorable, so late calls can't earn easy credit.
- **Level when made** is the entry price under the entry rule above.
- **Right** if the direction was right: the sign of (target − level when made) matches the sign of (actual at deadline − level when made).
- **Miss %** = |actual − target| / actual, shown on every target call and averaged on the person page. It doesn't affect right or wrong.

### 4.3 Rule 3: yes/no claims with a deadline

Applies to CEOs' claims ("robotaxis by 2020").

- At review, every claim gets a written **resolution test**: one sentence saying what must be true by the deadline.
- After the deadline the reviewer marks it **true** or **false**. There's no partial credit; a note can explain a near miss.
- If the person moves the deadline, the original claim is marked false and the new deadline becomes a new claim linked to it. Person pages show a **deadlines moved** count.

### 4.4 Rule 4: not scorable

Vague, conditional ("8,000 if the Fed cuts") or untestable statements are stored, shown in their thread and labeled not scorable with a reason. They don't count toward stats.

### 4.5 Headline score: CAGR from following the calls

The headline score is the **CAGR you'd have earned by following a person's calls**, shown next to the S&P 500's CAGR over the same dates. The gap between the two, in percentage points per year, is what leaderboards rank by.

The follow-the-calls portfolio applies to TV pundits, strategists and members of Congress:
- Every scorable stance call, trade or price target becomes a position for exactly its scoring window (Rules 1 and 2): long if bullish, short if bearish. A target above the level when made counts as bullish, below as bearish.
- Open positions share the portfolio equally, rebalanced daily. On days with no open positions, the portfolio holds the S&P 500, so following someone only changes your returns while they have a call open.
- Open calls count as positions from their entry date, so the CAGR is current to the latest close.
- No trading costs, taxes or short-borrow fees. The methodology page says so.
- CAGR = (ending value ÷ starting value)^(1 ÷ years) − 1, measured from the first position's entry date to the latest close. The S&P 500 CAGR uses the same two dates.

Person page stats:
- **CAGR following their calls**, the **S&P 500 CAGR** over the same dates, and the gap between them
- **Growth of $10,000:** a chart of the follow-the-calls portfolio against the S&P 500
- **If you'd done the opposite:** the CAGR gap for the same portfolio with every position flipped
- **Hit rate:** right ÷ closed scored calls, with the count, as a secondary stat
- **Average miss %:** for target calls
- **Scorable share:** scorable calls ÷ all calls
- **Deadlines moved:** count, for claims

CEO claims aren't trades, so CEOs are scored by hit rate on their claims, shown with deadlines moved.

Leaderboards:
- **Pundits, strategists and Congress:** ranked by CAGR gap. To appear, a person needs at least 20 scored calls spanning at least 2 years, so a few lucky calls can't top the board.
- **CEOs:** ranked by the lower bound of the 95% Wilson score interval on hit rate, with at least 20 resolved claims.

## 5. Collection

### 5.1 People list

One config file (`people.yaml`) the founder approves. Adding a person is one entry. Starting list:
- Strategists: chief US equity strategists at about 15 major banks
- TV pundits: Jim Cramer plus about 20 regular TV market voices
- CEOs: about 25 of the most-quoted CEOs of large public companies
- Congress: every member who served from 2012 onward, imported automatically

### 5.2 Sources per feed

- **Strategists:** news coverage of yearly and mid-year outlooks
- **TV pundits:** published written recaps of shows (for example, CNBC's written recaps of Cramer's segments) and captions of clips the networks post online
- **CEOs:** earnings-call transcripts, interviews and the CEO's own public posts
- **Congress:** official House Clerk and Senate eFD periodic transaction reports, 2012 onward

### 5.3 Backfill agents

- **Split:** one job per AI feed per year, 2012 to 2026: 3 feeds × 15 years = 45 jobs, run in parallel.
- **Each draft includes:** person, asset, made_at, type, direction or target or claim, exact quote, source URL, archived URL, confidence, and the previous call by the same person on the same asset if one exists.
- **Duplicates:** the same call reported by several outlets is merged into one draft that keeps the earliest original source.
- **Spend:** each job has a cost cap (default $20). On hitting it, the job stops, saves its progress and reports instead of continuing. A total backfill cap (default $900) stops any new jobs from starting.
- **After launch:** the same collectors run daily over new sources.

### 5.4 Review queue

- Each draft is shown beside its source excerpt, with approve, fix and reject.
- Every low-confidence draft is reviewed, plus a random 10% of medium- and high-confidence drafts in each job.
- A spot-checked draft counts as wrong if it was rejected or needed a fix to a scored field (person, asset, date, direction, target, deadline or resolution test).
- If more than 5% of a job's spot-checked drafts are wrong, the whole job is sent back to its agent with the mistakes attached as examples, and its remaining drafts stay unpublished.
- Approving a draft publishes it as a call and writes a `review_log` entry.

## 6. Public site

- **Person page:** headline stats (4.5) led by CAGR and the growth-of-$10,000 chart, a price chart per thread with each call marked where it was made, and the thread as a timeline. Each call card shows the date, exact quote, source and archived link, what happened since, and its verdict, with links to the calls before and after it.
- **Leaderboards:** one per feed plus an overall board.
- **Compare:** two people side by side on the same stats.
- **Ticker page:** every call on one asset, who made it, and how it turned out.
- **Call page:** a shareable receipt for a single call.
- **Methodology page:** these rules in plain English, with worked examples.

## 7. Corrections, fairness and edge cases

- **Flagging:** anyone can flag a call with a reason, including the person scored. The call shows "under review" until a reviewer decides.
- **Change log:** every edit to a published call is logged publicly on that call.
- **Language:** verdicts say "right" or "wrong under rule N", never anything about the person. Only public statements are recorded, always with the exact quote and an archived source.
- **Splits and dividends:** handled by adjusted prices.
- **Delisted or acquired companies:** the window ends at the last traded close, with a note on the call.
- **Ticker changes:** calls attach to the asset's stable id, not the ticker.
- **Missing prices** (holiday, data gap): use the nearest earlier trading-day close and log it.
- **Broken source links:** a daily checker marks them and the site falls back to the archived copy.

## 8. Testing

- **Scoring:** a fixture set of about 50 hand-checked calls with known answers, covering every rule, the reversal and reaffirm cases, holds, options, delistings, splits and ticker changes. It runs on every change to scoring code and must pass before deploy.
- **Portfolio:** a small fixture of overlapping long and short positions, idle days and a delisting, with daily values and CAGR computed by hand; results must match to 0.01 percentage points.
- **Agents:** per-job spot-check error rate, recorded on the job and shown in the admin queue.
- **Importer:** parses a saved sample of real House and Senate filings from several years and checks the output against hand-entered expected rows.
- **Links:** a daily job checks every source URL.
