import { expect, it } from 'vitest';
import { freshFolder } from '../../scripts/demo-guard';

const BACKSLASH = String.fromCharCode(92);

it('--fresh only clears a relative .pglite* folder in the current directory', () => {
  expect(freshFolder('pglite:.pglite-e2e')).toBe('.pglite-e2e');
  expect(freshFolder('pglite:.pglite-demo')).toBe('.pglite-demo');
  expect(freshFolder('pglite:.pglite')).toBe('.pglite');
  for (const url of [
    'pglite:',
    'pglite:memory',
    'pglite:.',
    'pglite:..',
    'pglite:src',
    'pglite:../.pglite-x',
    'pglite:.pglite-x/../..',
    'pglite:.pglite-x/sub',
    'pglite:/etc/.pglite',
    'pglite:C:.pglite',
    'postgres://localhost/db',
    'pglite:.pglite-x' + BACKSLASH + 'sub',
    'pglite:C:' + BACKSLASH + 'Users' + BACKSLASH + '.pglite',
  ]) {
    expect(() => freshFolder(url), url).toThrow(/--fresh/);
  }
});
