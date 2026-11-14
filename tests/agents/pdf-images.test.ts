import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { renderPdfPages } from '../../src/agents/pdf-images';

const SCAN = new Uint8Array(readFileSync(path.join(__dirname, '../fixtures/congress/house/8216060.pdf')));
const PREFIX = 'data:image/png;base64,';

/** Width and height from a PNG's IHDR chunk. */
function size(dataUrl: string) {
  const bytes = Buffer.from(dataUrl.slice(PREFIX.length), 'base64');
  expect(bytes.subarray(1, 4).toString('latin1')).toBe('PNG');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

it('renders every page of a scanned filing as a PNG data URL no longer than 2,000 pixels', async () => {
  const { pages, totalPages } = await renderPdfPages(SCAN);
  expect(totalPages).toBeGreaterThan(0);
  expect(pages).toHaveLength(totalPages);
  for (const page of pages) {
    expect(page.startsWith(PREFIX)).toBe(true);
    const { width, height } = size(page);
    expect(Math.max(width, height)).toBeLessThanOrEqual(2000);
    expect(Math.min(width, height)).toBeGreaterThan(100);
    // A page whose scan failed to decode comes out blank white, a PNG of about 10 KB; a page of print is far larger.
    expect(page.length).toBeGreaterThan(60_000);
  }
});

it('caps the pages rendered and still reports the total', async () => {
  const { totalPages } = await renderPdfPages(SCAN);
  const capped = await renderPdfPages(SCAN, { maxPages: 1 });
  expect(capped.pages).toHaveLength(1);
  expect(capped.totalPages).toBe(totalPages);
});

it('shrinks a page whose scale would pass the cap, and does not enlarge a small one', async () => {
  const big = size((await renderPdfPages(SCAN, { scale: 6, maxPages: 1 })).pages[0]);
  expect(Math.max(big.width, big.height)).toBe(2000);
  const small = size((await renderPdfPages(SCAN, { scale: 0.5, maxPages: 1 })).pages[0]);
  expect(Math.max(small.width, small.height)).toBeLessThan(500);
});
