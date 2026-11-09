import { expect, it, vi } from 'vitest';
import { archiveUrl } from '../../src/core/archive';

const PAGE = 'https://example.com/markets/recap?id=7';
const SNAPSHOT = 'https://web.archive.org/web/20250110153000/https://example.com/markets/recap?id=7';
const noSleep = async () => {};

/** What Save Page Now answers once the capture is done. */
const saved = () =>
  new Response('<html>archived page</html>', {
    status: 200,
    headers: { 'Content-Location': '/web/20250110153000/https://example.com/markets/recap?id=7' },
  });

it('archiveUrl returns the snapshot URL from the Save Page Now response', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => saved());
  expect(await archiveUrl(PAGE, fetchImpl, noSleep)).toBe(SNAPSHOT);
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url, init] = fetchImpl.mock.calls[0];
  expect(String(url)).toBe(`https://web.archive.org/save/${PAGE}`);
  expect(new Headers(init?.headers).get('User-Agent')).toBe('dealflow-research/0.1');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
});

it('takes the snapshot from the final URL when Save Page Now redirects to it', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => {
    const res = new Response('<html>archived page</html>', { status: 200 });
    Object.defineProperty(res, 'url', { value: SNAPSHOT });
    return res;
  });
  expect(await archiveUrl(PAGE, fetchImpl, noSleep)).toBe(SNAPSHOT);
});

it('retries 429, 5xx, network errors and pending captures 3 times with growing backoff', async () => {
  const fetchImpl = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('Too many requests', { status: 429 }))
    .mockRejectedValueOnce(new TypeError('fetch failed'))
    .mockResolvedValueOnce(new Response('<html>Saving page...</html>', { status: 200 })) // capture still running
    .mockResolvedValueOnce(saved());
  const sleep = vi.fn<(ms: number) => Promise<void>>(async () => {});
  expect(await archiveUrl(PAGE, fetchImpl, sleep)).toBe(SNAPSHOT);
  expect(fetchImpl).toHaveBeenCalledTimes(4);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([5_000, 10_000, 20_000]);
});

it('gives up after 3 retries with a clear error', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('Service unavailable', { status: 503 }));
  await expect(archiveUrl(PAGE, fetchImpl, noSleep)).rejects.toThrow(
    `Save Page Now failed for ${PAGE}: HTTP 503 Service unavailable`,
  );
  expect(fetchImpl).toHaveBeenCalledTimes(4);
});

it('does not retry a refusal such as 403', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => new Response('Blocked by robots.txt', { status: 403 }));
  await expect(archiveUrl(PAGE, fetchImpl, noSleep)).rejects.toThrow('HTTP 403 Blocked by robots.txt');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
});
