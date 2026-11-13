import { readFileSync } from 'node:fs';
import type { DraftFields, FeedSpec } from '../agents/extract';
import { readAssetsConfig } from '../prices/load';
import { callSchema, DAY_PATTERN, sharedFields } from './common';

const assets = readAssetsConfig();
const nameBySlug = new Map(assets.map((a) => [a.slug, a.name]));

export const strategistSpec: FeedSpec = {
  feed: 'strategist',
  system: readFileSync(new URL('./prompts/strategist.md', import.meta.url), 'utf8'),
  callSchema: callSchema({
    properties: {
      asset_slug: { type: 'string', enum: assets.map((a) => a.slug) },
      target_value: { type: 'number' },
      deadline: { type: 'string', pattern: DAY_PATTERN },
      is_revision: { type: 'boolean' },
    },
    required: ['asset_slug'],
  }),
  toDraft(input): DraftFields {
    const c = input as { asset_slug: string; target_value?: number; deadline?: string; is_revision?: boolean };
    return {
      ...sharedFields(input),
      type: 'target',
      assetName: nameBySlug.get(c.asset_slug), // resolveAsset matches config assets by exact name
      targetValue: c.target_value,
      deadline: c.deadline,
      agentNotes: c.is_revision === true ? 'model: revision' : undefined,
    };
  },
};

/** One period: October 1 of the previous year (outlooks for the year are published from then) to December 31. */
export function strategistPeriods(year: number): { from: string; to: string }[] {
  return [{ from: `${year - 1}-10-01`, to: `${year}-12-31` }];
}
