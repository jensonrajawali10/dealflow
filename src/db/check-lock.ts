import type { CheckLine } from '../launch/check';
import { withAdvisoryLock, type Db } from './client';

/**
 * The key the lock check uses. It is none of the keys the app takes (7_203_001, 7_203_002, 7_301_001, 7_301_002),
 * so running the check can never block a real run.
 */
export const CHECK_LOCK_KEY = 7_999_001;

const line = (name: string, level: CheckLine['level'], detail: string): CheckLine => ({ name, level, detail });

/**
 * Proves that the "one collector at a time" lock works on the database the two clients are connected to:
 * holder A takes the lock; while A holds it, holder B must be refused; after A lets go, B must get it.
 * Pass two separate clients on Postgres. Passing the same client twice (the in-memory test database, which has one
 * connection) runs the same steps but adds a note that the result only means something on Postgres.
 * It writes nothing to any table. `lock` is a seam for tests.
 */
export async function checkLock(a: Db, b: Db, lock: typeof withAdvisoryLock = withAdvisoryLock): Promise<CheckLine[]> {
  const lines: CheckLine[] = [];
  let bGotItWhileHeld = false;
  const first = await lock(a, CHECK_LOCK_KEY, async () => {
    bGotItWhileHeld = (await lock(b, CHECK_LOCK_KEY, async () => true)).ran;
  });
  if (!first.ran) {
    return [line('Lock', 'FAIL', `the check's own lock (key ${CHECK_LOCK_KEY}) is already held by someone: wait a minute and run it again`)];
  }
  if (bGotItWhileHeld) {
    lines.push(
      line(
        'Second holder refused',
        'FAIL',
        'the second client got the lock while the first still held it: this connection string is probably the transaction pooler; use the session pooler string',
      ),
    );
  } else {
    lines.push(line('Second holder refused', 'PASS', 'a second client was turned away while the first held the lock'));
  }
  const again = await lock(b, CHECK_LOCK_KEY, async () => true);
  if (again.ran) {
    lines.push(line('Lock given back', 'PASS', 'the second client got the lock after the first client let go'));
  } else {
    lines.push(line('Lock given back', 'FAIL', 'the second client was still refused after the first client let go: the lock was not released, so the next run would be blocked'));
  }
  if (a === b) {
    lines.push(line('One connection', 'NOTE', 'this database has only one connection (in-memory test database), so the result only means something on Postgres: run it with the real DATABASE_URL'));
  }
  return lines;
}
