import { describe, expect, it } from 'vitest';
import { FORM_FIELDS, optionsWith, parsePatch, readValues, valuesOf, type FormValues } from '../../src/admin/review-form';

const blankForm = (over: Partial<FormValues> = {}): FormValues =>
  ({ ...Object.fromEntries(FORM_FIELDS.map((k) => [k, ''])), url: 'https://example.com/a', ...over }) as FormValues;

describe('parsePatch', () => {
  it('reads every field as typed; blank fields become null', () => {
    const parsed = parsePatch(
      blankForm({
        personId: '7',
        type: 'stance',
        direction: 'bearish',
        madeAt: '2025-01-10T16:00:00Z',
        targetValue: '6600.5',
        deadline: '2026-01-31',
        confidence: 'low',
        publishedAt: '2025-01-10T12:00:00-04:00',
        excerpt: ' Apple is a sell. ',
      }),
    );
    expect(parsed).toEqual({
      ok: true,
      patch: {
        personId: 7,
        assetId: null,
        type: 'stance',
        direction: 'bearish',
        madeAt: new Date('2025-01-10T16:00:00Z'),
        targetValue: 6600.5,
        deadline: '2026-01-31',
        claimText: null,
        resolutionTest: null,
        claimTopic: null,
        deadlineMoved: false,
        notScorableReason: null,
        confidence: 'low',
        source: {
          outlet: null,
          url: 'https://example.com/a',
          archivedUrl: null,
          publishedAt: new Date('2025-01-10T16:00:00Z'),
          excerpt: 'Apple is a sell.',
        },
      },
    });
  });

  it('reads the moved-deadline checkbox: ticked is true, left out is false', () => {
    const moved = (deadlineMoved: string) => {
      const parsed = parsePatch(blankForm({ deadlineMoved }));
      return parsed.ok ? parsed.patch.deadlineMoved : parsed.error;
    };
    expect(moved('true')).toBe(true);
    expect(moved('')).toBe(false);
  });

  it('shows a draft that moved a deadline with the box ticked, and reads a ticked box from the posted form', () => {
    const row = { deadlineMoved: true, madeAt: null } as Parameters<typeof valuesOf>[0];
    expect(valuesOf(row, null).deadlineMoved).toBe('true');
    expect(valuesOf({ ...row, deadlineMoved: false }, null).deadlineMoved).toBe('');
    const form = new FormData();
    form.set('deadlineMoved', 'true');
    expect(readValues(form).deadlineMoved).toBe('true');
    expect(readValues(new FormData()).deadlineMoved).toBe(''); // an unticked box is not posted
  });

  it('says which field is wrong', () => {
    const error = (over: Partial<FormValues>) => {
      const parsed = parsePatch(blankForm(over));
      return parsed.ok ? null : parsed.error;
    };
    expect(error({ personId: 'abc' })).toBe('Person ID must be a whole number.');
    expect(error({ assetId: '1.5' })).toBe('Asset ID must be a whole number.');
    expect(error({ madeAt: '2025-01-10' })).toBe('Made at must look like 2025-01-10T16:00:00Z.');
    expect(error({ madeAt: '2025-01-10T16:00:00' })).toBe('Made at must look like 2025-01-10T16:00:00Z.'); // no zone: ambiguous
    expect(error({ publishedAt: 'yesterday' })).toBe('Published at must look like 2025-01-10T16:00:00Z.');
    expect(error({ deadline: '31/01/2026' })).toBe('Deadline must look like 2026-01-31.');
    expect(error({ targetValue: 'lots' })).toBe('Target value must be a number.');
    expect(error({ direction: 'sideways' })).toBe('Direction is not one of the choices.');
    expect(error({ madeAt: '2025-02-30T10:00:00Z' })).toBe('Made at must look like 2025-01-10T16:00:00Z.'); // would roll into March
    expect(error({ publishedAt: '2025-04-31T10:00:00Z' })).toBe('Published at must look like 2025-01-10T16:00:00Z.');
    expect(error({ deadline: '2025-02-30' })).toBe('Deadline must look like 2026-01-31.');
    expect(error({ deadline: '2024-02-29' })).toBeNull(); // a real leap day
    expect(error({ type: 'stance' })).toBeNull(); // a valid choice is not an error
  });
});

describe('optionsWith', () => {
  it('always offers the stored value, so a fix never clears a value the list does not know', () => {
    expect(optionsWith(['a', 'b'], 'b')).toEqual(['a', 'b']);
    expect(optionsWith(['a', 'b'], '')).toEqual(['a', 'b']);
    expect(optionsWith(['a', 'b'], 'legacy')).toEqual(['a', 'b', 'legacy']);
  });
});

it('reads the CRLF line breaks a browser sends for a textarea as the LF the text is stored with', () => {
  const parsed = parsePatch(blankForm({ claimText: 'Line one.\r\nLine two.', resolutionTest: 'A\r\nB' }));
  expect(parsed).toMatchObject({ ok: true, patch: { claimText: 'Line one.\nLine two.', resolutionTest: 'A\nB' } });
});
