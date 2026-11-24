import { expect, test, type Page } from '@playwright/test';
import { E2E_ADMIN_PASSWORD } from './admin-env';

// Runs against the demo review queue from scripts/seed-demo.ts: one job (tv 2026) with four sampled drafts of Quinn Demo
// (approve-me, reject-me, fix-me, leave-me, in that order), a clean job (strategist 2025) with one sampled and two unsampled
// drafts of Robin Demo, one importer draft, one unparsed filing and a paused ceo 2024 job with two skipped people. The tests change
// that queue as they go, so they run in order.
test.describe.configure({ mode: 'serial' });

async function logIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Password').fill(E2E_ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/admin\/review$/);
}

/** From the queue, opens the drafts of the demo job. */
async function openJobDrafts(page: Page) {
  await page.goto('/admin/review');
  await page.getByRole('link', { name: /^Review drafts of tv 2026/ }).click();
  await expect(page.getByRole('heading', { level: 2, name: 'Drafts to review' })).toBeVisible();
}

/** Opens the first waiting draft of the demo job and checks its quote. */
async function openFirstDraft(page: Page, name: string) {
  await openJobDrafts(page);
  await page.getByRole('main').getByRole('link', { name: /^Draft \d+:/ }).first().click();
  await expect(page.locator('blockquote')).toHaveText(`Demo quote: review ${name}.`);
}

const row = (page: Page, name: RegExp | string) => page.getByRole('row').filter({ has: page.getByRole('rowheader', { name }) });

test('admin routes redirect to login without a session', async ({ page, request }) => {
  for (const path of ['/admin/review', '/admin/review/1']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Admin sign in' })).toBeVisible();
  }
  // Called straight at the server, with or without an action header, nothing is served.
  for (const headers of [{} as Record<string, string>, { 'Next-Action': '0'.repeat(40), 'Content-Type': 'text/plain;charset=UTF-8' }]) {
    const res = await request.post('/admin/review', { headers, data: '[]', maxRedirects: 0 });
    expect(res.status()).toBe(307);
    expect(res.headers()['location']).toMatch(/\/admin\/login$/);
  }
  // Not for search engines, and not linked from the public site.
  expect(await page.locator('meta[name="robots"]').getAttribute('content')).toContain('noindex');
  await page.goto('/');
  await expect(page.locator('a[href^="/admin"]')).toHaveCount(0);
});

test('a wrong password shows one generic message and does not sign in', async ({ page }) => {
  await page.goto('/admin/login');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('main').getByRole('alert')).toHaveText('That did not work. Check the password and try again.');
  await expect(page).toHaveURL(/\/admin\/login$/);
  await expect(page.getByLabel('Password')).toHaveValue('');
  expect(page.url()).not.toContain('not-the-password');
  await page.goto('/admin/review');
  await expect(page).toHaveURL(/\/admin\/login$/);
});

test('the queue shows each job with its progress and error rate, importer drafts and unparsed filings', async ({ page }) => {
  await logIn(page);
  const job = row(page, /^tv 2026/);
  await expect(job).toContainText('0 of 4');
  await expect(job).toContainText('n/a'); // no review yet, so no error rate
  await expect(job).toContainText('Waiting for review');
  await expect(row(page, 'Importer drafts')).toBeVisible();
  await expect(page.getByText('1 unparsed filing is waiting for the scan reader.')).toBeVisible();
  await expect(page.getByText('ceo 2024: the page search kept failing for 2 of its people, so they were skipped: demo-ceo-one|2024-01-01|2024-12-31, demo-ceo-two|2024-01-01|2024-12-31.')).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: /^Draft \d+:/ })).toHaveCount(0);
});

