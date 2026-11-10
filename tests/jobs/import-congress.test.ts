import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseArgs } from '../../src/jobs/import-congress';

// 09:30 in New York on 10 Nov 2026
const NOW = new Date('2026-11-10T14:30:00Z');

it('imports the last 14 days of House filings unless told otherwise', () => {
  expect(parseArgs([], NOW)).toEqual({ from: '2026-10-27', to: '2026-11-10', chambers: ['house'] });
  // the window ends on today's date in New York, where the filings are dated
  expect(parseArgs([], new Date('2026-11-11T03:00:00Z'))).toEqual({ from: '2026-10-27', to: '2026-11-10', chambers: ['house'] });
});

it('takes the window and the chambers from its arguments', () => {
  expect(parseArgs(['--from', '2019-01-01', '--to', '2019-12-31', '--chambers', 'house'], NOW)).toEqual({
    from: '2019-01-01',
    to: '2019-12-31',
    chambers: ['house'],
  });
  expect(parseArgs(['--chambers', 'house,senate'], NOW).chambers).toEqual(['house', 'senate']);
  expect(parseArgs(['--from', '2026-11-01'], NOW)).toEqual({ from: '2026-11-01', to: '2026-11-10', chambers: ['house'] });
});

it('refuses arguments it does not know, dates that are no dates and chambers that are none', () => {
  expect(() => parseArgs(['--since', '2019-01-01'], NOW)).toThrow('Unknown argument "--since"');
  expect(() => parseArgs(['--from'], NOW)).toThrow('--from needs a value');
  expect(() => parseArgs(['--from', '2019-02-30'], NOW)).toThrow('--from must be a date as YYYY-MM-DD, got "2019-02-30"');
  expect(() => parseArgs(['--chambers', 'lords'], NOW)).toThrow('--chambers takes house and senate, got "lords"');
});

type Step = { uses?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
const WORKFLOW = '.github/workflows/congress.yml';
const workflow = parse(readFileSync(WORKFLOW, 'utf8')) as {
  on: { schedule: { cron: string }[]; workflow_dispatch?: unknown };
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: { import: { 'timeout-minutes': number; steps: Step[] } };
};
const steps = workflow.jobs.import.steps;
const stepRunning = (command: string) => steps.findIndex((s) => s.run?.includes(command));

it('the workflow runs daily at 12:00 UTC or by hand, one run at a time, for at most an hour, read-only', () => {
  expect(workflow.on.schedule).toEqual([{ cron: '0 12 * * *' }]);
  expect(workflow.on).toHaveProperty('workflow_dispatch');
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(workflow.concurrency).toEqual({ group: 'congress-import', 'cancel-in-progress': false });
  expect(workflow.jobs.import['timeout-minutes']).toBe(60);
  expect(steps.map((s) => s.uses).filter(Boolean)).toEqual(['actions/checkout@v5', 'actions/setup-node@v5']);
  expect(steps.find((s) => s.uses === 'actions/setup-node@v5')?.with).toMatchObject({ 'node-version': 24 });
});

it('the workflow migrates, syncs the members and the securities, then imports, with the database URL as its only secret', () => {
  const commands = ['npm ci', 'npm run db:migrate', 'npm run job:sync-members', 'npm run job:sync-securities', 'npm run job:import-congress'];
  const [install, migrate, members, securities, importing] = commands.map(stepRunning);
  expect(install).toBeGreaterThan(-1);
  expect(migrate).toBeGreaterThan(install);
  expect(members).toBeGreaterThan(migrate);
  expect(securities).toBeGreaterThan(migrate);
  expect(importing).toBeGreaterThan(members);
  expect(importing).toBeGreaterThan(securities);
  const secrets = readFileSync(WORKFLOW, 'utf8').match(/secrets\.\w+/g) ?? [];
  expect([...new Set(secrets)]).toEqual(['secrets.DATABASE_URL']);
  for (const i of [migrate, members, securities, importing]) expect(steps[i].env).toEqual({ DATABASE_URL: '${{ secrets.DATABASE_URL }}' });
  const scripts = JSON.parse(readFileSync('package.json', 'utf8')).scripts as Record<string, string>;
  expect(scripts['job:import-congress']).toBe('tsx --env-file-if-exists=.env src/jobs/import-congress.ts');
});
