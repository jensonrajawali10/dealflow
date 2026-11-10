import { readFileSync } from 'node:fs';
import { expect } from 'vitest';

/** A saved page under tests/fixtures/agents. */
export const fixture = (name: string) => readFileSync(`tests/fixtures/agents/${name}`, 'utf8');

export type Answer = { status?: number; body?: string; type?: string; headers?: Record<string, string> } | Error;

/** A fetch that serves saved pages by URL (an unknown URL is a 404) and records the URLs asked for. */
export function pagesFetch(pages: Record<string, Answer>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push(String(url));
    expect((init?.headers as Record<string, string>)['User-Agent']).toBe('dealflow-research/0.1');
    const a = pages[String(url)] ?? { status: 404, body: 'not found' };
    if (a instanceof Error) throw a;
    return new Response(a.body ?? '', {
      status: a.status ?? 200,
      headers: { 'content-type': a.type ?? 'text/html; charset=utf-8', ...a.headers },
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}
