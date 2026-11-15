# Backfill pilot: runbook

## Not run yet

Nothing in this document has been done. There is no model key, no live run has happened, and no money or free allowance has been used. This is the list of steps you follow when you are ready. The numbers in the results table are blank on purpose.

The pilot reads **2024 only**, for all four collection feeds, before you commit to the full 2012-to-today run. Its purpose is to find out, on a small slice, whether the collectors read pages correctly, how fast the free allowance runs out, and whether the error rate is low enough to continue. The collection is free and slow: the full run takes months, and the site launches with the years that are done.

The four feeds: `tv` (TV pundits), `strategist`, `ceo`, and `congress_scanned` (scanned paper filings of members of Congress).

## Before you start

Do all of these first. If one is not done, stop.

1. **The free model key exists.** Follow "Steps for the owner" in `docs/decisions/model-provider.md`: create the key at Google AI Studio (no card), then save it in the `.env` file in the project folder as one line:

   ```text
   MODEL_API_KEY=paste-the-key-here
   ```

   Never paste the key into a chat, and never commit `.env`.
2. **The four limits in `config/models.ts` are set from the provider's real limits.** Open `https://aistudio.google.com/rate-limit` while signed in, read the requests per day for your model, and set these four numbers in `config/models.ts` (they are marked provisional today):
   - `dailyRequests`: the most model requests per day, all jobs together (keep it below your real daily limit);
   - `dailyReservedForUpdates`: the part kept back for the daily collectors;
   - `requestsPerJobRun`: the most one job may use in one run;
   - `backfillMaxMinutes` (and `dailyMaxMinutes`): how long one run may go on.

   Also check that the model name and web address in the same file match your AI Studio model list (both are marked unverified).
3. **The people list is approved.** Read `docs/decisions/people-list.md`, correct anything wrong in `config/people.yaml`, and tell me when it is approved. Nothing in the code checks this: only you do.
4. **The database is ready.** Either a local test database or the real one, set as `DATABASE_URL` in `.env` (see `docs/runbook.md`). Run the tables setup:

   ```bash
   npm run db:migrate
   ```

   It should print `Migrations applied`. Migrations 0003 onward have only ever run on the in-memory test database, never on real Postgres, so if this fails, stop and send me the error.
5. **Copy the people list into the database.** The collectors refuse to start for anyone who is not in the database:

   ```bash
   npm run job:sync-people
   ```

6. **Decide on `congress_scanned` first.** Scanned filings contain names and sometimes home addresses, and the free Google tier may use what it receives to improve its products and let people read it. If you are not comfortable with that, leave `congress_scanned` out of every command below (use the `--feeds` form shown in step 1) and read those filings another way (`.superpowers/sdd/scanned-pdf-facts.md` describes a local alternative).

## Steps

### 1. Create the 2024 jobs

This only adds the job records. It reads nothing and uses no requests.

```bash
npm run job:backfill -- --create --years 2024
```

That creates one job per feed for 2024 (four jobs). To leave out the scanned filings:

```bash
npm run job:backfill -- --create --years 2024 --feeds tv,strategist,ceo
```

Running it again changes nothing (existing jobs are left as they are).

### 2. Run the backfill once a day

This is the first step that uses the model, so it uses up the free daily allowance and needs the key from "Before you start". Each run reads pages until the day's allowance is spent, saves where it stopped, and the next run carries on. One run a day is enough; running twice in a day just stops early.

```bash
npm run job:backfill
```

When it ends it prints a summary: how many jobs it worked on, how many model requests it used, how many drafts it stored, and why it stopped ("today's request allowance is spent" is the normal ending). Copy this summary into the results table below. A paused job is not an error.

Once the code is on GitHub, the same run happens by itself every day (the "Backfill" workflow). You can also start it by hand there: Actions, Backfill, Run workflow.

### 3. Review every sampled draft

Start the site on your laptop:

```bash
npx next dev
```

Open `http://localhost:3000/admin/review` and sign in with your admin password (`ADMIN_PASSWORD` in `.env`; `SESSION_SECRET` must also be set there, at least 32 characters, or the admin area stays closed). The table lists each job with how many drafts it has, how many are waiting, how many sampled drafts you have reviewed, and its error rate.

