# Model provider decision (Plan 3 collection)

**Status: provider PROVISIONAL, backfill approach decided (2026-11-10).** The owner chose a free hosted model over his paid Claude API for collecting calls. No key exists yet and nothing has been run. Most free-tier limits below could not be confirmed from official pages, so the choice is confirmed or changed once the owner has a key and can read his own limits (steps at the bottom).

## What the job needs

Read a news article or transcript (about 6,000 tokens of text), and return the market calls in it as structured data with the exact quote. One request per page. Copying quotes exactly and following the output format matter more than speed. A job that hits a daily limit pauses and resumes the next day.

## What the free tiers offer (researched 2026-11-10)

| Provider | Free without a card? | Pages a day (estimate) | Notes |
|---|---|---|---|
| Google Gemini API, Flash-Lite models | Yes | About 500 (**unverified**) | Large context window and built-in structured output. Google publishes no free-tier table: the real limits only show in the logged-in AI Studio page. Free-tier content is used to improve Google's products. Limits were cut sharply in December 2025 |
| Google Gemini API, Flash models | Yes | About 20 (**unverified**) | Better model, tiny daily allowance |
| Cloudflare Workers AI, small (8B) model | Yes | About 190 | 10,000 "neurons" a day. Small models are weaker at exact quotes; its JSON mode is not guaranteed to match the format |
| Cloudflare Workers AI, large (70B) model | Yes | About 30 | Same allowance, bigger model |
| Groq | Yes to sign up | About 30 | Free-plan limits are not published; the token allowance is the limit |
| OpenRouter free models | Yes | 50 | 1,000 a day needs a $10 purchase. Few capable free models |
| Cerebras | No | - | No permanent free tier: a 30-day trial credit that needs a card |
| Mistral | Unclear | - | Official docs say the free mode has no API access |
| GitHub Models | - | - | Retired on 30 July 2026 |

## Provisional choice

- **Default: Google Gemini API, a Flash-Lite model.** The only free option that could plausibly handle a few hundred pages a day.
- **Fallback: Cloudflare Workers AI.** No card, a published allowance, lower quality.

The code does not depend on this choice. The collector talks to any provider that offers the common "OpenAI-compatible" interface, which covers Gemini, Cloudflare, Groq, OpenRouter and a local Ollama model. Switching is a config change (base URL, model name, which environment variable holds the key).

## The catch: the 2012-to-today backfill

Daily updates (a few hundred pages a day) fit a free tier. The backfill does not:

- Covering 89 people over 15 years means very roughly 50,000 to 150,000 pages.
- At about 500 pages a day, that is 100 to 300 days, and the 500 figure is unverified and has been cut before.

**Decided by the owner on 2026-11-10: free and slow.** No paid backfill. In practice:

- The backfill works from the newest year back to 2012.
- A page is only sent to the model if it mentions the person and a market term, so the daily allowance is not spent on irrelevant pages.
- Each job stops at the day's limit and resumes the next day where it stopped.
- Daily updates get each day's allowance before the backfill does.
- Expect months, not weeks. The site launches with the years that are done and says which years it covers.

The options not taken were a one-off paid backfill on a cheap model, and a smaller scope at launch.

Flash-Lite's accuracy at copying exact quotes is untested. Any draft whose quote is not found on its source page is rejected automatically, so a weak model costs coverage, not correctness. The spot-check on each batch catches the rest.

## Steps for the owner

1. Go to `https://aistudio.google.com`, sign in with a Google account, and choose "Get API key" → "Create API key". No card is needed. Don't paste the key into chat: it goes into the local `.env` file as `MODEL_API_KEY=...` and later into the GitHub Actions secrets.
2. Open `https://aistudio.google.com/rate-limit` while signed in and note, for each "Flash-Lite" and "Flash" model listed, the requests per minute, requests per day and tokens per minute. Those numbers replace the estimates above and set the per-job request budget.
3. Nothing runs until `config/people.yaml` is approved.
