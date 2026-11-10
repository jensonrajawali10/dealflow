import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parse } from 'yaml';

type Step = { run?: string; env?: Record<string, string> };
const workflow = parse(readFileSync('.github/workflows/nightly.yml', 'utf8')) as {
  jobs: { score: { 'timeout-minutes'?: number; steps: Step[] } };
};
const job = workflow.jobs.score;
const stepRunning = (command: string) => job.steps.findIndex((s) => s.run?.includes(command));

test('the nightly job stops after 30 minutes', () => {
  expect(job['timeout-minutes']).toBe(30);
});

test('the nightly job migrates the database before it loads prices and scores (ruling R8b)', () => {
  const migrate = stepRunning('npm run db:migrate');
  expect(migrate).toBeGreaterThan(stepRunning('npm ci'));
  expect(job.steps[migrate].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
  expect(stepRunning('npm run job:load-prices')).toBeGreaterThan(migrate);
  expect(stepRunning('npm run job:score-all')).toBeGreaterThan(migrate);
});
