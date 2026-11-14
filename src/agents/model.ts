/**
 * What the collectors need from a language model: one page of text in, structured JSON out. `images` are page images
 * (PNG data URLs) the model reads along with the text, for a scanned filing.
 */
export interface ExtractionModel {
  extract(req: {
    system: string;
    user: string;
    schema: object;
    images?: string[];
  }): Promise<{ json: unknown; usage: { inputTokens: number; outputTokens: number } }>;
}

export type ModelConfig = { name: string; baseUrl: string; model: string; keyEnv: string };

/** The provider's answer was not the JSON that was asked for. The request was spent. */
export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelOutputError';
  }
}

/** The provider kept answering 429 through the retries: the allowance is spent, so the job pauses. */
export class RateLimitedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitedError';
  }
}

/** The provider refused the key (401 or 403), or there is no key. Retrying can't help; a run fails loudly. */
export class ModelAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelAuthError';
  }
}

export type ModelDeps = {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  env?: Record<string, string | undefined>;
};

const RETRIES = 3;
const BASE_DELAY_MS = 2000;
const MAX_RETRY_AFTER_MS = 60_000;
const TIMEOUT_MS = 120_000;
const SCHEMA_NAME = 'extraction';

/**
 * A model behind an OpenAI-compatible chat-completions endpoint (POST <baseUrl>/chat/completions). The reply is
 * asked for as JSON that follows `schema` (response_format json_schema, strict) and parsed from the first choice.
 *
 * A 429, a 5xx and a network error are retried 3 times (2, 4 and 8 seconds, or the provider's Retry-After of up to
 * 60 s). A 429 that survives them throws RateLimitedError; a 401 or 403 throws ModelAuthError at once; any other
 * failure throws a plain Error. The key goes only in the Authorization header: never in a URL, a log or a message.
 */
export function openAiCompatibleModel(config: ModelConfig, deps: ModelDeps = {}): ExtractionModel {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const env = deps.env ?? process.env;

  return {
    async extract(req) {
      const key = env[config.keyEnv];
      if (!key) throw new ModelAuthError(`No model key: set the ${config.keyEnv} environment variable (see .env.example)`);
      const clean = (text: string) => text.split(key).join('[key]').slice(0, 200);
      const body = JSON.stringify({
        model: config.model,
        temperature: 0,
        messages: [
          { role: 'system', content: req.system },
          { role: 'user', content: userContent(req) },
        ],
        response_format: { type: 'json_schema', json_schema: { name: SCHEMA_NAME, schema: req.schema, strict: true } },
      });
      const where = `${config.name} (${config.model})`;

      let lastError = '';
      let lastStatus: number | undefined;
      let waitMs = 0;
      for (let attempt = 0; attempt <= RETRIES; attempt++) {
        if (attempt > 0) await sleep(waitMs);
        waitMs = BASE_DELAY_MS * 2 ** attempt; // before the next attempt, unless Retry-After says otherwise
        let res: Response;
        try {
          res = await fetchImpl(`${config.baseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
            body,
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
        } catch (err) {
          lastStatus = undefined;
          lastError = `network error: ${clean(err instanceof Error ? err.message : String(err))}`;
          continue;
        }
        if (res.ok) return parseAnswer(await res.text(), where);

        const detail = clean(await res.text().catch(() => ''));
        lastStatus = res.status;
        lastError = `HTTP ${res.status} ${detail}`.trim();
        if (res.status === 401 || res.status === 403) {
          throw new ModelAuthError(`${where} refused the key in ${config.keyEnv}: ${lastError}`);
        }
        if (res.status === 429) waitMs = retryAfterMs(res) ?? waitMs;
        else if (res.status < 500) break;
      }
      if (lastStatus === 429) {
        throw new RateLimitedError(`${where} is rate limited (the daily allowance may be spent): ${lastError}`);
      }
      throw new Error(`${where} request failed: ${lastError}`);
    },
  };
}

/** The user message: plain text, or the text followed by one image part per page image. */
function userContent(req: { user: string; images?: string[] }) {
  if (!req.images?.length) return req.user;
  return [
    { type: 'text', text: req.user },
    ...req.images.map((url) => ({ type: 'image_url', image_url: { url } })),
  ];
}

function parseAnswer(raw: string, where: string) {
  let envelope: {
    choices?: { message?: { content?: unknown } }[];
    usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
  };
  try {
    envelope = JSON.parse(raw);
  } catch {
    throw new ModelOutputError(`${where} answered with something that is not JSON`);
  }
  const content = envelope?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new ModelOutputError(`${where} answered without message content`);
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    throw new ModelOutputError(`${where} did not answer in JSON: ${content.slice(0, 100)}`);
  }
  const count = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? n : 0);
  return {
    json,
    usage: { inputTokens: count(envelope.usage?.prompt_tokens), outputTokens: count(envelope.usage?.completion_tokens) },
  };
}

/** Retry-After as seconds, capped at 60 s; undefined when missing or not in seconds. */
function retryAfterMs(res: Response): number | undefined {
  const value = res.headers.get('retry-after')?.trim();
  return value && /^\d+$/.test(value) ? Math.min(Number(value) * 1000, MAX_RETRY_AFTER_MS) : undefined;
}
