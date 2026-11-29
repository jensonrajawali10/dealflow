# Launch check

**Status (2026-11-24): the script is written and has only been run on development data.** It cannot say "ready to launch" on its own: a few things it cannot see are in the manual list at the bottom. You decide when to launch.

## How to run it

From the project folder, against whatever database `DATABASE_URL` points to (your local `.env`):

```bash
npm run launch-check
```

To also run the whole test suite (takes a few minutes), add the flag:

```bash
npm run launch-check -- --with-tests
```

It only reads. It changes nothing, calls no outside service and spends nothing. It prints one line per check, then a total, and ends with a counts line such as `1 PASS, 5 NOTE, 8 FAIL`. The command's exit code is 1 if any line says FAIL and 0 otherwise. Nothing else tells you it "failed": read the counts line.

What the three words mean:

- **PASS**: this check is fine.
- **NOTE**: not a failure, but a number you should look at. Most of them are expected while the backfill is still running.
- **FAIL**: something has to be fixed before launch. The line says what to run.

## What each line checks

| Line | What it checks | When it says FAIL |
|---|---|---|
| Sources | Every published call has a source link and an archived copy of the page | Any call lacks one. It gives the count and the first five call numbers |
| Coverage: tv, strategist, ceo, congress | One line per group: which years from 2012 to this year have at least one call | Only when the group has no calls at all. Missing years are a NOTE, because the backfill is free and slow and the site launches with the years that are done |
| Scoring | Every call has a score row, which the nightly scoring job writes for every call (open and not scorable ones too) | Some calls have none. Run `npm run job:score-all` |
| Prices | The newest price day is at most 5 days before today | Older than that, or no prices at all. Run `npm run job:load-prices` |
| Waiting for a person | Drafts waiting for review, open flags from visitors, and CEO claims past their deadline that nobody has marked true or false | Never. It is a NOTE with the three counts, or PASS when all three are zero |
| Collectors | The collection jobs counted by status, and why a paused job stopped | Never. It is always a NOTE, because the backfill is expected to be in progress |
| People list | Everyone in `config/people.yaml` is in the database, and nobody is in the database who is not in the file (members of Congress are not in the file and are left out) | The two differ. Run `npm run job:sync-people` |
| People list approved | `approved: true` is set in `config/people.yaml` (the collectors wait for it) | It is `false` or missing. Check every entry in `docs/decisions/people-list.md`, then set it to `true` |
| Scoring cases | At least ten of the hand-worked scoring examples in `tests/fixtures/scoring-cases.yaml` have the initials of the person who re-derived them by hand (ideally all of them) | Fewer than ten have initials. It gives how many do |
| Admin login | `ADMIN_PASSWORD` (at least 16 characters) and `SESSION_SECRET` (at least 32 characters) are both set. It never prints them | Either is missing, the secret is too short, or the password has fewer than 16 characters |
| Model key | Only whether `MODEL_API_KEY` is set. It never prints it | Never. It is always a NOTE |
| Tests | With `--with-tests`: runs `npx vitest run` and reports pass or fail | The tests fail. Without the flag it is a NOTE saying "not run" |

If a check itself breaks (for example a database error), that line says FAIL with the error message, and the other lines still run.

## A real run, on development data

- **Date:** 2026-11-24 (rerun after the "People list approved" line was added; first run 2026-11-16).
- **Database:** a copy of `.pglite-smoke`, the local development database that holds the October 2026 trial import of House filings (209 trades by 17 members, from 1 to 31 October 2026; see `congress-backfill-report.md`). The copy was brought up to the current table layout with `npm run db:migrate` first. It is **development data, not live data**: the real production database does not exist yet, so a real launch check has never been run.
- **Command:** `npm run launch-check` (no `--with-tests`).
- **Reading it:** the many FAIL lines are expected for this database. It has no strategists, TV pundits or CEOs, no prices, no scores and no people list loaded, because none of those steps has run against it. That is what the check is for: on a database that is ready, these lines turn to PASS or NOTE.

