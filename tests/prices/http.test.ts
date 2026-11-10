import { expect, test, vi } from 'vitest';
import { getBytes, getText, HttpError } from '../../src/prices/providers/http';

const url = 'https://example.test/file';
const noSleep = async () => {};

/** A fetch that never answers; it rejects only when its signal aborts (like the real fetch). */
const stall: typeof fetch = (_input, init) =>
  new Promise((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason));
  });

test('getText sends the given request headers and a timeout signal', async () => {
  const fetchFn = vi.fn<typeof fetch>(async () => new Response('ok'));
  const text = await getText('Test', url, 'file', {
    fetchFn,
    sleep: noSleep,
    headers: { 'User-Agent': 'dealflow-research/0.1' },
  });
  expect(text).toBe('ok');
  const init = fetchFn.mock.calls[0][1];
  expect(new Headers(init?.headers).get('user-agent')).toBe('dealflow-research/0.1');
  expect(init?.signal).toBeInstanceOf(AbortSignal);
});

test('getText waits as long as Retry-After says on 429, at most 60 seconds', async () => {
  const sleeps: number[] = [];
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } }))
    .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'Retry-After': '3600' } }))
    .mockResolvedValueOnce(new Response('slow down', { status: 429 }))
    .mockResolvedValueOnce(new Response('ok'));
  const sleep = async (ms: number) => {
    sleeps.push(ms);
  };
  expect(await getText('Test', url, 'file', { fetchFn, sleep })).toBe('ok');
  expect(sleeps).toEqual([7_000, 60_000, 4_000]); // no Retry-After on the third: the usual backoff
});

test('getText aborts a request that runs past the timeout and retries it', async () => {
  const fetchFn = vi.fn<typeof fetch>().mockImplementationOnce(stall).mockResolvedValueOnce(new Response('ok'));
  expect(await getText('Test', url, 'file', { fetchFn, sleep: noSleep, timeoutMs: 5 })).toBe('ok');
  expect(fetchFn).toHaveBeenCalledTimes(2);
});

test('getText gives up with a clear error when every attempt times out', async () => {
  const fetchFn = vi.fn<typeof fetch>(stall);
  await expect(getText('Test', url, 'file', { fetchFn, sleep: noSleep, timeoutMs: 5 })).rejects.toThrow(
    /Test request for file failed: timed out after 5 ms/,
  );
  expect(fetchFn).toHaveBeenCalledTimes(4);
});

test('a failed request throws an HttpError with the status of the last answer, and none when there was no answer', async () => {
  const gone = vi.fn<typeof fetch>(async () => new Response('Not Found', { status: 404 }));
  const notFound = await getBytes('Test', url, 'file', { fetchFn: gone, sleep: noSleep }).catch((err: unknown) => err);
  expect(notFound).toBeInstanceOf(HttpError);
  expect(notFound).toMatchObject({ status: 404, message: 'Test request for file failed: HTTP 404 Not Found' });
  expect(gone).toHaveBeenCalledTimes(1); // a 4xx is not retried

  const busy = vi.fn<typeof fetch>(async () => new Response('busy', { status: 503 }));
  const unavailable = await getText('Test', url, 'file', { fetchFn: busy, sleep: noSleep }).catch((err: unknown) => err);
  expect(unavailable).toMatchObject({ status: 503, message: 'Test request for file failed: HTTP 503 busy' });
  expect(busy).toHaveBeenCalledTimes(4);

  const offline = vi.fn<typeof fetch>(async () => {
    throw new TypeError('fetch failed');
  });
  const noAnswer = await getText('Test', url, 'file', { fetchFn: offline, sleep: noSleep }).catch((err: unknown) => err);
  expect(noAnswer).toBeInstanceOf(HttpError);
  expect(noAnswer).toMatchObject({ status: undefined, message: 'Test request for file failed: network error: fetch failed' });
});

test('getBytes returns the body as bytes', async () => {
  const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
  const fetchFn = vi.fn<typeof fetch>(async () => new Response(zipMagic));
  expect(await getBytes('Test', url, 'file', { fetchFn, sleep: noSleep })).toEqual(zipMagic);
});

test('getText can POST a form, such as a search, and retries it like a GET', async () => {
  const fetchFn = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response('busy', { status: 503 }))
    .mockResolvedValueOnce(new Response('results'));
  const body = new URLSearchParams({ FilingYear: '2014' });
  expect(await getText('Test', url, 'search', { fetchFn, sleep: noSleep, method: 'POST', body })).toBe('results');
  expect(fetchFn).toHaveBeenCalledTimes(2);
  for (const [, init] of fetchFn.mock.calls) {
    expect(init?.method).toBe('POST');
    expect(String(init?.body)).toBe('FilingYear=2014');
  }
});
