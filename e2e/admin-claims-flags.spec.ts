import { expect, test, type Page } from '@playwright/test';
import { E2E_ADMIN_PASSWORD } from './admin-env';

// Runs against Avery Demo's claims and flags from scripts/seed-demo.ts (seedAdminWork): two claims past their deadline
// with no result, one claim still before its deadline, and flags on three other claims (two open, one dismissed).
// The tests decide those claims and flags as they go, so they run in order.
test.describe.configure({ mode: 'serial' });

const PAST_EARLY = 'Demo Foods will cut its debt in half by the end of June 2025.';
const PAST_LATE = 'Demo Foods will open its second plant by the end of September 2025.';
const FUTURE = 'Demo Foods will be in every state by the end of 2035.';
const DISMISS_REASON = 'The quote is from a different company.';
const UPHOLD_REASON = 'The deadline in the quote is later than the one shown.';

async function logIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Password').fill(E2E_ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/admin\/review$/);
}

/** The list entry on an admin page that contains `text`. */
const entry = (page: Page, text: string) => page.getByRole('main').getByRole('listitem').filter({ hasText: text });

/** The public call page behind an entry's or a flag page's "Call page" link. */
async function callPath(scope: ReturnType<Page['getByRole']>): Promise<string> {
  const href = await scope.getByRole('link', { name: 'Call page' }).getAttribute('href');
  expect(href).toMatch(/^\/calls\/\d+$/);
  return href!;
}

test('the claims and flags pages redirect to the login without a session', async ({ page }) => {
  for (const path of ['/admin/claims', '/admin/flags', '/admin/flags/1']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
  }
});

test('the claims page lists claims past their deadline, oldest deadline first', async ({ page }) => {
  await logIn(page);
  await page.getByRole('navigation', { name: 'Admin pages' }).getByRole('link', { name: 'Claims to resolve' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Claims to resolve' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Admin pages' }).getByRole('link', { name: 'Claims to resolve' })).toHaveAttribute('aria-current', 'page');

  // The seed stores the later deadline first: the page sorts by deadline.
  const averys = (await page.getByRole('main').getByRole('heading', { level: 2 }).allTextContents()).filter((t) => t.startsWith('Avery Demo:'));
  expect(averys).toEqual([`Avery Demo: ${PAST_EARLY}`, `Avery Demo: ${PAST_LATE}`]);
  // A claim still before its deadline is not waiting for a result.
  await expect(page.getByRole('main')).not.toContainText(FUTURE);

  const early = entry(page, PAST_EARLY);
  await expect(early).toContainText('Deadline 2025-06-30');
  await expect(early).toContainText('Resolution test: Demo Foods reports total debt at or below half of the January 2025 figure');
  await expect(early.getByRole('link', { name: 'Source page' })).toHaveAttribute('href', 'https://example.com/demo/avery-demo/past-early');
  await page.screenshot({ path: 'test-results/admin-pages/claims.png', fullPage: true });
});

test('resolving a claim needs a reason, puts it in the public change log and takes the claim off the list', async ({ page }) => {
  await logIn(page);
  await page.goto('/admin/claims');
  const early = entry(page, PAST_EARLY);
  const earlyCall = await callPath(early);

  await early.getByRole('button', { name: 'True: it was kept' }).click();
  await expect(early.getByRole('alert')).toHaveText('Write a note.');
  await expect(entry(page, PAST_EARLY)).toHaveCount(1);

  await early.getByLabel('Reason (shown in the public change log)').fill('Debt was halved, per the June 2025 filing.');
  await early.getByRole('button', { name: 'True: it was kept' }).click();
  await expect(entry(page, PAST_EARLY)).toHaveCount(0);
  await expect(page).toHaveURL(/\/admin\/claims$/);

  const late = entry(page, PAST_LATE);
  await late.getByLabel('Reason (shown in the public change log)').fill('The second plant had not opened by the deadline.');
  await late.getByRole('button', { name: 'False: it was missed' }).click();
  await expect(entry(page, PAST_LATE)).toHaveCount(0);

  await page.goto(earlyCall);
  await expect(page.getByRole('main').getByRole('region', { name: 'Change log' })).toContainText('Debt was halved, per the June 2025 filing.');
});