test('approving a sampled draft publishes it and it appears on the person page', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'approve-me');
  const main = page.getByRole('main');
  await expect(main.getByText('Demo fetched text: the host says Demo Motors is the one to own.')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Source page' })).toHaveAttribute('href', /^https:\/\/example\.com\/demo\/review\/approve-me$/);
  await expect(main.getByRole('link', { name: 'Archived copy' })).toHaveAttribute('href', /^https:\/\/web\.archive\.org\//);
  await expect(main.getByLabel('Person ID')).toHaveValue(/^\d+$/);
  await expect(main.getByText('Now: Quinn Demo')).toBeVisible();

  // The moved-deadline box belongs to claims: it shows only while the type is claim.
  const movedBox = main.getByLabel('This statement moves the deadline of an earlier promise');
  await expect(movedBox).toHaveCount(0);
  await main.getByLabel('Type', { exact: true }).selectOption('claim');
  await expect(movedBox).not.toBeChecked();
  await main.getByLabel('Type', { exact: true }).selectOption('stance');
  await expect(movedBox).toHaveCount(0);

  await main.getByLabel('Note (optional)').fill('Checked the clip.');
  await main.getByRole('button', { name: 'Approve' }).click();
  // The next draft of the same job opens.
  await expect(page.locator('blockquote')).toHaveText('Demo quote: review reject-me.');

  await page.goto('/people/quinn-demo');
  const card = page.getByRole('main').getByRole('article', { name: /^Bullish on Demo Motors/ });
  await expect(card).toBeVisible();
  await expect(card.getByText('“Demo quote: review approve-me.”')).toBeVisible();
});

test('rejecting a draft removes it from the queue and counts as wrong', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'reject-me');
  await page.getByRole('button', { name: 'Reject' }).click();
  await expect(page.locator('blockquote')).toHaveText('Demo quote: review fix-me.');

  await page.goto('/admin/review');
  const job = row(page, /^tv 2026/);
  await expect(job).toContainText('2 of 4');
  await expect(job).toContainText('50.0%'); // one of the two reviewed was wrong
  await page.goto('/people/quinn-demo');
  await expect(page.getByRole('main').getByRole('article')).toHaveCount(1); // the rejected draft published nothing
});

test('a refused fix shows a plain message and keeps what was typed', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'fix-me');
  const main = page.getByRole('main');
  await main.getByLabel('Person ID').fill('99999');
  await main.getByLabel('Note (optional)').fill('A note I typed.');
  await main.getByRole('button', { name: 'Save fix and publish' }).click();
  await expect(main.getByRole('alert')).toHaveText('No person has id 99999');
  await expect(main.getByLabel('Person ID')).toHaveValue('99999');
  await expect(main.getByLabel('Note (optional)')).toHaveValue('A note I typed.');

  // A fix that changes nothing is refused too.
  await page.reload();
  await main.getByRole('button', { name: 'Save fix and publish' }).click();
  await expect(main.getByRole('alert')).toContainText('changes nothing');
});

test('a fix the publish refuses (a three-sentence quote) shows the message and keeps the input', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'fix-me');
  const main = page.getByRole('main');
  const long = 'Demo one. Demo two. Demo three.';
  await main.getByLabel('Exact quote (at most 2 sentences)').fill(long);
  await main.getByLabel('Direction').selectOption('bearish');
  await main.getByRole('button', { name: 'Save fix and publish' }).click();
  await expect(main.getByRole('alert')).toHaveText('The excerpt has 3 sentences; at most 2 are allowed');
  await expect(main.getByLabel('Exact quote (at most 2 sentences)')).toHaveValue(long);
  await expect(main.getByLabel('Direction')).toHaveValue('bearish');
  await page.goto('/admin/review'); // nothing was written: the draft still waits
  await expect(row(page, /^tv 2026/)).toContainText('2 of 4');
});

