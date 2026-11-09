# dealflow

A free public website that scores the market calls of TV pundits, bank strategists, CEOs and members of Congress, from 2012 to today. Every score links to the exact quote and an archived source. The headline score is the CAGR you'd have earned by following someone's calls, compared with the S&P 500.

Working product name in the spec: "Receipts". The repo is called dealflow.

## Where things are

- Spec (the binding authority): `docs/superpowers/specs/2026-11-09-market-calls-scorecard-design.md`
- Build plans, in order:
  1. `docs/superpowers/plans/2026-11-09-plan-1-core-scoring-and-site.md`: database, scoring engine, public site
  2. `docs/superpowers/plans/2026-11-09-plan-2-congress-importer.md`: House and Senate trade filings
  3. `docs/superpowers/plans/2026-11-09-plan-3-ai-collection-and-review.md`: AI collectors, review queue
- Build decisions and progress: `docs/decisions/`

## Stack

TypeScript, Next.js (App Router), Drizzle ORM, Postgres (Supabase in production, PGlite for dev and tests), Vitest, Playwright, GitHub Actions, Vercel.

## Rules

- Scoring code is pure (no database access) and must pass the scoring fixture before deploy.
- Plans 2 and 3 add data only through `insertCall` / `insertDraft`; they never touch scoring.
- AI drafts never publish directly; only through the review queue.
- Never commit `.env` or API keys.
- Congress disclosure data: keep it on the free public site (Ethics in Government Act limits commercial use).

## Commands

- `npm test`: unit tests (Vitest)
- `npx playwright test`: end-to-end tests
- `npm run db:generate` / `npm run db:migrate`: database migrations
- `npm run job:<name>`: run a job from `src/jobs/`
