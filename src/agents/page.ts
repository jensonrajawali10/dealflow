import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { isWebUrl } from '../core/calls';
import type { Access } from '../discovery/robots';

export type PageResult =
  | { ok: true; text: string; title: string | null }
  | { ok: false; reason: `http_${number}` | 'network' | 'not_html' | 'too_short' | 'too_large' | 'blocked_host' | 'robots' | 'robots_ai' };

export type PageDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** Asked for the URL of every hop, the first included; a hop it refuses ends the read with that reason. */
  allow?: (url: string) => Promise<Access>;
};

const USER_AGENT = 'dealflow-research/0.1';
const TIMEOUT_MS = 30_000;
const RETRIES = 2; // on a 429, a 5xx or a network error
const BASE_DELAY_MS = 1000;
const MIN_TEXT_CHARS = 500; // less is a paywall, a consent wall or an empty shell
const MAX_BYTES = 5 * 1024 * 1024; // the largest download read
const MAX_REDIRECTS = 5;

/**
 * Fetches a web page and returns its main text (Mozilla Readability on a linkedom DOM). Only http(s) links to public
 * hosts are requested, and every redirect hop is checked the same way (followed by hand, at most 5). Failures:
 * `blocked_host` for a local or private address (see isBlockedHost), `robots` / `robots_ai` when the `allow` hook refuses a hop, `network` for an unsupported scheme, a page that
 * can't be reached or too many redirects, `http_<status>` for an error status (a 429, a 5xx and a network error are
 * retried twice first), `not_html` for a file that isn't a web page, `too_large` for more than 5 MB (announced or
 * streamed; the rest is never read) and `too_short` for fewer than 500 characters of text. Never throws.
 */
export async function readPage(url: string, deps: PageDeps = {}): Promise<PageResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let here = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isWebUrl(here)) return { ok: false, reason: 'network' };
    if (isBlockedHost(new URL(here).hostname)) return { ok: false, reason: 'blocked_host' };
    if (deps.allow) {
      const access = await deps.allow(here);
      if (access !== 'ok') return { ok: false, reason: access };
    }
    const got = await fetchHop(here, fetchImpl, sleep);
    if (!got.res) return got.failure;
    const { res } = got;
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      await res.body?.cancel().catch(() => {});
      try {
        here = new URL(res.headers.get('location') as string, here).href;
      } catch {
        return { ok: false, reason: 'network' };
      }
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: `http_${res.status}` };
    }
    const type = res.headers.get('content-type');
    if (type && !/html/i.test(type)) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'not_html' };
    }
    const announced = Number(res.headers.get('content-length'));
    if (announced > MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'too_large' };
    }
    const html = await readCapped(res);
    if (html === 'too_large') return { ok: false, reason: 'too_large' };
    if (html === null) return { ok: false, reason: 'network' };
    return mainText(html);
  }
  return { ok: false, reason: 'network' }; // more than 5 redirects
}

/** One request with retries on 429, 5xx and network errors; redirects are returned, not followed. */
async function fetchHop(
  url: string,
  fetchImpl: typeof fetch,
  sleep: (ms: number) => Promise<void>,
): Promise<{ res: Response } | { res: null; failure: PageResult }> {
  let failure: PageResult = { ok: false, reason: 'network' };
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(BASE_DELAY_MS * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'manual',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      failure = { ok: false, reason: 'network' };
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel().catch(() => {});
      failure = { ok: false, reason: `http_${res.status}` };
      continue;
    }
    return { res };
  }
  return { res: null, failure };
}

/** The body as text, read as a stream and abandoned past 5 MB; null when it can't be read. */
async function readCapped(res: Response): Promise<string | 'too_large' | null> {
  try {
    if (!res.body) {
      const all = await res.text();
      return Buffer.byteLength(all) > MAX_BYTES ? 'too_large' : all;
    }
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return 'too_large';
      }
      chunks.push(value);
    }
    return new TextDecoder('utf-8').decode(Buffer.concat(chunks));
  } catch {
    return null;
  }
}

/**
 * Whether a host is local or private, so a page can't be used to reach the machine's own network: `localhost`,
 * names ending .localhost, .local or .internal, IPv4 literals in 0/8, 127/8, 10/8, 172.16/12, 192.168/16 and
 * 169.254/16, and IPv6 loopback, unspecified, link-local, unique-local and IPv4-mapped private literals.
 * Names that merely resolve to a private address (DNS tricks) are not caught.
 */
export function isBlockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host)) return true;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return privateIPv4(host.split('.').map(Number));
  if (host.startsWith('[') && host.endsWith(']')) {
    const v6 = host.slice(1, -1);
    if (v6 === '::1' || v6 === '::') return true;
    if (/^fe[89ab]/.test(v6) || /^f[cd]/.test(v6)) return true; // fe80::/10 and fc00::/7
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6); // the form URL gives ::ffff:127.0.0.1
    if (mapped) {
      const [hi, lo] = [parseInt(mapped[1], 16), parseInt(mapped[2], 16)];
      return privateIPv4([hi >> 8, hi & 255, lo >> 8, lo & 255]);
    }
  }
  return false;
}

function privateIPv4([a, b]: number[]): boolean {
  return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function mainText(html: string): PageResult {
  let title: string | null = null;
  let raw = '';
  try {
    const { document } = parseHTML(html);
    const article = new Readability(document as unknown as Document).parse();
    title = (article?.title ?? document.title ?? '').trim() || null;
    raw = article?.textContent ?? document.body?.textContent ?? '';
  } catch {
    return { ok: false, reason: 'not_html' }; // markup the parser can't read at all
  }
  const text = raw
    .replace(/\r/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return text.length < MIN_TEXT_CHARS ? { ok: false, reason: 'too_short' } : { ok: true, text, title };
}
