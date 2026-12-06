/**
 * Narration adapter (ADR-1, ADR-6; SPEC-BE §16; plan Task 35).
 *
 * The model's only output surface is the forced `submit_selection` tool —
 * a schema-encoding device for the JSON selection: nothing executes, no
 * tools are available to the model at runtime, the request carries no tool
 * results, and there is no write path (§16 prohibits agentic tool use,
 * which stays absent). The tool's JSON schema enum-constrains every
 * catalog surface to the run's approved IDs (hypothesis IDs from the
 * graph; sentence IDs from the registry, filtered to the verdict and its
 * coverage preconditions) — the same constraints the Task 34 validator
 * enforces, so the wire contract and the validator cannot drift.
 *
 * Security boundary: deterministic validation, never the model. An attempt
 * is accepted only when `validateSelection` passes AND `validateNoteText`
 * passes on the rendered sentences. Two attempts maximum; any outage
 * (network error, non-200 status, unparsable response, unusable usage
 * block), timeout, or cost above the hard per-run cap degrades the run to
 * the deterministic fallback plan — which itself passes `validateSelection`
 * before it is ever returned (§16 applies to every published sentence).
 * The credential travels in the Authorization header only; request bodies
 * never contain it, and no error message embeds request material.
 *
 * Cost accounting uses decimal arithmetic on the Task 16-confirmed
 * per-token prices (config); an attempt whose usage cannot be costed is
 * treated as an outage path — an uncostable attempt cannot prove cap
 * compliance. A cap-exceeded attempt is discarded un-evaluated: output
 * obtained beyond the budget never reaches the published surface.
 */

import { z } from 'zod';

import { canonicalHash, rawHash } from '../canonical';
import { NarrationStatus, type SentencePlan, type Sufficiency } from '../entities';
import type { EvidenceGraph } from '../graph/graph';
import { DECIMAL } from '../decimal';
import type { SentenceId } from '../notes/library';
import {
  SENTENCE_LIBRARY_VERSION,
  SENTENCE_SPECS,
  renderPlannedSentence,
  planFallbackSentencePlan,
} from '../notes/library';
import {
  NARRATOR_PRICE_COMPLETION_USD_PER_TOKEN,
  NARRATOR_PRICE_PROMPT_USD_PER_TOKEN,
} from './config';
import { buildSystemPrompt, buildUserPayload } from './prompt';
import {
  validateNoteText,
  validateSelection,
  type ModelSelection,
  type ValidationReport,
  type Violation,
} from './validate';

type NarrationStatusValue = z.infer<typeof NarrationStatus>;

/** Mirrors the per-module seam convention (coingecko/client, solana/verifier). */
export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';
const TOOL_NAME = 'submit_selection';
const MAX_ATTEMPTS = 2;
const REQUEST_TIMEOUT_MS = 60_000;
/** The G9-measured request shape (Task 16): deterministic, bounded, low effort. */
const REQUEST_BODY_CONSTANTS = {
  temperature: 0,
  max_tokens: 3000,
  reasoning: { effort: 'low' },
} as const;

export type ModelAttempt = {
  attempt: 1 | 2;
  status: 'ACCEPTED' | 'REJECTED';
  violations: Violation[];
  costUsd: string;
  outputHash: string;
};

export type NarrationOutcome = {
  attempts: ModelAttempt[];
  status: NarrationStatusValue;
  plan: SentencePlan;
};

export type Narrator = {
  narrate(graph: EvidenceGraph, sufficiency: Sufficiency): Promise<NarrationOutcome>;
};

type ChatCompletionPayload = {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>;
    };
  }>;
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
};

/** The OpenRouter chat-completions request shape ratified in ADR-6. */
function chatRequestBody(
  model: string,
  systemPrompt: string,
  userPayload: string,
  tool: unknown,
): string {
  return JSON.stringify({
    model,
    ...REQUEST_BODY_CONSTANTS,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ],
    tools: [tool],
    tool_choice: { type: 'function', function: { name: TOOL_NAME } },
  });
}

/**
 * The forced tool's JSON schema: enum-constrained to the run's approved
 * hypothesis IDs and verdict-approved sentence IDs (FULL-coverage sentences
 * withheld unless the run has FULL coverage). Sorted for determinism.
 */
