import { expect, test } from '@playwright/test';

// Runs against the demo data from scripts/seed-demo.ts (see playwright.config.ts). Checks look inside the `main`
// landmark. Demo people: Dana (TV, over a year of calls), Sam (strategist, under a year), Riley (nothing scorable),
// Morgan and Jordan (TV, eligible for the boards), Casey (CEO, eligible). The strategist and Congress boards are empty.

const overflow = (page: import('@playwright/test').Page) =>
  page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);

test('home explains the site and links to every board, the methodology and the latest calls', async ({ page }) => {
  await page.goto('/');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toBeVisible();
  for (const [name, href] of [
    ['Overall', '/leaderboards/overall'],
    ['TV pundits', '/leaderboards/tv'],
    ['Strategists', '/leaderboards/strategist'],
    ['Congress', '/leaderboards/congress'],
    ['CEOs', '/leaderboards/ceo'],
    ['Compare two people', '/compare'],
    ['How the scores work', '/methodology'],
  ]) {
    await expect(main.getByRole('link', { name, exact: true })).toHaveAttribute('href', href);
  }
  const latest = main.getByRole('region', { name: 'Latest calls' });
  await expect(latest.getByRole('listitem').first()).toBeVisible();
  await expect(latest.getByRole('link').first()).toHaveAttribute('href', /^\/calls\/\d+$/);
  await expect(page.locator('img[src*="next.svg"]')).toHaveCount(0);
});

test('an empty board says no one has enough scored calls yet', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('main').getByRole('link', { name: 'Congress', exact: true }).click();
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Congress' })).toBeVisible();
  await expect(main.getByText('No one has enough scored calls yet')).toBeVisible();

  // Strategists exist, but none clears the minimums.
  await page.goto('/leaderboards/strategist');
  await expect(page.getByRole('main').getByText('No one has enough scored calls yet')).toBeVisible();
  await expect(page.getByRole('main').getByText('Sam Demo')).toHaveCount(0);
});

test('the overall board ranks eligible people by gap and leaves out CEOs and ineligible people', async ({ page }) => {
  await page.goto('/leaderboards/overall');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Overall' })).toBeVisible();
  const rows = main.getByRole('list', { name: 'Ranking' }).getByRole('listitem');
  await expect(rows).toHaveCount(2);
  const gaps: number[] = [];
  for (const [i, rank] of [1, 2].entries()) {
    const row = rows.nth(i);
    await expect(row.getByLabel(`Rank ${rank}`)).toHaveText(String(rank));
    await expect(row).toContainText('Gap');
    await expect(row).toContainText('S&P 500');
    await expect(row).toContainText('Hit rate');
    const [, sign, points] = ((await row.textContent()) ?? '').match(/([+−])(\d+\.\d) pts a year/) ?? [];
    expect(points).toBeDefined();
    gaps.push(sign === '−' ? -Number(points) : Number(points));
  }
  expect(gaps[0]).toBeGreaterThan(gaps[1]); // rank 1 has the larger gap
  expect(await rows.getByRole('heading', { level: 2 }).allTextContents()).toEqual(
    expect.arrayContaining(['Morgan Demo', 'Jordan Demo']),
  );
  await expect(main.getByText('Dana Demo')).toHaveCount(0); // too few calls
  await expect(main.getByText('Casey Demo')).toHaveCount(0); // CEOs have their own board
  await expect(main.getByText('No one has enough scored calls yet')).toHaveCount(0);

  await page.goto('/leaderboards/tv');
  await expect(page.getByRole('main').getByRole('link', { name: 'Morgan Demo' })).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Jordan Demo' })).toBeVisible();
});

test('the CEO board ranks by the lower bound on hit rate', async ({ page }) => {
  await page.goto('/leaderboards/ceo');
  const main = page.getByRole('main');
  const row = main.getByRole('list', { name: 'Ranking' }).getByRole('listitem').first();
  await expect(row.getByRole('link', { name: 'Casey Demo' })).toHaveAttribute('href', '/people/casey-demo');
  await expect(row).toContainText('95% lower bound');
  await expect(row).toContainText('14 of 20 resolved claims');
  await expect(main.getByText(/lower bound/i).first()).toBeVisible();
});

test('compare shows two people side by side with growth rate, gap and hit rate', async ({ page }) => {
  await page.goto('/compare?a=dana-demo&b=morgan-demo');
  const main = page.getByRole('main');
  const table = main.getByRole('table');
  await expect(table.getByRole('columnheader', { name: /Dana Demo/ })).toBeVisible();
  await expect(table.getByRole('columnheader', { name: /Morgan Demo/ })).toBeVisible();
  for (const label of ['Yearly growth rate', 'S&P 500 yearly rate, same dates', 'Gap', 'Hit rate', 'Scored calls', 'Closed calls']) {
    await expect(table.getByRole('rowheader', { name: label, exact: true })).toBeVisible();
  }
  const gap = table.getByRole('row', { name: /^Gap/ });
  await expect(gap.getByRole('cell').first()).toContainText(/[+−]\d+\.\d pts a year/);
  await expect(gap.getByRole('cell').nth(1)).toContainText(/[+−]\d+\.\d pts a year/);
  await expect(table.getByRole('row', { name: /^Yearly growth rate/ }).getByRole('cell').first()).toContainText(/[+−]\d+\.\d%/);
  await expect(main.getByRole('link', { name: 'Dana Demo' })).toHaveAttribute('href', '/people/dana-demo');
});

