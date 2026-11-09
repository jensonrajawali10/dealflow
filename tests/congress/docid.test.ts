import { expect, test } from 'vitest';
import { isPaperDocId } from '../../src/congress/docid';

test('an 8-digit DocID starting with 2 is an electronic filing', () => {
  expect(isPaperDocId('20000077')).toBe(false); // 2014, the first electronic year
  expect(isPaperDocId('20025207')).toBe(false);
});

test('every other DocID is a paper filing, scanned as an image', () => {
  expect(isPaperDocId('8216060')).toBe(true);
  expect(isPaperDocId('9105684')).toBe(true);
  // 2012-2013 PTRs have 7-digit IDs that also start with 2; they are scanned paper too
  expect(isPaperDocId('2000429')).toBe(true);
  expect(isPaperDocId('2003209')).toBe(true);
});
