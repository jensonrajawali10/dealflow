import { expect, it } from 'vitest';
import { skippedLine } from '../../src/admin/queries';

const unit = (i: number) => ({ key: `p${i}|2020-01-01|2020-01-31`, note: 'x', day: '2026-11-12' });

it('the admin queue line names the skipped units, at most ten, then how many more', () => {
  expect(skippedLine({ feed: 'tv', year: 2020, day: null, skipped: [] })).toBeNull();
  expect(skippedLine({ feed: 'tv', year: 2020, day: null, skipped: [unit(1), unit(2)] })).toBe(
    'tv 2020: the page search kept failing for 2 of its people, so they were skipped: p1|2020-01-01|2020-01-31, p2|2020-01-01|2020-01-31.',
  );
  const many = skippedLine({ feed: 'ceo', year: null, day: '2026-11-12', skipped: Array.from({ length: 12 }, (_, i) => unit(i + 1)) })!;
  expect(many).toContain('ceo 2026-11-12: the page search kept failing for 12 of its people');
  expect(many).toContain('p10|2020-01-01|2020-01-31 and 2 more.');
  expect(many).not.toContain('p11|');
});
