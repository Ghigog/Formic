# Audit: DeepSeek and ClinePass

Written September 2026. Temporary: delete once the Sentinels' rubrics cover
model providers. Status checked against the code in November 2026.

| Id | Finding | Status |
| :-- | :-- | :-- |
| CL-1 | Live model ids unpriced, so runs parked at the ceiling | Done: `budget/limits.ts` |
| CL-2 | `max_tokens` never sent on the OpenAI path | Done: `llm/openai-compat.ts` |
| CL-3 | Tool loops dropped `reasoning_content` (400 on turn 2) | Done |
| CL-4 | Every role asked for the same effort | Done: `agents/reasoning.ts` |
| CL-5 | Prices kept by hand instead of read from provider metadata | **Open** |
| CL-6 | DeepSeek provider entry incomplete | Moot: no DeepSeek entry in `llm/providers.ts` now |
| CL-7 | Cache hits billed at the miss rate | Decided: the ceiling is a bound, never a bill |
| CL-8 | ClinePass wrapped non-streamed answers | Done |
| CL-9 | ClinePass credential expired hourly | Done: `llm/cline-session.ts` |
| CL-10 | Assistant could not read the middle of a long file | Done: `assistant/reads.ts` |
| CL-11 | Assistant ran out of rounds before answering | Done: a closing turn without tools |

Open question: sending a user's code to a third-party model provider (such as
DeepSeek) may need a liability clause in `docs/legal`.
