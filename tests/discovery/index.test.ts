import { expect, it } from 'vitest';
import { discoverPages } from '../../src/discovery';
import type { PersonConfig } from '../../src/core/people';
import { discoveryFixture, fakeNetwork } from '../helpers/discovery';

const CRAMER: PersonConfig = {
  slug: 'jim-cramer',
  name: 'Jim Cramer',
  group: 'tv',
  role: 'Host',
  organization: 'CNBC',
  aliases: ['J. Cramer'],
  active_from: '2012-01-01',
};
const NOW = new Date('2026-11-14T12:00:00Z');

const clip = (station: string, day: string, id: string) => ({
  preview_url: `https://archive.org/details/${id}#start/1/end/36`,
  ia_show_id: id,
  date: `${day}T15:00:00Z`,
  station,
  show: 'Show',
  snippet: 'jim cramer on the market',
});

it('queries each station whose coverage overlaps the period, and no DOC for an old period', async () => {
  const net = fakeNetwork((url) => ({ body: url.pathname.includes('/tv/') ? '{}' : '{"articles":[]}' }), NOW);
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2013-01-01', to: '2013-12-31' } }, net);
  const queries = net.requests.map((r) => r.url.searchParams.get('query'));
  // Bloomberg captions start on 5 December 2013: it is asked for only the end of the year
  expect(queries).toEqual([
    '("Jim Cramer" OR "J. Cramer") station:CNBC',
    '("Jim Cramer" OR "J. Cramer") station:BLOOMBERG',
    '("Jim Cramer" OR "J. Cramer") station:FBC',
  ]);
  expect(net.requests[1].url.searchParams.get('startdatetime')).toBe('20131205040000');
  expect(out).toEqual({ pages: [], sources: { gdelt_tv: 0, gdelt_doc: 0 }, truncated: false, errors: [] });
});

it('a period after the captions end uses only the DOC API, and only for the last 85 days', async () => {
  const net = fakeNetwork(() => ({ body: discoveryFixture('doc-articles.json') }), NOW);
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2025-01-01', to: '2026-11-13' } }, net);
  expect(net.requests).toHaveLength(1);
  const { url } = net.requests[0];
  expect(url.pathname).toBe('/api/v2/doc/doc');
  expect(url.searchParams.get('startdatetime')).toBe('20260821000000'); // 85 days before 2026-11-14
  expect(url.searchParams.get('enddatetime')).toBe('20261113235959');
  expect(out.sources).toEqual({ gdelt_tv: 0, gdelt_doc: 2 });
});

it('a period wholly before the last 90 days never calls the DOC API', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }), NOW);
  await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2026-01-01', to: '2026-03-31' } }, net);
  expect(net.requests).toHaveLength(0);
});

it('merges, dedupes by URL, sorts oldest first and counts pages per source', async () => {
  const net = fakeNetwork(
    (url) => {
      if (url.pathname.includes('/doc/')) return { body: discoveryFixture('doc-articles.json') };
      const station = url.searchParams.get('query')!.split('station:')[1];
      if (station === 'CNBC') {
        return { body: JSON.stringify({ clips: [clip('CNBC', '2024-09-20', 'CNBC_B'), clip('CNBC', '2024-09-10', 'CNBC_A')] }) };
      }
      if (station === 'FBC') return { body: JSON.stringify({ clips: [clip('FBC', '2024-09-10', 'CNBC_A')] }) }; // same URL again
      return { body: '{}' };
    },
    new Date('2026-11-14T12:00:00Z'),
  );
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2024-09-01', to: '2026-11-13' } }, net);
  expect(out.pages.map((p) => p.publishedAt)).toEqual(['2024-09-10', '2024-09-20', '2026-11-10', '2026-11-12']);
  expect(out.pages.map((p) => p.outlet)).toEqual(['CNBC', 'CNBC', undefined, undefined]);
  expect(new Set(out.pages.map((p) => p.url)).size).toBe(out.pages.length);
  expect(out.sources).toEqual({ gdelt_tv: 2, gdelt_doc: 2 });
  expect(out.truncated).toBe(false);
});

it('reports truncated when a source hit its cap', async () => {
  const many = Array.from({ length: 250 }, (_, i) => ({
    url: `https://news.example.test/${i}`,
    title: `Story ${i}`,
    seendate: '20261112T034500Z',
    domain: 'news.example.test',
  }));
  const net = fakeNetwork(() => ({ body: JSON.stringify({ articles: many }) }), NOW);
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2026-10-01', to: '2026-11-13' } }, net);
  expect(out.truncated).toBe(true);
  expect(out.pages).toHaveLength(250);
});

it('keeps the 10 second gap across separate discoverPages calls', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }), NOW);
  const period = { from: '2025-01-01', to: '2026-11-13' };
  await discoverPages({ feed: 'tv', person: CRAMER, period }, net);
  await discoverPages({ feed: 'tv', person: CRAMER, period }, net);
  expect(net.requests).toHaveLength(2);
  expect(net.requests[1].at - net.requests[0].at).toBeGreaterThanOrEqual(10_000);
});

it('one failing source does not discard the pages of the others', async () => {
  const net = fakeNetwork(
    (url) =>
      url.pathname.includes('/doc/')
        ? { status: 429, body: discoveryFixture('doc-429.txt') }
        : { body: JSON.stringify({ clips: [clip('CNBC', '2024-09-10', 'CNBC_A')] }) },
    NOW,
  );
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2024-09-01', to: '2026-11-13' } }, net);
  expect(out.pages.length).toBeGreaterThan(0);
  expect(out.sources.gdelt_tv).toBeGreaterThan(0);
  expect(out.errors).toEqual([{ source: 'gdelt_doc', message: expect.stringContaining('429') }]);
});

it('a clean run has no errors', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }), NOW);
  const out = await discoverPages({ feed: 'tv', person: CRAMER, period: { from: '2026-01-01', to: '2026-03-31' } }, net);
  expect(out.errors).toEqual([]);
});
