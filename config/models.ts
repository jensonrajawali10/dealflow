// Which language model reads pages for the AI collectors. Any OpenAI-compatible chat-completions endpoint works
// (Google Gemini's compatibility endpoint, Cloudflare Workers AI, Groq, OpenRouter, a local Ollama): switching is a
// change here. See docs/decisions/model-provider.md. The key is read from the environment variable named by `keyEnv`.
export const MODELS = {
  default: {
    name: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', // UNVERIFIED until a key exists
    model: 'gemini-flash-lite-latest', // UNVERIFIED: set from the owner's AI Studio model list
    keyEnv: 'MODEL_API_KEY',
  },
  perFeed: {}, // feed → the same shape as `default`, to override it for one feed
  // The four request limits below are PROVISIONAL: the owner sets the real numbers after reading his provider's limits.
  dailyRequests: 400, // the most model requests all jobs together may make per New York calendar day
  dailyReservedForUpdates: 100, // the part of dailyRequests kept back for the daily collectors; the backfill may use the rest
  requestsPerJobRun: 150, // the most one backfill job may use in one run, so several jobs make progress each day
  backfillMaxMinutes: 300, // a backfill run stops starting new units after this long
  dailyMaxMinutes: 60, // PROVISIONAL: the daily collectors stop starting new units after this long
  maxPageChars: 40_000, // text sent to the model per page
  scannedPagesPerRequest: 4, // page images of a scanned filing sent in one model request
  scannedMaxPages: 20, // a scanned filing with more pages than this is left for a person to read; it costs too many requests
} as const;
