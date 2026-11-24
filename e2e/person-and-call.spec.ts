import { expect, test, type Page } from '@playwright/test';

// Runs against the demo data from scripts/seed-demo.ts (see playwright.config.ts). Checks look inside the `main` landmark.

/** Opens a call's receipt from Dana Demo's person page by the call's headline; returns the receipt's main. */
async function openCall(page: Page, headline: string) {
  await page.goto('/people/dana-demo');
  await page.getByRole('main').getByRole('link', { name: headline }).first().click();
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: headline })).toBeVisible();
  return main;
}

test('person page shows CAGR tiles, growth chart and thread cards with source and archived links', async ({ page }) => {
  await page.goto('/people/dana-demo');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Dana Demo' })).toBeVisible();

  const tiles = main.getByRole('list', { name: 'Headline stats' });
  await expect(tiles.getByText('CAGR following their calls', { exact: true })).toBeVisible();
  await expect(tiles.getByText('S&P 500 CAGR, same dates', { exact: true })).toBeVisible();
  await expect(tiles.getByText('Gap', { exact: true })).toBeVisible();
  await expect(tiles.getByText(/^[+−]\d+\.\d%$/).first()).toBeVisible();
  await expect(main.getByRole('list', { name: 'More stats' })).toContainText('Hit rate');

  await expect(main.getByRole('img', { name: /^Growth of \$10,000/ })).toBeVisible();

  const motors = main.getByRole('region', { name: 'Demo Motors (DMOT)' });
  await expect(motors.getByRole('img', { name: /^Demo Motors price/ })).toBeVisible();
  const card = main.getByRole('article', { name: /^Bearish on Demo Foods/ });
  await expect(card.getByRole('link', { name: 'Source for Bearish on Demo Foods' })).toHaveAttribute(
    'href',
    /^https:\/\/example\.com\/demo\//,
  );
  await expect(card.getByRole('link', { name: 'Archived copy of Bearish on Demo Foods' })).toHaveAttribute(
    'href',
    /^https:\/\/web\.archive\.org\/web\/\d{14}\/https:\/\/example\.com\/demo\//,
  );
  await expect(card.getByText('Wrong under rule 1')).toBeVisible();

  // A reaffirm points at the call it reaffirms and shows that call's verdict (ruling R5d).
  const reaffirm = main.getByRole('article').filter({ hasText: 'Reaffirms the' });
  await expect(reaffirm.getByRole('link', { name: 'Jan 10, 2024 call' })).toBeVisible();
  await expect(reaffirm.getByText('Right', { exact: true })).toBeVisible();
});

test('call page shows "Wrong under rule 1" and the change log', async ({ page }) => {
  const main = await openCall(page, 'Bearish on Demo Foods');
  await expect(main.getByText('Wrong under rule 1').first()).toBeVisible(); // the receipt's badge comes first
  await expect(
    main.getByText('“Demo quote: sell Demo Foods before the next earnings report.”', { exact: true }),
  ).toBeVisible();
  await expect(main.getByRole('link', { name: 'Source for Bearish on Demo Foods' })).toBeVisible();
  await expect(main.getByRole('link', { name: 'Archived copy of Bearish on Demo Foods' })).toBeVisible();

  const context = main.getByRole('region', { name: 'For context' });
  await expect(context).toContainText('1 month after entry');
  await expect(context).toContainText('3 months after entry');

  const log = main.getByRole('region', { name: 'Change log' });
  await expect(log).toContainText('Quote');
  await expect(log).toContainText('Matched the quote to the show transcript.');
});

test('submitting a flag shows "Under review" on the call', async ({ page }) => {
  const main = await openCall(page, 'Bearish on Demo Motors');
  await expect(main.getByText('Under review')).toHaveCount(0);

  await main.getByLabel('Your email').fill('flagger@example.com');
  await main.getByLabel('What is wrong with this call?').fill('The quote is from a different show.');
  await main.getByRole('button', { name: 'Send flag' }).click();

  await expect(main.getByText('Thanks. A reviewer will check this call.')).toBeVisible();
  await expect(main.getByText('Under review')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('main').getByText('Under review')).toBeVisible();
  await expect(page.locator('body')).not.toContainText('flagger@example.com');
});

