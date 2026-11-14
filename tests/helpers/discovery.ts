import { readFileSync } from 'node:fs';
import { expect } from 'vitest';

/** A saved response under tests/fixtures/discovery. */
export const discoveryFixture = (name: string) => readFileSync(`tests/fixtures/discovery/${name}`, 'utf8');

export type Reply = { status?: number; body: string; headers?: Record<string, string> } | Error;

/**
 * A fake clock plus a fetch that records every request with the clock's time. `sleep` advances the clock, so the gaps
 * between requests are the ones the code asked for. `answer` gets each URL and the number of requests so far.
 */
export function fakeNetwork(answer: (url: URL, n: number) => Reply, start = new Date('2026-11-14T12:00:00Z')) {
  let clock = start.getTime();
  const requests: { url: URL; at: number }[] = [];
  const sleeps: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe('dealflow-research/0.1');
    requests.push({ url, at: clock });
    const r = answer(url, requests.length);
    if (r instanceof Error) throw r;
    return new Response(r.body, { status: r.status ?? 200, headers: r.headers });
  }) as typeof fetch;
  return {
    fetchImpl,
    requests,
    sleeps,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      clock += ms;
    },
    now: () => new Date(clock),
  };
}
