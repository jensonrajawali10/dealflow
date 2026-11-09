import { asc } from 'drizzle-orm';
import { afterEach, expect, it, vi } from 'vitest';
import type { Db } from '../../src/db/client';
import { source } from '../../src/db/schema';
import { checkLinks } from '../../src/jobs/check-links';
import { createTestDb } from '../helpers/db';

const noSleep = async () => {};

async function withSources(rows: { url: string; linkOk?: boolean; checkedAt?: Date }[]) {
  const db = await createTestDb();
  await db.insert(source).values(
    rows.map((r) => ({
      url: r.url,
      archivedUrl: `https://web.archive.org/web/20250110000000/${r.url}`,
      outlet: 'Example News',
      publishedAt: new Date('2025-01-10T00:00:00Z'),
      excerpt: 'Buy it.',
      linkOk: r.linkOk ?? true,
      checkedAt: r.checkedAt ?? null,
    })),
  );
  return db;
}

const sources = (db: Db) => db.select().from(source).orderBy(asc(source.id));

type Page = number | Error | { HEAD: number; GET: number } | { redirectTo: string };

/**
 * A fake web: each URL answers one status, a status per method, a redirect, or throws. Like fetch, it follows
 * redirects unless the request says `redirect: 'manual'`, and marks the final response `redirected`.
 */
function web(pages: Record<string, Page>) {
  return vi.fn<typeof fetch>(async (input, init) => {
    let url = String(input);
    let page = pages[url];
    let redirected = false;
    while (typeof page === 'object' && 'redirectTo' in page) {
      if (init?.redirect === 'manual') return new Response(null, { status: 301, headers: { Location: page.redirectTo } });
      url = page.redirectTo;
      page = pages[url];
      redirected = true;
    }
    if (page instanceof Error) throw page;
    const status = typeof page === 'number' ? page : page[init?.method as 'HEAD' | 'GET'];
    const res = new Response(null, { status });
    Object.defineProperties(res, { redirected: { value: redirected }, url: { value: url } });
    return res;
  });
}

const requests = (fetchImpl: ReturnType<typeof web>) => fetchImpl.mock.calls.map(([url, init]) => `${init?.method} ${url}`);

afterEach(() => {
  vi.restoreAllMocks();
});

it('checkLinks marks a 404 source link_ok = false and sets checked_at', async () => {
  const db = await withSources([
    { url: 'https://example.com/live' },
    { url: 'https://example.com/gone' },
    { url: 'https://example.com/deleted' },
  ]);
  const started = Date.now();
  const fetchImpl = web({ 'https://example.com/live': 200, 'https://example.com/gone': 404, 'https://example.com/deleted': 410 });

  expect(await checkLinks(db, fetchImpl, noSleep)).toEqual({ checked: 3, broken: 2 });
  const rows = await sources(db);
  expect(rows.map((r) => r.linkOk)).toEqual([true, false, false]);
  expect(rows.every((r) => r.checkedAt !== null && r.checkedAt.getTime() >= started)).toBe(true);
});

it('follows redirects and judges the final answer: 2xx is ok, even for a link that was broken before', async () => {
  const db = await withSources([
    { url: 'https://example.com/back', linkOk: false },
    { url: 'https://example.com/moved' },
    { url: 'https://example.com/renamed', linkOk: false },
  ]);
  const fetchImpl = web({
    'https://example.com/back': 200,
    'https://example.com/moved': { redirectTo: 'https://example.com/gone' },
    'https://example.com/gone': 404,
    'https://example.com/renamed': { redirectTo: 'https://example.com/new-home' },
    'https://example.com/new-home': 200,
  });

  expect(await checkLinks(db, fetchImpl, noSleep)).toEqual({ checked: 3, broken: 1 });
  expect((await sources(db)).map((r) => r.linkOk)).toEqual([true, false, true]); // a redirect to a 404 is broken
  expect(requests(fetchImpl)).toEqual([
    'HEAD https://example.com/back',
    'HEAD https://example.com/moved',
    'HEAD https://example.com/renamed',
  ]);
});

