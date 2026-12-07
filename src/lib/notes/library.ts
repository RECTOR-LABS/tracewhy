/**
 * Versioned sentence library, slot registry, deterministic renderer
 * (plan Task 33; SPEC-BE §12.6 causal language, §15 hashing, §16
 * slot-constrained narration).
 *
 * The registry is the single source of truth the narration validator
 * (Task 34), the G9 script's inline mini-registry (Task 16) and the push
 * templates (Task 44) consume. Rendering never invents prose: a rendered
 * sentence is its registry text with slots substituted, and every slot value
 * resolves from the hashed evidence graph or a fixed entity/enum source —
 * never from model output, never from source text.
 *
 * Slot-sourcing contract (the derivation Task 34 re-implements):
 *
 *   - Observation-cited slots (`fact_slot_ids`, positional in registry key
 *     order): headline.move percent; move.interval percent; pool.state
 *     reserve_usd + volume_usd; category.context percent; broad.market
 *     percent; anomalous.trades count; liquidity.composition percent;
 *     quiet.baseline baseline_usd. The cited fact's subject must match the
 *     approved subject set for that slot (the §16 "exact fact/value slots
 *     each sentence may use") and its value renders verbatim.
 *   - Hypothesis slots: hypothesis.candidate / hypothesis.alternative cite
 *     one graph hypothesis ID each (`HYP:…`); the slot renders that
 *     hypothesis's HypothesisType name.
 *   - Fixed-entity slots: headline.move start/end and move.interval count
 *     from `moveInterval`; pool.activity count and quiet.baseline
 *     trade_count from `tradeCoverage.returned_rows`; facts.summary counts
 *     from graph cardinalities (contemporaneous = BEFORE_MOVE/DURING_MOVE).
 *   - Enum/entity-source slots (never graph facts): status from the run's
 *     TerminalFailure code; missing_groups from the sufficiency entity's
 *     failed required checks.
 *
 * Numeric-slot resolution is also the quiet-tick block: on a quiet tick the
 * move/pool/trade observations these slots cite do not exist in the graph,
 * so any plan reaching for them fails citation resolution before publication
 * (§16; the registry deliberately has no separate move-required column).
 *
 * Caller contracts carried to later tasks:
 *   - renderNote pins `mode: 'LIVE'`, `narration_mode: 'FALLBACK'` and
 *     `model_version: 'deterministic'`; the run cycle (Task 36) overwrites
 *     narration_mode/model_version from its narrate outcome, and the replay
 *     engine (Task 38) overwrites mode to 'REPLAY' before publication.
 *   - Quiet-baseline volume: the baseline_usd slot cites the run-cycle
 *     observation `pool:volume_usd_window` carrying the quiet-window volume
 *     (same subject convention as the move-window volume).
 */

import { canonicalHash } from '../canonical';
import type { EvidenceGraph } from '../graph/graph';
import {
  TerminalFailure,
  type Note,
  type Observation,
  type SentencePlan,
  type Sufficiency,
} from '../entities';
import { PROMPT_VERSION } from '../narration/config';
import policy from './policy.json';

export const SENTENCE_LIBRARY_VERSION = '1.0.0' as const;

export type SlotType =
  | 'percent'
  | 'price'
  | 'usd'
  | 'count'
  | 'timestamp'
  | 'hash'
  | 'token'
  | 'duration'
  | 'status'
  | 'hypothesis'
  | 'missing_groups';

export type SentenceId =
  | 'headline.move'
  | 'headline.quiet'
  | 'headline.failure'
  | 'headline.insufficient'
  | 'move.interval'
  | 'facts.summary'
  | 'pool.state'
  | 'category.context'
  | 'broad.market'
  | 'pool.activity'
  | 'anomalous.trades'
  | 'liquidity.composition'
  | 'liquidity.unavailable'
  | 'attention.context'
  | 'event.tokenNews'
  | 'event.missing'
  | 'hypothesis.candidate'
  | 'hypothesis.alternative'
  | 'unknown.line'
  | 'quiet.baseline'
  | 'failure.status'
  | 'insufficient.groups'
  | 'disclosure.sourcesOnly';

