import type { CallPatch } from '../core/calls';
import { CALL_TYPES, CONFIDENCES, DIRECTIONS, NOT_SCORABLE_REASONS } from '../core/types';
import type { draft, source } from '../db/schema';
import type { ReviewPatch } from '../review/review';

/**
 * The fields of the review form, as the browser sends them: one string each, blank for none. `deadlineMoved` is a
 * checkbox: 'true' when ticked, blank when not (the browser leaves an unticked box out).
 */
export const FORM_FIELDS = [
  'personId',
  'assetId',
  'type',
  'direction',
  'madeAt',
  'targetValue',
  'deadline',
  'claimText',
  'resolutionTest',
  'claimTopic',
  'deadlineMoved',
  'notScorableReason',
  'confidence',
  'outlet',
  'url',
  'archivedUrl',
  'publishedAt',
  'excerpt',
] as const;
export type FormField = (typeof FORM_FIELDS)[number];
export type FormValues = Record<FormField, string>;

const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A draft and its source as the form shows them. A published call has the same fields, minus the confidence. */
export function valuesOf(
  row: Pick<
    typeof draft.$inferSelect,
    'personId' | 'assetId' | 'type' | 'direction' | 'madeAt' | 'targetValue' | 'deadline' | 'claimText' | 'resolutionTest' | 'claimTopic' | 'deadlineMoved' | 'notScorableReason'
  > & { confidence?: string | null },
  src: typeof source.$inferSelect | null,
): FormValues {
  const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  return {
    personId: text(row.personId),
    assetId: text(row.assetId),
    type: text(row.type),
    direction: text(row.direction),
    madeAt: row.madeAt?.toISOString() ?? '',
    targetValue: text(row.targetValue),
    deadline: text(row.deadline),
    claimText: text(row.claimText),
    resolutionTest: text(row.resolutionTest),
    claimTopic: text(row.claimTopic),
    deadlineMoved: row.deadlineMoved ? 'true' : '',
    notScorableReason: text(row.notScorableReason),
    confidence: text(row.confidence),
    outlet: text(src?.outlet),
    url: text(src?.url),
    archivedUrl: text(src?.archivedUrl),
    publishedAt: src?.publishedAt?.toISOString() ?? '',
    excerpt: text(src?.excerpt),
  };
}

export function readValues(form: FormData): FormValues {
  return Object.fromEntries(FORM_FIELDS.map((k) => [k, String(form.get(k) ?? '')])) as FormValues;
}

type Parsed = { ok: true; patch: ReviewPatch } | { ok: false; error: string };

/** A field that can't be read; its message goes back to the reviewer. */
class FieldError extends Error {}

/** Whether the year, month and day exist (2025-02-30 would roll into March). */
const realDay = (y: number, m: number, d: number) => {
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const dayOk = (t: string) => realDay(Number(t.slice(0, 4)), Number(t.slice(5, 7)), Number(t.slice(8, 10)));

/** The choices for a select: the stored value is always one of them, so a fix never clears a value the list doesn't know. */
export function optionsWith(options: readonly string[], current: string): string[] {
  return current === '' || options.includes(current) ? [...options] : [...options, current];
}

const blank = (s: string) => s.trim() === '';
// A browser sends a textarea's line breaks as CRLF; the stored text has LF, so a multi-line value would otherwise
// look edited every time.
const text = (s: string) => (blank(s) ? null : s.replaceAll('\r\n', '\n').trim());
const id = (s: string, label: string): number | null => {
  if (blank(s)) return null;
  if (!/^\d{1,9}$/.test(s.trim())) throw new FieldError(`${label} must be a whole number.`);
  return Number(s);
};
const instant = (s: string, label: string): Date | null => {
  if (blank(s)) return null;
  const t = s.trim();
  if (!ISO_INSTANT.test(t) || Number.isNaN(Date.parse(t)) || !dayOk(t)) throw new FieldError(`${label} must look like 2025-01-10T16:00:00Z.`);
  return new Date(t);
};
const oneOf = <T extends string>(s: string, options: readonly T[], label: string): T | null => {
  if (blank(s)) return null;
  if (!(options as readonly string[]).includes(s)) throw new FieldError(`${label} is not one of the choices.`);
  return s as T;
};
const number = (s: string, label: string): number | null => {
  if (blank(s)) return null;
  if (!Number.isFinite(Number(s))) throw new FieldError(`${label} must be a number.`);
  return Number(s);
};
const day = (s: string, label: string): string | null => {
  if (blank(s)) return null;
  const t = s.trim();
  if (!DAY.test(t) || Number.isNaN(Date.parse(t)) || !dayOk(t)) throw new FieldError(`${label} must look like 2026-01-31.`);
  return t;
};

/**
 * The review form's fields that correct a published call, for a flag that is upheld. They map one-to-one onto
 * CallPatch. Left out: the confidence (a draft has it, a call does not), the source fields (a source is replaced as a
 * whole), the deadline-moved box and the resolution (claims are resolved on their own page).
 */
export const CALL_FIELDS = ['personId', 'assetId', 'type', 'direction', 'madeAt', 'targetValue', 'deadline', 'claimText', 'resolutionTest', 'claimTopic', 'notScorableReason'] as const satisfies readonly FormField[];

/**
 * The correction a form asks for, from the patch parsePatch made of it: only the CALL_FIELDS the form actually
 * sent (a field it did not send is left alone; one sent blank is cleared).
 */
export function callPatchOf(parsed: ReviewPatch, form: FormData): CallPatch {
  return Object.fromEntries(CALL_FIELDS.filter((k) => form.has(k)).map((k) => [k, parsed[k]])) as CallPatch;
}

/** The patch a "Save fix and publish" form asks for: every field as typed (blank clears it); reviewDraft drops what didn't change. */
export function parsePatch(v: FormValues): Parsed {
  try {
    return {
      ok: true,
      patch: {
        personId: id(v.personId, 'Person ID'),
        assetId: id(v.assetId, 'Asset ID'),
        type: oneOf(v.type, CALL_TYPES, 'Type'),
        direction: oneOf(v.direction, DIRECTIONS, 'Direction'),
        madeAt: instant(v.madeAt, 'Made at'),
        targetValue: number(v.targetValue, 'Target value'),
        deadline: day(v.deadline, 'Deadline'),
        claimText: text(v.claimText),
        resolutionTest: text(v.resolutionTest),
        claimTopic: text(v.claimTopic),
        deadlineMoved: v.deadlineMoved === 'true',
        notScorableReason: oneOf(v.notScorableReason, NOT_SCORABLE_REASONS, 'Not-scorable reason'),
        confidence: oneOf(v.confidence, CONFIDENCES, 'Confidence'),
        source: {
          outlet: text(v.outlet),
          url: v.url.trim(),
          archivedUrl: text(v.archivedUrl),
          publishedAt: instant(v.publishedAt, 'Published at'),
          excerpt: text(v.excerpt),
        },
      },
    };
  } catch (err) {
    if (err instanceof FieldError) return { ok: false, error: err.message };
    throw err;
  }
}