test('a fix publishes the corrected draft and counts as wrong when a scored field changed', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'fix-me');
  const main = page.getByRole('main');
  await main.getByLabel('Direction').selectOption('bearish');
  await main.getByRole('button', { name: 'Save fix and publish' }).click();
  await expect(page.locator('blockquote')).toHaveText('Demo quote: review leave-me.');

  await page.goto('/people/quinn-demo');
  await expect(page.getByRole('main').getByRole('article', { name: /^Bearish on Demo Motors/ })).toBeVisible();
  await page.goto('/admin/review');
  await expect(row(page, /^tv 2026/)).toContainText('66.7%'); // two of the three reviewed were wrong
});

test('a server action called without a session does nothing', async ({ page }) => {
  await logIn(page);
  await openFirstDraft(page, 'leave-me');
  await page.context().clearCookies(); // the session ends while the page is open
  const refused = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/admin/review/'));
  await page.getByRole('button', { name: 'Reject' }).click();
  expect((await refused).status()).toBe(307); // the gate sends it to the login; the action never ran

  await logIn(page);
  await openJobDrafts(page);
  await expect(page.getByRole('main').getByRole('link', { name: /^Draft \d+:/ })).toHaveCount(1); // leave-me is still waiting
  await expect(row(page, /^tv 2026/)).toContainText('3 of 4');
});

test('judging the last sampled draft of a clean job publishes its unsampled drafts and the job shows as published', async ({ page }) => {
  await logIn(page);
  const clean = row(page, /^strategist 2025/);
  await expect(clean).toContainText('Waiting for review');
  await expect(clean).toContainText('0 of 1');
  await page.goto('/people/robin-demo');
  await expect(page.getByRole('main').getByRole('article')).toHaveCount(0);

  await page.goto('/admin/review');
  await page.getByRole('link', { name: /^Review drafts of strategist 2025/ }).click();
  await page.getByRole('main').getByRole('link', { name: /^Draft \d+:/ }).first().click(); // the sampled one comes first
  await expect(page.locator('blockquote')).toHaveText('Demo quote: review clean-sampled.');
  await page.getByRole('button', { name: 'Approve' }).click();

  // Nothing is left to review in the job, so the queue opens, and the job is closed.
  await expect(page).toHaveURL(/\/admin\/review$/);
  await expect(clean).toContainText('Published');
  await expect(clean).toContainText('1 of 1');
  await expect(clean).toContainText('0.0%');
  await expect(clean).toContainText('Nothing waiting');
  await page.goto('/people/robin-demo');
  await expect(page.getByRole('main').getByRole('article')).toHaveCount(3); // the approved draft and the two that were not sampled
});

test('logging out ends the session', async ({ page }) => {
  await logIn(page);
  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/admin\/login$/);
  await page.goto('/admin/review');
  await expect(page).toHaveURL(/\/admin\/login$/);
  await expect(page.getByRole('heading', { level: 1, name: 'Admin sign in' })).toBeVisible();
});

test('five wrong passwords lock one visitor out, even with the right password, and other visitors still sign in', async ({ browser, page }, testInfo) => {
  // A visitor with an address of its own, so the other tests' sign-ins do not count against it.
  const context = await browser.newContext({ baseURL: testInfo.project.use.baseURL, extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.9' } });
  const guesser = await context.newPage();
  await guesser.goto('/admin/login');
  for (let i = 0; i < 5; i++) {
    await guesser.getByLabel('Password').fill('not-the-password');
    await guesser.getByRole('button', { name: 'Sign in' }).click();
    await expect(guesser.getByRole('main').getByRole('alert')).toHaveText('That did not work. Check the password and try again.');
    await expect(guesser.getByRole('button', { name: 'Sign in' })).toBeEnabled();
  }
  await guesser.getByLabel('Password').fill(E2E_ADMIN_PASSWORD);
  await guesser.getByRole('button', { name: 'Sign in' }).click();
  await expect(guesser.getByRole('main').getByRole('alert')).toHaveText('Too many attempts. Try again in 15 minutes.');
  await expect(guesser).toHaveURL(/\/admin\/login$/);
  await context.close();
  // Someone else is not locked out.
  await logIn(page);
});