For each of the four 2024 jobs:

1. Click "Review" on its row.
2. Open each draft marked as sampled. For each one, open the source link and check against the page: is the quote really there, is it the right person, the right asset, the right date and direction? Approve it, fix it, or reject it.
3. When every sampled draft is reviewed, the job's error rate is worked out. At 5% or less, the rest of the job's drafts are published. Above 5%, the job is **returned** and none of its unpublished drafts are shown on the site.

You must review every sampled draft, and the "low confidence" ones are always sampled.

### 4. Repeat until all four 2024 jobs are published or returned

Go back to step 2 each day (and step 3 when drafts are waiting) until every one of the four jobs shows "published" or "returned". A returned job can be run again after you fix the cause (usually a prompt change); the review page keeps the wrong drafts so you can see what went wrong.

Check progress at any time:

```bash
npm run launch-check
```

The "Collectors" line shows the jobs by status, and "Waiting for a person" shows what is waiting for you. (Its FAIL lines about the rest of the launch are expected at this stage.)

## Results to fill in

One row per job. Fill it in as you go.

| Job | Requests used | Days taken | Drafts stored | Drafts sampled | Error rate | Pages skipped, by reason | Prompt fixes made | Final status |
|---|---|---|---|---|---|---|---|---|
| tv 2024 | | | | | | | | |
| strategist 2024 | | | | | | | | |
| ceo 2024 | | | | | | | | |
| congress_scanned 2024 | | | | | | | | |

Where the numbers come from: requests used and drafts stored are in the run summary; drafts, sampled and error rate are on the review page; the pages skipped and their reasons appear in the lines the run prints while it works (keep the terminal output, or the GitHub run log).

## What to watch

These are the known risks from the build. Write down anything you see that matches one.

- **TV caption clips are short, in lower case, and the speaker is uncertain.** They are about 15 seconds each. The model may attach a statement to the wrong person, or the quote may not match exactly. Check TV drafts extra carefully: is it really the named pundit speaking?
- **The news article search may refuse.** During the build it answered "too many requests" on every test, so its saved test data is hand-made. If the 2024 jobs find few or no pages, or a job keeps stopping at one person, note it: the search may need a different approach.
- **Sites that opt out of AI agents are skipped.** The collector reads a site's `robots.txt` and skips any page from a site that says no to AI agents (`respectAiOptOut` in `config/sources.ts`). The big TV outlets do this, and the TV caption archive stops in October 2024, so 2024 may be thin at the end of the year. Do not turn the setting off without legal advice.
- **Scanned filings contain names and addresses** and would be sent to the free model tier (see "Decide on congress_scanned" above).
- **Nothing has run against a live model yet.** The model name, the web address, the strict answer format, how usage and "too many requests" answers look, and how well the model copies quotes exactly are all untested. Expect surprises in the first run, and read the first run's output line by line.
- **Migrations 0003 onward have only run on the in-memory test database.** The first run on real Postgres is step 4 of "Before you start".
- **A draft whose quote is not on its page is thrown out automatically**, so a weak model costs coverage, not correctness. A very low number of drafts is a sign of this: check the pages skipped and the drafts thrown out.

## How to decide afterwards

When the four 2024 jobs are published or returned and the table is filled in, pick one:

1. **Go on to all years.** Choose this when the error rates are at or below 5% and the speed is acceptable: create the other years and let the daily run work through them, newest first.

   ```bash
   npm run job:backfill -- --create --years 2012-2023
   ```

   (2025 and 2026 are created the same way with `--years 2025-2026`.) Expect months, not weeks: at your real daily allowance, work out how many days one year took in the table and multiply.
2. **Change the prompts or the limits, then rerun.** Choose this when a job was returned, or the errors share a cause (for example the model mixes up speakers, or misses the date). Say what to change; I make the change, and you rerun the returned job. Or raise `requestsPerJobRun` if a job needed many days only because of the per-run limit.
3. **Stop.** Choose this when the quote accuracy is poor, the news search does not work, or the free allowance is too small to ever finish. The options not taken so far were a one-off paid backfill on a cheap model, or a smaller scope at launch (see `docs/decisions/model-provider.md`).

Write the decision and the reasons here when you have it:

> Decision (date): ______