it('falls back to GET when HEAD is not allowed (405 or 501)', async () => {
  const db = await withSources([{ url: 'https://example.com/a' }, { url: 'https://example.com/b' }]);
  const fetchImpl = web({
    'https://example.com/a': { HEAD: 405, GET: 404 },
    'https://example.com/b': { HEAD: 501, GET: 200 },
  });

  expect(await checkLinks(db, fetchImpl, noSleep)).toEqual({ checked: 2, broken: 1 });
  expect(requests(fetchImpl)).toEqual([
    'HEAD https://example.com/a',
    'GET https://example.com/a',
    'HEAD https://example.com/b',
    'GET https://example.com/b',
  ]);
  expect((await sources(db)).map((r) => r.linkOk)).toEqual([false, true]);
});

it('leaves link_ok alone on other statuses, timeouts and network errors, but sets checked_at and logs them', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const db = await withSources([
    { url: 'https://example.com/forbidden' },
    { url: 'https://example.com/flaky', linkOk: false },
    { url: 'https://example.com/choices' },
    { url: 'https://example.com/slow' },
    { url: 'https://example.com/down' },
  ]);
  const fetchImpl = web({
    'https://example.com/forbidden': 403,
    'https://example.com/flaky': 500,
    'https://example.com/choices': 300, // a 3xx that fetch could not follow (no Location) is not a 2xx
    'https://example.com/slow': new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
    'https://example.com/down': new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND example.com') }),
  });

  expect(await checkLinks(db, fetchImpl, noSleep)).toEqual({ checked: 5, broken: 0 });
  const rows = await sources(db);
  expect(rows.map((r) => r.linkOk)).toEqual([true, false, true, true, true]);
  expect(rows.every((r) => r.checkedAt !== null)).toBe(true);
  expect(warn.mock.calls.map(([message]) => message)).toEqual([
    'Link check inconclusive for https://example.com/forbidden: HTTP 403',
    'Link check inconclusive for https://example.com/flaky: HTTP 500',
    'Link check inconclusive for https://example.com/choices: HTTP 300',
    'Link check inconclusive for https://example.com/slow: TimeoutError: The operation was aborted due to timeout',
    'Link check inconclusive for https://example.com/down: TypeError: fetch failed (getaddrinfo ENOTFOUND example.com)',
  ]);
});

it('sends the research User-Agent with a timeout, about one request per second, oldest check first', async () => {
  const db = await withSources([
    { url: 'https://example.com/checked-yesterday', checkedAt: new Date('2025-02-01T06:00:00Z') },
    { url: 'https://example.com/checked-last-week', checkedAt: new Date('2025-01-25T06:00:00Z') },
    { url: 'https://example.com/never-checked' },
    { url: 'https://example.com/head-refused' },
  ]);
  const fetchImpl = web({
    'https://example.com/checked-yesterday': 200,
    'https://example.com/checked-last-week': 200,
    'https://example.com/never-checked': 200,
    'https://example.com/head-refused': { HEAD: 405, GET: 200 },
  });
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});

  await checkLinks(db, fetchImpl, sleep);
  expect(requests(fetchImpl)).toEqual([
    'HEAD https://example.com/never-checked',
    'HEAD https://example.com/head-refused',
    'GET https://example.com/head-refused',
    'HEAD https://example.com/checked-last-week', // a run cut short resumes with the oldest check
    'HEAD https://example.com/checked-yesterday',
  ]);
  for (const [, init] of fetchImpl.mock.calls) {
    expect(new Headers(init?.headers).get('User-Agent')).toBe('dealflow-research/0.1');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  }
  expect(sleep.mock.calls).toEqual([[1000], [1000], [1000], [1000]]); // between requests, none before the first
});

it('requests a URL once when several sources share it', async () => {
  const filing = 'https://example.com/filings/20025207.pdf';
  const db = await withSources([{ url: filing }, { url: filing }, { url: 'https://example.com/live' }, { url: filing }]);
  const fetchImpl = web({ [filing]: 404, 'https://example.com/live': 200 });

  expect(await checkLinks(db, fetchImpl, noSleep)).toEqual({ checked: 4, broken: 3 });
  expect(requests(fetchImpl)).toEqual([`HEAD ${filing}`, 'HEAD https://example.com/live']);
  expect((await sources(db)).map((r) => r.linkOk)).toEqual([false, false, true, false]);
});
