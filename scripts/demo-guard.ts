/**
 * The folder `seed-demo --fresh` may delete, from DATABASE_URL. Only `pglite:<name>` where <name> is a single
 * relative path segment starting with `.pglite` (such as `.pglite-e2e`): no `.`, `..`, separators or drive and
 * absolute paths, so a mistyped URL can't wipe a real folder. Throws otherwise.
 */
export function freshFolder(url: string): string {
  const folder = url.startsWith('pglite:') ? url.slice('pglite:'.length) : '';
  if (!/^\.pglite[\w.-]*$/.test(folder) || folder.includes('..')) {
    throw new Error(
      `--fresh only deletes a PGlite folder in the current directory whose name starts with .pglite ` +
        `(DATABASE_URL=pglite:.pglite-demo); "${url}" doesn't qualify.`,
    );
  }
  return folder;
}
