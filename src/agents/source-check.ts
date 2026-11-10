import { readPage, type PageDeps } from './page';

const SNIPPET_MARGIN = 150; // characters of the page's own text on each side of a found quote

/** Characters that vanish when comparing: soft hyphen, zero-width characters and the byte-order mark. */
const INVISIBLE = /[­​-‍⁠﻿]/;

function foldChar(ch: string): string {
  if (/\s/.test(ch)) return ' ';
  if (/[‘’‚‛′ʼ`´]/.test(ch)) return "'";
  if (/[“”„‟″]/.test(ch)) return '"';
  if (/[‐-―−]/.test(ch)) return '-';
  if (ch === '…') return '...';
  return ch;
}

/** The comparison form of a text and, for each of its characters, where that character starts in the original. */
function fold(s: string): { text: string; starts: number[] } {
  let text = '';
  const starts: number[] = [];
  let at = 0;
  for (const ch of s) {
    const here = at;
    at += ch.length;
    if (INVISIBLE.test(ch)) continue;
    const folded = foldChar(ch);
    if (folded === ' ' && text.endsWith(' ')) continue; // whitespace runs collapse
    for (const f of folded) {
      text += f;
      starts.push(here);
    }
  }
  return { text, starts };
}

/**
 * The form of a text that quotes are compared in: whitespace (non-breaking spaces and newlines included) collapsed
 * to one space, straight and curly quotes and apostrophes made equal, hyphens and en and em dashes made equal, an
 * ellipsis character written as three dots, and soft hyphens and zero-width characters removed. Case is kept.
 */
export function normalizeForMatch(s: string): string {
  return fold(s).text.trim();
}

/** Whether a letter or a digit sits at `i` of a text (false outside it). */
const isWordChar = (t: string, i: number) => i >= 0 && i < t.length && /[\p{L}\p{N}]/u.test(t[i]);

/**
 * Whether `quote` is on the page text once both are normalized, matched only on word boundaries (the character
 * before the match and the one after it are not letters or digits). `span` is the matched text in the page's own
 * spelling, with whitespace runs made single spaces; `snippet` is about 300 characters of the page's text around
 * it. Both are null when the quote is not found.
 */
export function quoteInText(
  text: string,
  quote: string,
): { found: boolean; snippet: string | null; span: string | null } {
  const notFound = { found: false, snippet: null, span: null };
  const wanted = normalizeForMatch(quote);
  if (wanted === '') return notFound;
  const { text: folded, starts } = fold(text);
  for (let at = folded.indexOf(wanted); at >= 0; at = folded.indexOf(wanted, at + 1)) {
    const last = at + wanted.length - 1;
    if (isWordChar(folded, at - 1) || isWordChar(folded, last + 1)) continue;
    const squash = (t: string) => t.replace(/\s+/g, ' ').trim();
    const end = starts[last] + String.fromCodePoint(text.codePointAt(starts[last]) ?? 32).length;
    const from = Math.max(0, starts[at] - SNIPPET_MARGIN);
    const to = Math.min(text.length, end + SNIPPET_MARGIN);
    return { found: true, snippet: squash(text.slice(from, to)), span: squash(text.slice(starts[at], end)) };
  }
  return notFound;
}

/**
 * Fetches `url` and checks that `quote` is on it. `fetched` is false when the page could not be read (an error
 * status, no network, not a web page, too little text); then nothing was found either.
 */
export async function checkSource(
  url: string,
  quote: string,
  deps: PageDeps = {},
): Promise<{ fetched: boolean; found: boolean; snippet: string | null }> {
  const page = await readPage(url, deps);
  if (!page.ok) return { fetched: false, found: false, snippet: null };
  const { found, snippet } = quoteInText(page.text, quote);
  return { fetched: true, found, snippet };
}
