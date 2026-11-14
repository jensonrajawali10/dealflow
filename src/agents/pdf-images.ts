// Turns the pages of a scanned PDF into PNG images a vision model can read. pdfjs-dist draws each page on a
// @napi-rs/canvas canvas (prebuilt Skia, no system libraries).
import { createRequire } from 'node:module';
import path from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const DEFAULT_SCALE = 2; // 72 points an inch x 2 = about 150 DPI
const MAX_SIDE = 2000; // pixels on a page's longer side
// Scans are mostly JBIG2 images, which pdfjs decodes with a WebAssembly file it must be told where to find.
const WASM_DIR = path.join(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json')), 'wasm').replaceAll(path.sep, '/') + '/';

/**
 * Renders the first `maxPages` pages (all when left out) as `data:image/png;base64,...` URLs, in page order, and
 * reports the PDF's page count. `scale` is pixels per PDF point (2 is about 150 DPI); a page whose longer side
 * would pass 2,000 pixels is drawn smaller, so its longer side is exactly 2,000. Throws what pdfjs throws for a
 * file it cannot open.
 */
export async function renderPdfPages(
  pdf: Uint8Array,
  opts: { maxPages?: number; scale?: number } = {},
): Promise<{ pages: string[]; totalPages: number }> {
  const scale = opts.scale ?? DEFAULT_SCALE;
  const task = getDocument({ data: pdf.slice(), verbosity: 0, wasmUrl: WASM_DIR });
  const doc = await task.promise;
  try {
    const totalPages = doc.numPages;
    const count = Math.min(totalPages, opts.maxPages ?? totalPages);
    const pages: string[] = [];
    for (let n = 1; n <= count; n++) {
      const page = await doc.getPage(n);
      try {
        const natural = page.getViewport({ scale });
        const fit = Math.min(1, MAX_SIDE / Math.max(natural.width, natural.height));
        const viewport = page.getViewport({ scale: scale * fit });
        const canvas = createCanvas(Math.round(viewport.width), Math.round(viewport.height));
        await page.render({ canvas: canvas as unknown as HTMLCanvasElement, viewport }).promise;
        pages.push(`data:image/png;base64,${canvas.toBuffer('image/png').toString('base64')}`);
      } finally {
        page.cleanup();
      }
    }
    return { pages, totalPages };
  } finally {
    await task.destroy();
  }
}
