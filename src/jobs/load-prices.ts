import { getDb } from '../db/client';
import { nyDate } from '../prices/calendar';
import { assetIdsInUse, loadPrices, summarizePriceLoad, syncAssetsConfig } from '../prices/load';
import { eodhdProvider } from '../prices/providers/eodhd';
import { fredProvider } from '../prices/providers/fred';

async function main() {
  const db = getDb();
  await syncAssetsConfig(db);
  // The asset table holds every listed US stock and ETF: only config assets and assets a call refers to get prices.
  const result = await loadPrices(
    db,
    { provider: eodhdProvider(), fred: fredProvider() },
    { until: nyDate(new Date()), assetIds: await assetIdsInUse(db) },
  );
  const { lines, allFailed } = summarizePriceLoad(result);
  console.log(lines.join('\n'));
  // A few bad symbols must not stop the nightly scoring; every asset failing is an outage or a bad key, which must be loud.
  return allFailed ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
