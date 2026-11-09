/**
 * Tickers of funds that track the S&P 500, the benchmark. A call on one of them, as on SPY itself, is judged
 * on its own return like an index, since against SPY it would always tie (ruling R5f). The scoring job sets
 * CallInput.benchmarkTracker from this list.
 */
export const SP500_TRACKERS: readonly string[] = ['SPY', 'VOO', 'IVV', 'SPLG'];
