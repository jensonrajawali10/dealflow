import type { PageRef } from '../agents/extract';
import type { PersonConfig } from '../core/people';

/** What discovery needs from the outside; every part is injectable so tests run offline and instantly. */
export type DiscoveryDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  log?: (message: string) => void;
};

export type DiscoverArgs = {
  feed: 'tv' | 'strategist' | 'ceo';
  person: PersonConfig;
  /** YYYY-MM-DD, both days included. */
  period: { from: string; to: string };
};

export type DiscoveryResult = {
  /** Candidate pages, oldest first, each URL once. */
  pages: PageRef[];
  /** Pages kept per source: gdelt_tv and gdelt_doc. */
  sources: Record<string, number>;
  /** A source hit its record cap and the period could not be split further, so some pages may be missing. */
  truncated: boolean;
  /** Sources that failed (`gdelt_tv:<station>`, `gdelt_doc`) and why; the other sources' pages are still returned. */
  errors: Array<{ source: string; message: string }>;
};

/** What a GDELT client call gives back. */
export type GdeltPages = { pages: PageRef[]; truncated: boolean };
