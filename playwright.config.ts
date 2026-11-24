import { defineConfig, devices } from '@playwright/test';
import { E2E_ADMIN_PASSWORD, E2E_SESSION_SECRET } from './e2e/admin-env';

// E2E_PORT lets two checkouts (git worktrees) run their browser tests at the same time without sharing a port.
const PORT = Number(process.env.E2E_PORT ?? 3100);

/**
 * End-to-end tests run against `next dev` on its own PGlite folder, filled with made-up demo data. The server
 * command reloads that data on every run (seed-demo --fresh), so a flag one run submits never leaks into the next.
 */
export default defineConfig({
  testDir: './e2e',
  workers: 1, // the tests share one demo database
  timeout: 60_000, // the dev server compiles each page on its first visit
  expect: { timeout: 15_000 },
  reporter: 'list',
  use: { baseURL: `http://localhost:${PORT}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: `npx tsx scripts/seed-demo.ts --fresh && npx next dev --port ${PORT}`,
    url: `http://localhost:${PORT}`,
    // Made-up values for the admin pages: they exist only here, for this test server.
    env: {
      DATABASE_URL: 'pglite:.pglite-e2e',
      ADMIN_PASSWORD: E2E_ADMIN_PASSWORD,
      SESSION_SECRET: E2E_SESSION_SECRET,
    },
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