test('the flags page lists open flags with the reader\'s reason, and leaves out decided ones', async ({ page }) => {
  await logIn(page);
  await page.getByRole('navigation', { name: 'Admin pages' }).getByRole('link', { name: 'Flags' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Flags' })).toBeVisible();

  const first = entry(page, DISMISS_REASON);
  await expect(first.getByRole('link', { name: /^Flag \d+: Avery Demo, claim$/ })).toBeVisible();
  await expect(first).toContainText('Demo Foods will double its menu by the middle of 2035.');
  await expect(first).toContainText('From reader@example.com');
  await expect(entry(page, UPHOLD_REASON)).toContainText('From no email given');
  await expect(page.getByRole('main')).not.toContainText('Already checked.');
  await page.screenshot({ path: 'test-results/admin-pages/flags.png', fullPage: true });
});

test('dismissing a flag needs a reason and clears "Under review" on the call', async ({ page }) => {
  await logIn(page);
  await page.goto('/admin/flags');
  await entry(page, DISMISS_REASON).getByRole('link', { name: /^Flag \d+:/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: /^Flag \d+$/ })).toBeVisible();
  const flagUrl = page.url();
  const main = page.getByRole('main');
  await expect(main.locator('blockquote')).toHaveText('Demo quote: Demo Foods will double its menu by the middle of 2035.');
  await expect(main).toContainText(DISMISS_REASON);
  await expect(main).toContainText('From reader@example.com');
  await page.screenshot({ path: 'test-results/admin-pages/flag.png', fullPage: true });
  const call = await callPath(main);

  // The public call page shows the flag, never who sent it.
  await page.goto(call);
  await expect(page.getByRole('main').getByText('Under review')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('reader@example.com');

  await page.goto(flagUrl);
  await main.getByRole('button', { name: 'Dismiss the flag' }).click();
  await expect(main.getByRole('alert')).toHaveText('Write a reason.');
  await main.getByLabel('Why the call stays as it is').fill('The quote matches the company release.');
  await main.getByRole('button', { name: 'Dismiss the flag' }).click();
  await expect(page).toHaveURL(/\/admin\/flags$/);
  await expect(entry(page, DISMISS_REASON)).toHaveCount(0);

  await page.goto(call);
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  await expect(page.getByRole('main').getByText('Under review')).toHaveCount(0);

  // The decided flag keeps its decision and offers no forms.
  await page.goto(flagUrl);
  await expect(main).toContainText(/This flag was dismissed on \d{4}-\d{2}-\d{2}: The quote matches the company release\./);
  await expect(main.getByRole('button', { name: 'Dismiss the flag' })).toHaveCount(0);
});

test('upholding a flag corrects the call and logs the reason publicly; a correction that changes nothing is refused', async ({ page }) => {
  await logIn(page);
  await page.goto('/admin/flags');
  await entry(page, UPHOLD_REASON).getByRole('link', { name: /^Flag \d+:/ }).click();
  const main = page.getByRole('main');
  await expect(main.getByLabel('Deadline', { exact: true })).toHaveValue('2035-09-30');
  const call = await callPath(main);
  const upheldId = Number(/\/admin\/flags\/(\d+)$/.exec(page.url())![1]);

  const why = main.getByLabel('What was wrong (shown in the public change log)');
  await why.fill('The quote says the end of December 2035.');
  await main.getByRole('button', { name: 'Uphold the flag and correct the call' }).click();
  await expect(main.getByRole('alert')).toHaveText('That changes nothing. Upholding a flag means correcting something on the call.');
  await expect(why).toHaveValue('The quote says the end of December 2035.');

  await main.getByLabel('Deadline', { exact: true }).fill('2035-12-31');
  await main.getByRole('button', { name: 'Uphold the flag and correct the call' }).click();
  await expect(page).toHaveURL(/\/admin\/flags$/);
  await expect(entry(page, UPHOLD_REASON)).toHaveCount(0);

  await page.goto(call);
  const log = page.getByRole('main').getByRole('region', { name: 'Change log' });
  await expect(log).toContainText('Deadline');
  await expect(log).toContainText('The quote says the end of December 2035.');
  await expect(page.getByRole('main').getByText('Under review')).toHaveCount(0);

  // The flag the seed stored as already dismissed comes right after the two open ones.
  await page.goto(`/admin/flags/${upheldId + 1}`);
  await expect(main).toContainText('This flag was dismissed on 2026-10-20: The call is right.');
  await expect(main.getByRole('button', { name: 'Uphold the flag and correct the call' })).toHaveCount(0);
});

test('unknown flags get a 404', async ({ page }) => {
  await logIn(page);
  for (const path of ['/admin/flags/999999', '/admin/flags/abc']) {
    const res = await page.goto(path);
    expect(res?.status()).toBe(404);
  }
});
