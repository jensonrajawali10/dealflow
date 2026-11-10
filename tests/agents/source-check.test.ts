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
  expect(quoteInText(text, "We're raising our target - earnings keep falling.")).toEqual({ found: false, snippet: null, span: null });
  expect(quoteInText(text, '   ')).toEqual({ found: false, snippet: null, span: null });
  expect(quoteInText(text, 'WE’RE RAISING our target').found).toBe(false); // case is kept
});

it('the snippet is about 300 characters around the match', () => {
  const filler = 'word '.repeat(200);
  const text = `${filler}The key sentence is here. ${filler}`;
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

it("a quote matches only on word boundaries, and the span is the page's own text", () => {
  expect(quoteInText('The firm separates willing buyers from sellers.', 'rates will').found).toBe(false);
  expect(quoteInText('He said rates will fall soon.', 'rates will').found).toBe(true);
  expect(quoteInText('He said rates will fall soon.', 'said rate').found).toBe(false);
  expect(quoteInText('He said rates will fall soon.', 'ates will fall').found).toBe(false);
  // a later whole-word occurrence is found even when an earlier one sits inside another word
  expect(quoteInText('separates will not. Yet rates will rise.', 'rates will').found).toBe(true);
  const page = 'He said:  “We’re up —\n a lot…” and left.';
  expect(quoteInText(page, "We're up - a lot...").span).toBe('We’re up — a lot…');
});

it('readPage refuses a download over 5 MB, announced or not', async () => {
  const big = 'a'.repeat(5 * 1024 * 1024 + 10);
  const { fetchImpl } = pagesFetch({
    'https://wire.example.test/announced': { body: 'tiny', headers: { 'content-length': String(6 * 1024 * 1024) } },
    'https://wire.example.test/streamed': { body: `<html><body><p>${big}</p></body></html>` },
  });
  const deps = { fetchImpl, sleep: noSleep };
  expect(await readPage('https://wire.example.test/announced', deps)).toEqual({ ok: false, reason: 'too_large' });
  expect(await readPage('https://wire.example.test/streamed', deps)).toEqual({ ok: false, reason: 'too_large' });
});

it('readPage refuses local and private hosts, and checks every redirect hop', async () => {
  const { fetchImpl, calls } = pagesFetch({
    'https://wire.example.test/to-local': { status: 302, headers: { location: 'http://127.0.0.1/admin' } },
    'https://wire.example.test/to-file': { status: 302, headers: { location: 'file:///etc/passwd' } },
    'https://wire.example.test/relative': { status: 301, headers: { location: '/a' } },
    'https://wire.example.test/a': { body: fixture('article-a.html') },
    'https://wire.example.test/loop': { status: 302, headers: { location: '/loop' } },
    'http://172.32.0.1/x': { body: fixture('short.html') },
  });
  const deps = { fetchImpl, sleep: noSleep };
  const blocked = ['localhost', 'printer.local', 'db.internal', '127.0.0.1', '127.9.9.9', '10.1.2.3', '172.16.0.1'];
  blocked.push('172.31.255.1', '192.168.1.1', '169.254.169.254', '0.0.0.0', '[::1]', '[fe80::1]', '[fd12:3456::1]', '[::ffff:127.0.0.1]');
  for (const host of blocked) {
    expect(await readPage(`http://${host}/x`, deps), host).toEqual({ ok: false, reason: 'blocked_host' });
  }
  expect(calls).toEqual([]); // refused before any request
  expect(await readPage('http://172.32.0.1/x', deps)).toEqual({ ok: false, reason: 'too_short' }); // a public address is fetched
  expect(await readPage('https://wire.example.test/to-local', deps)).toEqual({ ok: false, reason: 'blocked_host' });
  expect(await readPage('https://wire.example.test/to-file', deps)).toEqual({ ok: false, reason: 'network' });
  expect((await readPage('https://wire.example.test/relative', deps)).ok).toBe(true);
  expect(await readPage('https://wire.example.test/loop', deps)).toEqual({ ok: false, reason: 'network' }); // over 5 redirects
});
