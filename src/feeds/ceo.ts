import { readFileSync } from 'node:fs';
import type { DraftFields, FeedSpec } from '../agents/extract';
import { normalizeTopic } from '../core/calls';
import { callSchema, DAY_PATTERN, quarterPeriods, sharedFields } from './common';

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
      claimTopic: normalizeTopic(c.claim_topic) ?? undefined, // as the core stores it: the thread is keyed by it
      resolutionTest: c.resolution_test,
      deadline: c.deadline,
      deadlineMoved: c.deadline_moved === true,
      // A promise with no date can never be checked, whatever the model made of it.
      notScorableReason: shared.notScorableReason ?? (c.deadline === undefined ? 'untestable' : undefined),
    };
  },
};

/** The 4 calendar quarters of the year. */
export function ceoPeriods(year: number): { from: string; to: string }[] {
  return quarterPeriods(year);
}
