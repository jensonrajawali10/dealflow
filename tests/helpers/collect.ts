import type { PageRef } from '../../src/agents/extract';
import type { ExtractionModel } from '../../src/agents/model';
import type { PersonConfig } from '../../src/core/people';
import type { DiscoverArgs, DiscoveryResult } from '../../src/discovery';

/** The quote every fake page carries; the fake model answers with it. */
export const QUOTE = 'i would buy apple here it is a great stock to own';

/** A caption clip as discovery returns it: on archive.org with its text, so nothing is fetched or archived. */
export const clip = (id: string, day: string, who = 'ann anchor'): PageRef => ({
  url: `https://archive.org/details/CNBC_${id}`,
  publishedAt: day,
  text: `${id} now ${who} says ${QUOTE} for years and will say it again`, // "will" lets a CEO page past the claim-word prefilter
  outlet: 'CNBC',
  title: 'Example Show',
});

export const person = (slug: string, group: PersonConfig['group'], from: string, to?: string): PersonConfig => ({
  slug,
  name: slug
    .split('-')
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(' '),
  group,
  role: 'Host',
  organization: 'Example',
  aliases: [],
  active_from: from,
  ...(to ? { active_to: to } : {}),
});

/** A discovery that returns the pages listed for a unit key (none for any other) and records the keys asked for. */
export function fakeDiscover(byUnit: Record<string, PageRef[]>) {
  const calls: string[] = [];
  const discover = async (a: DiscoverArgs): Promise<DiscoveryResult> => {
    const key = `${a.person.slug}|${a.period.from}|${a.period.to}`;
    calls.push(key);
    return { sources: {}, truncated: false, pages: byUnit[key] ?? [], errors: [] };
  };
  return { calls, discover };
}

/** The first value of the `asset_slug` choices in a feed's call schema, if it has them (the strategist feed). */
function firstAssetSlug(schema: unknown): string | undefined {
  if (typeof schema !== 'object' || schema === null) return undefined;
  const found = (schema as Record<string, unknown>).asset_slug as { enum?: string[] } | undefined;
  if (found?.enum) return found.enum[0];
  for (const value of Object.values(schema)) {
    const inner = firstAssetSlug(value);
    if (inner) return inner;
  }
  return undefined;
}

/**
 * A model that finds one call on every page, shaped for the feed whose schema it is given (a bullish Apple stance for
 * tv, a target for a strategist, a claim for a CEO); `confidence` says how sure it is of the page's URL.
 */
export function fakeModel(confidence: (url: string) => string | 'nothing' = () => 'high') {
  const asked: string[] = [];
  const model: ExtractionModel = {
    async extract(req) {
      const url = /^Page URL: (.+)$/m.exec(req.user)![1];
      const date = /^Page date: (.+)$/m.exec(req.user)![1];
      asked.push(url);
      const c = confidence(url);
      const shared = { made_at: date, quote: QUOTE, confidence: c };
      const slug = firstAssetSlug(req.schema);
      const call = JSON.stringify(req.schema).includes('claim_text')
        ? { ...shared, claim_text: 'Apple will ship a car.', claim_topic: 'apple car', resolution_test: 'A car is on sale.', deadline: '2030-12-31' }
        : slug
          ? { ...shared, asset_slug: slug, target_value: 100, deadline: '2030-12-31' }
          : { ...shared, direction: 'bullish', ticker: 'AAPL' };
      return { json: { calls: c === 'nothing' ? [] : [call] }, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  return { model, asked };
}
