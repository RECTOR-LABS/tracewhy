/**
 * Narration provider configuration — RECTOR-ratified values (2026-12-05), recorded in ADR-6
 * (docs/DESIGN-ADR.md) against the G9 feasibility evidence
 * (evidence/day-1/g9-llm-feasibility.json).
 *
 * The model slug was taken verbatim from the live OpenRouter models API at Task 16 Step 1
 * (never guessed); the per-run cost cap is confirmed against measured G9 usage on the actual
 * prompt shapes ($0.0014063–$0.0015198 per full attempt pair, cap ≤ $0.02).
 *
 * The Task 35 narration adapter reads these constants; nothing else may hard-code them.
 */

export const NARRATOR_PROVIDER = 'openrouter' as const;

export const NARRATOR_MODEL = 'z-ai/glm-5.3-flash' as const;

export const NARRATOR_COST_CAP_USD = '0.02' as const;

/**
 * Per-token prices — Task 16-confirmed live from the OpenRouter models API
 * pricing field (2026-12-05T10:47:35.615Z, evidence/day-1/g9-llm-feasibility.json
 * `pricing.per_token`), USD per token. The adapter computes every attempt's
 * cost from these; no other value in the codebase prices a token.
 */
export const NARRATOR_PRICE_PROMPT_USD_PER_TOKEN = '0.00000015' as const;

export const NARRATOR_PRICE_COMPLETION_USD_PER_TOKEN = '0.0000005' as const;

export const PROMPT_VERSION = '1.0.0' as const;
