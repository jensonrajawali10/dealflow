// The daily collectors: one job per person feed (tv, strategist, ceo) for each New York day, covering that day and
// the one before it. They are the same jobs as the backfill's, read by the same runner; only the units differ (see
// personUnits) and the day's allowance is theirs first. Congress has its own daily importer.
import { and, inArray, isNotNull } from 'drizzle-orm';
import { MODELS } from '../../config/models';
import type { JobStatus } from '../core/types';
import type { Db } from '../db/client';
import { job } from '../db/schema';
import { FEEDS, runQueue, type BackfillDeps, type BackfillSummary, type PersonFeed } from './runner';

const DAILY_FEEDS = FEEDS.filter((feed): feed is PersonFeed => feed !== 'congress_scanned');

/** One daily job per person feed for `day`, leaving the ones that exist as they are. */
async function createDailyJobs(db: Db, day: string): Promise<void> {
  await db
    .insert(job)
    .values(DAILY_FEEDS.map((feed) => ({ feed, day })))
    .onConflictDoNothing({ target: [job.feed, job.day], where: isNotNull(job.day) });
}

/**
 * The daily collectors' run. `today` is the New York calendar day (YYYY-MM-DD): the day of the jobs it creates and the
 * day its requests are counted on.
 *
 * They come first, so they may use everything that is left of `dailyRequests` after today's recorded requests, not
 * only the part reserved for them; with nothing left the run returns `blocked_total_cap` and creates or touches no
 * job. Otherwise it creates today's three jobs (once a day), then runs every daily job whose status is
 * `returned`, `running` (interrupted), `capped` (paused) or `queued`: the oldest day first, and within a day tv, strategist, ceo, so a day that was cut short is
 * finished before today's. Each job gets its share of what is left (`ceil(left / jobs still to run)`), so one feed
 * can't starve the others, and what a job leaves goes to the next. The run ends when the allowance is spent, after
 * `dailyMaxMinutes`, when no job is left, or when the model or the archive fails. It shares a lock with the backfill:
 * while that runs, this returns `already_running`.
 */
export async function dailyCollect(db: Db, today: string, deps: BackfillDeps): Promise<BackfillSummary> {
  const limits = { ...MODELS, ...deps.limits };
  return runQueue(db, today, deps, {
    allowed: limits.dailyRequests,
    maxMinutes: limits.dailyMaxMinutes,
    budgetFor: (left, remaining) => Math.ceil(left / remaining),
    jobs: async () => {
      await createDailyJobs(db, today);
      const open: JobStatus[] = ['returned', 'running', 'capped', 'queued'];
      return (await db.select().from(job).where(and(inArray(job.status, open), isNotNull(job.day)))).sort(
        (a, b) => a.day!.localeCompare(b.day!) || FEEDS.indexOf(a.feed as PersonFeed) - FEEDS.indexOf(b.feed as PersonFeed),
      );
    },
  });
}
