// Where the AI collectors find pages to read, and the rules they follow when reading them.
// Free sources only. Sources that were looked at and rejected (Google News RSS, Reuters, MarketWatch, Barron's,
// Wayback CDX, Common Crawl, Media Cloud, outlet sitemaps) are explained in .superpowers/sdd/discovery-facts.md.
// TODO (owner): SEC EDGAR needs a real contact email in its User-Agent; no EDGAR client is written until one is supplied.

/** A television station GDELT holds closed captions for (GDELT TV 2.0 API, from the Internet Archive's TV News Archive). */
export type Station = {
  /** GDELT's station id, used in `station:<id>`. */
  id: string;
  /** What the call's source shows as its outlet. */
  name: string;
  /** First and last day GDELT has captions for this station (StationDetails, checked 2026-11-14). */
  from: string;
  to: string;
};

export const SOURCES = {
  stations: [
    { id: 'CNBC', name: 'CNBC', from: '2009-07-02', to: '2024-10-09' },
    { id: 'BLOOMBERG', name: 'Bloomberg', from: '2013-12-05', to: '2024-10-10' },
    { id: 'FBC', name: 'Fox Business', from: '2012-08-20', to: '2024-10-10' },
  ] satisfies Station[],

  /** The GDELT DOC 2.0 API (news articles) only reaches back about 3 months; ask for the last 85 days to stay inside. */
  docWindowDays: 85,
  /** Most records one call returns: 3,000 clips (TV, ClipGallery) and 250 articles (DOC, ArtList). */
  tvMaxRecords: 3000,
  docMaxRecords: 250,
  /** GDELT answers 429 when called more than once every 5 seconds; keep to at least 10, across both APIs. */
  gdeltGapMs: 10_000,
  /** Waits before the 1st, 2nd and 3rd retry of a 429 or 5xx answer. */
  gdeltRetryWaitsMs: [30_000, 60_000, 120_000],
  /** The time a GDELT, robots.txt or page request may take. */
  requestTimeoutMs: 30_000,

  /**
   * The collector reads pages in order to hand their text to an AI model. A site whose robots.txt disallows AI agents
   * (any of `aiAgentTokens`) has said no to that, even if it allows generic agents, so its pages are skipped.
   * Turning this off is the owner's decision, after legal advice.
   */
  respectAiOptOut: true,
  aiAgentTokens: [
    'GPTBot',
    'ClaudeBot',
    'anthropic-ai',
    'Claude-Web',
    'CCBot',
    'Google-Extended',
    'PerplexityBot',
    'Applebot-Extended',
  ],
  /** The robots.txt product token of this collector (its User-Agent is `dealflow-research/0.1`). */
  robotsAgent: 'dealflow-research',

  /**
   * A page must use at least one of these (English, lower case, matched on word boundaries, with an ending of s, es, ed,
   * ing or d allowed: "buy" also matches "buys", "buying", "launched") before it is sent to the model; a page that
   * talks about nothing to do with markets costs no request. Words that nearly any news page uses (market, price,
   * share, growth, sales, index, expect, hold) are left out on purpose.
   */
  marketTerms: [
    'buy', 'bought', 'sell', 'sold', 'own', 'avoid', 'stay away', 'bullish', 'bearish', 'overweight', 'underweight',
    'outperform', 'underperform', 'upgrade', 'upgrading', 'downgrade', 'downgrading', 'upside', 'downside', 'winner',
    'loser', 'top pick', 'target', 'price target', 'forecast', 'predict', 'stock', 'shares', 'equity', 'equities',
    's&p', 's&p500', 'sp500', 'nasdaq', 'dow', 'rally', 'rallies', 'rallied', 'rallying', 'selloff', 'correction',
    'bull market', 'bear market', 'recession', 'earnings', 'revenue', 'guidance', 'profit', 'margin', 'valuation',
    'inflation', 'rates', 'rate cut', 'rate hike', 'fed', 'federal reserve', 'yield', 'bond', 'dividend', 'ipo',
    'launch', 'deliver', 'deliveries', 'invest', 'investor', 'portfolio', 'bitcoin', 'oil', 'gold',
  ],

  /**
   * The CEO feed's version of the same check. A dated promise rarely uses market words ("the sedan will get cheaper
   * in the coming months"), so its pages are filtered on words that announce something to come. Looser than the market
   * list on purpose: it only has to drop pages with no forward-looking statement at all.
   */
  claimTerms: [
    'will', "won't", 'plan', 'expect', 'aim', 'goal', 'target', 'intend', 'commit', 'promise', 'pledge', 'on track',
    'forecast', 'guidance', 'outlook', 'launch', 'roll out', 'rollout', 'release', 'ship', 'deliver', 'deliveries',
    'begin', 'start', 'open', 'build', 'hire', 'cut', 'raise', 'double', 'triple', 'reach', 'by the end of', 'next year',
    'this year', 'next quarter', 'coming months', 'coming years', 'within',
  ],
} as const;
