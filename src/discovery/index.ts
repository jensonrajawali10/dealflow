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
 * period inside the last 90 days. Pages come back oldest first with each URL once. Nothing is stored here.
 * Throws a `GdeltError` when GDELT can't be read; the job runner keeps its place and tries again.
 */
export async function discoverPages(args: DiscoverArgs, deps: DiscoveryDeps = {}): Promise<DiscoveryResult> {
  const { person, period } = args;
  const phrases = [person.name, ...person.aliases];
  const gdelt = createGdeltClient(deps);
  const today = (deps.now?.() ?? new Date()).toISOString().slice(0, 10);

  const found = new Map<string, PageRef>();
  const sources: Record<string, number> = { gdelt_tv: 0, gdelt_doc: 0 };
  let truncated = false;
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
    const result = await gdelt.tvClips({ station, phrases, from, to });
    keep('gdelt_tv', result.pages);
    truncated ||= result.truncated;
    deps.log?.(`GDELT TV ${station.id} ${from}..${to}: ${result.pages.length} clips${result.truncated ? ' (truncated)' : ''}`);
  }

  const windowStart = addDays(today, -SOURCES.docWindowDays);
  const from = period.from > windowStart ? period.from : windowStart;
  const to = period.to < today ? period.to : today;
  if (from <= to) {
    const result = await gdelt.articles({ phrases, from, to });
    keep('gdelt_doc', result.pages);
    truncated ||= result.truncated;
    deps.log?.(`GDELT DOC ${from}..${to}: ${result.pages.length} articles${result.truncated ? ' (truncated)' : ''}`);
  }

  const pages = [...found.values()].sort(
    (a, b) => (a.publishedAt ?? '9999').localeCompare(b.publishedAt ?? '9999') || a.url.localeCompare(b.url),
  );
  return { pages, sources, truncated };
}
