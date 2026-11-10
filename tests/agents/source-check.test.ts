import { expect, it } from 'vitest';
import { readPage } from '../../src/agents/page';
import { checkSource, normalizeForMatch, quoteInText } from '../../src/agents/source-check';
import { fixture, pagesFetch } from '../helpers/agents';

const URL_A = 'https://wire.example.test/a';
const noSleep = async () => {};

it('normalizeForMatch makes quotes, dashes, spaces and ellipses equal and keeps case', () => {
  expect(normalizeForMatch('“We’re  up  — a lot… ”')).toBe(normalizeForMatch('"We\'re up - a lot... "'));
  expect(normalizeForMatch('well‑known–thing')).toBe('well-known-thing');
  expect(normalizeForMatch('Buy NOW')).toBe('Buy NOW');
});

it('curly quotes, dashes and whitespace differences still match; a changed word does not', () => {
  const text = 'He said:\n  “We’re raising our target — earnings keep   beating.”  Then he left.';
  const hit = quoteInText(text, "We're raising our target - earnings keep beating.");
  expect(hit.found).toBe(true);
  expect(hit.snippet).toContain('We’re raising our target'); // the page's own text, not the normalized form
  expect(quoteInText(text, "We're raising our target - earnings keep falling.")).toEqual({ found: false, snippet: null });
  expect(quoteInText(text, '   ')).toEqual({ found: false, snippet: null });
  expect(quoteInText(text, 'WE’RE RAISING our target').found).toBe(false); // case is kept
});

it('the snippet is about 300 characters around the match', () => {
  const filler = 'word '.repeat(200);
  const text = `${filler}The key sentence is here.${filler}`;
  const { snippet } = quoteInText(text, 'The key sentence is here.');
  expect(snippet).toContain('The key sentence is here.');
  expect(snippet!.length).toBeGreaterThan(250);
  expect(snippet!.length).toBeLessThan(400);
});

it('readPage extracts the main text and title, and reports why a page is unreadable', async () => {
  const { fetchImpl, calls } = pagesFetch({
    [URL_A]: { body: fixture('article-a.html') },
    'https://wire.example.test/short': { body: fixture('short.html') },
    'https://wire.example.test/pdf': { body: '%PDF-1.7', type: 'application/pdf' },
    'https://wire.example.test/forbidden': { status: 403, body: 'no' },
    'https://wire.example.test/down': new Error('connection reset'),
  });
  const deps = { fetchImpl, sleep: noSleep };

  const ok = await readPage(URL_A, deps);
  expect(ok.ok).toBe(true);
  if (ok.ok) {
    expect(ok.title).toContain('Strategists lift targets');
    expect(ok.text).toContain('Jane Doe, chief equity strategist');
    expect(ok.text).not.toContain('Copyright Example Wire'); // page furniture is dropped
  }
  expect(await readPage('https://wire.example.test/short', deps)).toEqual({ ok: false, reason: 'too_short' });
  expect(await readPage('https://wire.example.test/pdf', deps)).toEqual({ ok: false, reason: 'not_html' });
  expect(await readPage('https://wire.example.test/forbidden', deps)).toEqual({ ok: false, reason: 'http_403' });
  expect(await readPage('https://wire.example.test/down', deps)).toEqual({ ok: false, reason: 'network' });
  const before = calls.length;
  expect(await readPage('ftp://wire.example.test/x', deps)).toEqual({ ok: false, reason: 'network' });
  expect(await readPage('javascript:alert(1)', deps)).toEqual({ ok: false, reason: 'network' });
  expect(calls.length).toBe(before); // only http(s) is ever requested
});

it('checkSource fetches the page and says whether the quote is on it', async () => {
  const { fetchImpl } = pagesFetch({
    [URL_A]: { body: fixture('article-a.html') },
    'https://wire.example.test/forbidden': { status: 403 },
  });
  const deps = { fetchImpl, sleep: noSleep };
  const quote = "We're raising our S&P 500 target to 6,000 - earnings keep beating.";
  const hit = await checkSource(URL_A, quote, deps);
  expect(hit.fetched).toBe(true);
  expect(hit.found).toBe(true);
  expect(hit.snippet).toContain('S&P 500 target to 6,000');
  expect(await checkSource(URL_A, 'Something nobody said.', deps)).toEqual({ fetched: true, found: false, snippet: null });
  expect(await checkSource('https://wire.example.test/forbidden', quote, deps)).toEqual({
    fetched: false,
    found: false,
    snippet: null,
  });
});
