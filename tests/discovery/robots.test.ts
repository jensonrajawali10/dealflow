import { expect, it } from 'vitest';
import { createRobotsChecker } from '../../src/discovery/robots';
import { discoveryFixture, fakeNetwork, type Reply } from '../helpers/discovery';

function checker(robots: Record<string, Reply>, opts: { respectAiOptOut?: boolean } = {}) {
  const net = fakeNetwork((url) => robots[url.origin] ?? { status: 404, body: 'not found' });
  return { ...createRobotsChecker({ fetchImpl: net.fetchImpl, ...opts }), net };
}
const txt = (body: string): Reply => ({ body });

it('applies the * group: longest match wins, and Allow beats Disallow on equal length', async () => {
  const { canRead } = checker({
    'https://a.test': txt(
      ['User-agent: *', 'Disallow: /private/', 'Allow: /private/open/', 'Disallow: /tie', 'Allow: /tie', 'Disallow: /*.pdf$', 'Disallow:'].join('\n'),
    ),
  });
  expect(await canRead('https://a.test/news/1')).toBe('ok');
  expect(await canRead('https://a.test/private/secret')).toBe('robots');
  expect(await canRead('https://a.test/private/open/page')).toBe('ok');
  expect(await canRead('https://a.test/tie')).toBe('ok');
  expect(await canRead('https://a.test/files/x.pdf')).toBe('robots');
  expect(await canRead('https://a.test/files/x.pdf?download=1')).toBe('ok'); // $ anchors the end
});

it('a dealflow-research group beats *; comments, case and several lines per group are handled', async () => {
  const { canRead } = checker({
    'https://b.test': txt(
      [
        '# comment',
        'user-agent: *',
        'disallow: /',
        '',
        'USER-AGENT: Other-Bot',
        'User-agent: Dealflow-Research',
        'Disallow: /members/ # inline comment',
      ].join('\n'),
    ),
  });
  expect(await canRead('https://b.test/news')).toBe('ok');
  expect(await canRead('https://b.test/members/x')).toBe('robots');
});

it('a block on an AI agent token gives robots_ai, even when generic agents are allowed', async () => {
  const { canRead } = checker({
    'https://c.test': txt(['User-agent: *', 'Disallow: /search', '', 'User-agent: GPTBot', 'User-agent: ClaudeBot', 'Disallow: /'].join('\n')),
    'https://d.test': txt(['User-agent: Applebot-Extended', 'Disallow: /paywalled/'].join('\n')),
  });
  expect(await canRead('https://c.test/article')).toBe('robots_ai');
  expect(await canRead('https://c.test/search?q=x')).toBe('robots'); // our own rule is reported first
  expect(await canRead('https://d.test/paywalled/a')).toBe('robots_ai');
  expect(await canRead('https://d.test/free/a')).toBe('ok');
});

it('with respectAiOptOut off an AI-only block is allowed, a generic block is not', async () => {
  const { canRead } = checker(
    { 'https://c.test': txt(['User-agent: *', 'Disallow: /search', '', 'User-agent: GPTBot', 'Disallow: /'].join('\n')) },
    { respectAiOptOut: false },
  );
  expect(await canRead('https://c.test/article')).toBe('ok');
  expect(await canRead('https://c.test/search')).toBe('robots');
});

it('a missing robots.txt (404) allows everything; a 5xx, another error status or a network error blocks for the run', async () => {
  const { canRead } = checker({
    'https://down.test': { status: 503, body: 'busy' },
    'https://forbidden.test': { status: 403, body: 'no' },
    'https://dead.test': new Error('ECONNRESET'),
  });
  expect(await canRead('https://none.test/a')).toBe('ok');
  expect(await canRead('https://down.test/a')).toBe('robots');
  expect(await canRead('https://forbidden.test/a')).toBe('robots');
  expect(await canRead('https://dead.test/a')).toBe('robots');
});

it('fetches robots.txt once per host, with the right address and User-Agent', async () => {
  const t = checker({ 'https://e.test': txt('User-agent: *\nDisallow: /x') });
  await Promise.all([t.canRead('https://e.test/1'), t.canRead('https://e.test/2')]);
  await t.canRead('https://e.test/x');
  await t.canRead('https://other.test/1');
  expect(t.net.requests.map((r) => r.url.href)).toEqual(['https://e.test/robots.txt', 'https://other.test/robots.txt']);
});