test('compare shows no yearly rate for someone with under a year of calls', async ({ page }) => {
  await page.goto('/compare?a=dana-demo&b=sam-demo');
  const table = page.getByRole('main').getByRole('table');
  const growth = table.getByRole('row', { name: /^Yearly growth rate/ });
  await expect(growth.getByRole('cell').nth(1)).toContainText('Needs a year of calls');
  await expect(table.getByRole('row', { name: /^Gap/ }).getByRole('cell').nth(1)).toContainText('Needs a year of calls');
});

test('compare with a missing or unknown person shows a picker and a clear message, not an error', async ({ page }) => {
  for (const url of ['/compare?a=dana-demo', '/compare?a=dana-demo&b=nobody-here', '/compare?a=x&a=y&b=']) {
    const response = await page.goto(url);
    expect(response?.status()).toBe(200);
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { level: 1, name: 'Compare two people' })).toBeVisible();
    await expect(main.getByLabel('First person')).toBeVisible();
    await expect(main.getByLabel('Second person')).toBeVisible();
    await expect(main.getByRole('table')).toHaveCount(0);
    await expect(main.getByRole('alert')).toBeVisible();
  }
  await page.goto('/compare');
  expect(await page.getByRole('main').getByLabel('First person').count()).toBe(1);
  await expect(page.getByRole('main').getByRole('alert')).toHaveCount(0); // nothing chosen yet, nothing to complain about
  await page.goto('/compare?a=dana-demo&b=nobody-here');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('second person was not found');
  await page.goto('/compare?a=dana-demo&b=dana-demo');
  await expect(page.getByRole('main').getByRole('alert')).toContainText('two different people');
});

test('the compare picker compares the two people chosen', async ({ page }) => {
  await page.goto('/compare');
  const main = page.getByRole('main');
  await main.getByLabel('First person').selectOption({ label: 'Morgan Demo (TV pundit)' });
  await main.getByLabel('Second person').selectOption({ label: 'Sam Demo (Strategist)' });
  await main.getByRole('button', { name: 'Compare' }).click();
  await expect(page).toHaveURL(/\/compare\?a=morgan-demo&b=sam-demo$/);
  await expect(main.getByRole('table').getByRole('columnheader', { name: /Sam Demo/ })).toBeVisible();
});

test('an asset page lists every call on the asset with person, verdict and returns, newest first', async ({ page }) => {
  await page.goto('/people/dana-demo');
  await page.getByRole('main').getByRole('region', { name: 'Demo Motors (DMOT)' }).getByRole('link', { name: 'Demo Motors (DMOT)' }).click();
  await expect(page).toHaveURL(/\/assets\/\d+$/);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'Demo Motors (DMOT)' })).toBeVisible();

  const cards = main.getByRole('list', { name: 'Calls on this asset' }).getByRole('article');
  expect(await cards.count()).toBeGreaterThan(10); // Dana's calls and Morgan's 21 alternating calls
  await expect(cards.first().getByRole('link', { name: /Demo$/ })).toBeVisible(); // who made it
  await expect(main.getByRole('link', { name: 'Morgan Demo' }).first()).toHaveAttribute('href', '/people/morgan-demo');
  await expect(main.getByRole('link', { name: 'Dana Demo' }).first()).toHaveAttribute('href', '/people/dana-demo');
  await expect(main.getByText('Wrong under rule 1').first()).toBeVisible();
  await expect(main.getByText('Right', { exact: true }).first()).toBeVisible();
  await expect(main.getByText('S&P 500').first()).toBeVisible();
  await expect(main.getByText('Difference').first()).toBeVisible();

  const dates = await cards.locator('time').evaluateAll((els) => els.map((e) => e.getAttribute('datetime')!));
  expect(dates.length).toBeGreaterThan(10);
  expect(dates).toEqual([...dates].sort().reverse());
});

test('the methodology page states rules 1 to 4, the method, the minimums and the Stock X example', async ({ page }) => {
  await page.goto('/methodology');
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1, name: 'How the scores work' })).toBeVisible();
  for (const rule of ['Rule 1', 'Rule 2', 'Rule 3', 'Rule 4']) {
    await expect(main.getByRole('heading', { name: new RegExp(`^${rule}:`) })).toBeVisible();
  }
  await expect(main.getByText('at least 20 closed calls spanning at least 2 years')).toBeVisible();
  await expect(main.getByText('at least 20 resolved claims')).toBeVisible();
  await expect(main.getByText(/no trading costs/i)).toBeVisible();
  await expect(main.getByRole('heading', { name: /Stock X/ })).toBeVisible();
  await expect(main.getByText(/still a buy/i)).toBeVisible();
  await expect(main.getByText(/stock split/i)).toBeVisible();
  await expect(main.getByText(/official House and Senate disclosures/)).toBeVisible();
  await expect(main.getByText(/after a year of calls/i)).toBeVisible();
});

test('unknown boards, assets and bad ids get a real 404', async ({ page }) => {
  for (const url of ['/leaderboards/nope', '/leaderboards/TV', '/assets/999999', '/assets/abc', '/assets/0', '/assets/1.5']) {
    expect((await page.goto(url))?.status(), url).toBe(404);
  }
});

test('the new pages fit a phone screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  for (const url of [
    '/',
    '/leaderboards/overall',
    '/leaderboards/ceo',
    '/leaderboards/congress',
    '/compare?a=dana-demo&b=morgan-demo',
    '/compare?a=dana-demo&b=sam-demo',
    '/compare',
    '/methodology',
  ]) {
    await page.goto(url);
    expect(await overflow(page), url).toBeLessThanOrEqual(0);
  }
  await page.goto('/people/dana-demo');
  await page.getByRole('main').getByRole('region', { name: 'Demo Motors (DMOT)' }).getByRole('link', { name: 'Demo Motors (DMOT)' }).click();
  expect(await overflow(page)).toBeLessThanOrEqual(0);
});
