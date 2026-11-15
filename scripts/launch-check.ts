import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { getDb } from '../src/db/client';
import { exitCodeOf, formatReport, launchCheck } from '../src/launch/check';
import { nyDate } from '../src/prices/calendar';

/**
 * npm run launch-check [-- --with-tests]: prints one line per check and a total, and exits 1 if any line is FAIL.
 * It only reads the database. `--with-tests` also runs the whole test suite, which takes a few minutes.
 */
async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--with-tests');
  if (unknown.length > 0) throw new Error(`Unknown argument "${unknown[0]}"; the only option is --with-tests`);
  const lines = await launchCheck(getDb(), nyDate(new Date()), { withTests: args.includes('--with-tests') });
  console.log(formatReport(lines));
  return exitCodeOf(lines);
}

/**
 * Whether node was started with this file (npm run launch-check), not something that imports it. Node gives an entry
 * script its real path as import.meta.url, so argv[1] is resolved through any symlinks before comparing: a wrong "no"
 * would end the command with exit code 0 and nothing checked.
 */
function isScript(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(script)).href;
  } catch {
    return false; // argv[1] is no file on disk, so it is not this one
  }
}

if (isScript()) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
