import { expect, test } from 'vitest';
import { checkLock, CHECK_LOCK_KEY } from '../../src/db/check-lock';
import { withAdvisoryLock } from '../../src/db/client';
import { COLLECT_LOCK } from '../../src/agents/runner';
import { exitCodeOf, formatReport } from '../../src/launch/check';
import { createTestDb } from '../helpers/db';

test('on the test database the lock check passes and says it only means something on Postgres', async () => {
  const db = await createTestDb();
  const lines = await checkLock(db, db);
  expect(lines.filter((l) => l.level === 'FAIL')).toEqual([]);
  expect(lines.filter((l) => l.level === 'PASS')).toHaveLength(2);
  const note = lines.find((l) => l.level === 'NOTE');
  expect(note?.detail).toContain('only means something on Postgres');
  expect(exitCodeOf(lines)).toBe(0);
  expect(formatReport(lines)).toContain('PASS  ');
});

test('a lock that always grants fails the check and names the likely cause', async () => {
  const db = await createTestDb();
  const grantsAlways: typeof withAdvisoryLock = async (_db, _key, work) => ({ ran: true, result: await work() });
  const lines = await checkLock(db, db, grantsAlways);
  const fail = lines.find((l) => l.level === 'FAIL');
  expect(fail?.detail).toContain('the second client got the lock while the first still held it');
  expect(fail?.detail).toContain('transaction pooler');
  expect(fail?.detail).toContain('session pooler');
  expect(exitCodeOf(lines)).toBe(1);
});

test('a lock that is never given back fails the check', async () => {
  const db = await createTestDb();
  let calls = 0;
  const neverFrees: typeof withAdvisoryLock = async (_db, _key, work) => {
    calls++;
    return calls === 1 ? { ran: true, result: await work() } : { ran: false };
  };
  const lines = await checkLock(db, db, neverFrees);
  expect(lines.some((l) => l.level === 'FAIL' && l.detail.includes('after the first client let go'))).toBe(true);
  expect(exitCodeOf(lines)).toBe(1);
});

test('the check uses its own lock key, different from every key the app uses', () => {
  expect(CHECK_LOCK_KEY).not.toBe(COLLECT_LOCK);
  expect([7_203_001, 7_203_002, 7_301_001, 7_301_002]).not.toContain(CHECK_LOCK_KEY);
});