The output, as printed (the two "`.env` not found" lines the tool prints first are left out; there is no `.env` file on this laptop):

```text
PASS  Sources: every published call has a source link and an archived copy (209 checked)
FAIL  Coverage: tv: no calls yet
FAIL  Coverage: strategist: no calls yet
FAIL  Coverage: ceo: no calls yet
NOTE  Coverage: congress: calls in 2026; none in 2012-2025
FAIL  Scoring: 209 of 209 calls have no outcome: run the scoring job (npm run job:score-all)
FAIL  Prices: no prices are loaded: run the price job (npm run job:load-prices)
NOTE  Waiting for a person: 3 drafts waiting for review, 0 open flags, 0 claims past their deadline without a resolution
NOTE  Collectors: no jobs yet
FAIL  People list: in config/people.yaml but not in the database: adam-parker, andy-jassy, art-cashin, barry-bannister, barry-knapp and 84 more: run the people sync (npm run job:sync-people)
FAIL  People list approved: set approved: true in config/people.yaml after checking docs/decisions/people-list.md
FAIL  Scoring cases: only 0 of 56 cases were checked by a person; at least 10 needed
FAIL  Admin login: ADMIN_PASSWORD and SESSION_SECRET (at least 32 characters) must both be set; until then the admin area is closed
NOTE  Model key: MODEL_API_KEY is not set
NOTE  Tests: not run; use --with-tests
1 PASS, 5 NOTE, 9 FAIL
```

The command finished with exit code 1, as it should with FAIL lines. The test suite itself is run separately before each commit; this document's run did not use `--with-tests`.

Two lines to know about:

- **Scoring cases** asks for at least ten of the 56 hand-worked cases to carry initials (ideally all of them). Every case has an empty `checked_by` today. You (or whoever re-derives them) write initials in that field, in `tests/fixtures/scoring-cases.yaml`, one case at a time.
- **People list** needed a command that did not exist before: `npm run job:sync-people` was added together with this check. Run it once after you approve the people list, against the database you want to launch with.

## What the script cannot check: your list before launch

Tick each when done. None of these is a code fix I can finish for you; each needs you, a decision, or a real service.

### Decisions only you can make

