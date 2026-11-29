# Runbook

How to put the site online, where the secrets live, and how to rerun the jobs. Written for the owner: every step that needs you says exactly what to click or paste.

**Status (2026-11-29): the code is public on GitHub and the site is deployed on Vercel, but not connected to its database yet.** The live address is `https://dealflow-mu-ochre.vercel.app`: pages that read the database show "This page can’t be shown right now" until `DATABASE_URL` is set in Vercel. The Supabase project `receipts` exists and is empty (no tables yet). The scheduled jobs are switched off until their keys exist. No paid plan has been set up.

## What you need before going live

| Thing | Why | Cost |
|---|---|---|
| GitHub repo with this code pushed | Vercel deploys from it, and the nightly jobs run in GitHub Actions | Free |
| Supabase project | The production database (Postgres) | Free tier is enough to start |
| Vercel project | Hosts the website | Free (Hobby) tier is enough to start |
| EODHD API key | Daily prices from 2012, including index levels and delisted stocks | Paid plan: check the current price before subscribing. The choice is provisional, see `docs/decisions/price-provider.md` |

Interest-rate and oil data come from FRED, which needs no key.

## Secrets: where they live

Never put a real key in the repo. `.env` is git-ignored, and `.env.example` lists the names with empty values.

| Name | Used by | Where to set it |
|---|---|---|
| `DATABASE_URL` | The site and every job | Vercel (Project → Settings → Environment Variables), GitHub (repo → Settings → Secrets and variables → Actions), and your local `.env` when you run a job by hand against production |
| `EODHD_API_KEY` | The price job only | GitHub Actions secret, and your local `.env` for the first price load. Vercel does not need it |
| `ADMIN_PASSWORD` and `SESSION_SECRET` | The admin area (`/admin`) | Vercel only. `SESSION_SECRET` must be at least 32 random characters. Without both, `/admin` answers 404 |

`FRED_API_KEY` in `.env.example` is not read by anything yet.

`MODEL_API_KEY` is the key of the language model that reads pages for the collection jobs. It goes in a GitHub Actions secret and in your local `.env`; Vercel does not need it. Nothing reads it until the collection jobs exist.

For Supabase, use the **session pooler** connection string (Project → Connect → Session pooler), not the transaction pooler: the app uses prepared statements, which the transaction pooler breaks.

## First-time setup

1. **Database.** Create a Supabase project. Copy the session pooler connection string, put your database password into it, and save it as `DATABASE_URL=...` in a local `.env` file in this folder. Then run `npm run db:migrate`. It should print `Migrations applied`. This is the first time the migrations run on real Postgres (tests use an in-memory stand-in), so if it fails, stop and report the error. Then run `npm run check-lock`: it must print `PASS` twice and end with `0 FAIL`. If it says the second client got the lock, the connection string is the transaction pooler: use the session pooler string.
2. **Push the code.** Create a GitHub repo and push. The scheduled jobs only run from the repo's **default branch**, so the code has to be on `main` (merge `build` into `main` first), not only on `build`.
3. **Hosting.** In Vercel, choose Add New → Project, import the GitHub repo, and add `DATABASE_URL` under Environment Variables before the first deploy.
4. **GitHub secrets.** In the repo: Settings → Secrets and variables → Actions → New repository secret. Add `DATABASE_URL` and `EODHD_API_KEY`.
5. **Base data.** With `DATABASE_URL` and `EODHD_API_KEY` in your local `.env`, run `npm run job:load-prices` once. It first copies the asset list from `config/assets.yaml` into the database, then downloads prices. Expected: it prints `Inserted N price rows`, and SPY plus every asset in the config has prices from 2011-12-01.
6. **Check it.**
   - GitHub → Actions → "Nightly scoring" → Run workflow. It should go green, and the last step's log should include `Scored N calls`.
   - Run "Link check" the same way.
   - Open `/methodology` and `/leaderboards/overall` on the live site. Both should load. The board should show its empty state, with no "Demo" people.

## The scheduled jobs

| Workflow | When | What it does |
|---|---|---|
| Nightly scoring (`.github/workflows/nightly.yml`) | Monday to Friday, 23:30 UTC | Applies new migrations, loads the day's prices (step "Load prices", 25-minute limit), then rescores every call and rebuilds every portfolio and leaderboard number (step "Score", 25-minute limit, runs only if the prices step succeeded). The whole run stops after 60 minutes |
| Congress import (`.github/workflows/congress.yml`) | Daily, 12:00 UTC | Applies new migrations, refreshes the members of Congress and the list of US stocks and ETFs, then imports the House filings of the last 14 days |
| Link check (`.github/workflows/links.yml`) | Daily, 06:00 UTC | Checks every source link. A broken one makes the site show the archived copy |

GitHub switches scheduled workflows off after 60 days with no activity in the repo. If the scores stop updating, open the Actions tab and re-enable the workflow.

Link checks run at about one request per second. On a private repo, a daily run over thousands of links can use more than the free Actions minutes (roughly 60-90 hours a month). Either make the repo public (Actions are then free) or change the schedule to weekly. This is still an open decision.

The backfill and the daily collector skip every tv, strategist and ceo job until the owner sets `approved: true` at the top of `config/people.yaml` (and `npm run job:sync-people` refuses until then); the launch check's "People list approved" line shows where it stands.

