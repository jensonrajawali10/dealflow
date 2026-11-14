import { expect, it } from 'vitest';
import { SOURCES } from '../../config/sources';
import { createGdeltClient, GdeltError } from '../../src/discovery/gdelt';
import { discoveryFixture, fakeNetwork } from '../helpers/discovery';

const CNBC = SOURCES.stations[0];
const NAMES = ['Jim Cramer', 'J. Cramer'];

const clipsBody = (n: number, day = '2014-03-05') =>
  JSON.stringify({
    clips: Array.from({ length: n }, (_, i) => ({
      preview_url: `https://archive.org/details/CNBC_${day.replaceAll('-', '')}_${i}#start/${i}/end/${i + 35}`,
      ia_show_id: `CNBC_${day}_${i}`,
      date: `${day}T15:00:00Z`,
      station: 'CNBC',
      show: 'Mad Money',
      snippet: `clip ${i} about jim cramer and the market`,
    })),
  });

const ymd = (s: string | null) => `${s!.slice(0, 4)}-${s!.slice(4, 6)}-${s!.slice(6, 8)}`;

it('builds the TV query: names quoted and OR-ed, the station, the dates, one call per station', async () => {
  const net = fakeNetwork(() => ({ body: discoveryFixture('tv-clips.json') }));
  const gdelt = createGdeltClient(net);
  await gdelt.tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-09' });

  const { url } = net.requests[0];
  expect(url.origin + url.pathname).toBe('https://api.gdeltproject.org/api/v2/tv/tv');
  expect(url.searchParams.get('query')).toBe('("Jim Cramer" OR "J. Cramer") station:CNBC');
  expect(url.searchParams.get('mode')).toBe('ClipGallery');
  expect(url.searchParams.get('format')).toBe('json');
  expect(url.searchParams.get('maxrecords')).toBe('3000');
  // New York days reach into the next UTC day, so the window runs from 04:00 UTC of the first day to 05:00 UTC after the last.
  expect(url.searchParams.get('startdatetime')).toBe('20140303040000');
  expect(url.searchParams.get('enddatetime')).toBe('20140310050000');
});

it('a single name is quoted without brackets, and quotes inside a name are dropped', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }));
  const gdelt = createGdeltClient(net);
  await gdelt.tvClips({ station: CNBC, phrases: ['Jim "Mad" Cramer'], from: '2014-03-03', to: '2014-03-03' });
  expect(net.requests[0].url.searchParams.get('query')).toBe('"Jim Mad Cramer" station:CNBC');
});

it('turns clips into pages with the caption as text, the New York air date, the station and the show', async () => {
  const net = fakeNetwork(() => ({ body: discoveryFixture('tv-clips.json') }));
  const { pages, truncated } = await createGdeltClient(net).tvClips({
    station: CNBC,
    phrases: NAMES,
    from: '2014-03-03',
    to: '2014-03-09',
  });
  expect(truncated).toBe(false);
  expect(pages).toHaveLength(3);
  expect(pages[0]).toEqual({
    url: 'https://archive.org/details/CNBC_20140305_140000_Squawk_on_the_Street#start/2873/end/2908',
    publishedAt: '2014-03-05',
    outlet: 'CNBC',
    title: 'Squawk on the Street',
    text: expect.stringContaining('stop trading with jim cramer.'),
  });
  // 00:20 UTC on 7 March is the evening of 6 March in New York
  expect(pages[1]).toMatchObject({ title: 'The Kudlow Report', publishedAt: '2014-03-06' });
});

it('an empty answer ({}) is no clips; clips outside the period in New York time are dropped', async () => {
  const empty = createGdeltClient(fakeNetwork(() => ({ body: discoveryFixture('tv-empty.json') })));
  expect(await empty.tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-09' })).toEqual({
    pages: [],
    truncated: false,
  });
  // clip 2 aired on 6 March in New York: a period ending on 5 March must not contain it
  const net = fakeNetwork(() => ({ body: discoveryFixture('tv-clips.json') }));
  const { pages } = await createGdeltClient(net).tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-05' });
  expect(pages.map((p) => p.publishedAt)).toEqual(['2014-03-05']);
});

