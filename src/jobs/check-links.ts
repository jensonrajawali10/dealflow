import { pathToFileURL } from 'node:url';
import { asc, eq, sql } from 'drizzle-orm';
import { USER_AGENT } from '../core/archive';
import { getDb, type Db } from '../db/client';
import { source } from '../db/schema';

const REQUEST_GAP_MS = 1_000; // about 1 request per second
const TIMEOUT_MS = 15_000;

type Method = 'HEAD' | 'GET';
type LinkResult = 'ok' | 'broken' | { inconclusive: string };

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Checks every source URL and records the result on each source with that URL (one request per distinct URL,
 * least recently checked first). 2xx or 3xx sets link_ok = true; 404 or 410 sets link_ok = false. Any other
 * status, a timeout or a network error is inconclusive: link_ok stays as it was and the URL is logged. checked_at
 * is set either way. HEAD goes first, then GET when the server doesn't allow HEAD (405 or 501). Requests go out
 * about once a second, with this project's User-Agent and a 15-second timeout. `checked` counts every source
 * examined and `broken` the sources marked broken.
 */
export async function checkLinks(
  db: Db,
  fetchImpl: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = wait,
): Promise<{ checked: number; broken: number }> {
  const rows = await db
    .select({ url: source.url })
    .from(source)
    .orderBy(sql`${source.checkedAt} nulls first`, asc(source.id));

  let sent = 0;
  const statusOf = async (url: string, method: Method): Promise<number> => {
    if (sent++ > 0) await sleep(REQUEST_GAP_MS);
    const res = await fetchImpl(url, {
      method,
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel(); // only the status matters
    return res.status;
  };

  const sourcesPerUrl = new Map<string, number>(); // keeps the order above
  for (const { url } of rows) sourcesPerUrl.set(url, (sourcesPerUrl.get(url) ?? 0) + 1);

  let checked = 0;
  let broken = 0;
  for (const [url, sources] of sourcesPerUrl) {
    const result = await checkUrl(url, statusOf);
    if (typeof result === 'object') console.warn(`Link check inconclusive for ${url}: ${result.inconclusive}`);
    const linkOk = result === 'ok' ? { linkOk: true } : result === 'broken' ? { linkOk: false } : {};
    await db
      .update(source)
      .set({ checkedAt: new Date(), ...linkOk })
      .where(eq(source.url, url));
    checked += sources;
    if (result === 'broken') broken += sources;
  }
  return { checked, broken };
}

async function checkUrl(url: string, statusOf: (url: string, method: Method) => Promise<number>): Promise<LinkResult> {
  try {
    let status = await statusOf(url, 'HEAD');
    if (status === 405 || status === 501) status = await statusOf(url, 'GET');
    if (status >= 200 && status < 400) return 'ok';
    if (status === 404 || status === 410) return 'broken';
    return { inconclusive: `HTTP ${status}` };
  } catch (err) {
    if (!(err instanceof Error)) return { inconclusive: String(err) };
    const cause = err.cause instanceof Error ? ` (${err.cause.message})` : ''; // fetch hides the reason in `cause`
    return { inconclusive: `${err.name}: ${err.message}${cause}` };
  }
}

async function main() {
  const { checked, broken } = await checkLinks(getDb());
  console.log(`Checked ${checked} sources: ${broken} broken`);
}

// Runs as a script (npm run job:check-links), not when a test imports checkLinks.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
