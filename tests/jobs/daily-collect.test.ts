import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { describeRun } from '../../src/jobs/describe-run';

it('says in plain words how a daily run went, with the day of each job', () => {
  expect(describeRun({ status: 'blocked_total_cap' }, '2026-11-16', 'Daily collection')).toBe("Daily collection not started: today's request allowance (2026-11-16, New York) is spent.");
  expect(describeRun({ status: 'already_running' }, '2026-11-16', 'Daily collection')).toBe('Daily collection not started: another run holds the lock.');
  const text = describeRun(
    {
      status: 'ran',
      jobs: [
        { id: 3, feed: 'tv', year: null, day: '2026-11-15', status: 'awaiting_review', requests: 12, drafts: 4, stopped: null },
        { id: 6, feed: 'ceo', year: null, day: '2026-11-16', status: 'capped', requests: 100, drafts: 9, stopped: 'budget' },
      ],
      requests: 112,
      drafts: 13,
      stoppedBy: 'allowance',
    },
    '2026-11-16',
    'Daily collection',
  );
  expect(text.split('\n')).toEqual([
    "Daily collection for 2026-11-16 (New York): 2 jobs, 112 model requests, 13 drafts stored. Ended because today's request allowance is spent.",
    '- job 3 (tv 2026-11-15): awaiting_review, 12 requests, 4 drafts',
    '- job 6 (ceo 2026-11-16): capped, 100 requests, 9 drafts, paused by budget',
  ]);
});

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
type Workflow = {
  on: { schedule: { cron: string }[]; workflow_dispatch?: unknown };
  concurrency: unknown;
  jobs: Record<string, { 'timeout-minutes'?: number; strategy?: unknown; steps: Step[] }>;
};
const text = readFileSync('.github/workflows/daily-collect.yml', 'utf8');
const workflow = parse(text) as Workflow;

it('the daily workflow runs at 13:00 UTC and by hand, in the group it shares with the backfill', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '0 13 * * *' }]);
  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(workflow.concurrency).toEqual({ group: 'model-collect', 'cancel-in-progress': false });
  const backfill = parse(readFileSync('.github/workflows/backfill.yml', 'utf8')) as Workflow;
  expect(backfill.concurrency).toEqual(workflow.concurrency);
});

it('the daily workflow is one job of at most 80 minutes that migrates, then runs the daily collectors', () => {
  const jobs = Object.values(workflow.jobs);
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  expect(job.strategy).toBeUndefined();
  expect(job['timeout-minutes']).toBe(80);
  expect(job.steps.map((s) => s.uses ?? s.run)).toEqual(['actions/checkout@v5', 'actions/setup-node@v5', 'npm ci', 'npm run db:migrate', 'npm run job:daily-collect']);
  expect(job.steps[1].with).toMatchObject({ 'node-version': 24 });
  expect(job.steps[3].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
  expect(job.steps[4].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}', MODEL_API_KEY: '${{ secrets.MODEL_API_KEY }}' });
  expect(text).not.toMatch(/\btsc\b/);
});

it('package.json has the job:daily-collect script', () => {
  const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
  expect(scripts['job:daily-collect']).toBe('tsx --env-file-if-exists=.env src/jobs/daily-collect.ts');
});

it('prints the skipped line once per run when the list is not approved', () => {
  const text = describeRun({ status: 'ran', jobs: [], requests: 0, drafts: 0, stoppedBy: 'no_jobs_left', peopleNotApproved: true }, '2026-11-16', 'Daily collection');
  const skipped = 'The people list is not approved yet (config/people.yaml, approved: false): tv, strategist and ceo jobs were skipped.';
  expect(text.split('\n').filter((l) => l === skipped)).toHaveLength(1);
  const approved = describeRun({ status: 'ran', jobs: [], requests: 0, drafts: 0, stoppedBy: 'no_jobs_left' }, '2026-11-16', 'Daily collection');
  expect(approved).not.toContain('not approved');
});