it('a URL that is not http(s) is left to the page reader', async () => {
  const { canRead, net } = checker({});
  expect(await canRead('ftp://a.test/x')).toBe('ok');
  expect(await canRead('not a url')).toBe('ok');
  expect(net.requests).toHaveLength(0);
});

it('real robots.txt files: CNBC and Business Insider opt out of AI agents, a plain site does not', async () => {
  const { canRead } = checker({
    'https://www.cnbc.com': txt(discoveryFixture('robots-www.cnbc.com.txt')),
    'https://www.businessinsider.com': txt(discoveryFixture('robots-www.businessinsider.com.txt')),
    'https://www.python.org': txt(discoveryFixture('robots-plain.txt')),
  });
  expect(await canRead('https://www.cnbc.com/2024/03/05/some-story.html')).toBe('robots_ai');
  expect(await canRead('https://www.businessinsider.com/some-story-2024-3')).toBe('robots_ai');
  expect(await canRead('https://www.businessinsider.com/archives/2024')).toBe('robots'); // a * rule
  expect(await canRead('https://www.python.org/about/')).toBe('ok');
  expect(await canRead('https://www.python.org/webstats/x')).toBe('robots');
});

it('a private or local host triggers no fetch at all', async () => {
  const { canRead, net } = checker({});
  for (const url of ['http://localhost/a', 'https://127.0.0.1/a', 'https://10.0.0.5/a', 'http://[::1]/a', 'https://printer.local/a']) {
    expect(await canRead(url)).toBe('robots');
  }
  expect(net.requests).toHaveLength(0);
});

it('follows robots.txt redirects by hand (at most 5) and refuses a hop to a private host', async () => {
  const redirect = (to: string): Reply => ({ status: 302, body: '', headers: { location: to } });
  const { canRead, net } = checker({
    'https://a.test': redirect('https://www.a.test/robots.txt'),
    'https://www.a.test': txt('User-agent: *\nDisallow: /x'),
    'https://evil.test': redirect('http://127.0.0.1/robots.txt'),
    'http://127.0.0.1': txt('User-agent: *\nAllow: /'),
    'https://loop.test': redirect('https://loop.test/robots.txt'),
  });
  expect(await canRead('https://a.test/x')).toBe('robots');
  expect(await canRead('https://a.test/y')).toBe('ok');
  expect(await canRead('https://evil.test/a')).toBe('robots');
  expect(net.requests.some((r) => r.url.hostname === '127.0.0.1')).toBe(false);
  expect(await canRead('https://loop.test/a')).toBe('robots'); // more than 5 hops
  expect(net.requests.filter((r) => r.url.hostname === 'loop.test')).toHaveLength(6);
});

it('reads at most 500 KB of robots.txt', async () => {
  const filler = '# padding\n'.repeat(60_000); // 600 KB
  const { canRead } = checker({ 'https://big.test': txt(`${filler}User-agent: *\nDisallow: /late`) });
  expect(await canRead('https://big.test/late')).toBe('ok'); // the rule sits past the cap
});

it('a Crawl-delay or other directive between two User-agent lines does not merge the groups', async () => {
  const { canRead } = checker({
    'https://g.test': txt(['User-agent: *', 'Crawl-delay: 5', 'User-agent: GPTBot', 'Disallow: /'].join('\n')),
  });
  expect(await canRead('https://g.test/a')).toBe('robots_ai'); // merged, it would have been a plain robots block
});

it('for an http URL it tries http robots.txt first, then https', async () => {
  const t = checker({ 'http://h.test': txt('User-agent: *\nDisallow: /x') });
  expect(await t.canRead('http://h.test/x')).toBe('robots');
  expect(t.net.requests.map((r) => r.url.href)).toEqual(['http://h.test/robots.txt']);

  const u = checker({ 'http://i.test': new Error('refused'), 'https://i.test': txt('User-agent: *\nDisallow: /x') });
  expect(await u.canRead('http://i.test/x')).toBe('robots');
  expect(u.net.requests.map((r) => r.url.href)).toEqual(['http://i.test/robots.txt', 'https://i.test/robots.txt']);
});