function buildSelectionTool(graph: EvidenceGraph): unknown {
  const verdict = graph.sufficiency.verdict;
  const approvedSentences = (Object.keys(SENTENCE_SPECS) as SentenceId[])
    .filter((id) => {
      const spec = SENTENCE_SPECS[id];
      if (!spec.allowedVerdicts.includes(verdict)) return false;
      if (spec.requiresCoverage === 'FULL' && graph.tradeCoverage?.coverage_state !== 'FULL')
        return false;
      return true;
    })
    .sort();
  const approvedHypotheses = graph.hypotheses.map((hypothesis) => hypothesis.hypothesis_id);
  return {
    type: 'function',
    function: {
      name: TOOL_NAME,
      description: 'Submit the slot-constrained narration selection over the approved catalogs.',
      parameters: {
        type: 'object',
        properties: {
          hypothesis_order: {
            type: 'array',
            items:
              approvedHypotheses.length > 0
                ? { type: 'string', enum: approvedHypotheses }
                : { type: 'string' },
            maxItems: approvedHypotheses.length,
          },
          sentence_plan: {
            type: 'array',
            items: {
              type: 'array',
              prefixItems: [
                { type: 'string', enum: approvedSentences },
                { type: 'array', items: { type: 'string' } },
              ],
              minItems: 2,
              maxItems: 2,
            },
          },
          unknown_sentence_id: { type: 'string', enum: approvedSentences },
        },
        required: ['hypothesis_order', 'sentence_plan'],
        additionalProperties: false,
      },
    },
  };
}

/** Decimal cost of one attempt from its usage block; null when it cannot be costed. */
function usageCost(usage: ChatCompletionPayload['usage']): InstanceType<typeof DECIMAL> | null {
  const promptTokens = usage?.prompt_tokens;
  const completionTokens = usage?.completion_tokens;
  if (
    typeof promptTokens !== 'number' ||
    !Number.isFinite(promptTokens) ||
    typeof completionTokens !== 'number' ||
    !Number.isFinite(completionTokens)
  ) {
    return null;
  }
  return new DECIMAL(promptTokens)
    .times(NARRATOR_PRICE_PROMPT_USD_PER_TOKEN)
    .plus(new DECIMAL(completionTokens).times(NARRATOR_PRICE_COMPLETION_USD_PER_TOKEN));
}

/** Plan → selection projection, for validating a returned plan through the same entry point. */
function planToSelection(plan: SentencePlan): ModelSelection {
  return {
    hypothesis_order: [...plan.hypothesis_order],
    sentence_plan: plan.sentences.map((sentence) => [
      sentence.sentence_id,
      [...sentence.fact_slot_ids],
    ]),
  };
}

/**
 * Typed conversion of a validated selection into a SentencePlan: registry
 * version, positional sentences, and `sentence_text_hash` over the exact
 * texts the note renderer later reproduces (via the registry's own
 * per-sentence renderer — no drift). `validation` is the neutral
 * pre-validation report; §16 still requires the run cycle to run the Task
 * 34 validator over the plan and carry its report into the published note.
 */
export function selectionToPlan(selection: ModelSelection, graph: EvidenceGraph): SentencePlan {
  const ctx = { graph, sufficiency: graph.sufficiency };
  const sentences = selection.sentence_plan.map(([sentenceId, factSlotIds]) => ({
    sentence_id: sentenceId,
    fact_slot_ids: [...factSlotIds],
  }));
  const texts = sentences.map((sentence) =>
    renderPlannedSentence(sentence.sentence_id as SentenceId, sentence.fact_slot_ids, ctx),
  );
  return {
    version: SENTENCE_LIBRARY_VERSION,
    hypothesis_order: [...selection.hypothesis_order],
    sentences,
    sentence_text_hash: canonicalHash(texts),
    validation: { ok: true, violations: [] },
  };
}

