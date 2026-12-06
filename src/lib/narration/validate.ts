/**
 * Narration validator (plan Task 34; SPEC-BE §12.6, §16; ADR-1).
 *
 * The agent-assertion validator applies to every published TraceWhy
 * sentence: LLM-selected plans and the deterministic fallback alike pass
 * `validateSelection` before publication, and any rendered sentence set
 * (notes, push text) passes `validateNoteText`. One critical violation
 * rejects the entire attempt (§16); the validator never throws on invalid
 * input — every defect becomes a `Violation` on the report.
 *
 * Per-sentence check order: registry membership → verdict approval →
 * coverage approval → citation arity → citation resolution → approved
 * subject binding → slot type shape. The citation table, subject bindings
 * and fixed-slot sources are consumed directly from the Task 33 registry
 * (`CITED_SLOTS`, `subjectMatches`, `resolveFixedSlot`, `renderSentence`),
 * so the validator and the renderer cannot drift. Text-level checks run
 * over the joined rendered text with the same word accounting renderNote
 * applies to a note (headline + facts): the nine §12.6 forbidden causal
 * strings plus the five speculation words the registry scan already
 * rejects, source titles never quoted in agent prose, and the strict
 * under-170-words limit (≥ 170 is rejected).
 */

import {
  CITED_SLOTS,
  SENTENCE_SPECS,
  renderSentence,
  resolveFixedSlot,
  subjectMatches,
  type SentenceId,
  type SlotType,
} from '../notes/library';
import { HypothesisType, type Sufficiency } from '../entities';
import type { EvidenceGraph } from '../graph/graph';

export type ViolationCode =
  | 'SCHEMA'
  | 'UNKNOWN_HYPOTHESIS'
  | 'UNKNOWN_SENTENCE'
  | 'BAD_SLOT'
  | 'UNRESOLVED_CITATION'
  | 'CAUSAL_LANGUAGE'
  | 'VERDICT_ALTERATION'
  | 'WORD_LIMIT'
  | 'SOURCE_IN_AGENT_TEXT';

export type Violation = { code: ViolationCode; detail: string };

export type ValidationReport = { ok: boolean; violations: Violation[] };

/** The only structure the model may return (§16 model output contract). */
export type ModelSelection = {
  hypothesis_order: string[];
  sentence_plan: Array<[string, string[]]>;
  unknown_sentence_id?: string;
};

/** §12.6 note-word limit is strict: the validator rejects ≥ 170. */
const MAX_NOTE_WORDS = 170;

/**
 * The §12.6 forbidden causal strings (the docs list all nine) plus the five
 * speculation words the Task 33 registry scan already rejects. Single words
 * match on word boundaries — "improves" is not "proves".
 */
const FORBIDDEN_STRINGS: ReadonlyArray<{ phrase: string; pattern: RegExp }> = [
  { phrase: 'caused', pattern: /\bcaused\b/ },
  { phrase: 'drove', pattern: /\bdrove\b/ },
  { phrase: 'led to', pattern: /\bled to\b/ },
  { phrase: 'because of', pattern: /\bbecause of\b/ },
  { phrase: 'responsible for', pattern: /\bresponsible for\b/ },
  { phrase: 'the reason', pattern: /\bthe reason\b/ },
  { phrase: 'proves', pattern: /\bproves\b/ },
  { phrase: 'confirms', pattern: /\bconfirms\b/ },
  { phrase: 'demonstrates causation', pattern: /\bdemonstrates causation\b/ },
  { phrase: 'whales', pattern: /\bwhales\b/ },
  { phrase: 'manipulated', pattern: /\bmanipulated\b/ },
  { phrase: 'pump', pattern: /\bpump\b/ },
  { phrase: 'dump', pattern: /\bdump\b/ },
  { phrase: 'crash', pattern: /\bcrash\b/ },
];

