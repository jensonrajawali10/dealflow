import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseArgs } from '../../src/jobs/backfill';
import { describeRun } from '../../src/jobs/describe-run';

const NOW = new Date('2026-11-15T15:00:00Z');

it('runs the backfill when given no arguments, or --run', () => {
  expect(parseArgs([], NOW)).toEqual({ mode: 'run' });
  expect(parseArgs(['--run'], NOW)).toEqual({ mode: 'run' });
});

it('reads the feeds and years of the jobs to create', () => {
  expect(parseArgs(['--create', '--feeds', 'tv,congress_scanned', '--years', '2024-2026'], NOW)).toEqual({
    mode: 'create',
    feeds: ['tv', 'congress_scanned'],
    years: [2024, 2025, 2026],
  });
  expect(parseArgs(['--create', '--years', '2012,2020'], NOW)).toEqual({
    mode: 'create',
    feeds: ['tv', 'strategist', 'ceo', 'congress_scanned'],
    years: [2012, 2020],
  });
});

it('reads --retry-skipped with a job id', () => {
  expect(parseArgs(['--retry-skipped', '12'], NOW)).toEqual({ mode: 'retry-skipped', jobId: 12 });
  expect(() => parseArgs(['--retry-skipped'], NOW)).toThrow('--retry-skipped needs a job id');
  expect(() => parseArgs(['--retry-skipped', 'tv'], NOW)).toThrow('--retry-skipped needs a job id');
  expect(() => parseArgs(['--retry-skipped', '12', '--create', '--years', '2020'], NOW)).toThrow('--retry-skipped');
});

it('says how many units a run skipped', () => {
  const text = describeRun(
    {
      status: 'ran',
      jobs: [
        { id: 7, feed: 'tv', year: 2026, status: 'capped', requests: 1, drafts: 0, stopped: 'budget', skipped: 2 },
        { id: 9, feed: 'ceo', year: 2026, status: 'capped', requests: 1, drafts: 0, stopped: 'budget', skipped: 1 },
      ],
      requests: 2,
      drafts: 0,
      stoppedBy: 'allowance',
    },
    '2026-11-15',
    'Backfill',
  );
  expect(text.split('\n').at(-1)).toBe('3 units were skipped in this run because their page search kept failing for 3 days in a row.');
});

it('refuses arguments it does not understand', () => {
  expect(() => parseArgs(['--create'], NOW)).toThrow('--create needs --years');
  expect(() => parseArgs(['--create', '--years', '2011-2013'], NOW)).toThrow('2012');
  expect(() => parseArgs(['--create', '--years', '2027'], NOW)).toThrow('2026');
  expect(() => parseArgs(['--create', '--years', '2020-2015'], NOW)).toThrow('--years');
  expect(() => parseArgs(['--create', '--years', 'all'], NOW)).toThrow('--years');
  expect(() => parseArgs(['--create', '--feeds', 'tv,radio', '--years', '2020'], NOW)).toThrow('radio');
  expect(() => parseArgs(['--create', '--feeds'], NOW)).toThrow('--feeds needs a value');
  expect(() => parseArgs(['--years', '2020'], NOW)).toThrow('--create');
  expect(() => parseArgs(['--run', '--create', '--years', '2020'], NOW)).toThrow('--run');
  expect(() => parseArgs(['--fast'], NOW)).toThrow('Unknown argument "--fast"');
});

it('says in plain words how a run went', () => {
  expect(describeRun({ status: 'blocked_total_cap' }, '2026-11-15', 'Backfill')).toBe("Backfill not started: today's request allowance (2026-11-15, New York) is spent.");
  expect(describeRun({ status: 'already_running' }, '2026-11-15', 'Backfill')).toBe('Backfill not started: another run holds the lock.');
  const text = describeRun(
    {
      status: 'ran',
      jobs: [
        { id: 7, feed: 'tv', year: 2026, status: 'capped', requests: 150, drafts: 31, stopped: 'budget' },
        { id: 9, feed: 'ceo', year: 2026, status: 'awaiting_review', requests: 12, drafts: 4, stopped: null },
      ],
      requests: 162,
      drafts: 35,
      stoppedBy: 'time',
    },
    '2026-11-15',
    'Backfill',
  );
  expect(text.split('\n')).toEqual([
    'Backfill for 2026-11-15 (New York): 2 jobs, 162 model requests, 35 drafts stored. Ended because the time limit was reached.',
    '- job 7 (tv 2026): capped, 150 requests, 31 drafts, paused by budget',
    '- job 9 (ceo 2026): awaiting_review, 12 requests, 4 drafts',
  ]);
});

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
const text = readFileSync('.github/workflows/backfill.yml', 'utf8');
const workflow = parse(text) as {
  on: { schedule: { cron: string }[]; workflow_dispatch?: unknown };
  concurrency: unknown;
  jobs: Record<string, { 'timeout-minutes'?: number; strategy?: unknown; steps: Step[] }>;
};

it('the backfill workflow runs once a day at 14:30 UTC and by hand, one run at a time with the daily collectors', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '30 14 * * *' }]);
  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(workflow.concurrency).toEqual({ group: 'model-collect', 'cancel-in-progress': false });
});

it('the backfill workflow is one job of at most 330 minutes that migrates, then runs the backfill', () => {
  const jobs = Object.values(workflow.jobs);
  expect(jobs).toHaveLength(1);
  const [job] = jobs;
  expect(job.strategy).toBeUndefined(); // no matrix
  expect(job['timeout-minutes']).toBe(330);
  expect(job.steps.map((s) => s.uses ?? s.run)).toEqual(['actions/checkout@v5', 'actions/setup-node@v5', 'npm ci', 'npm run db:migrate', 'npm run job:backfill']);
  expect(job.steps[1].with).toMatchObject({ 'node-version': 24 });
  expect(job.steps[3].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
  expect(job.steps[4].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}', MODEL_API_KEY: '${{ secrets.MODEL_API_KEY }}' });
  expect(text).not.toMatch(/\btsc\b/);
});

it('package.json has the job:backfill script', () => {
  const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
  expect(scripts['job:backfill']).toBe('tsx --env-file-if-exists=.env src/jobs/backfill.ts');
});
