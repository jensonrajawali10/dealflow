import { SOURCES } from '../../config/sources';
import { USER_AGENT } from '../core/archive';

/** `ok`: read it. `robots`: robots.txt disallows this collector. `robots_ai`: robots.txt disallows an AI agent token. */
export type Access = 'ok' | 'robots' | 'robots_ai';

type Rule = { allow: boolean; length: number; matches: RegExp };
type Groups = Map<string, Rule[]>; // lower-case user-agent token -> its rules (groups with the same token are merged)

const MAX_ROBOTS_CHARS = 512 * 1024; // what robots.txt parsers are required to read

/** Reads robots.txt into groups. Lenient: a blank line does not end a group, unknown lines are ignored. */
export function parseRobots(text: string): Groups {
  const groups: Groups = new Map();
  let agents: string[] = [];
  let lastWasAgent = false;
  for (const line of text.slice(0, MAX_ROBOTS_CHARS).split(/\r?\n/)) {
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
    } else if (field === 'allow' || field === 'disallow') {
      lastWasAgent = false;
      if (value === '') continue; // an empty Disallow allows everything; an empty Allow adds nothing
      const rule = toRule(field === 'allow', value);
      for (const a of agents) groups.get(a)?.push(rule);
    }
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

/**
 * Answers whether this collector may read a URL, from the host's robots.txt (fetched once per host per checker, then
 * cached). A 404 or 410 means no rules. Any other failure (a 5xx, another error status, no answer) blocks the host
 * for the run. With `respectAiOptOut` a block on any AI agent token also blocks us (`robots_ai`); only a group
 * naming the token counts, because a `*` group is already ours.
 */
export function createRobotsChecker(opts: { fetchImpl?: typeof fetch; respectAiOptOut?: boolean } = {}) {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const respectAi = opts.respectAiOptOut ?? SOURCES.respectAiOptOut;
  const cache = new Map<string, Promise<Groups | null>>(); // null = could not be read: block

  function load(host: string): Promise<Groups | null> {
    let entry = cache.get(host);
    if (!entry) {
      entry = (async () => {
        try {
          const res = await fetchImpl(`https://${host}/robots.txt`, {
            headers: { 'User-Agent': USER_AGENT },
            signal: AbortSignal.timeout(SOURCES.requestTimeoutMs),
          });
          if (res.status === 404 || res.status === 410) {
            await res.body?.cancel().catch(() => {});
            return new Map();
          }
          if (!res.ok) {
            await res.body?.cancel().catch(() => {});
            return null;
          }
          return parseRobots(await res.text());
        } catch {
          return null;
        }
      })();
      cache.set(host, entry);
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
    const groups = await load(target.host);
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