test('broken source link falls back to the archived copy', async ({ page }) => {
  const main = await openCall(page, 'Call on Demo Foods');
  await expect(main.getByText('The original link no longer works.')).toBeVisible();
  await expect(main.getByRole('link', { name: 'Archived copy of Call on Demo Foods' })).toHaveAttribute('href', /^https:\/\/web\.archive\.org\//);
  await expect(main.getByRole('link', { name: /^Source for/ })).toHaveCount(0);
  await expect(main.locator('a[href^="https://example.com/"]')).toHaveCount(0);
  await expect(main.getByText('Not scorable: vague').first()).toBeVisible();
});

test('person with no scorable calls shows "Not enough scored calls yet"', async ({ page }) => {
  await page.goto('/people/riley-demo');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Riley Demo' })).toBeVisible();
  await expect(main.getByText('Not enough scored calls yet')).toBeVisible();
  await expect(main.getByText('CAGR following their calls')).toHaveCount(0);
  await expect(main.getByRole('img', { name: /^Growth of \$10,000/ })).toHaveCount(0);
});

test('less than a year of calls shows the total return so far instead of a CAGR', async ({ page }) => {
  await page.goto('/people/sam-demo');
  const main = page.getByRole('main');
  await expect(main.getByText('Return following their calls')).toBeVisible();
  await expect(main.getByText(/less than a year of calls/i)).toBeVisible();
  await expect(main.getByText('CAGR following their calls')).toHaveCount(0);
});

test('unknown people and calls get a 404', async ({ page }) => {
  expect((await page.goto('/people/nobody-here'))?.status()).toBe(404);
  expect((await page.goto('/calls/999999'))?.status()).toBe(404);
  expect((await page.goto('/calls/not-a-number'))?.status()).toBe(404);
});

test('person and call pages fit a phone screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const overflow = () => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  await page.goto('/people/dana-demo');
  expect(await overflow()).toBeLessThanOrEqual(0);
  await openCall(page, 'Bearish on Demo Foods');
  expect(await overflow()).toBeLessThanOrEqual(0);
});

test('a call made after the latest close shows an entry-pending display, not a blank card', async ({ page }) => {
  await page.goto('/people/dana-demo');
  const card = page.getByRole('main').getByRole('article', { name: /^Bullish on Demo Foods/ });
  await expect(card.getByText('Open · entry pending')).toBeVisible();
  await expect(card.getByText('Entry is the close of the next trading day.')).toBeVisible();

  const main = await openCall(page, 'Bullish on Demo Foods');
  await expect(main.getByText('Open · entry pending')).toBeVisible();
  await expect(main.getByText('Entry is the close of the next trading day.')).toBeVisible();
  await expect(main.getByText('Nothing measured yet.')).toHaveCount(0);
});

test('a flag the server rejects keeps what the person typed', async ({ page }) => {
  const main = await openCall(page, 'Bullish on Demo Foods');
  const reason = 'The date in the quote is wrong.';
  await main.getByLabel('Your email').fill('a@b'); // passes the browser's check, fails the server's
  await main.getByLabel('What is wrong with this call?').fill(reason);
  await main.getByRole('button', { name: 'Send flag' }).click();
  await expect(main.getByRole('alert')).toBeVisible();
  await expect(main.getByLabel('Your email')).toHaveValue('a@b');
  await expect(main.getByLabel('What is wrong with this call?')).toHaveValue(reason);
});

test('a fourth flag on one call is not stored and says the call is already under review', async ({ browser }) => {
  // A visitor of its own, so these flags do not count against the one the other tests share.
  const context = await browser.newContext({ extraHTTPHeaders: { 'x-forwarded-for': '203.0.113.20' } });
  const page = await context.newPage();
  const main = await openCall(page, 'Bullish on Demo Foods');
  for (let i = 1; i <= 3; i++) {
    await main.getByLabel('Your email').fill(`reader${i}@example.com`);
    await main.getByLabel('What is wrong with this call?').fill(`The entry date is wrong (${i}).`);
    await main.getByRole('button', { name: 'Send flag' }).click();
    await expect(main.getByText('Thanks. A reviewer will check this call.')).toBeVisible();
    await page.reload();
  }
  await main.getByLabel('Your email').fill('reader4@example.com');
  await main.getByLabel('What is wrong with this call?').fill('The entry date is wrong (4).');
  await main.getByRole('button', { name: 'Send flag' }).click();
  await expect(main.getByText('This call is already under review. Thank you.')).toBeVisible();
  await page.reload();
  await expect(main.getByText('Under review')).toBeVisible();
  await context.close();
});
