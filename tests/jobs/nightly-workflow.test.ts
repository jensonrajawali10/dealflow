import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

type Step = { name?: string; run?: string; env?: Record<string, string>; 'timeout-minutes'?: number; if?: string };
const workflow = parse(readFileSync('.github/workflows/nightly.yml', 'utf8')) as {
  jobs: { score: { 'timeout-minutes'?: number; steps: Step[] } };
};
const job = workflow.jobs.score;
const stepRunning = (command: string) => job.steps.findIndex((s) => s.run?.includes(command));

test('the nightly job stops after 60 minutes', () => {
  expect(job['timeout-minutes']).toBe(60);
});

test('the nightly job migrates the database before it loads prices and scores (ruling R8b)', () => {
  const migrate = stepRunning('npm run db:migrate');
  expect(migrate).toBeGreaterThan(stepRunning('npm ci'));
  expect(job.steps[migrate].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
  expect(stepRunning('npm run job:load-prices')).toBeGreaterThan(migrate);
  expect(stepRunning('npm run job:score-all')).toBeGreaterThan(migrate);
});

test('prices and scoring are two separate steps, prices first, each with a 25-minute limit', () => {
  const prices = stepRunning('npm run job:load-prices');
  const score = stepRunning('npm run job:score-all');
  expect(prices).toBeGreaterThanOrEqual(0);
  expect(score).toBe(prices + 1);
  expect(job.steps[prices].name).toBe('Load prices');
  expect(job.steps[score].name).toBe('Score');
  expect(job.steps[prices].run).toBe('npm run job:load-prices');
  expect(job.steps[score].run).toBe('npm run job:score-all');
  expect(job.steps[prices]['timeout-minutes']).toBe(25);
  expect(job.steps[score]['timeout-minutes']).toBe(25);
});

test('scoring runs only if the price step succeeded (no condition that overrides the default)', () => {
  const score = job.steps[stepRunning('npm run job:score-all')];
  expect(score.if).toBeUndefined();
});

test('the price key goes to the price step only; both steps get the database', () => {
  const prices = job.steps[stepRunning('npm run job:load-prices')];
  const score = job.steps[stepRunning('npm run job:score-all')];
  expect(prices.env).toEqual({
    DATABASE_URL: '${{ secrets.DATABASE_URL }}',
    EODHD_API_KEY: '${{ secrets.EODHD_API_KEY }}',
  });
  expect(score.env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
});