export function createNarrator(opts: {
  provider: string;
  model: string;
  apiKey: string;
  costCapUsd: string;
  fetchImpl?: FetchLike;
}): Narrator {
  if (opts.provider !== 'openrouter') {
    throw new Error(
      `narration adapter supports only the ratified openrouter provider, got "${opts.provider}"`,
    );
  }
  if (opts.apiKey.length === 0) {
    throw new Error('narration adapter requires a non-empty API key');
  }
  const costCap = new DECIMAL(opts.costCapUsd);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const systemPrompt = buildSystemPrompt();
  const textEncoder = new TextEncoder();

  /**
   * The deterministic fallback plan, validated through the same entry
   * point before return (§16). A failure here is an internal invariant
   * break — the registry is broken, never a data condition.
   */
  const validatedFallback = (graph: EvidenceGraph, sufficiency: Sufficiency): SentencePlan => {
    const plan = planFallbackSentencePlan(graph, sufficiency);
    const report = validateSelection(planToSelection(plan), graph, sufficiency);
    if (!report.ok) {
      throw new Error(
        `deterministic fallback plan failed validation: ${report.violations.map((v) => v.code).join(', ')}`,
      );
    }
    return plan;
  };

  return {
    async narrate(graph: EvidenceGraph, sufficiency: Sufficiency): Promise<NarrationOutcome> {
      const tool = buildSelectionTool(graph);
      const body = chatRequestBody(opts.model, systemPrompt, buildUserPayload(graph), tool);
      const attempts: ModelAttempt[] = [];
      let cumulative = new DECIMAL(0);

      for (let attemptIndex = 0; attemptIndex < MAX_ATTEMPTS; attemptIndex++) {
        const attemptNo = (attemptIndex + 1) as 1 | 2;
        // Hard per-run cap: spending at or over the cap leaves no budget for
        // another attempt — degrade exactly like a provider outage.
        if (cumulative.comparedTo(costCap) >= 0) break;

        let payload: ChatCompletionPayload;
        try {
          const response = await fetchImpl(`${OPENROUTER_BASE}/chat/completions`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${opts.apiKey}`, 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (response.status !== 200) continue; // provider outage — the attempt is spent un-costed
          const parsed: unknown = await response.json();
          // A 200 with a non-object body (e.g. literal `null`) is provider
          // malfunction — outage path, never a throw out of narrate().
          if (parsed === null || typeof parsed !== 'object') continue;
          payload = parsed as ChatCompletionPayload;
        } catch {
          continue; // network error or timeout — outage path, attempt spent un-costed
        }

        const cost = usageCost(payload.usage);
        if (cost === null) break; // uncostable usage cannot prove cap compliance
        if (cumulative.plus(cost).comparedTo(costCap) > 0) break; // cap exceeded → discard un-evaluated
        cumulative = cumulative.plus(cost);

        const message = payload.choices?.[0]?.message;
        const rawArguments = message?.tool_calls?.find((call) => call?.function?.name === TOOL_NAME)
          ?.function?.arguments;

        if (typeof rawArguments !== 'string') {
          attempts.push({
            attempt: attemptNo,
            status: 'REJECTED',
            violations: [
              {
                code: 'SCHEMA',
                detail: 'model returned prose instead of the forced submit_selection tool call',
              },
            ],
            costUsd: cost.toString(),
            outputHash: rawHash(
              textEncoder.encode(typeof message?.content === 'string' ? message.content : ''),
            ),
          });
          continue;
        }
        const outputHash = rawHash(textEncoder.encode(rawArguments));

        let selection: ModelSelection;
        try {
          selection = JSON.parse(rawArguments) as ModelSelection;
        } catch {
          attempts.push({
            attempt: attemptNo,
            status: 'REJECTED',
            violations: [{ code: 'SCHEMA', detail: 'tool arguments were not valid JSON' }],
            costUsd: cost.toString(),
            outputHash,
          });
          continue;
        }

        const report: ValidationReport = validateSelection(selection, graph, sufficiency);
        if (!report.ok) {
          attempts.push({
            attempt: attemptNo,
            status: 'REJECTED',
            violations: report.violations,
            costUsd: cost.toString(),
            outputHash,
          });
          continue;
        }

        // Second gate, per the §16 contract: the rendered sentence set must
        // also pass the text-level scan before the attempt is accepted.
        const plan = selectionToPlan(selection, graph);
        const rendered = plan.sentences.map((sentence) =>
          renderPlannedSentence(sentence.sentence_id as SentenceId, sentence.fact_slot_ids, {
            graph,
            sufficiency,
          }),
        );
        const textReport = validateNoteText(rendered.join(' '), graph);
        if (!textReport.ok) {
          attempts.push({
            attempt: attemptNo,
            status: 'REJECTED',
            violations: [...report.violations, ...textReport.violations],
            costUsd: cost.toString(),
            outputHash,
          });
          continue;
        }

        attempts.push({
          attempt: attemptNo,
          status: 'ACCEPTED',
          violations: [],
          costUsd: cost.toString(),
          outputHash,
        });
        return { attempts, status: 'LLM_ACCEPTED', plan };
      }

      // Both budgeted attempts were evaluated and rejected → LLM_REJECTED.
      // Any earlier exit (outage, timeout, uncostable or cap-busting usage)
      // leaves fewer evaluated attempts → FALLBACK, the degraded path.
      const status: NarrationStatusValue =
        attempts.length === MAX_ATTEMPTS ? 'LLM_REJECTED' : 'FALLBACK';
      return { attempts, status, plan: validatedFallback(graph, sufficiency) };
    },
  };
}

export type EvaluationCase = { graph: EvidenceGraph; sufficiency: Sufficiency };

/**
 * The evaluation runner Task 63 uses live: narrate every case and report
 * the accepted count, total and the first-pass acceptance rate (§16
 * requires ≥ 95% first-pass valid output). Deterministic decimal
 * serialization at four fraction digits.
 */
export async function evaluateNarration(
  narrator: Narrator,
  cases: EvaluationCase[],
): Promise<{ valid: number; total: number; firstPassRate: string }> {
  let valid = 0;
  let firstPass = 0;
  for (const evaluationCase of cases) {
    const outcome = await narrator.narrate(evaluationCase.graph, evaluationCase.sufficiency);
    if (outcome.status !== 'LLM_ACCEPTED') continue;
    valid += 1;
    if (outcome.attempts[0]?.status === 'ACCEPTED') firstPass += 1;
  }
  const total = cases.length;
  const firstPassRate = total === 0 ? '0.0000' : new DECIMAL(firstPass).div(total).toFixed(4);
  return { valid, total, firstPassRate };
}