const DECIMAL_SHAPE = /^[+-]?\d+(?:\.\d+)?$/;
const ISO_TIMESTAMP_SHAPE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** One resolved-value shape per registry slot type. */
const SLOT_SHAPES: Record<SlotType, (value: string) => boolean> = {
  percent: (value) => DECIMAL_SHAPE.test(value),
  price: (value) => DECIMAL_SHAPE.test(value),
  usd: (value) => DECIMAL_SHAPE.test(value),
  count: (value) => /^\d+$/.test(value),
  timestamp: (value) => ISO_TIMESTAMP_SHAPE.test(value) && !Number.isNaN(Date.parse(value)),
  hash: (value) => /^[0-9a-f]{64}$/i.test(value),
  token: (value) => /^[A-Z][A-Z0-9]{0,9}$/.test(value),
  duration: (value) => /^\d+$/.test(value),
  status: (value) => /^[A-Z][A-Z0-9_]*$/.test(value),
  hypothesis: (value) => HypothesisType.safeParse(value).success,
  missing_groups: (value) => value.length > 0,
};

const SELECTION_KEYS: ReadonlyArray<string> = ['hypothesis_order', 'sentence_plan', 'unknown_sentence_id'];

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function violation(code: ViolationCode, detail: string): Violation {
  return { code, detail };
}

/** The text-level scan shared by both entry points (§12.6 rules). */
function textViolations(text: string, graph: EvidenceGraph): Violation[] {
  const violations: Violation[] = [];
  const lowered = text.toLowerCase().replace(/\s+/g, ' ');
  for (const { phrase, pattern } of FORBIDDEN_STRINGS) {
    if (pattern.test(lowered)) {
      violations.push(violation('CAUSAL_LANGUAGE', `forbidden causal string "${phrase}" in agent text`));
    }
  }
  for (const event of graph.events) {
    const title = event.title.toLowerCase().replace(/\s+/g, ' ').trim();
    if (title.length > 0 && lowered.includes(title)) {
      violations.push(
        violation('SOURCE_IN_AGENT_TEXT', `agent text contains the source title of event ${event.event_id}`),
      );
    }
  }
  const words = countWords(text);
  if (words >= MAX_NOTE_WORDS) {
    violations.push(
      violation('WORD_LIMIT', `agent text renders ${words} words at or over the ${MAX_NOTE_WORDS}-word limit`),
    );
  }
  return violations;
}

/**
 * Structural checks on the selection itself. Selections arrive as parsed
 * model output, so the declared `ModelSelection` shape is enforced here —
 * a malformed or prose-carrying selection is SCHEMA-rejected whole before
 * any sentence is examined.
 */
function schemaViolations(selection: ModelSelection): Violation[] {
  if (typeof selection !== 'object' || selection === null || Array.isArray(selection)) {
    return [violation('SCHEMA', 'selection is not an object')];
  }
  const violations: Violation[] = [];
  const record = selection as Record<string, unknown>;
  const foreign = Object.keys(record)
    .filter((key) => !SELECTION_KEYS.includes(key))
    .sort();
  if (foreign.length > 0) {
    violations.push(violation('SCHEMA', `selection carries unapproved properties: ${foreign.join(', ')}`));
  }
  const { hypothesis_order, sentence_plan, unknown_sentence_id } = record;
  if (!Array.isArray(hypothesis_order) || !hypothesis_order.every((id) => typeof id === 'string')) {
    violations.push(violation('SCHEMA', 'hypothesis_order must be an array of strings'));
  } else {
    const seen = new Set<string>();
    for (const id of hypothesis_order as string[]) {
      if (seen.has(id)) {
        violations.push(violation('SCHEMA', `hypothesis_order repeats ${id}; an ordered subset has no duplicates`));
      }
      seen.add(id);
    }
  }
  if (!Array.isArray(sentence_plan) || sentence_plan.length === 0) {
    violations.push(violation('SCHEMA', 'sentence_plan must be a non-empty array of [sentence_id, fact_slot_ids] pairs'));
  } else {
    for (const entry of sentence_plan) {
      const pairOk =
        Array.isArray(entry) &&
        entry.length === 2 &&
        typeof entry[0] === 'string' &&
        Array.isArray(entry[1]) &&
        (entry[1] as unknown[]).every((id) => typeof id === 'string');
      if (!pairOk) {
        violations.push(violation('SCHEMA', 'sentence_plan entries must be [string, string[]] pairs'));
        break;
      }
    }
  }
  if (unknown_sentence_id !== undefined && typeof unknown_sentence_id !== 'string') {
    violations.push(violation('SCHEMA', 'unknown_sentence_id must be a string when present'));
  }
  return violations;
}

