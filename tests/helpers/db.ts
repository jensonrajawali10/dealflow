import { getDb, migrate, type Db } from '../../src/db/client';

export async function createTestDb(): Promise<Db> {
  const db = getDb('pglite:memory');
  await migrate(db);
  return db;
}
