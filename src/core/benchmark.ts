/**
 * Tickers of funds that track the S&P 500, the benchmark. A call on one of them, as on SPY itself, is judged
 * on its own return like an index, since against SPY it would always tie (ruling R5f). The scoring job sets
 * CallInput.benchmarkTracker when any ticker the asset has had is on this list: SPLG became SPYM on 2025-10-31.
 */
export const SP500_TRACKERS: readonly string[] = ['SPY', 'VOO', 'IVV', 'SPLG', 'SPYM'];