function unknownSentenceViolations(unknownId: string, graph: EvidenceGraph, sufficiency: Sufficiency): Violation[] {
  const spec = SENTENCE_SPECS[unknownId as SentenceId];
  if (spec === undefined) {
    return [violation('UNKNOWN_SENTENCE', `unknown_sentence_id "${unknownId}" is not an approved sentence id`)];
  }
  if (!spec.allowedVerdicts.includes(sufficiency.verdict)) {
    return [
      violation(
        'VERDICT_ALTERATION',
        `unknown_sentence_id ${unknownId} is not approved for verdict ${sufficiency.verdict}`,
      ),
    ];
  }
  return [];
}

/**
 * Validates one planned sentence and renders its registry text. Every
 * failure path stops at its first violation for that sentence; the report
 * accumulates across sentences.
 */
function checkSentence(
  sentenceId: string,
  factSlotIds: readonly string[],
  graph: EvidenceGraph,
  sufficiency: Sufficiency,
): { violations: Violation[]; text: string | null } {
  const spec = SENTENCE_SPECS[sentenceId as SentenceId];
  if (spec === undefined) {
    return {
      violations: [violation('UNKNOWN_SENTENCE', `sentence_plan carries unknown sentence id "${sentenceId}"`)],
      text: null,
    };
  }
  if (!spec.allowedVerdicts.includes(sufficiency.verdict)) {
    return {
      violations: [
        violation('VERDICT_ALTERATION', `sentence ${sentenceId} is not approved for verdict ${sufficiency.verdict}`),
      ],
      text: null,
    };
  }
  if (spec.requiresCoverage === 'FULL' && graph.tradeCoverage?.coverage_state !== 'FULL') {
    return {
      violations: [
        violation('UNKNOWN_SENTENCE', `sentence ${sentenceId} requires FULL trade coverage, which this run does not have`),
      ],
      text: null,
    };
  }
  const cited = CITED_SLOTS[sentenceId as SentenceId];
  if (factSlotIds.length !== cited.length) {
    return {
      violations: [
        violation(
          'BAD_SLOT',
          `sentence ${sentenceId} expects ${cited.length} fact slot citations but received ${factSlotIds.length}`,
        ),
      ],
      text: null,
    };
  }

  const violations: Violation[] = [];
  const slots: Record<string, string> = {};
  cited.forEach((binding, index) => {
    const ref = factSlotIds[index];
    if (ref === undefined) {
      violations.push(violation('UNRESOLVED_CITATION', `sentence ${sentenceId} cites no fact for slot ${binding.key}`));
      return;
    }
    // The slot's TYPE comes from the registry spec (e.g. reserve_usd: 'usd');
    // SLOT_SHAPES is keyed by slot type, never by placeholder key.
    const slotType = spec.slots[binding.key];
    const shape = slotType === undefined ? undefined : SLOT_SHAPES[slotType];
    if (shape === undefined) {
      violations.push(violation('BAD_SLOT', `sentence ${sentenceId} declares unknown slot key ${binding.key}`));
      return;
    }
    if (sentenceId.startsWith('hypothesis.')) {
      const hypothesis = graph.hypotheses.find((candidate) => candidate.hypothesis_id === ref);
      if (hypothesis === undefined) {
        violations.push(
          violation('UNKNOWN_HYPOTHESIS', `sentence ${sentenceId} cites hypothesis ${ref} outside the graph`),
        );
        return;
      }
      if (!shape(hypothesis.type)) {
        violations.push(
          violation('BAD_SLOT', `slot ${binding.key} of sentence ${sentenceId} received a value of the wrong type`),
        );
        return;
      }
      slots[binding.key] = hypothesis.type;
      return;
    }
    const observation = graph.observations.find((candidate) => candidate.fact_id === ref);
    if (observation === undefined || observation.value === '') {
      violations.push(
        violation(
          'UNRESOLVED_CITATION',
          `sentence ${sentenceId} cites fact ${ref} which does not resolve to a valued graph observation`,
        ),
      );
      return;
    }
    if (!subjectMatches(observation.subject, binding.match)) {
      violations.push(
        violation(
          'BAD_SLOT',
          `slot ${binding.key} of sentence ${sentenceId} does not cite an approved subject (got ${observation.subject})`,
        ),
      );
      return;
    }
    if (!shape(observation.value)) {
      violations.push(
        violation('BAD_SLOT', `slot ${binding.key} of sentence ${sentenceId} received a value of the wrong type`),
      );
      return;
    }
    slots[binding.key] = observation.value;
  });
  if (violations.length > 0) return { violations, text: null };

  for (const key of Object.keys(spec.slots)) {
    if (key in slots) continue;
    const slotType = spec.slots[key];
    try {
      // The registry's own fixed-slot source: reuse, never re-implement.
      const value = resolveFixedSlot(sentenceId as SentenceId, key, { graph, sufficiency });
      if (slotType === undefined || !SLOT_SHAPES[slotType](value)) {
        return {
          violations: [
            violation('BAD_SLOT', `fixed slot ${key} of sentence ${sentenceId} resolved a value of the wrong type`),
          ],
          text: null,
        };
      }
      slots[key] = value;
    } catch (error) {
      return {
        violations: [
          violation(
            'BAD_SLOT',
            `fixed slot ${key} of sentence ${sentenceId} has no source in this run: ${
              error instanceof Error ? error.message : String(error)
            }`,
          ),
        ],
        text: null,
      };
    }
  }
  try {
    return { violations: [], text: renderSentence(sentenceId as SentenceId, slots) };
  } catch (error) {
    return {
      violations: [
        violation(
          'BAD_SLOT',
          `sentence ${sentenceId} failed registry rendering: ${error instanceof Error ? error.message : String(error)}`,
        ),
      ],
      text: null,
    };
  }
}