## Rerunning a job by hand

From GitHub: Actions → pick the workflow → Run workflow.

From this folder, against whatever `DATABASE_URL` is in `.env`:

- `npm run db:migrate`: apply database changes
- `npm run job:sync-securities`: refresh the list of US stocks and ETFs (see below)
- `npm run job:load-prices`: load prices up to today, for the assets in use only
- `npm run job:score-all`: rescore everything. Safe to run twice: the second run changes nothing
- `npm run job:check-links`: check source links

## Taking a published call down

Use this when a quote turns out to be misattributed or otherwise wrong and correcting it is not enough. Sign in at `/admin/login`, open **Calls**, type the call number or paste its public address (`/calls/123`), then write a reason and press **Take this call down**. The reason is shown to everyone on the call's page, so say what was wrong without repeating the quote.

- The call's page keeps its address but shows only the notice, the date and the reason. The call leaves the person, asset and home pages immediately, and any open flags on it are closed as upheld.
- Headline numbers, leaderboards and comparisons change at the next nightly scoring run (run `npm run job:score-all` to do it sooner). Until then the old numbers still include the call.
- Nothing is deleted. On the same admin page, **Put this call back** (a reason is required) shows it again exactly as it was; the numbers follow at the next scoring run.
- The Calls page also lists every call that is down. The launch check's "Scoring" line does not count a taken-down call.

## The list of US stocks and ETFs

`npm run job:sync-securities` first loads the config assets (SPY and the rest), then downloads Nasdaq's two free symbol files (`nasdaqlisted.txt`, `otherlisted.txt` on nasdaqtrader.com, no key) and adds every listed stock and ETF to the asset table, so a Congress trade can be matched to its ticker. It runs in the Congress import workflow before the import. It prints how many it added, renamed and left alone, and how many it dropped and why. Running it twice changes nothing.

- It keeps common stock, ordinary and class shares, ADRs and ETFs. It keeps closed-end funds, BDCs and partnership common units (members of Congress trade them). It drops test issues, preferreds, SPAC units, warrants, rights, notes, debentures and bonds. When unsure it drops: a missing security only sends a trade to review, a wrong one would mis-score it.
- It refuses to run, and changes nothing, if fewer than 3,000 securities come out of the files (a real run gives about 11,500, as on 2026-11-10). That means a broken download.
- Securities nobody has traded get no prices. The nightly price job only loads config assets and assets some call refers to, so the nightly load stays small.
- Known limits: companies that no longer trade (Twitter, Activision) are not in the list, so their trades stay in review until the price provider's delisted list can be loaded (needs the paid key). A company that changed ticker (FB to META) only resolves under its current symbol. The price symbol (`BRK.B` becomes `BRK-B.US`) follows EODHD's convention but has not been checked against the live API yet.

## Local development

- `npm test`: unit tests. `npx playwright test`: browser tests against demo data.
- To look at the site with made-up data, set `DATABASE_URL=pglite:.pglite-demo`, run `npx tsx scripts/seed-demo.ts --fresh`, then `npx next dev`, and open `http://localhost:3000`. The seed script only runs on a local `pglite:` database unless someone adds `--demo` on purpose. Never do that on production: the people it creates are fake.
- If `npx tsc --noEmit` complains that a route "does not satisfy the constraint", run `npx next typegen` first.

## When something goes wrong

| Message | Meaning | Fix |
|---|---|---|
| `scoreAll: no prices loaded up to <date>: run the price job first` | The price table is empty | Run `npm run job:load-prices` |
| `scoreAll: SPY asset not found` | The asset list was never copied into the database | Run `npm run job:load-prices` (it syncs the asset list first) |
| `<symbol>: N rows came without an adjusted price; the plain close was stored` in the price job's log (with a total line) | The price service sent those days with no adjusted price, so the plain close was used in its place. Scores stay as before, but a stock with dividends or splits can be scored slightly wrong for those days | Check the symbol with the price service |
| `N of M people failed (ids ...)` at the end of a scoring run | Those people were skipped and keep their previous numbers; everyone else was stored | Read the error above that line in the log, fix the data or the bug, rerun |
| Locked out of the admin sign-in ("Too many attempts") | Too many wrong passwords from your address, or 30 from anyone, in the last 15 minutes | Wait 15 minutes, or delete the rows of the table `login_attempt` |
| A person has verdicts but no growth chart | Their price data had a corrupt row; the log names the asset | Fix or reload that asset's prices, rerun scoring |

A person whose page search keeps failing no longer holds a collector job back. After 3 different days in a row of failures the job skips that person and period, lists it under the jobs table on `/admin/review` ("the page search kept failing for N of its people"), and carries on. When the news search works again, run `npm run job:backfill -- --retry-skipped <job id>` (the id is in the job's name on that page); the next run searches those units again and reads no page twice. A finished job can not be reset this way: create its year again once the search works.

Two things to know about scoring:

- A stock with no price for more than 10 trading days is treated as delisted from its last price. The run logs each one. If prices come back, the next run undoes it.
- A "not scorable" reason typed into the database by hand on a call the scorer can score is overwritten by the next run.
