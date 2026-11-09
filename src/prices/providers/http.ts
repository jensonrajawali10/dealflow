import type { HttpDeps } from './types';

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;
const MAX_RETRY_AFTER_MS = 60_000;
const DEFAULT_TIMEOUT_MS = 60_000;

export type HttpOptions = HttpDeps & {
  headers?: Record<string, string>; // e.g. a User-Agent naming the project
  timeoutMs?: number; // per attempt, reading the body included
  method?: 'GET' | 'POST'; // GET when omitted; a POST is retried too, so use it only for reads such as a search form
  body?: string | URLSearchParams;
};

/**
 * GET (or a read-only POST) with a few retries on 429, 5xx, network errors and timeouts; a 429 waits as long as
 * its Retry-After says (at most 60 s). Returns the body text; throws a clear error otherwise.
 */
export function getText(label: string, url: string, what: string, opts: HttpOptions = {}): Promise<string> {
  return fetchWithRetries(label, url, what, opts, (res) => res.text());
}

/** getText for binary bodies such as ZIP and PDF files. */
export function getBytes(label: string, url: string, what: string, opts: HttpOptions = {}): Promise<Uint8Array> {
  return fetchWithRetries(label, url, what, opts, async (res) => new Uint8Array(await res.arrayBuffer()));
}

async function fetchWithRetries<T>(
  label: string,
  url: string,
  what: string,
  opts: HttpOptions,
  read: (res: Response) => Promise<T>,
): Promise<T> {
  const fetchFn = opts.fetchFn ?? fetch;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let lastError = '';
  let waitMs = 0;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(waitMs);
    waitMs = BASE_DELAY_MS * 2 ** attempt; // before the next attempt, unless Retry-After says otherwise
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await fetchFn(url, { method: opts.method, headers: opts.headers, body: opts.body, signal });
      if (res.ok) return await read(res);
    } catch (err) {
      lastError = signal.aborted
        ? `timed out after ${timeoutMs} ms`
        : `network error: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    const body = (await res.text().catch(() => '')).slice(0, 200);
    lastError = `HTTP ${res.status} ${body}`.trim();
    if (res.status === 429) waitMs = retryAfterMs(res) ?? waitMs;
    else if (res.status < 500) break;
  }
  throw new Error(`${label} request for ${what} failed: ${lastError}`);
}

/** Retry-After as a number of seconds, capped at 60 s; undefined when missing or not in seconds. */
function retryAfterMs(res: Response): number | undefined {
  const value = res.headers.get('retry-after')?.trim();
  return value && /^\d+$/.test(value) ? Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS) : undefined;
}