/** The pre-registered asset's display symbol (ADR-5 target; §12.4 names raw_JUP, §12.6 examples use JUP). */
export const TOKEN_DISPLAY = 'JUP';

/** The note word limit is strict: the validator rejects ≥ 170 (§12.6). */
const MAX_NOTE_WORDS = 170;

type Verdict = Sufficiency['verdict'];

export type SentenceSpec = {
  text: string;
  slots: Record<string, SlotType>;
  allowedVerdicts: Verdict[];
  requiresCoverage?: 'FULL';
};

const CONTEXT_SUFFICIENT: Verdict[] = ['CONTEXT_SUFFICIENT'];
const NOT_EVALUATED: Verdict[] = ['NOT_EVALUATED'];
const INSUFFICIENT_EVIDENCE: Verdict[] = ['INSUFFICIENT_EVIDENCE'];

/**
 * The approved sentence registry (plan Task 33 table, verbatim). Allowed
 * verdicts are independent per §6; `requiresCoverage: 'FULL'` marks the two
 * sentences whose evidence exists only under FULL trade coverage.
 */
export const SENTENCE_SPECS: Record<SentenceId, SentenceSpec> = {
  'headline.move': {
    text: '{token} moved {percent} between {start} and {end}.',
    slots: { token: 'token', percent: 'percent', start: 'timestamp', end: 'timestamp' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'headline.quiet': {
    text: 'No configured move was found in closed 15-minute candles.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'headline.failure': {
    text: 'The run ended in {status}.',
    slots: { status: 'status' },
    allowedVerdicts: NOT_EVALUATED,
  },
  'headline.insufficient': {
    text: 'The available evidence was insufficient for a defensible note.',
    slots: {},
    allowedVerdicts: INSUFFICIENT_EVIDENCE,
  },
  'move.interval': {
    text: 'The move interval was observed in closed 15-minute candles (cumulative return {percent}, {count} candles).',
    slots: { percent: 'percent', count: 'count' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'facts.summary': {
    text: '{fact_count} facts and {event_count} contemporaneous events were observed for this run.',
    slots: { fact_count: 'count', event_count: 'count' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'pool.state': {
    text: 'Pool reserves were observed at {reserve_usd} with 24h volume {volume_usd}.',
    slots: { reserve_usd: 'usd', volume_usd: 'usd' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'category.context': {
    text: "The token's category changed {percent} over 24h; the token was associated with, and moved alongside, the category.",
    slots: { percent: 'percent' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'broad.market': {
    text: 'The broad market changed {percent} over 24h (coinciding context).',
    slots: { percent: 'percent' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'pool.activity': {
    text: '{count} sampled trades were observed in the move window.',
    slots: { count: 'count' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
    requiresCoverage: 'FULL',
  },
  'anomalous.trades': {
    text: 'CoinGecko flagged {count} sampled trades as anomalous.',
    slots: { count: 'count' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
    requiresCoverage: 'FULL',
  },
  'liquidity.composition': {
    text: 'Raw reserve composition changed between accepted runs (ratio change {percent}); impact is unproven.',
    slots: { percent: 'percent' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'liquidity.unavailable': {
    text: 'No qualifying prior run was available for a liquidity comparison within the last hour.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'attention.context': {
    text: 'The token was not observed in the returned trending set.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'event.tokenNews': {
    text: 'A contemporaneous source item was observed: a candidate, not a verified cause.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'event.missing': {
    text: 'No contemporaneous source was found in the acquired feeds.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'hypothesis.candidate': {
    text: '{hypothesis} is a candidate explanation consistent with the observed facts; this does not establish causation.',
    slots: { hypothesis: 'hypothesis' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'hypothesis.alternative': {
    text: 'An alternative candidate is {hypothesis}; both remain unproven.',
    slots: { hypothesis: 'hypothesis' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'unknown.line': {
    text: 'Cause: unknown — the evidence does not support a defensible single cause.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'quiet.baseline': {
    text: 'Quiet-window baseline facts were observed ({trade_count} trades, {baseline_usd} volume).',
    slots: { trade_count: 'count', baseline_usd: 'usd' },
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
  'failure.status': {
    text: '{status} — no evidence-based note exists for this run.',
    slots: { status: 'status' },
    allowedVerdicts: NOT_EVALUATED,
  },
  'insufficient.groups': {
    text: 'Required evidence was missing or inconsistent: {missing_groups}.',
    slots: { missing_groups: 'missing_groups' },
    allowedVerdicts: INSUFFICIENT_EVIDENCE,
  },
  'disclosure.sourcesOnly': {
    text: 'Sources: CoinGecko news and insights only.',
    slots: {},
    allowedVerdicts: CONTEXT_SUFFICIENT,
  },
};

// ---------------------------------------------------------------------------
// Citation table (the §16 approved slot bindings per sentence)
// ---------------------------------------------------------------------------

type SubjectMatch = { exact?: readonly string[]; prefix?: string; suffix?: string };

type CitedSlot = { key: string; match: SubjectMatch };

/**
 * Ordered observation/hypothesis-cited slot keys per sentence. A plan's
 * `fact_slot_ids` fill exactly these keys in this order; every other slot
 * resolves from a fixed entity/enum source. Exported for the Task 34
 * validator, which checks citations against this table before rendering.
 */
export const CITED_SLOTS: Record<SentenceId, readonly CitedSlot[]> = {
  'headline.move': [{ key: 'percent', match: { exact: ['move:cumulative_return_extended_pct'] } }],
  'headline.quiet': [],
  'headline.failure': [],
  'headline.insufficient': [],
  'move.interval': [{ key: 'percent', match: { exact: ['move:cumulative_return_extended_pct'] } }],
  'facts.summary': [],
  'pool.state': [
    { key: 'reserve_usd', match: { exact: ['pool:reserve_in_usd'] } },
    { key: 'volume_usd', match: { exact: ['pool:volume_usd_h24'] } },
  ],
  'category.context': [{ key: 'percent', match: { prefix: 'category:', suffix: ':24h_change_pct' } }],
  'broad.market': [{ key: 'percent', match: { exact: ['global:24h_market_cap_change_pct'] } }],
  'pool.activity': [],
  'anomalous.trades': [{ key: 'count', match: { exact: ['trades:anomalous_count'] } }],
  'liquidity.composition': [{ key: 'percent', match: { exact: ['pool:reserve_ratio_change_pct'] } }],
  'liquidity.unavailable': [],
  'attention.context': [],
  'event.tokenNews': [],
  'event.missing': [],
  'hypothesis.candidate': [{ key: 'hypothesis', match: { prefix: 'HYP:' } }],
  'hypothesis.alternative': [{ key: 'hypothesis', match: { prefix: 'HYP:' } }],
  'unknown.line': [],
  'quiet.baseline': [{ key: 'baseline_usd', match: { exact: ['pool:volume_usd_window'] } }],
  'failure.status': [],
  'insufficient.groups': [],
  'disclosure.sourcesOnly': [],
};

// ---------------------------------------------------------------------------
// Slot and evidence resolution
// ---------------------------------------------------------------------------

type RenderContext = {
  graph: EvidenceGraph;
  sufficiency: Sufficiency;
};

type PlannedSentence = { sentence_id: SentenceId; fact_slot_ids: string[] };

const HARD_FAILURE_REASON = /^hard failure ([A-Z_]+)$/;

/**
 * The run's TerminalFailure code, carried by the sufficiency entity's
 * deterministic reasons (`hard failure <CODE>` from the graph builder).
 * The EvidenceGraph shape itself has no failure slot; this parse is the
 * only §16-compatible source for the status sentences.
 */
function hardFailureOf(sufficiency: Sufficiency): string {
  for (const reason of sufficiency.deterministic_reasons) {
    const match = HARD_FAILURE_REASON.exec(reason);
    const code = match?.[1];
    if (code !== undefined && TerminalFailure.safeParse(code).success) return code;
  }
  throw new Error('NOT_EVALUATED sufficiency carries no TerminalFailure code in deterministic_reasons');
}

/** Distinct failed required-check groups, in required_checks order. */
function missingGroupsValue(sufficiency: Sufficiency): string {
  const groups: string[] = [];
  for (const check of sufficiency.required_checks) {
    if (!check.passed && !groups.includes(check.group)) groups.push(check.group);
  }
  if (groups.length === 0) {
    throw new Error('INSUFFICIENT_EVIDENCE sufficiency lists no failed required check');
  }
  return groups.join(', ');
}

/** Events inside the causation-capable window (§12.2: BEFORE_MOVE / DURING_MOVE). */
function contemporaneousEvents(graph: EvidenceGraph): EvidenceGraph['events'] {
  return graph.events.filter((event) => event.time_relation === 'BEFORE_MOVE' || event.time_relation === 'DURING_MOVE');
}

function intervalOf(graph: EvidenceGraph): NonNullable<EvidenceGraph['moveInterval']> {
  if (graph.moveInterval === null) throw new Error(`sentence requires a move interval absent from the graph`);
  return graph.moveInterval;
}

function coverageOf(graph: EvidenceGraph): NonNullable<EvidenceGraph['tradeCoverage']> {
  if (graph.tradeCoverage === null) throw new Error('sentence requires trade coverage absent from the graph');
  return graph.tradeCoverage;
}

function observationBySubject(graph: EvidenceGraph, subject: string): Observation {
  const match = graph.observations.find((obs) => obs.subject === subject);
  if (match === undefined) throw new Error(`observation ${subject} absent from the graph`);
  if (match.value === '') throw new Error(`observation ${subject} carries no value`);
  return match;
}

/** Exported for the Task 34 validator, which re-checks the same binding. */
export function subjectMatches(subject: string, match: SubjectMatch): boolean {
  if (match.exact !== undefined && !match.exact.includes(subject)) return false;
  if (match.prefix !== undefined && !subject.startsWith(match.prefix)) return false;
  if (match.suffix !== undefined && !subject.endsWith(match.suffix)) return false;
  return true;
}

/**
 * Pure registry substitution: the key set must equal the registry's, every
 * placeholder must be filled, and the result is the spec text with slots
 * substituted — nothing else.
 */
export function renderSentence(id: SentenceId, slots: Record<string, string>): string {
  const spec = SENTENCE_SPECS[id];
  if (spec === undefined) throw new Error(`unknown sentence id ${id}`);
  const expectedKeys = Object.keys(spec.slots).sort();
  const providedKeys = Object.keys(slots).sort();
  if (expectedKeys.length !== providedKeys.length || expectedKeys.some((key, index) => key !== providedKeys[index])) {
    throw new Error(
      `sentence ${id} expects slots {${expectedKeys.join(', ')}} but received {${providedKeys.join(', ')}}`,
    );
  }
  let rendered = spec.text;
  for (const [key, value] of Object.entries(slots)) {
    rendered = rendered.replaceAll(`{${key}}`, value);
  }
  if (rendered.includes('{')) throw new Error(`sentence ${id} left a placeholder unfilled`);
  return rendered;
}

/**
 * Resolves one plan sentence to its rendered text (shared by planner, note
 * renderer and the Task 35 narration adapter, whose sentence plans must
 * hash exactly what the note renderer later reproduces).
 */
export function renderPlannedSentence(id: SentenceId, factSlotIds: readonly string[], ctx: RenderContext): string {
  const spec = SENTENCE_SPECS[id];
  if (spec === undefined) throw new Error(`unknown sentence id ${id}`);
  const cited = CITED_SLOTS[id];
  if (factSlotIds.length !== cited.length) {
    throw new Error(
      `sentence ${id} expects ${cited.length} fact slot citations but received ${factSlotIds.length}`,
    );
  }
  const slots: Record<string, string> = {};
  cited.forEach((citedSlot, index) => {
    const ref = factSlotIds[index];
    if (ref === undefined) throw new Error(`sentence ${id} cites no fact for slot ${citedSlot.key}`);
    if (id.startsWith('hypothesis.')) {
      const hypothesis = ctx.graph.hypotheses.find((candidate) => candidate.hypothesis_id === ref);
      if (hypothesis === undefined) {
        throw new Error(`sentence ${id} cites hypothesis ${ref} outside the graph`);
      }
      slots[citedSlot.key] = hypothesis.type;
      return;
    }
    const observation = ctx.graph.observations.find((candidate) => candidate.fact_id === ref);
    if (observation === undefined) throw new Error(`sentence ${id} cites fact ${ref} outside the graph`);
    if (!subjectMatches(observation.subject, citedSlot.match)) {
      throw new Error(
        `slot ${citedSlot.key} of sentence ${id} does not cite an approved subject (got ${observation.subject})`,
      );
    }
    if (observation.value === '') throw new Error(`cited fact ${ref} carries no value`);
    slots[citedSlot.key] = observation.value;
  });
  for (const key of Object.keys(spec.slots)) {
    if (key in slots) continue;
    slots[key] = resolveFixedSlot(id, key, ctx);
  }
  return renderSentence(id, slots);
}

/**
 * Resolves a non-cited slot from its fixed entity/enum source. Throwing is
 * the internal contract (the renderer fails closed); the Task 34 validator
 * reuses this exact source and converts throws into BAD_SLOT violations,
 * so the two paths cannot drift.
 */
export function resolveFixedSlot(id: SentenceId, key: string, ctx: RenderContext): string {
  const binding = `${id}:${key}`;
  switch (binding) {
    case 'headline.move:token':
      return TOKEN_DISPLAY;
    case 'headline.move:start':
      return intervalOf(ctx.graph).move_start;
    case 'headline.move:end':
      return intervalOf(ctx.graph).move_end;
    case 'move.interval:count':
      return String(intervalOf(ctx.graph).candle_count);
    case 'facts.summary:fact_count':
      return String(ctx.graph.observations.length);
    case 'facts.summary:event_count':
      return String(contemporaneousEvents(ctx.graph).length);
    case 'pool.activity:count':
    case 'quiet.baseline:trade_count':
      return String(coverageOf(ctx.graph).returned_rows);
    case 'headline.failure:status':
    case 'failure.status:status':
      return hardFailureOf(ctx.sufficiency);
    case 'insufficient.groups:missing_groups':
      return missingGroupsValue(ctx.sufficiency);
    default:
      throw new Error(`sentence ${id} has no fixed source for slot ${key}`);
  }
}

// ---------------------------------------------------------------------------
// Deterministic fallback plan
// ---------------------------------------------------------------------------

function planned(id: SentenceId, factSlotIds: readonly string[] = []): PlannedSentence {
  return { sentence_id: id, fact_slot_ids: [...factSlotIds] };
}

function citedFactId(graph: EvidenceGraph, subject: string): string {
  return observationBySubject(graph, subject).fact_id;
}

/** First category context fact by content-sorted subject, when any exists. */
function categoryFact(graph: EvidenceGraph): Observation | undefined {
  return graph.observations
    .filter((obs) => obs.subject.startsWith('category:') && obs.subject.endsWith(':24h_change_pct'))
    .sort((a, b) => (a.subject < b.subject ? -1 : a.subject > b.subject ? 1 : 0))[0];
}

function fallbackSentences(graph: EvidenceGraph, sufficiency: Sufficiency): PlannedSentence[] {
  if (sufficiency.verdict === 'NOT_EVALUATED') {
    return [planned('headline.failure'), planned('failure.status')];
  }
  if (sufficiency.verdict === 'INSUFFICIENT_EVIDENCE') {
    return [planned('headline.insufficient'), planned('insufficient.groups')];
  }

  const interval = graph.moveInterval;
  const coverage = graph.tradeCoverage;
  const fullCoverage = coverage?.coverage_state === 'FULL';
  const quietBaseline = coverage?.coverage_state === 'QUIET_BASELINE';
  const contemporaneousNews = contemporaneousEvents(graph).filter(
    (event) => event.class === 'NEWS' || event.class === 'INSIGHT',
  );

  const sentences: PlannedSentence[] = [];
  if (interval === null) {
    sentences.push(planned('headline.quiet'));
  } else {
    const moveReturn = citedFactId(graph, 'move:cumulative_return_extended_pct');
    sentences.push(planned('headline.move', [moveReturn]));
    sentences.push(planned('move.interval', [moveReturn]));
  }
  sentences.push(planned('facts.summary'));
  sentences.push(
    planned('pool.state', [citedFactId(graph, 'pool:reserve_in_usd'), citedFactId(graph, 'pool:volume_usd_h24')]),
  );
  const category = categoryFact(graph);
  if (category !== undefined) sentences.push(planned('category.context', [category.fact_id]));
  const broadMarket = graph.observations.find((obs) => obs.subject === 'global:24h_market_cap_change_pct');
  if (broadMarket !== undefined) sentences.push(planned('broad.market', [broadMarket.fact_id]));
  if (interval !== null) {
    if (fullCoverage) {
      sentences.push(planned('pool.activity'));
      const anomalous = graph.observations.find((obs) => obs.subject === 'trades:anomalous_count');
      if (anomalous !== undefined) sentences.push(planned('anomalous.trades', [anomalous.fact_id]));
    }
    const composition = graph.observations.find((obs) => obs.subject === 'pool:reserve_ratio_change_pct');
    if (composition !== undefined) {
      // FR-15: the ratio-change observation exists only under an emitted
      // (all five conditions) liquidity prior.
      sentences.push(planned('liquidity.composition', [composition.fact_id]));
    } else if (graph.missing.some((record) => record.subject === 'liquidity_prior')) {
      // The move run considered a prior and the graph discloses its
      // rejection (§12.4 disclosure vehicle).
      sentences.push(planned('liquidity.unavailable'));
    }
  }
  if (quietBaseline && graph.observations.some((obs) => obs.subject === 'pool:volume_usd_window')) {
    const baselineVolume = citedFactId(graph, 'pool:volume_usd_window');
    sentences.push(planned('quiet.baseline', [baselineVolume]));
  }
  const trendingObserved = graph.observations.some((obs) => obs.subject.startsWith('trending:'));
  if (!trendingObserved) sentences.push(planned('attention.context'));
  if (contemporaneousNews.length > 0) {
    sentences.push(planned('event.tokenNews'));
    sentences.push(planned('disclosure.sourcesOnly'));
  } else {
    sentences.push(planned('event.missing'));
  }
  // Deterministic presentation: the leading candidate, then its leading
  // alternative (FR-13); remaining candidates stay in hypothesis_order, the
  // note's candidate_hypothesis_ids and the graph.
  if (graph.hypotheses[0] !== undefined) {
    sentences.push(planned('hypothesis.candidate', [graph.hypotheses[0].hypothesis_id]));
  }
  if (graph.hypotheses[1] !== undefined) {
    sentences.push(planned('hypothesis.alternative', [graph.hypotheses[1].hypothesis_id]));
  }
  sentences.push(planned('unknown.line'));
  return sentences;
}

/**
 * The deterministic sentence plan (§16 fallback; per-run mandatory). For
 * INSUFFICIENT_EVIDENCE it is exactly headline.insufficient +
 * insufficient.groups. `validation` is the neutral pre-validation report —
 * §16 still requires the run cycle to run the Task 34 validator over the
 * plan and carry its report into the published note before publication.
 */
export function planFallbackSentencePlan(graph: EvidenceGraph, sufficiency: Sufficiency): SentencePlan {
  const sentences = fallbackSentences(graph, sufficiency);
  const texts = sentences.map((sentence) => renderPlannedSentence(sentence.sentence_id, sentence.fact_slot_ids, { graph, sufficiency }));
  return {
    version: SENTENCE_LIBRARY_VERSION,
    // A note that presents no candidates (status-only, or insufficient for a
    // defensible note) presents no hypothesis order either; UNPROVEN
    // candidates stay in the graph, never in the note.
    hypothesis_order:
      sufficiency.verdict === 'CONTEXT_SUFFICIENT'
        ? graph.hypotheses.map((hypothesis) => hypothesis.hypothesis_id)
        : [],
    sentences,
    sentence_text_hash: canonicalHash(texts),
    validation: { ok: true, violations: [] },
  };
}

// ---------------------------------------------------------------------------
// Note rendering
// ---------------------------------------------------------------------------

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** §15 sentence-plan hash: canonical hash of approved sentence IDs and typed fact slots. */
function sentencePlanHashOf(plan: SentencePlan): string {
  return canonicalHash({ version: plan.version, hypothesis_order: plan.hypothesis_order, sentences: plan.sentences });
}

/**
 * Renders a validated sentence plan into the §15 Note entity. Fails closed
 * on: foreign plan version, hypothesis references outside the graph,
 * sentences not approved for the run's verdict or coverage state, citations
 * that resolve differently than `sentence_text_hash` pins, and notes at or
 * over the 170-word limit — a plan that cannot render honestly never
 * becomes a note.
 */
export function renderNote(plan: SentencePlan, graph: EvidenceGraph, sufficiency: Sufficiency): Note {
  if (plan.version !== SENTENCE_LIBRARY_VERSION) {
    throw new Error(`plan version ${plan.version} does not match sentence library ${SENTENCE_LIBRARY_VERSION}`);
  }
  const hypothesisIds = new Set(graph.hypotheses.map((hypothesis) => hypothesis.hypothesis_id));
  for (const id of plan.hypothesis_order) {
    if (!hypothesisIds.has(id)) throw new Error(`plan hypothesis ${id} is not a graph hypothesis`);
  }
  const ctx: RenderContext = { graph, sufficiency };
  const texts: string[] = [];
  for (const sentence of plan.sentences) {
    const id = sentence.sentence_id as SentenceId;
    const spec = SENTENCE_SPECS[id];
    if (spec === undefined) throw new Error(`plan carries unknown sentence id ${sentence.sentence_id}`);
    if (!spec.allowedVerdicts.includes(sufficiency.verdict)) {
      throw new Error(`sentence ${id} is not approved for verdict ${sufficiency.verdict}`);
    }
    if (spec.requiresCoverage === 'FULL' && graph.tradeCoverage?.coverage_state !== 'FULL') {
      throw new Error(`sentence ${id} requires FULL trade coverage`);
    }
    texts.push(renderPlannedSentence(id, sentence.fact_slot_ids, ctx));
  }
  if (canonicalHash(texts) !== plan.sentence_text_hash) {
    throw new Error('rendered sentence text does not match the plan sentence text hash');
  }
  const headline = texts[0];
  if (headline === undefined) throw new Error('plan carries no sentences');
  const facts = texts.slice(1);
  const wordCount = countWords([headline, ...facts].join(' '));
  if (wordCount >= MAX_NOTE_WORDS) {
    throw new Error(`note renders ${wordCount} words at or over the ${MAX_NOTE_WORDS}-word limit`);
  }

  const contemporaneous = contemporaneousEvents(graph);
  const missingOrUnknown =
    sufficiency.verdict === 'CONTEXT_SUFFICIENT'
      ? renderPlannedSentence('unknown.line', [], ctx)
      : sufficiency.verdict === 'INSUFFICIENT_EVIDENCE'
        ? renderPlannedSentence('insufficient.groups', [], ctx)
        : renderPlannedSentence('failure.status', [], ctx);

  const note: Note = {
    note_id: `note:${graph.runId}`,
    run_id: graph.runId,
    // Caller contracts: the replay engine (Task 38) overwrites mode for
    // replayed runs; the run cycle (Task 36) overwrites narration_mode and
    // model_version from its narrate outcome before publication.
    mode: 'LIVE',
    evidence_anchor: sufficiency.graph_hash,
    headline,
    facts,
    contemporaneous_event_ids: contemporaneous.map((event) => event.event_id),
    candidate_hypothesis_ids: [...plan.hypothesis_order],
    missing_or_unknown_text: missingOrUnknown,
    verdict: sufficiency.verdict,
    cause_unknown: 'CAUSE_UNKNOWN',
    word_count: wordCount,
    narration_mode: 'FALLBACK',
    sentence_plan_hash: sentencePlanHashOf(plan),
    model_version: 'deterministic',
    prompt_version: PROMPT_VERSION,
    validation_report: { ok: plan.validation.ok, violations: [...plan.validation.violations] },
    attribution: {
      coingecko_market: policy.ATTRIBUTION_CG,
      geckoterminal: policy.ATTRIBUTION_GT,
      solana_rpc: 'Independent Solana RPC evidence read at finalized commitment (context_slot recorded)',
    },
    // Source titles live only here, labeled — never inside agent sentences,
    // which are registry text alone by construction.
    source_text_sections: contemporaneous
      .filter((event) => event.class === 'NEWS' || event.class === 'INSIGHT')
      .map((event) => ({
        label: 'SOURCE TEXT — not an agent assertion',
        text: event.title.slice(0, policy.MAX_EXCERPT_CHARS),
      })),
  };
  return note;
}
