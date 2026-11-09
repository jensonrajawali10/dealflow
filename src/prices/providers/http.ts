import type { HttpDeps } from './types';

const MAX_RETRIES = 3;
const BASE_DELAY_MS = 1000;

/** GET with a few retries on 429, 5xx and network errors. Returns the body text; throws a clear error otherwise. */
export async function getText(label: string, url: string, what: string, deps: HttpDeps = {}): Promise<string> {
  const fetchFn = deps.fetchFn ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError = '';
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (attempt > 0) await sleep(BASE_DELAY_MS * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await fetchFn(url);
    } catch (err) {
      lastError = `network error: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    if (res.ok) return res.text();
    const body = (await res.text()).slice(0, 200);
    lastError = `HTTP ${res.status} ${body}`.trim();
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(`${label} request for ${what} failed: ${lastError}`);
}
