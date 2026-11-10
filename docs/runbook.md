# Runbook

How to put the site online, where the secrets live, and how to rerun the jobs. Written for the owner: every step that needs you says exactly what to click or paste.

**Status (2026-11-10): not deployed.** The code is ready on the local branch `build`. Nothing has been pushed to GitHub, and no account or paid plan has been set up.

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

`FRED_API_KEY`, `ANTHROPIC_API_KEY` and `ADMIN_PASSWORD` in `.env.example` are not read by anything yet (the review queue in Plan 3 will use an admin password).

For Supabase, use the **session pooler** connection string (Project → Connect → Session pooler), not the transaction pooler: the app uses prepared statements, which the transaction pooler breaks.

## First-time setup

1. **Database.** Create a Supabase project. Copy the session pooler connection string, put your database password into it, and save it as `DATABASE_URL=...` in a local `.env` file in this folder. Then run `npm run db:migrate`. It should print `Migrations applied`. This is the first time the migrations run on real Postgres (tests use an in-memory stand-in), so if it fails, stop and report the error.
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
| Nightly scoring (`.github/workflows/nightly.yml`) | Monday to Friday, 23:30 UTC | Applies new migrations, loads the day's prices, rescores every call, rebuilds every portfolio and leaderboard number |
| Link check (`.github/workflows/links.yml`) | Daily, 06:00 UTC | Checks every source link. A broken one makes the site show the archived copy |

GitHub switches scheduled workflows off after 60 days with no activity in the repo. If the scores stop updating, open the Actions tab and re-enable the workflow.

Link checks run at about one request per second. On a private repo, a daily run over thousands of links can use more than the free Actions minutes (roughly 60-90 hours a month). Either make the repo public (Actions are then free) or change the schedule to weekly. This is still an open decision.

## Rerunning a job by hand

From GitHub: Actions → pick the workflow → Run workflow.

From this folder, against whatever `DATABASE_URL` is in `.env`:

- `npm run db:migrate`: apply database changes
- `npm run job:load-prices`: load prices up to today
- `npm run job:score-all`: rescore everything. Safe to run twice: the second run changes nothing
- `npm run job:check-links`: check source links

## Local development

- `npm test`: unit tests. `npx playwright test`: browser tests against demo data.
- To look at the site with made-up data, set `DATABASE_URL=pglite:.pglite-demo`, run `npx tsx scripts/seed-demo.ts --fresh`, then `npx next dev`, and open `http://localhost:3000`. The seed script only runs on a local `pglite:` database unless someone adds `--demo` on purpose. Never do that on production: the people it creates are fake.
- If `npx tsc --noEmit` complains that a route "does not satisfy the constraint", run `npx next typegen` first.

## When something goes wrong

| Message | Meaning | Fix |
|---|---|---|
| `scoreAll: no prices loaded up to <date>: run the price job first` | The price table is empty | Run `npm run job:load-prices` |
| `scoreAll: SPY asset not found` | The asset list was never copied into the database | Run `npm run job:load-prices` (it syncs the asset list first) |
| `N of M people failed (ids ...)` at the end of a scoring run | Those people were skipped and keep their previous numbers; everyone else was stored | Read the error above that line in the log, fix the data or the bug, rerun |
| A person has verdicts but no growth chart | Their price data had a corrupt row; the log names the asset | Fix or reload that asset's prices, rerun scoring |

Two things to know about scoring:

- A stock with no price for more than 10 trading days is treated as delisted from its last price. The run logs each one. If prices come back, the next run undoes it.
- A "not scorable" reason typed into the database by hand on a call the scorer can score is overwritten by the next run.
