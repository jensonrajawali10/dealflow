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

  get exhausted(): boolean {
    return this.requests >= this.cap;
  }
}