it('splits the period in halves when the 3,000 cap is hit, down to single days', async () => {
  const net = fakeNetwork((url) => {
    const start = ymd(url.searchParams.get('startdatetime'));
    const end = ymd(url.searchParams.get('enddatetime'));
    const days = (Date.parse(end) - Date.parse(start)) / 86_400_000; // 1 for a single day
    return { body: clipsBody(days > 1 ? 3000 : 1, start) };
  });
  const { pages, truncated } = await createGdeltClient(net).tvClips({
    station: CNBC,
    phrases: NAMES,
    from: '2014-03-03',
    to: '2014-03-06', // 4 days: 1 call, then 2 halves, then 4 days
  });
  expect(net.requests).toHaveLength(7);
  expect(truncated).toBe(false);
  expect(pages.map((p) => p.publishedAt).sort()).toEqual(['2014-03-03', '2014-03-04', '2014-03-05', '2014-03-06']);
});

it('a single day that still hits the cap keeps its clips and reports truncated', async () => {
  const net = fakeNetwork(() => ({ body: clipsBody(3000) }));
  const { pages, truncated } = await createGdeltClient(net).tvClips({
    station: CNBC,
    phrases: NAMES,
    from: '2014-03-05',
    to: '2014-03-05',
  });
  expect(net.requests).toHaveLength(1);
  expect(truncated).toBe(true);
  expect(pages).toHaveLength(3000);
});

it('keeps at least 10 seconds between calls, across both APIs, through sleep', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }));
  const gdelt = createGdeltClient(net);
  await gdelt.tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-03' });
  await gdelt.tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-04', to: '2014-03-04' });
  await gdelt.articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-10' });
  const gaps = net.requests.slice(1).map((r, i) => r.at - net.requests[i].at);
  expect(gaps).toHaveLength(2);
  for (const gap of gaps) expect(gap).toBeGreaterThanOrEqual(10_000);
  expect(net.requests[0].at).toBe(Date.parse('2026-11-14T12:00:00Z')); // the first call does not wait
});

it('retries a 429 with a growing wait, then reads the answer', async () => {
  const net = fakeNetwork((_, n) =>
    n <= 2 ? { status: 429, body: discoveryFixture('doc-429.txt') } : { body: discoveryFixture('tv-clips.json') },
  );
  const { pages } = await createGdeltClient(net).tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-09' });
  expect(pages).toHaveLength(3);
  expect(net.requests).toHaveLength(3);
  expect(net.sleeps[0]).toBe(30_000);
  expect(net.sleeps[1]).toBeGreaterThan(net.sleeps[0]);
});

it('gives up after three retries with a typed rate_limited error; a 5xx is retried the same way', async () => {
  const limited = fakeNetwork(() => ({ status: 429, body: 'Please limit requests to one every 5 seconds' }));
  const err = await createGdeltClient(limited)
    .tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-03' })
    .catch((e) => e);
  expect(err).toBeInstanceOf(GdeltError);
  expect(err.kind).toBe('rate_limited');
  expect(limited.requests).toHaveLength(4);

  const down = fakeNetwork((_, n) => (n === 1 ? { status: 503, body: 'down' } : { body: '{}' }));
  await createGdeltClient(down).tvClips({ station: CNBC, phrases: NAMES, from: '2014-03-03', to: '2014-03-03' });
  expect(down.requests).toHaveLength(2);
});

it('a body that is not JSON (an error sent as plain text with HTTP 200) is a typed error, not a crash', async () => {
  const net = fakeNetwork(() => ({ body: 'Invalid query start date.' }));
  const err = await createGdeltClient(net)
    .articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-10' })
    .catch((e) => e);
  expect(err).toBeInstanceOf(GdeltError);
  expect(err.kind).toBe('bad_body');
  expect(err.message).toContain('Invalid query start date.');
  expect(net.requests).toHaveLength(1); // not retried
});

