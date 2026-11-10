import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { isWebUrl } from '../core/calls';

export type PageResult =
  | { ok: true; text: string; title: string | null }
  | { ok: false; reason: `http_${number}` | 'network' | 'not_html' | 'too_short' };

export type PageDeps = { fetchImpl?: typeof fetch; sleep?: (ms: number) => Promise<void> };

const USER_AGENT = 'dealflow-research/0.1';
const TIMEOUT_MS = 30_000;
const RETRIES = 2; // on a 429, a 5xx or a network error
const BASE_DELAY_MS = 1000;
const MIN_TEXT_CHARS = 500; // less is a paywall, a consent wall or an empty shell
const MAX_HTML_CHARS = 3_000_000;

/**
 * Fetches a web page and returns its main text (Mozilla Readability on a linkedom DOM). Only http(s) links are
 * requested; anything else, and a page that can't be reached, comes back as `network`. Other answers: `http_<status>`
 * for an error status (a 429, a 5xx and a network error are retried twice first), `not_html` for a file that isn't
 * a web page (a PDF, an image), and `too_short` for fewer than 500 characters of text. Never throws.
 */
export async function readPage(url: string, deps: PageDeps = {}): Promise<PageResult> {
  if (!isWebUrl(url)) return { ok: false, reason: 'network' };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  let failure: PageResult = { ok: false, reason: 'network' };
  for (let attempt = 0; attempt <= RETRIES; attempt++) {
    if (attempt > 0) await sleep(BASE_DELAY_MS * 2 ** (attempt - 1));
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'text/html,application/xhtml+xml' },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      failure = { ok: false, reason: 'network' };
      continue;
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      failure = { ok: false, reason: `http_${res.status}` };
      if (res.status === 429 || res.status >= 500) continue;
      return failure;
    }
    const type = res.headers.get('content-type');
    if (type && !/html/i.test(type)) {
      await res.body?.cancel().catch(() => {});
      return { ok: false, reason: 'not_html' };
    }
    let html: string;
    try {
      html = (await res.text()).slice(0, MAX_HTML_CHARS);
    } catch {
      failure = { ok: false, reason: 'network' };
      continue;
    }
    return mainText(html);
  }
  return failure;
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
