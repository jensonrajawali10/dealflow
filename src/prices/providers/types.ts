/** `adjusted` is false when the provider sent no adjusted price: adjClose then holds the plain close. */
export type PriceBar = { date: string; close: number; adjClose: number; adjusted: boolean };

export interface PriceProvider {
  /** Daily bars between two dates inclusive (YYYY-MM-DD), oldest first. */
  daily(symbol: string, from: string, to: string): Promise<PriceBar[]>;
}

/** Test seams shared by the adapters. */
export type HttpDeps = {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};
