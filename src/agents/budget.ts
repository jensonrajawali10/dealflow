import { eq, sql } from 'drizzle-orm';
import type { Conn } from '../core/calls';
import type { Db } from '../db/client';
import { modelUsage } from '../db/schema';

/**
 * How many model requests a job may still make. Free-tier providers limit requests a day, not dollars, so the
 * budget counts requests (the job row's cost_so_far / cost_cap columns hold `used` / `cap`). One `add` is one
 * request; the tokens are kept for the job's report.
 */
export class RequestBudget {
  private requests: number;
  private input = 0;
  private output = 0;

  constructor(
    private readonly cap: number,
    used: number,
  ) {
    this.requests = used;
  }

  add(usage: { inputTokens: number; outputTokens: number }): void {
    this.requests++;
    this.input += usage.inputTokens;
    this.output += usage.outputTokens;
  }

  /** Requests made so far, including those the budget started with. */
  get used(): number {
    return this.requests;
  }

  /** Tokens of the requests added since this budget was created. */
  get tokens(): { input: number; output: number } {
    return { input: this.input, output: this.output };
  }

  /** Requests the budget still allows; never below zero. */
  get remaining(): number {
    return Math.max(0, this.cap - this.requests);
  }

  get exhausted(): boolean {
    return this.requests >= this.cap;
  }
}

/**
 * Adds `requests` to the ledger of model requests made on `day`: a New York calendar day as YYYY-MM-DD, which is how
 * the provider's daily allowance is counted here. Every collector records what it used, so they share one allowance.
 */
export async function recordUsage(db: Db | Conn, day: string, requests: number): Promise<void> {
  if (requests === 0) return;
  const conn: Conn = db;
  await conn
    .insert(modelUsage)
    .values({ day, requests })
    .onConflictDoUpdate({ target: modelUsage.day, set: { requests: sql`${modelUsage.requests} + ${requests}` } });
}

/** The model requests recorded for a New York calendar day (YYYY-MM-DD); 0 when there are none. */
export async function usedOn(db: Db | Conn, day: string): Promise<number> {
  const conn: Conn = db;
  const [row] = await conn.select({ requests: modelUsage.requests }).from(modelUsage).where(eq(modelUsage.day, day));
  return row?.requests ?? 0;
}
