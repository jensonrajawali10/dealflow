import { SOURCES, type Station } from '../../config/sources';
import type { PageRef } from '../agents/extract';
import { USER_AGENT } from '../core/archive';
import type { DiscoveryDeps, GdeltPages } from './types';

const BASE = 'https://api.gdeltproject.org/api/v2';
const DAY_MS = 86_400_000;
const systemNow = () => new Date();
/** The last call of each clock: calls that share a clock (every caller using the real one) share one 10 s pacer. */
const pacers = new WeakMap<() => Date, { lastCallAt: number | null }>();
const NEW_YORK_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/**
 * Why a GDELT call failed: `rate_limited` (a 429 that survived the retries), `http` (any other error status, or a 5xx
 * that survived the retries), `network` (no answer after the retries), `bad_body` (GDELT answers errors such as
 * "Invalid query start date." as plain text with HTTP 200: not retried).
 */
export class GdeltError extends Error {
  constructor(
    readonly kind: 'rate_limited' | 'http' | 'network' | 'bad_body',
    message: string,
  ) {
    super(message);
    this.name = 'GdeltError';
  }
}

export const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
/** A URL with the query written as encodeURIComponent does (%20 for a space), as in the recipe verified live. */
const apiUrl = (path: string, params: Record<string, string>) =>
  `${BASE}/${path}?${Object.entries(params).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
const stamp = (day: string, time: string) => day.replaceAll('-', '') + time;

/** The query text: the names as quoted phrases joined with OR, then any station filter. Quotes inside a name are dropped. */
export function buildQuery(phrases: string[], station?: string): string {
  const quoted = [...new Set(phrases.map((p) => p.replaceAll('"', '').replace(/\s+/g, ' ').trim()).filter(Boolean))].map((p) => `"${p}"`);
  if (quoted.length === 0) throw new Error('GDELT needs at least one name to search for');
  const names = quoted.length > 1 ? `(${quoted.join(' OR ')})` : quoted[0];
  return station ? `${names} station:${station}` : names;
}

/**
 * A client for the two GDELT APIs. All calls share one pacer (at least 10 seconds apart, on the injected clock) and the
 * same retries. Nothing about the person is sent except the name phrases being searched.
 */
export function createGdeltClient(deps: DiscoveryDeps = {}) {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? systemNow;
  const pacer = pacers.get(now) ?? { lastCallAt: null };
  pacers.set(now, pacer);

  async function pace() {
    if (pacer.lastCallAt !== null) {
      const wait = pacer.lastCallAt + SOURCES.gdeltGapMs - now().getTime();
      if (wait > 0) await sleep(wait);
    }
    pacer.lastCallAt = now().getTime();
  }

  async function getJson(url: string): Promise<Record<string, unknown>> {
    let failure = new GdeltError('network', 'GDELT did not answer');
    for (let attempt = 0; attempt <= SOURCES.gdeltRetryWaitsMs.length; attempt++) {
      if (attempt > 0) {
        deps.log?.(`GDELT: ${failure.message}; retry ${attempt} of ${SOURCES.gdeltRetryWaitsMs.length}`);
        await sleep(SOURCES.gdeltRetryWaitsMs[attempt - 1]);
      }
      await pace();
      let res: Response;
      try {
        res = await fetchImpl(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(SOURCES.requestTimeoutMs) });
      } catch (err) {
        failure = new GdeltError('network', `GDELT did not answer: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      const body = await res.text().catch(() => '');
      if (res.status === 429) {
        failure = new GdeltError('rate_limited', 'GDELT answered 429 (too many requests)');
        continue;
      }
      if (res.status >= 500) {
        failure = new GdeltError('http', `GDELT answered ${res.status}`);
        continue;
      }
      if (!res.ok) throw new GdeltError('http', `GDELT answered ${res.status}: ${body.slice(0, 200)}`);
      try {
        const json: unknown = JSON.parse(body);
        if (json && typeof json === 'object' && !Array.isArray(json)) return json as Record<string, unknown>;
      } catch {
        // falls through to the typed error below
      }
      throw new GdeltError('bad_body', `GDELT answered something that is not JSON: ${body.slice(0, 200)}`);
    }
    throw failure;
  }

  /** The clips of one station for the New York days from..to (both included), splitting the period when the cap is hit. */
  async function tvClips(args: { station: Station; phrases: string[]; from: string; to: string }): Promise<GdeltPages> {
    const { station, phrases, from, to } = args;
    const url = apiUrl('tv/tv', {
      query: buildQuery(phrases, station.id),
      mode: 'ClipGallery',
      format: 'json',
      maxrecords: String(SOURCES.tvMaxRecords),
      // A New York day runs from 04:00 or 05:00 UTC to the same hour on the next UTC day.
      startdatetime: stamp(from, '040000'),
      enddatetime: stamp(addDays(to, 1), '050000'),
    });
    const body = await getJson(url);
    const clips = Array.isArray(body.clips) ? body.clips : [];

    if (clips.length >= SOURCES.tvMaxRecords && from < to) {
      const mid = addDays(from, Math.floor(daysBetween(from, to) / 2));
      deps.log?.(`GDELT TV ${station.id}: ${from}..${to} hit the ${SOURCES.tvMaxRecords}-clip cap; splitting at ${mid}`);
      const left = await tvClips({ ...args, to: mid });
      const right = await tvClips({ ...args, from: addDays(mid, 1) });
      return { pages: [...left.pages, ...right.pages], truncated: left.truncated || right.truncated };
    }
    const pages: PageRef[] = [];
    for (const raw of clips) {
      const c = raw as Record<string, unknown>;
      if (typeof c.preview_url !== 'string' || typeof c.snippet !== 'string' || typeof c.date !== 'string') continue;
      const aired = new Date(c.date);
      if (Number.isNaN(aired.getTime())) continue;
      const day = NEW_YORK_DAY.format(aired);
      if (day < from || day > to) continue;
      pages.push({
        url: c.preview_url,
        publishedAt: day,
        text: c.snippet,
        outlet: station.name,
        ...(typeof c.show === 'string' ? { title: c.show } : {}),
      });
    }
    return { pages, truncated: clips.length >= SOURCES.tvMaxRecords };
  }

  /** News articles seen from..to (UTC days, both included). GDELT only holds about the last 3 months. */
  async function articles(args: { phrases: string[]; from: string; to: string }): Promise<GdeltPages> {
    const { from, to } = args;
    const url = apiUrl('doc/doc', {
      query: buildQuery(args.phrases),
      mode: 'ArtList',
      format: 'json',
      maxrecords: String(SOURCES.docMaxRecords),
      sort: 'DateAsc',
      startdatetime: stamp(from, '000000'),
      enddatetime: stamp(to, '235959'),
    });
    const body = await getJson(url);
    const list = Array.isArray(body.articles) ? body.articles : [];
    if (list.length >= SOURCES.docMaxRecords && from < to) {
      const mid = addDays(from, Math.floor(daysBetween(from, to) / 2));
      deps.log?.(`GDELT DOC: ${from}..${to} hit the ${SOURCES.docMaxRecords}-article cap; splitting at ${mid}`);
      const left = await articles({ ...args, to: mid });
      const right = await articles({ ...args, from: addDays(mid, 1) });
      return { pages: [...left.pages, ...right.pages], truncated: left.truncated || right.truncated };
    }
    const pages: PageRef[] = [];
    for (const raw of list) {
      const a = raw as Record<string, unknown>;
      if (typeof a.url !== 'string') continue;
      const seen = typeof a.seendate === 'string' ? /^(\d{4})(\d{2})(\d{2})T/.exec(a.seendate) : null;
      pages.push({
        url: a.url,
        ...(seen ? { publishedAt: `${seen[1]}-${seen[2]}-${seen[3]}` } : {}),
        ...(typeof a.title === 'string' ? { title: a.title } : {}),
      });
    }
    return { pages, truncated: list.length >= SOURCES.docMaxRecords };
  }

  return { tvClips, articles };
}