/**
 * Validates a model selection against the run's evidence graph and
 * sufficiency. The returned report is the §16 validation result the run
 * cycle carries into the note; `ok` is true only when nothing violated.
 */
export function validateSelection(
  selection: ModelSelection,
  graph: EvidenceGraph,
  sufficiency: Sufficiency,
): ValidationReport {
  const schema = schemaViolations(selection);
  if (schema.length > 0) return { ok: false, violations: schema };

  const violations: Violation[] = [];
  const hypothesisIds = new Set(graph.hypotheses.map((hypothesis) => hypothesis.hypothesis_id));

  if (sufficiency.verdict !== 'CONTEXT_SUFFICIENT' && selection.hypothesis_order.length > 0) {
    violations.push(
      violation(
        'VERDICT_ALTERATION',
        `hypothesis_order must be empty for verdict ${sufficiency.verdict}`,
      ),
    );
  }
  for (const id of selection.hypothesis_order) {
    if (!hypothesisIds.has(id)) {
      violations.push(violation('UNKNOWN_HYPOTHESIS', `hypothesis_order references ${id} outside the graph`));
    }
  }
  if (selection.unknown_sentence_id !== undefined) {
    violations.push(...unknownSentenceViolations(selection.unknown_sentence_id, graph, sufficiency));
  }

  const rendered: string[] = [];
  for (const [sentenceId, factSlotIds] of selection.sentence_plan) {
    const checked = checkSentence(sentenceId, factSlotIds, graph, sufficiency);
    violations.push(...checked.violations);
    if (checked.text !== null) rendered.push(checked.text);
  }

  violations.push(...textViolations(rendered.join(' '), graph));
  return { ok: violations.length === 0, violations };
}

/**
 * The text-level scan for any rendered sentence set — rendered notes,
 * the deterministic fallback and push text alike: forbidden causal
 * strings, source titles in agent prose, and the strict word limit.
 */
export function validateNoteText(text: string, graph: EvidenceGraph): ValidationReport {
  const violations = textViolations(text, graph);
  return { ok: violations.length === 0, violations };
}
