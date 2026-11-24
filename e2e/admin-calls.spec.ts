import { expect, test, type Browser, type Page } from '@playwright/test';
import { E2E_ADMIN_PASSWORD } from './admin-env';

// Takes one demo call down and puts it back: Sam Demo's year-end target (scripts/seed-demo.ts, call "samLate"), which no
// other test reads. The steps depend on each other, so they run in order, and the last one puts the call back.
test.describe.configure({ mode: 'serial' });

const HEADLINE = /^Target 6,300 for Demo 500 index/;
const QUOTE = 'Demo quote: our year-end target for the Demo 500 is 6,300.';
const REASON = 'The quote is from a different strategist.';
const BACK_REASON = 'The source confirms the quote after all.';

let callPath = '';

/** Puts the demo call back if a failed test left it down, so the rest of the suite sees it as the seed made it. */
test.afterAll(async ({ browser }: { browser: Browser }) => {
  if (callPath === '') return;
  const page = await browser.newPage();
  try {
    await logIn(page);
    await page.goto(`/admin${callPath}`);
    const putBack = page.getByRole('button', { name: 'Put this call back' });
    if (await putBack.isVisible()) {
      await page.getByLabel(/^Why it is going back/).fill('Clean-up after the browser test.');
      await putBack.click();
      await expect(page).toHaveURL(/[?]result=up$/);
    }
  } finally {
    await page.close();
  }
});

async function logIn(page: Page) {
  await page.goto('/admin/login');
  await page.getByLabel('Password').fill(E2E_ADMIN_PASSWORD);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page).toHaveURL(/\/admin\/review$/);
}

/** The call's public page as the server sends it, before any script runs: nothing hidden in the markup or the data. */
async function rawHtml(page: Page): Promise<string> {
  return (await page.request.get(callPath)).text();
}

test('the calls pages redirect to the login without a session', async ({ page }) => {
  for (const path of ['/admin/calls', '/admin/calls/1']) {
    await page.goto(path);
    await expect(page).toHaveURL(/\/admin\/login$/);
  }
});

test('the call is public: on its person page and the home page, with its quote and source', async ({ page }) => {
  await page.goto('/people/sam-demo');
  const href = await page.getByRole('main').getByRole('link', { name: HEADLINE }).first().getAttribute('href');
  expect(href).toMatch(/^\/calls\/\d+$/);
  callPath = href!;

  await page.goto('/');
  await expect(page.getByRole('main').locator(`a[href="${callPath}"]`)).toHaveCount(1);
  await page.goto(callPath);
  const main = page.getByRole('main');
  await expect(main.getByText(QUOTE)).toBeVisible();
  await expect(main.getByRole('link', { name: /^Source for/ })).toBeVisible();
  await expect(main.getByText('Sam Demo')).toBeVisible();
});

