import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';
import { loadPrices, syncAssetsConfig } from '../prices/load';
import { eodhdProvider } from '../prices/providers/eodhd';
import { fredProvider } from '../prices/providers/fred';

async function main() {
  const db = getDb();
  await syncAssetsConfig(db);
  const { inserted } = await loadPrices(
    db,
    { provider: eodhdProvider(), fred: fredProvider() },
    { until: nyDate(new Date()) },
  );
  console.log(`Inserted ${inserted} price rows`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
