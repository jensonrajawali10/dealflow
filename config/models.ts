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
  requestsPerJob: 400, // a job stops, saves its place and resumes the next day (free-tier daily limits)
  maxPageChars: 40_000, // text sent to the model per page
  scannedPagesPerRequest: 4, // page images of a scanned filing sent in one model request
} as const;
