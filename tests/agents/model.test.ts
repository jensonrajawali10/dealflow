import { expect, it } from 'vitest';
import { RequestBudget } from '../../src/agents/budget';
import {
  ModelAuthError,
  ModelOutputError,
  openAiCompatibleModel,
  RateLimitedError,
  type ModelConfig,
} from '../../src/agents/model';

const DUMMY_KEY = 'dummy-key-for-tests-only';
const CONFIG: ModelConfig = {
  name: 'test',
  baseUrl: 'https://models.example.test/v1',
  model: 'test-model',
  keyEnv: 'TEST_MODEL_KEY',
};
const ENV = { TEST_MODEL_KEY: DUMMY_KEY };
const SCHEMA = { type: 'object', properties: { calls: { type: 'array' } }, required: ['calls'] };
const REQUEST = { system: 'You are a reader.', user: 'Read this.', schema: SCHEMA };

const ok = (content: string, usage?: object) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }], usage }), { status: 200 });

type Sent = { url: string; init: RequestInit };
function scripted(...answers: (Response | Error)[]) {
  const sent: Sent[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push({ url: String(url), init: init ?? {} });
    const next = answers[Math.min(sent.length - 1, answers.length - 1)];
    if (next instanceof Error) throw next;
    return next.clone();
  }) as typeof fetch;
  return { sent, fetchImpl };
}

it('sends the schema as response_format json_schema and parses the JSON content', async () => {
  const { sent, fetchImpl } = scripted(ok('{"calls":[]}', { prompt_tokens: 120, completion_tokens: 7 }));
  const model = openAiCompatibleModel(CONFIG, { fetchImpl, env: ENV, sleep: async () => {} });
  const result = await model.extract(REQUEST);

  expect(result).toEqual({ json: { calls: [] }, usage: { inputTokens: 120, outputTokens: 7 } });
  expect(sent).toHaveLength(1);
  expect(sent[0].url).toBe('https://models.example.test/v1/chat/completions');
  expect(sent[0].init.method).toBe('POST');
  expect((sent[0].init.headers as Record<string, string>).Authorization).toBe(`Bearer ${DUMMY_KEY}`);
  const body = JSON.parse(String(sent[0].init.body));
  expect(body).toMatchObject({
    model: 'test-model',
    temperature: 0,
    messages: [
      { role: 'system', content: 'You are a reader.' },
      { role: 'user', content: 'Read this.' },
    ],
    response_format: { type: 'json_schema', json_schema: { schema: SCHEMA, strict: true } },
  });
  expect(typeof body.response_format.json_schema.name).toBe('string');
});

it('reports zero tokens when the provider gives no usage, and rejects content that is not JSON', async () => {
  const none = scripted(ok('{"calls":[]}'));
  const model = openAiCompatibleModel(CONFIG, { fetchImpl: none.fetchImpl, env: ENV });
  expect((await model.extract(REQUEST)).usage).toEqual({ inputTokens: 0, outputTokens: 0 });

  const bad = scripted(ok('Sorry, I cannot do that.'));
  const model2 = openAiCompatibleModel(CONFIG, { fetchImpl: bad.fetchImpl, env: ENV });
  await expect(model2.extract(REQUEST)).rejects.toBeInstanceOf(ModelOutputError);
});

it('retries 429 and 5xx, then throws RateLimitedError; 401 throws ModelAuthError at once; the key never appears in errors', async () => {
  // a 503 then success: retried once, waiting through the injected sleep
  const waits: number[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const flaky = scripted(new Response('busy', { status: 503 }), ok('{"calls":[]}'));
  await openAiCompatibleModel(CONFIG, { fetchImpl: flaky.fetchImpl, env: ENV, sleep }).extract(REQUEST);
  expect(flaky.sent).toHaveLength(2);
  expect(waits).toHaveLength(1);

  // a 429 that never clears: 1 try + 3 retries, Retry-After honoured, then RateLimitedError
  const waits2: number[] = [];
  const limited = scripted(
    new Response(`quota used up for ${DUMMY_KEY}`, { status: 429, headers: { 'retry-after': '7' } }),
  );
  const err = await openAiCompatibleModel(CONFIG, {
    fetchImpl: limited.fetchImpl,
    env: ENV,
    sleep: async (ms) => void waits2.push(ms),
  })
    .extract(REQUEST)
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(RateLimitedError);
  expect(limited.sent).toHaveLength(4);
  expect(waits2).toEqual([7000, 7000, 7000]);
  expect(String((err as Error).message)).not.toContain(DUMMY_KEY);

  // 5xx that never clears is an ordinary failure, not "rate limited"
  const down = scripted(new Response('boom', { status: 500 }));
  const err5 = await openAiCompatibleModel(CONFIG, { fetchImpl: down.fetchImpl, env: ENV, sleep: async () => {} })
    .extract(REQUEST)
    .catch((e: unknown) => e);
  expect(err5).toBeInstanceOf(Error);
  expect(err5).not.toBeInstanceOf(RateLimitedError);
  expect(down.sent).toHaveLength(4);

  // 401 and 403: at once, no retry
  for (const status of [401, 403]) {
    const denied = scripted(new Response(`bad key ${DUMMY_KEY}`, { status }));
    const authErr = await openAiCompatibleModel(CONFIG, { fetchImpl: denied.fetchImpl, env: ENV, sleep })
      .extract(REQUEST)
      .catch((e: unknown) => e);
    expect(authErr).toBeInstanceOf(ModelAuthError);
    expect(denied.sent).toHaveLength(1);
    expect(String((authErr as Error).message)).not.toContain(DUMMY_KEY);
  }
});

it('a missing key throws an error that names the variable and sends nothing', async () => {
  const { sent, fetchImpl } = scripted(ok('{}'));
  const model = openAiCompatibleModel(CONFIG, { fetchImpl, env: {} });
  await expect(model.extract(REQUEST)).rejects.toThrow(/TEST_MODEL_KEY/);
  expect(sent).toHaveLength(0);
});

it('RequestBudget counts requests and tokens and is exhausted at the cap', () => {
  const budget = new RequestBudget(3, 1);
  expect(budget.used).toBe(1);
  expect(budget.exhausted).toBe(false);
  budget.add({ inputTokens: 100, outputTokens: 10 });
  expect(budget.used).toBe(2);
  expect(budget.tokens).toEqual({ input: 100, output: 10 });
  budget.add({ inputTokens: 50, outputTokens: 5 });
  expect(budget.used).toBe(3);
  expect(budget.tokens).toEqual({ input: 150, output: 15 });
  expect(budget.exhausted).toBe(true);
});

it('sends page images as image_url parts after the text, and leaves the body alone without images', async () => {
  const { sent, fetchImpl } = scripted(ok('{"calls":[]}'));
  const model = openAiCompatibleModel(CONFIG, { fetchImpl, env: ENV, sleep: async () => {} });
  const images = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];
  await model.extract({ ...REQUEST, images });
  await model.extract({ ...REQUEST, images: [] });
  await model.extract(REQUEST);

  expect(JSON.parse(String(sent[0].init.body)).messages[1]).toEqual({
    role: 'user',
    content: [
      { type: 'text', text: 'Read this.' },
      { type: 'image_url', image_url: { url: images[0] } },
      { type: 'image_url', image_url: { url: images[1] } },
    ],
  });
  // no images (left out or empty): the same body, byte for byte
  expect(sent[1].init.body).toBe(sent[2].init.body);
  expect(JSON.parse(String(sent[2].init.body)).messages[1]).toEqual({ role: 'user', content: 'Read this.' });
});
