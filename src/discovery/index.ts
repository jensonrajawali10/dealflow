import { SOURCES } from '../../config/sources';
import type { PageRef } from '../agents/extract';
import { addDays, createGdeltClient } from './gdelt';
import type { DiscoverArgs, DiscoveryDeps, DiscoveryResult } from './types';

export { GdeltError } from './gdelt';
export { createRobotsChecker, type Access } from './robots';
export type { DiscoverArgs, DiscoveryDeps, DiscoveryResult } from './types';

/**
 * Candidate pages for one person and period, from free sources only. Television captions (GDELT TV, one call per
 * station whose coverage overlaps the period) serve the backfill; news articles (GDELT DOC) serve the part of the
 * period inside the last 85 days. Pages come back oldest first with each URL once. Nothing is stored here.
 * A source that fails is listed in `errors` and the pages of the sources that worked are kept; the job runner decides whether to retry.
 */
export async function discoverPages(args: DiscoverArgs, deps: DiscoveryDeps = {}): Promise<DiscoveryResult> {
  const { person, period } = args;
  const phrases = [person.name, ...person.aliases];
  const gdelt = createGdeltClient(deps);
  const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);

  const found = new Map<string, PageRef>();
  const sources: Record<string, number> = { gdelt_tv: 0, gdelt_doc: 0 };
  let truncated = false;
  const errors: DiscoveryResult['errors'] = [];
  const attempt = async (source: string, run: () => Promise<{ pages: PageRef[]; truncated: boolean }>, key: string) => {
    try {
      const result = await run();
      keep(key, result.pages);
      truncated ||= result.truncated;
      deps.log?.(`${source}: ${result.pages.length} pages${result.truncated ? ' (truncated)' : ''}`);
    } catch (err) {
      errors.push({ source, message: err instanceof Error ? err.message : String(err) });
      deps.log?.(`${source} failed: ${errors[errors.length - 1].message}`);
    }
  };
  const keep = (source: string, pages: PageRef[]) => {
    for (const page of pages) {
      if (found.has(page.url)) continue;
      found.set(page.url, page);
      sources[source]++;
    }
  };

  for (const station of SOURCES.stations) {
    const from = period.from > station.from ? period.from : station.from;
    const to = period.to < station.to ? period.to : station.to;
    if (from > to) continue;
    await attempt(`gdelt_tv:${station.id}`, () => gdelt.tvClips({ station, phrases, from, to }), 'gdelt_tv');
  }

  const windowStart = addDays(today, -SOURCES.docWindowDays);
  const from = period.from > windowStart ? period.from : windowStart;
  const to = period.to < today ? period.to : today;
  if (from <= to) {
    await attempt('gdelt_doc', () => gdelt.articles({ phrases, from, to }), 'gdelt_doc');
  }

  const pages = [...found.values()].sort(
    (a, b) => (a.publishedAt ?? '9999').localeCompare(b.publishedAt ?? '9999') || a.url.localeCompare(b.url),
  );
  return { pages, sources, truncated, errors };
}
