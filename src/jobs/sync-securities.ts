import { syncSecurities } from '../core/securities';
import { getDb } from '../db/client';

async function main() {
  const { inserted, renamed, unchanged, dropped } = await syncSecurities(getDb());
  console.log(`Securities: ${inserted} inserted, ${renamed} renamed, ${unchanged} unchanged`);
  console.log(`Dropped: ${JSON.stringify(dropped)}`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
