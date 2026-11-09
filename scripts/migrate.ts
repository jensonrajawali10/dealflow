import { getDb, migrate } from '../src/db/client';

migrate(getDb())
  .then(() => {
    console.log('Migrations applied');
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
