import type { BackfillSummary } from '../agents/runner';

const ENDED: Record<Extract<BackfillSummary, { status: 'ran' }>['stoppedBy'], string> = {
  no_jobs_left: 'no job is left to work on',
  allowance: "today's request allowance is spent",
  time: 'the time limit was reached',
  rate_limited: 'the model provider says its limit is reached',
  model_error: 'the model failed',
  archive_down: 'Save Page Now failed',
};
export const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The summary of a backfill or daily run as the lines the job prints; `name` is how the run is called ("Backfill"). */
export function describeRun(summary: BackfillSummary, today: string, name: string): string {
  if (summary.status !== 'ran') {
    return summary.status === 'blocked_total_cap'
      ? `${name} not started: today's request allowance (${today}, New York) is spent.`
      : `${name} not started: another run holds the lock.`;
  }
  const head =
    `${name} for ${today} (New York): ${count(summary.jobs.length, 'job')}, ${count(summary.requests, 'model request')}, ` +
    `${count(summary.drafts, 'draft')} stored. Ended because ${ENDED[summary.stoppedBy]}.`;
  const lines = summary.jobs.map(
    (j) =>
      `- job ${j.id} (${j.feed} ${j.year ?? j.day}): ${j.status}, ${count(j.requests, 'request')}, ${count(j.drafts, 'draft')}` +
      (j.stopped ? `, paused by ${j.stopped}` : ''),
  );
  const skipped = summary.peopleNotApproved
    ? ['The people list is not approved yet (config/people.yaml, approved: false): tv, strategist and ceo jobs were skipped.']
    : [];
  const units = summary.jobs.reduce((sum, j) => sum + (j.skipped ?? 0), 0);
  const searches = units > 0 ? [`${count(units, 'unit')} ${units === 1 ? 'was' : 'were'} skipped in this run because their page search kept failing for 3 days in a row.`] : [];
  return [head, ...lines, ...searches, ...skipped].join('\n');
}
