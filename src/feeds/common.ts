import type { DraftFields } from '../agents/extract';

export const DAY_PATTERN = String.raw`^\d{4}-\d{2}-\d{2}$`;

/** The reasons a model may give for a statement it cannot score. The core's other reasons are set by scoring. */
const MODEL_REASONS = ['vague', 'conditional', 'untestable'] as const;

type Property = Record<string, unknown>;

/**
 * The JSON Schema of one call: the fields every feed shares plus the feed's own. `confidence` stays a plain string
 * (see FeedSpec): a value other than high, medium or low is stored as low instead of voiding the call.
 */
export function callSchema(own: { properties: Record<string, Property>; required?: string[] }): object {
  return {
    type: 'object',
    properties: {
      made_at: { type: 'string', pattern: DAY_PATTERN },
      quote: { type: 'string' },
      confidence: { type: 'string' },
      not_scorable_reason: { type: 'string', enum: [...MODEL_REASONS] },
      outlet: { type: 'string' },
      ...own.properties,
    },
    required: ['made_at', 'quote', 'confidence', ...(own.required ?? [])],
    additionalProperties: false,
  };
}

/** The draft fields every feed reads the same way: the not-scorable reason and the outlet, when the model gave them. */
export function sharedFields(input: unknown): DraftFields {
  const c = input as { not_scorable_reason?: unknown; outlet?: unknown };
  const fields: DraftFields = {};
  const reason = MODEL_REASONS.find((r) => r === c.not_scorable_reason);
  if (reason) fields.notScorableReason = reason;
  if (typeof c.outlet === 'string' && c.outlet.trim() !== '') fields.source = { outlet: c.outlet.trim() };
  return fields;
}

/** The last day of a month (month 1-12) as YYYY-MM-DD, leap years included. */
export function lastDayOfMonth(year: number, month: number): string {
  const day = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/** The four calendar quarters of a year, both days inclusive. */
export function quarterPeriods(year: number): { from: string; to: string }[] {
  return [1, 4, 7, 10].map((month) => ({
    from: `${year}-${String(month).padStart(2, '0')}-01`,
    to: lastDayOfMonth(year, month + 2),
  }));
}

/** The twelve calendar months of a year, both days inclusive. */
export function monthPeriods(year: number): { from: string; to: string }[] {
  return Array.from({ length: 12 }, (_, i) => ({
    from: `${year}-${String(i + 1).padStart(2, '0')}-01`,
    to: lastDayOfMonth(year, i + 1),
  }));
}
