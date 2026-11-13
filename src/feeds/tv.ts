import { readFileSync } from 'node:fs';
import type { DraftFields, FeedSpec } from '../agents/extract';
import { DIRECTIONS } from '../core/types';
import { callSchema, monthPeriods, sharedFields } from './common';

export const tvSpec: FeedSpec = {
  feed: 'tv',
  system: readFileSync(new URL('./prompts/tv.md', import.meta.url), 'utf8'),
  callSchema: callSchema({
    properties: {
      ticker: { type: 'string', pattern: String.raw`^[A-Z][A-Z0-9.\-]{0,6}$` },
      company: { type: 'string' },
      direction: { type: 'string', enum: [...DIRECTIONS] },
    },
    required: ['direction'], // a schema can't require "ticker or company", so toDraft handles a call with neither
  }),
  toDraft(input): DraftFields {
    const c = input as { ticker?: string; company?: string; direction: (typeof DIRECTIONS)[number] };
    return {
      ...sharedFields(input),
      type: 'stance',
      direction: c.direction,
      ticker: c.ticker,
      assetName: c.company, // with neither, the core keeps the draft as unresolved_asset at low confidence
    };
  },
};

/** The 12 calendar months of the year. */
export function tvPeriods(year: number): { from: string; to: string }[] {
  return monthPeriods(year);
}