- [ ] **The people list is approved.** Read `docs/decisions/people-list.md` and fix or approve every entry. Then set `approved: true` at the top of `config/people.yaml` (it is `false` now) and run `npm run job:sync-people`. Until the switch is `true`, the backfill and the daily collector skip every tv, strategist and ceo job, and `job:sync-people` refuses to run.
- [ ] **Spot-check 20 Congress trades.** The table is in `docs/decisions/congress-backfill-report.md`: open each filing link, find the row and compare the date, ticker, direction and owner. All 20 should match.
- [ ] **Hand-check the scoring examples.** Take at least ten cases (ideally all) in `tests/fixtures/scoring-cases.yaml`, re-derive each answer by hand and write your initials in its `checked_by`. Once ten have initials, the launch check's "Scoring cases" line turns PASS.
- [ ] **Legal advice on reading sites that opt out of AI agents.** The collector skips any site whose `robots.txt` says no to AI agents (`respectAiOptOut` in `config/sources.ts`). Turning that off is your call, after advice. Note that the big TV outlets opt out, and TV captions from the news archive stop in October 2024, so coverage after that date depends on sources not found yet.
- [ ] **Whether scanned Congress filings may go to the free model tier.** Those filings contain names and sometimes home addresses, and the free Google tier may use what it receives to improve its products and let people read it. The alternative is reading them on your own laptop (PaddleOCR; see `.superpowers/sdd/scanned-pdf-facts.md`). Until you decide, do not run the `congress_scanned` jobs.
- [ ] **The Senate filings.** Parked: the Senate site refuses requests from this network, its agreement allows news use only, and it drops a senator six years after leaving office. It needs a US network (GitHub's servers, untested) and a decision from you. The branch `senate` is not merged. Two more limits: the Internet Archive's "Save Page Now" cannot archive Senate pages, and the change-log reasons do not say which chamber a filing came from.
- [ ] **The design direction** chosen in the separate design chat, applied to the site.
- [ ] **A contact email for the SEC.** The SEC asks automated readers to identify themselves with a contact email. You supply it.
- [ ] **How to pay for the link-check workflow.** Checking every source link daily can use far more than the 2,000 free GitHub Actions minutes a month on a private repo. Choose: make the repo public, check weekly, or check fewer links.

### Built since

- **Rate limit on the admin login** (2026-11-24). Failed sign-ins are kept in the database table `login_attempt` (a salted hash of the visitor's address, never the address). A visitor with 5 failures in the last 15 minutes, or all visitors together with 30, gets "Too many attempts. Try again in 15 minutes." without the password being checked. A right password clears that visitor's failures; rows older than 24 hours are deleted. The launch check also fails when `ADMIN_PASSWORD` has fewer than 16 characters. **Known weakness:** someone sending 30 wrong passwords every 15 minutes from many addresses can keep the sign-in page locked for everyone; that is the price of capping guessing spread over many addresses, and a long random password makes guessing pointless either way. Also, on a host that does not overwrite `x-forwarded-for`, a client can fake it to dodge the per-visitor limit; the overall limit still holds.
- **Caps on the public flag form** (2026-11-24). A call with 3 open flags stores no further flag and answers "This call is already under review. Thank you."; a flag that has been decided no longer counts. One visitor can have 5 flags stored in any 24 hours; the next gets "You have sent several flags today. Please try again tomorrow." A visitor is the first `x-forwarded-for` address (else `x-real-ip`), stored only as a hash salted with `SESSION_SECRET` in the new column `flag.visitor` (no page reads it); without `SESSION_SECRET` nothing is stored and only the per-call cap applies. No captcha and no outside service. The numbers (3, 5, 24 hours) are in one block, `FLAG_LIMIT` in `src/site/queries.ts`. Same weakness as the sign-in limit: on a host that does not overwrite `x-forwarded-for`, a client can fake it to dodge the per-visitor cap; the per-call cap still holds.
- **Taking a published call down** (2026-11-24). The signed-in admin opens `/admin/calls`, finds the call by its number or its public address (`/calls/123`), writes a reason and presses "Take this call down". The call's own address still answers, but shows only "This call was taken down", the date and the reason (no quote, person, asset, source or archive link, and search engines are told to skip it). It disappears at once from the person page, the asset page, the home page and the "earlier call / later call" links of its neighbours, any open flags on it are closed as upheld with the same reason, and a reader can no longer flag it. The numbers that come from the scorer (headline stats, leaderboards, compare) change at the next nightly scoring run, which leaves the call out and deletes its outcome. Nothing is deleted: "Put this call back" (also with a reason) restores it exactly as it was, and both steps are in the call's change log. A collector that finds the same call again publishes nothing: its draft is set aside with a note, and a Congress amendment that matches it goes to review, so the call does not come back by itself. A taken-down call also stops counting for the rule that marks an earlier promise as missed when a later statement moves its deadline: that mark is undone when the call comes down, and returns if the call is put back. Nothing can be corrected on a call while it is down. The reason is public, so it must not repeat the quote. The wording on the public page is a default the owner can change.
- **A search that keeps failing is skipped** (2026-11-24). When the page search for one person and period fails on 3 different days in a row (two runs on one New York day count as one try), the collector reads the pages that did come back, sets that person and period aside and goes on with the next one. The skipped units are kept on the job (column `job.skipped`: the unit, the last failure note and the day), shown as a line under the jobs table on `/admin/review`, counted in the run's printed summary and in the launch check line "Skipped searches" (a NOTE when there are any). To try them again once the search works: `npm run job:backfill -- --retry-skipped <job id>` (a job that is not finished; pages already read are not read twice). A finished job can not be reset this way: create its year again once the search works. A job sent back for another reading starts over and clears its skipped list.

- **Defaults chosen for you** (2026-11-24). These were built without waiting for a decision, so nothing was blocked. Each is one number or one sentence to change; say which you want different.
  - Admin sign-in: blocked after 5 wrong passwords from one visitor, or 30 from everyone, in 15 minutes.
  - Flag form: at most 3 open flags per call and 5 flags per visitor per day; no captcha.
  - Taking a call down: only the admin; the public page keeps its address and shows only the notice, the date and your reason; it can be put back.
  - A page search that fails on 3 different days in a row is skipped and listed, not retried forever.
  - Person pages: daily prices for the last year, weekly before that, and charts for the 30 holdings with the most recent calls.
  - The people list starts as not approved; the collectors for pundits, strategists and CEOs wait for `approved: true`.

### The first real runs (nothing below has ever run on the real services)

- [ ] **First migration on real Postgres.** Migrations 0000 to 0018 have only run on the in-memory test database, and migration 0003 was reordered by hand, so it is the one most worth reading the result of. Run `npm run db:migrate` against the Supabase database and read the result. One migration (0011) adds unique indexes that would fail if a real database already held duplicate threads, so run migrations before any data goes in.
- [ ] **The "one collector at a time" lock on the real database.** It needs the Supabase session pooler connection string (not the transaction pooler). Run `npm run check-lock` once with the real `DATABASE_URL` before the first scheduled backfill; it must print two `PASS` lines and `0 FAIL`.
- [ ] **The price provider.** Subscribe to the price service, set the key, run one real price load and check: symbols for stocks like Berkshire B, indexes, crypto and delisted names; and read the price job's log: a line `<symbol>: N rows came without an adjusted price; the plain close was stored` means the service sent no adjusted price for those rows (the plain close is used, and now it says so).
- [ ] **The first scoring run in GitHub.** Run "Nightly scoring" by hand once; its log must say `Scored N calls`. (The script that starts it has only been proven on Windows.)
- [ ] **The Internet Archive save step.** Check one real "save this page" answer, because the way the code reads the archived address has not been tried against the live service.
- [ ] **The free model key and its limits.** Create the key (no card), read the real daily limits, set the four provisional numbers in `config/models.ts`, and confirm the model name and web address there (both are marked unverified). Also confirm on a real answer: strict JSON format is accepted, the usage and "too many requests" answers look as expected, quotes are copied exactly, and the page reader copes with real sites. The pilot in `backfill-pilot.md` does this.
- [ ] **Live checks of the news and TV search.** The news article search answered "too many requests" on every test during the build, so its test data is hand-made; the TV search with several names in one question and the exact spelling of the search text are also unchecked. Without a working article search, the 2026 jobs and the daily collectors have no pages.
- [ ] **The pilot itself.** 20 scanned filings (handwriting, scans), the accuracy of TV caption quotes (short, lower-case clips, speaker uncertain) and the model prompts. See `backfill-pilot.md`.
- [ ] **The full Congress backfill from 2012.** It waits for the production database and the price key. Companies that no longer trade, and tickers that changed, stay in review until the price provider's delisted list is loaded.

### Deploy steps

- [x] Create the Supabase project (`receipts`, East US, free plan, public data API off) and the Vercel project (`dealflow`, deploys from `main`). Done 2026-11-27.
- [ ] Set the database password and put the connection string into Vercel (`DATABASE_URL`) and the GitHub Actions secrets (steps in `docs/runbook.md`).
- [x] Push the code to GitHub on `main` (public repository `jensonrajawali10/dealflow`). Done 2026-11-27. The five scheduled jobs are switched off; switch each on (Actions tab, the workflow, "Enable workflow") when its secrets are set.
- [ ] Set `ADMIN_PASSWORD` and `SESSION_SECRET` in Vercel, so the admin area opens.

### Measure once real data is in

- [ ] **Person pages.** The database already thins the prices (daily for the last year, weekly before) and the page draws at most 30 charts. Once real data is in, open the biggest person page and time it.
- [ ] **The nightly scoring job.** After the Congress backfill it runs as two steps, "Load prices" and "Score", each with a 25-minute limit inside a 60-minute job limit. Run it once with the full data and read how long each step takes and how much memory it uses; scoring may still need to work in chunks and get a longer limit.
