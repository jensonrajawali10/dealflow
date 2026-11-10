import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';
import { assetIdsInUse, loadPrices, syncAssetsConfig } from '../prices/load';
import { eodhdProvider } from '../prices/providers/eodhd';
import { fredProvider } from '../prices/providers/fred';

async function main() {
  const db = getDb();
  await syncAssetsConfig(db);
  // The asset table holds every listed US stock and ETF: only config assets and assets a call refers to get prices.
  const { inserted } = await loadPrices(
    db,
    { provider: eodhdProvider(), fred: fredProvider() },
    { until: nyDate(new Date()), assetIds: await assetIdsInUse(db) },
  );
  console.log(`Inserted ${inserted} price rows`);
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
