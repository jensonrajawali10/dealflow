export type PriceBar = { date: string; close: number; adjClose: number };

export interface PriceProvider {
  /** Daily bars between two dates inclusive (YYYY-MM-DD), oldest first. */
  daily(symbol: string, from: string, to: string): Promise<PriceBar[]>;
}

/** Test seams shared by the adapters. */
export type HttpDeps = {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