it('a network error is retried, then a typed network error', async () => {
  const net = fakeNetwork(() => new Error('socket hang up'));
  const err = await createGdeltClient(net)
    .articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-10' })
    .catch((e) => e);
  expect(err).toMatchObject({ kind: 'network' });
  expect(net.requests).toHaveLength(4);
});

it('builds the DOC query and turns articles into pages without text', async () => {
  const net = fakeNetwork(() => ({ body: discoveryFixture('doc-articles.json') }));
  const { pages, truncated } = await createGdeltClient(net).articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-13' });
  const { url } = net.requests[0];
  expect(url.origin + url.pathname).toBe('https://api.gdeltproject.org/api/v2/doc/doc');
  expect(url.searchParams.get('query')).toBe('("Jim Cramer" OR "J. Cramer")');
  expect(url.searchParams.get('mode')).toBe('ArtList');
  expect(url.searchParams.get('format')).toBe('json');
  expect(url.searchParams.get('maxrecords')).toBe('250');
  expect(url.searchParams.get('sort')).toBe('DateAsc');
  expect(url.searchParams.get('startdatetime')).toBe('20261101000000');
  expect(url.searchParams.get('enddatetime')).toBe('20261113235959');
  expect(truncated).toBe(false);
  expect(pages[0]).toEqual({
    url: 'https://www.cnbc.com/2026/11/10/cramer-says-the-rally-has-room-to-run.html',
    publishedAt: '2026-11-10',
    title: 'Cramer says the rally has room to run as earnings beat',
  });
  expect(pages[0]).not.toHaveProperty('text');
});

it('writes the query with %20 for spaces, as in the recipe verified live', async () => {
  const net = fakeNetwork(() => ({ body: '{}' }));
  const gdelt = createGdeltClient(net);
  await gdelt.tvClips({ station: CNBC, phrases: ['Jim Cramer'], from: '2014-03-03', to: '2014-03-09' });
  expect(net.requests[0].url.href).toBe(
    'https://api.gdeltproject.org/api/v2/tv/tv?query=%22Jim%20Cramer%22%20station%3ACNBC&mode=ClipGallery&format=json&maxrecords=3000&startdatetime=20140303040000&enddatetime=20140310050000',
  );
  await gdelt.articles({ phrases: ['Jim Cramer'], from: '2026-11-01', to: '2026-11-13' });
  expect(net.requests[1].url.href).toBe(
    'https://api.gdeltproject.org/api/v2/doc/doc?query=%22Jim%20Cramer%22&mode=ArtList&format=json&maxrecords=250&sort=DateAsc&startdatetime=20261101000000&enddatetime=20261113235959',
  );
});

const articlesBody = (n: number, day: string) =>
  JSON.stringify({
    articles: Array.from({ length: n }, (_, i) => ({
      url: `https://news.example.test/${day}/${i}`,
      title: `Story ${i}`,
      seendate: `${day.replaceAll('-', '')}T120000Z`,
    })),
  });

it('splits the DOC period in halves when the 250 cap is hit, down to single days', async () => {
  const net = fakeNetwork((url) => {
    const start = ymd(url.searchParams.get('startdatetime'));
    const end = ymd(url.searchParams.get('enddatetime'));
    return { body: articlesBody(start === end ? 1 : 250, start) };
  });
  const { pages, truncated } = await createGdeltClient(net).articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-04' });
  expect(net.requests).toHaveLength(7);
  expect(truncated).toBe(false);
  expect(pages.map((p) => p.publishedAt).sort()).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']);
});

it('a single DOC day that still hits the cap keeps its articles and reports truncated', async () => {
  const net = fakeNetwork(() => ({ body: articlesBody(250, '2026-11-01') }));
  const { pages, truncated } = await createGdeltClient(net).articles({ phrases: NAMES, from: '2026-11-01', to: '2026-11-01' });
  expect(truncated).toBe(true);
  expect(pages).toHaveLength(250);
});
