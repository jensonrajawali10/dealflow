/** The User-Agent of the archiver (Save Page Now requests) and the link checker. */
export const USER_AGENT = 'dealflow-research/0.1';

const SAVE_ENDPOINT = 'https://web.archive.org/save/';
const RETRIES = 3;
const BASE_DELAY_MS = 5_000;
const TIMEOUT_MS = 120_000; // a capture can take a minute or more
/** A snapshot path or URL: /web/<14-digit timestamp>/<original URL>. */
const SNAPSHOT = /^(?:https?:\/\/web\.archive\.org)?(\/web\/\d{14}\/.+)$/;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Archives a page with the Internet Archive's Save Page Now and returns the snapshot URL
 * (https://web.archive.org/web/<timestamp>/<url>), read from the Content-Location header or from the snapshot
 * the request was redirected to. A 429, a 5xx, a network error or a capture still in progress is retried 3 times
 * with backoff (5, 10 and 20 seconds); any other answer fails at once.
 */
export async function archiveUrl(
  url: string,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<string> {
  let lastError = '';
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(BASE_DELAY_MS * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await fetchImpl(SAVE_ENDPOINT + url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      lastError = `network error: ${err instanceof Error ? err.message : String(err)}`;
      continue;
    }
    if (res.ok) {
      await res.body?.cancel(); // the archived page itself isn't needed
      const snapshot = snapshotUrl(res.headers.get('content-location')) ?? snapshotUrl(res.url);
      if (snapshot) return snapshot;
      lastError = 'the capture has not finished';
      continue;
    }
    const body = await res.text().catch(() => '');
    lastError = `HTTP ${res.status} ${body.slice(0, 200)}`.trim();
    if (res.status !== 429 && res.status < 500) break;
  }
  throw new Error(`Save Page Now failed for ${url}: ${lastError}`);
}

function snapshotUrl(candidate: string | null): string | null {
  const match = candidate ? SNAPSHOT.exec(candidate) : null;
  return match ? `https://web.archive.org${match[1]}` : null;
}