test('find the call by its public address on the Calls page, and take it down with a reason', async ({ page }) => {
  await logIn(page);
  await page.getByRole('navigation', { name: 'Admin pages' }).getByRole('link', { name: 'Calls' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Calls' })).toBeVisible();
  const main = page.getByRole('main');
  await expect(main.getByText('No call is taken down.')).toBeVisible();

  await main.getByLabel('Call number or call address').fill('the strategist one');
  await main.getByRole('button', { name: 'Find the call' }).click();
  await expect(main.getByRole('alert')).toContainText('Type a call number');
  await main.getByLabel('Call number or call address').fill(`http://localhost:3100${callPath}`);
  await main.getByRole('button', { name: 'Find the call' }).click();
  await expect(page).toHaveURL(new RegExp(`/admin/calls/${callPath.split('/').pop()}$`));
  const adminPath = new URL(page.url()).pathname;
  await expect(main.locator('blockquote')).toHaveText(QUOTE);
  await expect(main.getByText('State: published')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Source page' })).toHaveAttribute('href', /^https:\/\/example\.com\/demo\//);
  await page.screenshot({ path: 'test-results/admin-pages/call.png', fullPage: true });

  await main.getByRole('button', { name: 'Take this call down' }).click();
  await expect(main.getByRole('alert')).toContainText('reason');
  await expect(main.getByText('State: published')).toBeVisible();

  await main.getByLabel('Reason (shown publicly on the call page)').fill(REASON);
  await main.getByRole('button', { name: 'Take this call down' }).click();
  await expect(page).toHaveURL(new RegExp(`${adminPath}\\?result=down$`));
  await expect(main.getByRole('status')).toContainText('The call is taken down.');
  await expect(main.getByRole('status')).toContainText('next nightly scoring run');
  await expect(main.getByText(/State: taken down on /)).toBeVisible();
  await expect(main.getByRole('button', { name: 'Put this call back' })).toBeVisible();
  await expect(main.getByRole('button', { name: 'Take this call down' })).toHaveCount(0);

  await page.goto('/admin/calls');
  const listed = main.getByRole('listitem').filter({ hasText: REASON });
  await expect(listed).toHaveCount(1);
  await expect(listed).toContainText('Sam Demo');
});

test('its public page shows only the notice, with noindex, and the call is gone from the lists', async ({ page }) => {
  const response = await page.goto(callPath);
  expect(response?.status()).toBe(200);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'This call was taken down' })).toBeVisible();
  await expect(main).toContainText(/Taken down by the reviewer on [A-Z][a-z]{2} \d{1,2}, \d{4}\./);
  await expect(main).toContainText(REASON);
  await expect(page).toHaveTitle(/^This call was taken down/);
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /noindex/);
  for (const gone of [QUOTE, 'Sam Demo', 'Demo 500', 'Strategist']) await expect(page.locator('body')).not.toContainText(gone);
  await expect(page.locator('a[href^="https://"]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: /flag/i })).toHaveCount(0);

  // Nothing of the call in the markup or the data the server sends to the browser, either.
  const html = await rawHtml(page);
  for (const gone of ['our year-end target', 'Sam Demo', 'sam-demo', 'Demo 500', 'example.com/demo', 'web.archive.org', '6300', '6,300']) {
    expect(html).not.toContain(gone);
  }
  await page.screenshot({ path: 'test-results/admin-pages/taken-down.png', fullPage: true });

  await page.goto('/people/sam-demo');
  await expect(page.getByRole('main').getByRole('heading', { level: 1, name: 'Sam Demo' })).toBeVisible();
  await expect(page.locator(`a[href="${callPath}"]`)).toHaveCount(0);
  await expect(page.getByRole('main')).not.toContainText('Target 6,300');
  await page.goto('/');
  await expect(page.locator(`a[href="${callPath}"]`)).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('link', { name: /^Target 6,300/ })).toHaveCount(0);
});

test('putting it back needs a reason and returns the call to its person page', async ({ page }) => {
  await logIn(page);
  await page.goto(`/admin${callPath}`);
  const main = page.getByRole('main');
  await expect(main).toContainText(REASON);
  await main.getByRole('button', { name: 'Put this call back' }).click();
  await expect(main.getByRole('alert')).toContainText('reason');
  await main.getByLabel(/^Why it is going back/).fill(BACK_REASON);
  await main.getByRole('button', { name: 'Put this call back' }).click();
  await expect(page).toHaveURL(/\?result=up$/);
  await expect(main.getByRole('status')).toContainText('The call is back on the site.');
  await expect(main.getByText('State: published')).toBeVisible();
  // A made-up result word shows nothing, not a property of every object.
  await page.goto(`/admin${callPath}?result=constructor`);
  await expect(main.getByRole('status')).toHaveCount(0);

  await page.goto(callPath);
  await expect(page.getByRole('main').getByText(QUOTE)).toBeVisible();
  const log = page.getByRole('main').getByRole('region', { name: 'Change log' });
  await expect(log).toContainText('Taken down');
  await expect(log).toContainText(REASON);
  await expect(log).toContainText(BACK_REASON);
  await page.goto('/people/sam-demo');
  await expect(page.getByRole('main').locator(`a[href="${callPath}"]`).first()).toBeVisible();
  await page.goto('/admin/calls');
  await expect(page.getByRole('main').getByText('No call is taken down.')).toBeVisible();
});
