import { SOURCES } from '../../config/sources';
import { isBlockedHost } from '../agents/page';
import { USER_AGENT } from '../core/archive';

/** `ok`: read it. `robots`: robots.txt disallows this collector. `robots_ai`: robots.txt disallows an AI agent token. */
export type Access = 'ok' | 'robots' | 'robots_ai';

type Rule = { allow: boolean; length: number; matches: RegExp };
type Groups = Map<string, Rule[]>; // lower-case user-agent token -> its rules (groups with the same token are merged)

const MAX_ROBOTS_BYTES = 500 * 1024; // the most of a robots.txt that is read
const MAX_REDIRECTS = 5;

/**
 * Reads robots.txt into groups. A group is one or more User-agent lines followed by its rules; it ends at the first
 * line that is not a User-agent line (RFC 9309), so a Crawl-delay between two User-agent lines does not join them.
 * Blank lines are ignored and unknown lines end the group.
 */
export function parseRobots(text: string): Groups {
  const groups: Groups = new Map();
  let agents: string[] = [];
  let lastWasAgent = false;
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/#.*/, '').trim();
    const colon = clean.indexOf(':');
    if (colon < 0) continue;
    const field = clean.slice(0, colon).trim().toLowerCase();
    const value = clean.slice(colon + 1).trim();
    if (field === 'user-agent') {
      if (!lastWasAgent) agents = [];
      agents.push(value.toLowerCase());
      lastWasAgent = true;
      for (const a of agents) if (!groups.has(a)) groups.set(a, []);
      continue;
    }
    lastWasAgent = false;
    if (field !== 'allow' && field !== 'disallow') continue;
    if (value === '') continue; // an empty Disallow allows everything; an empty Allow adds nothing
    const rule = toRule(field === 'allow', value);
    for (const a of agents) groups.get(a)?.push(rule);
  }
  return groups;
}

function toRule(allow: boolean, pattern: string): Rule {
  const anchored = pattern.endsWith('$');
  const body = (anchored ? pattern.slice(0, -1) : pattern)
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*');
  return { allow, length: pattern.length, matches: new RegExp(`^${body}${anchored ? '$' : ''}`) };
}

/** Standard precedence: the longest matching rule wins, and Allow wins a tie. No matching rule means allowed. */
function blocked(rules: Rule[], path: string): boolean {
  let best: Rule | null = null;
  for (const r of rules) {
    if (!r.matches.test(path)) continue;
    if (!best || r.length > best.length || (r.length === best.length && r.allow && !best.allow)) best = r;
  }
  return best !== null && !best.allow;
}

/** The body as text, read as a stream and cut at 500 KB. */
async function readCapped(res: Response): Promise<string> {
  if (!res.body) return (await res.text()).slice(0, MAX_ROBOTS_BYTES);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_ROBOTS_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks).subarray(0, MAX_ROBOTS_BYTES));
}

/**
 * Answers whether this collector may read a URL, from the host's robots.txt (fetched once per host and scheme per
 * checker, then cached; for an http URL `http://<host>/robots.txt` is tried first and `https://` when that gives no
 * usable answer). A private or local host is refused without any request. Redirects of robots.txt are followed by
 * hand, at most 5, and a hop to a private host is refused. A 404 or 410 means no rules. Any other failure (a 5xx, a
 * 401 or 403, another error status, no answer) blocks the host for the run. With `respectAiOptOut` a block on any AI
 * agent token also blocks us (`robots_ai`); only a group naming the token counts, because a `*` group is already ours.
 */
export function createRobotsChecker(opts: { fetchImpl?: typeof fetch; respectAiOptOut?: boolean } = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const respectAi = opts.respectAiOptOut ?? SOURCES.respectAiOptOut;
  const cache = new Map<string, Promise<Groups | null>>(); // null = could not be read: block

  /** The rules at one address: a Groups map, or null when they can't be read. `undefined`: no usable answer, try the next. */
  async function fetchRules(start: string): Promise<Groups | null | undefined> {
    let here = start;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      let res: Response;
      try {
        res = await fetchImpl(here, {
          headers: { 'User-Agent': USER_AGENT },
          redirect: 'manual',
          signal: AbortSignal.timeout(SOURCES.requestTimeoutMs),
        });
      } catch {
        return undefined;
      }
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => {});
        try {
          const next = new URL(location, here);
          if ((next.protocol !== 'http:' && next.protocol !== 'https:') || isBlockedHost(next.hostname)) return null;
          here = next.href;
        } catch {
          return null;
        }
        continue;
      }
      if (res.status === 404 || res.status === 410) {
        await res.body?.cancel().catch(() => {});
        return new Map();
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return res.status >= 500 ? undefined : null;
      }
      try {
        return parseRobots(await readCapped(res));
      } catch {
        return undefined;
      }
    }
    return null; // too many redirects
  }

  function load(protocol: string, host: string): Promise<Groups | null> {
    const key = `${protocol}//${host}`;
    let entry = cache.get(key);
    if (!entry) {
      entry = (async () => {
        if (protocol === 'http:') {
          const viaHttp = await fetchRules(`http://${host}/robots.txt`);
          if (viaHttp !== undefined) return viaHttp;
        }
        return (await fetchRules(`https://${host}/robots.txt`)) ?? null;
      })();
      cache.set(key, entry);
    }
    return entry;
  }

  async function canRead(url: string): Promise<Access> {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return 'ok'; // the page reader rejects what is not a web address
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return 'ok';
    if (isBlockedHost(target.hostname)) return 'robots'; // never ask a local or private host for anything
    const groups = await load(target.protocol, target.host);
    if (!groups) return 'robots';
    const path = target.pathname + target.search;
    const own = groups.get(SOURCES.robotsAgent.toLowerCase()) ?? groups.get('*') ?? [];
    if (blocked(own, path)) return 'robots';
    if (respectAi) {
      for (const token of SOURCES.aiAgentTokens) {
        const rules = groups.get(token.toLowerCase());
        if (rules && blocked(rules, path)) return 'robots_ai';
      }
    }
    return 'ok';
  }

  return { canRead };
}
