import { readFileSync } from 'node:fs';
import type { DraftFields, FeedSpec } from '../agents/extract';
import { callSchema, DAY_PATTERN, quarterPeriods, sharedFields } from './common';

const MAX_TOPIC_CHARS = 60;

export const ceoSpec: FeedSpec = {
  feed: 'ceo',
  system: readFileSync(new URL('./prompts/ceo.md', import.meta.url), 'utf8'),
  callSchema: callSchema({
    properties: {
      claim_text: { type: 'string' },
      claim_topic: { type: 'string' },
      resolution_test: { type: 'string' },
      deadline: { type: 'string', pattern: DAY_PATTERN },
      deadline_moved: { type: 'boolean' },
    },
    required: ['claim_text', 'claim_topic'],
  }),
  toDraft(input): DraftFields {
    const c = input as { claim_text: string; claim_topic: string; resolution_test?: string; deadline?: string; deadline_moved?: boolean };
    const shared = sharedFields(input);
    return {
      ...shared,
      type: 'claim',
      claimText: c.claim_text,
      claimTopic: normalizeTopic(c.claim_topic),
      resolutionTest: c.resolution_test,
      deadline: c.deadline,
      deadlineMoved: c.deadline_moved === true,
      // A promise with no date can never be checked, whatever the model made of it.
      notScorableReason: shared.notScorableReason ?? (c.deadline === undefined ? 'untestable' : undefined),
    };
  },
};

/**
 * A claim's thread is keyed by its topic, so the same promise must give the same text: lowercase, single spaces,
 * at most 60 characters. A topic with nothing in it is left out.
 */
function normalizeTopic(topic: string): string | undefined {
  return topic.toLowerCase().trim().replace(/\s+/g, ' ').slice(0, MAX_TOPIC_CHARS).trimEnd() || undefined;
}

/** The 4 calendar quarters of the year. */
export function ceoPeriods(year: number): { from: string; to: string }[] {
  return quarterPeriods(year);
}
