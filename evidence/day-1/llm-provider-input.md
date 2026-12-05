# Narration LLM provider — RECTOR input (Day-1 record)

**Recorded:** 2026-12-05. **Status:** RECTOR-gated supply closed — key present (count-verified, never displayed) and governing ruling recorded. No key value, endpoint credential, or secret-derived string is recorded in this file by design.

## Step 1 — key verification (without printing)

`grep -c '^TRACEWHY_LLM_API_KEY=' ~/Documents/secret/tracewhy/.env` → `1` (run 2026-12-05). The name is present exactly once; the value was never read, printed, copied, or recorded. The controller syncs the name to Vercel as a sensitive variable at the next boundary.

## Ruling (RECTOR, 2026-12-05 — supersedes the Anthropic preselection)

- **Provider:** OpenRouter — OpenAI-compatible chat completions at base `https://openrouter.ai/api/v1`.
- **Model:** GLM-5.3-flash. The exact OpenRouter slug is confirmed live from the models API at Task 16 / G9 — never guessed or hard-coded before that confirmation.
- **Structured output:** forced-tool variant of the plan's forced-tool design — the narration adapter (Task 35) implements the OpenRouter form of it.
- **Cost cap:** `NARRATOR_COST_CAP_USD = 0.02` (hard per-run cap ≤ $0.02; Task 16/G9 confirms live pricing against the models API).
- **Failover list:** haiku-class model via the same OpenRouter key, then the deterministic fallback sentence plan.

### Supersession

The G0 rider pre-ratified Anthropic `claude-haiku-4-5` pending Task 16's G9 live-price confirmation (`evidence/day-1/g0-design-approval.md`, "Rider (ADR-6 / open decision 3 — pre-ratification, not final)"). RECTOR's 2026-12-05 ruling supersedes that preselection: provider and model above are the governing choice from this record forward. Open decision 3 (ADR-6) itself still closes at G9 on feasibility + measured cost; a G9 failure ⇒ provider change or no-go, never silent deterministic-only shipping.

## What this produces

The `TRACEWHY_LLM_API_KEY` value is read by:

- **Task 16 / G9 harness** — live slug + pricing confirmation from the OpenRouter models API.
- **Task 35 `createNarrator()`** — the runtime narration client (OpenAI-compatible adapter, forced-tool structured output; LLM outputs only `hypothesis_order`, `sentence_plan`, `unknown_sentence_id`; no network beyond the provider call; no write path).

## Provenance

- Ruling: RECTOR's 2026-12-05 answer to the Task 15 ask (relayed by the controller; quoted in the controller ledger and summarized above).
- Superseded preselection: `evidence/day-1/g0-design-approval.md` — G0 rider on ADR-6 / open decision 3.
- Key handling: saved pre-checkpoint by RECTOR into the tracewhy secret env, clipboard → count-verified, never displayed (2026-12-05).
- Binding constraints carried into Tasks 16/35 unchanged: Global Constraints §16 narration block, ADR-1 (no novel prose, no tools, no write path), §20 test thresholds (recorded fixtures, no live calls in tests/CI), runtime-forbidden §1/§18 (secrets only in backend env/secret storage; RPC URLs redacted like keys — the OpenRouter base URL carries no credential and is recordable).
