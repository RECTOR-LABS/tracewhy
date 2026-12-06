/**
 * Sentence library tests (plan Task 33; SPEC-BE §12.6, §15, §16).
 *
 * RED-first per the task steps: every rendered sentence equals its registry
 * text with slots substituted and passes the causal-language scan; the
 * deterministic fallback plans render under the 170-word limit; rendering is
 * deterministic; the registry covers exactly the 23 approved IDs; the
 * INSUFFICIENT_EVIDENCE fallback is exactly headline.insufficient +
 * insufficient.groups; fail-closed paths reject altered, tampered or
 * over-limit plans before any note exists.
 */

import { describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import type { MoveClassification } from '../classifier/move';
import { QUOTE_MINT } from '../solana/verifier';
import type { EvidenceGraph } from '../graph/graph';
import { buildGraph } from '../graph/graph';
import type { GraphInput } from '../graph/inputs';
import {
  ChainEvidenceSchema,
  EventSchema,
  LiquidityPriorSchema,
  MoveIntervalSchema,
  NoteSchema,
  ObservationSchema,
  TradeCoverageSchema,
  type ChainEvidence,
  type Event,
  type FreshnessAssessment,
  type LiquidityPrior,
  type Observation,
  type Sufficiency,
  type TradeCoverage,
} from '../entities';
import {
  SENTENCE_LIBRARY_VERSION,
  SENTENCE_SPECS,
  planFallbackSentencePlan,
  renderNote,
  renderSentence,
  type SentenceId,
} from './library';
import { canonicalHash } from '../canonical';

const TICK_MS = Date.parse('2026-12-05T12:00:00Z');
const TICK = new Date(TICK_MS);
const MOVE_START = '2026-12-05T11:30:00Z';
const MOVE_END = '2026-12-05T11:45:00Z';
const CONFIG = loadTargetConfig('production');
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

// §12.6 forbidden strings (all nine) plus the five speculation words the
// note must never carry.
const FORBIDDEN = [
  'caused',
  'drove',
  'led to',
  'because of',
  'responsible for',
  'the reason',
  'proves',
  'confirms',
  'demonstrates causation',
  'whales',
  'manipulated',
  'pump',
  'dump',
  'crash',
];

/** One sample value per SlotType, shaped like resolved graph values. */
const SAMPLE_SLOTS: Record<string, string> = {
  token: 'JUP',
  percent: '5.10100501',
  price: '1.42',
  usd: '1500000',
  count: '12',
  timestamp: '2026-12-05T11:45:00Z',
  hash: 'a'.repeat(64),
  duration: '900',
  status: 'STALE_DATA',
  hypothesis: 'TOKEN_SPECIFIC_REPORT',
  missing_groups: 'CURRENT_POOL, SOLANA_RPC',
};

// ---------------------------------------------------------------------------
// Graph fixtures (same construction the Task 32 graph tests use)
// ---------------------------------------------------------------------------

const MOVE_INTERVAL = MoveIntervalSchema.parse({
  classifier_version: '1.0.0',
  threshold: '8',
  direction: 'up',
  move_start: MOVE_START,
  move_end: MOVE_END,
  pre_extension_start: '2026-12-05T11:35:00Z',
  pre_extension_end: MOVE_END,
  cumulative_return_pre_extension: '8.24321600',
  cumulative_return_extended: '10.40808032',
  candle_count: 5,
  search_cap_intervals: 96,
  candle_coverage_status: 'FULL',
  source_call_ids: ['cg-ohlcv-1'],
});

function move(status: 'MOVE' | 'NO_CONFIGURED_MOVE'): MoveClassification {
  return { status, interval: status === 'MOVE' ? MOVE_INTERVAL : null, eligibleCloses: 97, returnIntervals: 96 };
}

function chainFact(id: string, decodedFields: ChainEvidence['decoded_fields']): ChainEvidence {
  return ChainEvidenceSchema.parse({
    chain_fact_id: id,
    run_id: 'run-1',
    rpc_method: 'getMultipleAccounts',
    rpc_provider: 'primary',
    address: `${id.padEnd(20, 'x')}`,
    commitment: 'finalized',
    context_slot: 12345,
    retrieved_at: '2026-12-05T11:59:40Z',
    raw_response_sha256: 'b'.repeat(64),
    decoded_fields: decodedFields,
    verification_status: 'VERIFIED',
  });
}

function baseChainFacts(): ChainEvidence[] {
  return [
    chainFact('chain_pool_account', {
      token_x_mint: JUP_MINT,
      token_y_mint: QUOTE_MINT,
      reserve_x: 'vaultX',
      reserve_y: 'vaultY',
      active_id: 5,
      bin_step: 1,
      status: 1,
      layout_version: 'v2',
      jup_side: 'token_x',
      quote_side: 'token_y',
    }),
    chainFact('chain_reserve_x', { owner: 'token-program', mint: JUP_MINT, amount: '1000000' }),
    chainFact('chain_reserve_y', { owner: 'token-program', mint: QUOTE_MINT, amount: '5000000000' }),
    chainFact('chain_jup_mint', { owner: 'token-program', space: 82, decimals: 6 }),
    chainFact('chain_jup_supply', { amount: '1000000000', decimals: 6 }),
  ];
}

function freshness(overrides: Partial<FreshnessAssessment> & Pick<FreshnessAssessment, 'field_group' | 'passed'>): FreshnessAssessment {
  return {
    provider_timestamp: '2026-12-05T11:59:00Z',
    acquisition_at: '2026-12-05T11:59:31Z',
    measured_lag_seconds: 31,
    applicable_limit_seconds:
      overrides.field_group === 'pool_trade' ? 300 : overrides.field_group === 'rpc' ? 120 : 900,
    p50_seconds: null,
    p95_seconds: null,
    proxy_timestamp: false,
    ...overrides,
  };
}

function coverage(overrides: Partial<TradeCoverage> = {}): TradeCoverage {
  return TradeCoverageSchema.parse({
    requested_start: '2026-12-05T11:25:00Z',
    requested_end: '2026-12-05T11:50:00Z',
    padded_start: '2026-12-05T11:20:00Z',
    padded_end: '2026-12-05T11:55:00Z',
    returned_rows: 12,
    first_trade_time: '2026-12-05T11:24:00Z',
    last_trade_time: '2026-12-05T11:51:00Z',
    next_cursor: null,
    truncated: false,
    coverage_state: 'FULL',
    allowed_hypotheses: ['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT'],
    ...overrides,
  });
}

function liquidityPrior(status: LiquidityPrior['status']): LiquidityPrior {
  return LiquidityPriorSchema.parse({
    prior_run_id: 'run-prior-1',
    prior_accepted_at: '2026-12-05T11:30:00Z',
    eligible_within_one_hour: status === 'EMITTED',
    raw_jup: '1000000',
    raw_sol: '5000000000',
    jup_decimals: 6,
    sol_decimals: 9,
    jup_direction: 'up',
    sol_direction: 'up',
    current_reserve_ratio: '0.200000000000',
    prior_reserve_ratio: '0.125000000000',
    relative_ratio_change: '60.00000000',
    material_threshold_pct: '5',
    status,
    ...(status === 'EMITTED' ? {} : { detail: 'no accepted prior run within the configured liquidity-prior window' }),
  });
}

function observation(
  overrides: Partial<Observation> & Pick<Observation, 'class' | 'subject' | 'value' | 'unit'>,
): Observation {
  return ObservationSchema.parse({
    fact_id: 'pending',
    run_id: '',
    as_of: '2026-12-05T11:59:00Z',
    source_call_ids: ['cg-context-1'],
    ...overrides,
  });
}

function event(overrides: Partial<Event> & Pick<Event, 'class' | 'title' | 'event_time'>): Event {
  return EventSchema.parse({
    event_id: 'placeholder',
    source_name: 'Example News',
    source_url: 'https://example.com/article',
    posted_at: overrides.event_time ?? null,
    retrieved_at: '2026-12-05T11:59:45Z',
    related_coin_ids: [CONFIG.coin_id],
    content_hash: 'a'.repeat(64),
    time_relation: 'TIME_UNKNOWN',
    trust: 'UNTRUSTED_SOURCE_TEXT',
    source_text: true,
    ...overrides,
  });
}

function contextObservations(): Observation[] {
  return [
    observation({ class: 'MARKET_OBSERVATION', subject: 'market:current_price_usd', value: '1.42', unit: 'usd' }),
    observation({ class: 'MARKET_OBSERVATION', subject: 'market:price_change_percentage_1h', value: '9.1', unit: 'percent' }),
    observation({ class: 'MARKET_OBSERVATION', subject: 'market:price_change_percentage_24h', value: '12.3', unit: 'percent' }),
    observation({ class: 'MARKET_OBSERVATION', subject: 'market:total_volume_usd', value: '123456789', unit: 'usd' }),
    observation({ class: 'MARKET_OBSERVATION', subject: 'market:last_updated', value: '2026-12-05T11:59:00Z', unit: 'iso8601' }),
    observation({ class: 'POOL_OBSERVATION', subject: 'pool:reserve_in_usd', value: '1500000', unit: 'usd' }),
    observation({ class: 'POOL_OBSERVATION', subject: 'pool:volume_usd_h24', value: '800000', unit: 'usd' }),
    observation({ class: 'POOL_OBSERVATION', subject: 'pool:price_change_percentage', value: '1.5', unit: 'percent' }),
    observation({
      class: 'POOL_OBSERVATION',
      subject: 'pool:volume_usd_window',
      value: '4200',
      unit: 'usd',
      window_start: '2026-12-05T11:35:00Z',
      window_end: '2026-12-05T11:44:00Z',
    }),
    observation({
      class: 'TRADE_OBSERVATION',
      subject: 'trades:anomalous_count',
      value: '2',
      unit: 'count',
      window_start: '2026-12-05T11:25:00Z',
      window_end: '2026-12-05T11:55:00Z',
    }),
    observation({ class: 'CATEGORY_OBSERVATION', subject: 'category:meme:market_cap_change_24h', value: '4', unit: 'percent' }),
  ];
}

function baseInput(): GraphInput {
  return {
    runId: 'run-1',
    tickTime: TICK,
    config: CONFIG,
    acquisitions: [],
    move: move('MOVE'),
    coverage: coverage(),
    chainFacts: baseChainFacts(),
    freshness: [
      freshness({ field_group: 'market_24h', passed: true }),
      freshness({ field_group: 'pool_trade', passed: true }),
      freshness({ field_group: 'rpc', passed: true }),
      freshness({ field_group: 'candles', passed: true }),
    ],
    liquidityPrior: liquidityPrior('EMITTED'),
    news: [event({ class: 'NEWS', title: 'JUP listing announced', event_time: '2026-12-05T11:20:00Z' })],
    insights: [],
    categoryContext: contextObservations(),
    globalContext: [
      observation({ class: 'GLOBAL_OBSERVATION', subject: 'global:market_cap_change_percentage_24h_usd', value: '2.5', unit: 'percent' }),
      observation({ class: 'GLOBAL_OBSERVATION', subject: 'global:volume_change_percentage_24h_usd', value: '1.0', unit: 'percent' }),
    ],
    trending: null,
    topMovers: null,
  };
}

function graphOf(input: GraphInput): { graph: EvidenceGraph; sufficiency: Sufficiency } {
  const built = buildGraph(input);
  return { graph: built.graph, sufficiency: built.graph.sufficiency };
}

function moveRun(): { graph: EvidenceGraph; sufficiency: Sufficiency } {
  return graphOf(baseInput());
}

function quietRun(): { graph: EvidenceGraph; sufficiency: Sufficiency } {
  const input = baseInput();
  input.move = move('NO_CONFIGURED_MOVE');
  input.coverage = coverage({
    coverage_state: 'QUIET_BASELINE',
    returned_rows: 3,
    first_trade_time: '2026-12-05T11:31:00Z',
    last_trade_time: '2026-12-05T11:59:00Z',
    allowed_hypotheses: [],
  });
  input.liquidityPrior = null;
  input.news = [];
  input.categoryContext = contextObservations().map((obs) =>
    obs.subject === 'pool:volume_usd_window'
      ? observation({
          class: 'POOL_OBSERVATION',
          subject: 'pool:volume_usd_window',
          value: '210',
          unit: 'usd',
          window_start: '2026-12-05T11:30:00Z',
          window_end: '2026-12-05T12:00:00Z',
        })
      : obs,
  );
  return graphOf(input);
}

function insufficientRun(): { graph: EvidenceGraph; sufficiency: Sufficiency } {
  const input = baseInput();
  input.liquidityPrior = null;
  input.categoryContext = contextObservations().filter((obs) => obs.subject !== 'pool:reserve_in_usd');
  return graphOf(input);
}

function notEvaluatedRun(): { graph: EvidenceGraph; sufficiency: Sufficiency } {
  const input = baseInput();
  input.freshness = [
    freshness({ field_group: 'market_24h', passed: false }),
    freshness({ field_group: 'pool_trade', passed: true }),
    freshness({ field_group: 'rpc', passed: true }),
    freshness({ field_group: 'candles', passed: true }),
  ];
  return graphOf(input);
}

// ---------------------------------------------------------------------------
// Registry
// ---------------------------------------------------------------------------

describe('SENTENCE_SPECS', () => {
  it('covers exactly the 23 approved IDs with non-empty text', () => {
    const ids = Object.keys(SENTENCE_SPECS) as SentenceId[];
    expect(ids).toHaveLength(23);
    for (const id of ids) {
      expect(SENTENCE_SPECS[id].text.length, id).toBeGreaterThan(0);
      expect(SENTENCE_SPECS[id].allowedVerdicts.length, id).toBeGreaterThan(0);
      const keys = Object.keys(SENTENCE_SPECS[id].slots);
      expect(new Set(keys).size, `slot keys unique in ${id}`).toBe(keys.length);
    }
  });

  it('every rendered sentence equals SENTENCE_SPECS[id].text with slots substituted', () => {
    for (const id of Object.keys(SENTENCE_SPECS) as SentenceId[]) {
      const slots: Record<string, string> = {};
      for (const [key, type] of Object.entries(SENTENCE_SPECS[id].slots)) {
        const sample = SAMPLE_SLOTS[type];
        if (sample === undefined) throw new Error(`no sample value for slot type ${type}`);
        slots[key] = sample;
      }
      const expected = SENTENCE_SPECS[id].text.replace(/\{(\w+)\}/g, (_match: string, key: string) => {
        const value = slots[key];
        if (value === undefined) throw new Error(`sample slots miss ${key}`);
        return value;
      });
      expect(renderSentence(id, slots)).toBe(expected);
    }
  });

  it('every rendered sentence passes the forbidden-string scan', () => {
    for (const id of Object.keys(SENTENCE_SPECS) as SentenceId[]) {
      const slots: Record<string, string> = {};
      for (const [key, type] of Object.entries(SENTENCE_SPECS[id].slots)) {
        const sample = SAMPLE_SLOTS[type];
        if (sample === undefined) throw new Error(`no sample value for slot type ${type}`);
        slots[key] = sample;
      }
      const rendered = renderSentence(id, slots).toLowerCase();
      for (const phrase of FORBIDDEN) {
        expect(rendered.includes(phrase), `${id} contains "${phrase}"`).toBe(false);
      }
    }
  });

  it('headline.quiet, event.missing, unknown.line render their spec-fixed copy verbatim', () => {
    for (const id of ['headline.quiet', 'event.missing', 'unknown.line'] as SentenceId[]) {
      expect(renderSentence(id, {})).toBe(SENTENCE_SPECS[id].text);
    }
  });
});

// ---------------------------------------------------------------------------
// Deterministic fallback plans
// ---------------------------------------------------------------------------

describe('planFallbackSentencePlan', () => {
  it('fallback plan for a full move run renders under 170 words as a schema-valid note', () => {
    const { graph, sufficiency } = moveRun();
    const plan = planFallbackSentencePlan(graph, sufficiency);
    const note = renderNote(plan, graph, sufficiency);

    expect(note.word_count).toBeLessThan(170);
    expect(NoteSchema.parse(note)).toBeDefined();
    const moveReturn = graph.observations.find((obs) => obs.subject === 'move:cumulative_return_extended_pct');
    expect(moveReturn).toBeDefined();
    expect(note.headline).toBe(
      `JUP moved ${moveReturn!.value} between ${graph.moveInterval!.move_start} and ${graph.moveInterval!.move_end}.`,
    );
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
    expect(note.verdict).toBe('CONTEXT_SUFFICIENT');
    expect(note.contemporaneous_event_ids.length).toBeGreaterThanOrEqual(1);
    expect(note.source_text_sections[0]?.label).toBe('SOURCE TEXT — not an agent assertion');
    const planIds = plan.sentences.map((sentence) => sentence.sentence_id);
    expect(planIds[0]).toBe('headline.move');
    expect(planIds).toContain('move.interval');
    expect(planIds).toContain('unknown.line');
    expect(plan.version).toBe(SENTENCE_LIBRARY_VERSION);
    expect(plan.hypothesis_order.length).toBeGreaterThanOrEqual(1);
  });

  it('rendering is deterministic (two calls, equal sentence_text_hash)', () => {
    const { graph, sufficiency } = moveRun();
    const first = planFallbackSentencePlan(graph, sufficiency);
    const second = planFallbackSentencePlan(graph, sufficiency);
    expect(first.sentence_text_hash).toBe(second.sentence_text_hash);
    expect(renderNote(first, graph, sufficiency)).toEqual(renderNote(second, graph, sufficiency));
  });

  it('the deterministic fallback plan for an INSUFFICIENT_EVIDENCE fixture renders exactly headline.insufficient + insufficient.groups', () => {
    const { graph, sufficiency } = insufficientRun();
    expect(sufficiency.verdict).toBe('INSUFFICIENT_EVIDENCE');
    const plan = planFallbackSentencePlan(graph, sufficiency);
    expect(plan.sentences.map((sentence) => sentence.sentence_id)).toEqual(['headline.insufficient', 'insufficient.groups']);
    expect(plan.hypothesis_order).toEqual([]);

    const note = renderNote(plan, graph, sufficiency);
    expect(note.verdict).toBe('INSUFFICIENT_EVIDENCE');
    expect(note.facts[0]).toContain('CURRENT_POOL');
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
    expect(NoteSchema.parse(note)).toBeDefined();
  });

  it('a NOT_EVALUATED run renders the status-only plan sourced from the TerminalFailure code', () => {
    const { graph, sufficiency } = notEvaluatedRun();
    expect(sufficiency.verdict).toBe('NOT_EVALUATED');
    const plan = planFallbackSentencePlan(graph, sufficiency);
    expect(plan.sentences.map((sentence) => sentence.sentence_id)).toEqual(['headline.failure', 'failure.status']);
    const note = renderNote(plan, graph, sufficiency);
    expect(note.headline).toBe('The run ended in STALE_DATA.');
    expect(note.facts[0]).toContain('STALE_DATA — no evidence-based note exists for this run');
    expect(note.candidate_hypothesis_ids).toEqual([]);
    expect(NoteSchema.parse(note)).toBeDefined();
  });

  it('a quiet tick renders the quiet plan with zero hypothesis sentences and the baseline facts', () => {
    const { graph, sufficiency } = quietRun();
    expect(sufficiency.verdict).toBe('CONTEXT_SUFFICIENT');
    expect(graph.hypotheses).toEqual([]);
    const plan = planFallbackSentencePlan(graph, sufficiency);
    const planIds = plan.sentences.map((sentence) => sentence.sentence_id);
    expect(planIds[0]).toBe('headline.quiet');
    expect(planIds).toContain('quiet.baseline');
    expect(planIds).not.toContain('move.interval');
    expect(planIds).not.toContain('pool.activity');
    expect(planIds).not.toContain('liquidity.composition');
    expect(planIds.every((id) => !id.startsWith('hypothesis.'))).toBe(true);
    const note = renderNote(plan, graph, sufficiency);
    expect(note.word_count).toBeLessThan(170);
    expect(NoteSchema.parse(note)).toBeDefined();
  });

  it('a move run with a rejected prior renders liquidity.unavailable, an emitted prior renders liquidity.composition', () => {
    const rejected = baseInput();
    rejected.liquidityPrior = liquidityPrior('PRIOR_UNAVAILABLE');
    const rejectedRun = graphOf(rejected);
    const rejectedPlan = planFallbackSentencePlan(rejectedRun.graph, rejectedRun.sufficiency);
    const rejectedIds = rejectedPlan.sentences.map((sentence) => sentence.sentence_id);
    expect(rejectedIds).toContain('liquidity.unavailable');
    expect(rejectedIds).not.toContain('liquidity.composition');

    const emittedIds = planFallbackSentencePlan(moveRun().graph, moveRun().sufficiency).sentences.map(
      (sentence) => sentence.sentence_id,
    );
    expect(emittedIds).toContain('liquidity.composition');
    expect(emittedIds).not.toContain('liquidity.unavailable');
  });

  it('an observed trending rank suppresses the attention.context absence sentence', () => {
    const input = baseInput();
    input.trending = observation({
      class: 'MARKET_OBSERVATION',
      subject: `trending:${CONFIG.coin_id}`,
      value: '3',
      unit: 'rank',
    });
    const { graph, sufficiency } = graphOf(input);
    const planIds = planFallbackSentencePlan(graph, sufficiency).sentences.map((sentence) => sentence.sentence_id);
    expect(planIds).not.toContain('attention.context');
  });
});

// ---------------------------------------------------------------------------
// Fail-closed rendering
// ---------------------------------------------------------------------------

describe('renderNote fail-closed paths', () => {
  it('renderSentence rejects unknown IDs, missing slots and extra slots', () => {
    expect(() => renderSentence('headline.quiet' as SentenceId, { stray: 'x' })).toThrow();
    // headline.move minus its `end` key — a missing slot must fail closed.
    expect(() => renderSentence('headline.move', { token: 'JUP', percent: '1', start: 's' })).toThrow();
    expect(() => renderSentence('no.such.id' as SentenceId, {})).toThrow();
  });

  it('renderNote rejects a sentence not approved for the run verdict', () => {
    const { graph, sufficiency } = insufficientRun();
    const base = planFallbackSentencePlan(graph, sufficiency);
    // Verdict approval precedes hash verification, so the pin here is the
    // approval gate, not the hash.
    const altered = {
      ...base,
      sentences: [...base.sentences, { sentence_id: 'facts.summary', fact_slot_ids: [] }],
    };
    expect(() => renderNote(altered, graph, sufficiency)).toThrow(/not approved/);
  });

  it('renderNote rejects a plan whose citations render a different text than sentence_text_hash pins', () => {
    const { graph, sufficiency } = moveRun();
    const plan = planFallbackSentencePlan(graph, sufficiency);
    const reserve = graph.observations.find((obs) => obs.subject === 'pool:reserve_in_usd');
    expect(reserve).toBeDefined();
    const tampered = {
      ...plan,
      sentences: plan.sentences.map((sentence) =>
        sentence.sentence_id === 'move.interval'
          ? { sentence_id: sentence.sentence_id, fact_slot_ids: [reserve!.fact_id] }
          : sentence,
      ),
    };
    expect(() => renderNote(tampered, graph, sufficiency)).toThrow(/does not cite an approved/);
  });

  it('renderNote rejects a plan rendering 170 or more words', () => {
    const { graph, sufficiency } = quietRun();
    const sentences = Array.from({ length: 20 }, () => ({ sentence_id: 'headline.quiet', fact_slot_ids: [] }));
    const overLimit = {
      version: SENTENCE_LIBRARY_VERSION,
      hypothesis_order: [],
      sentences,
      sentence_text_hash: canonicalHash(sentences.map(() => SENTENCE_SPECS['headline.quiet'].text)),
      validation: { ok: true, violations: [] },
    };
    expect(() => renderNote(overLimit, graph, sufficiency)).toThrow(/word/);
  });

  it('renderNote rejects hypothesis orders and hypothesis citations outside the graph', () => {
    const { graph, sufficiency } = moveRun();
    const plan = planFallbackSentencePlan(graph, sufficiency);
    expect(() => renderNote({ ...plan, hypothesis_order: ['HYP:NO_SUCH_HYPOTHESIS'] }, graph, sufficiency)).toThrow(/hypothesis/);

    const unknownCitation = {
      ...plan,
      sentences: plan.sentences.map((sentence) =>
        sentence.sentence_id === 'hypothesis.candidate'
          ? { sentence_id: sentence.sentence_id, fact_slot_ids: ['HYP:NO_SUCH_HYPOTHESIS'] }
          : sentence,
      ),
    };
    expect(() => renderNote(unknownCitation, graph, sufficiency)).toThrow(/hypothesis/);
  });

  it('renderNote rejects a plan with a foreign library version', () => {
    const { graph, sufficiency } = quietRun();
    const plan = planFallbackSentencePlan(graph, sufficiency);
    expect(() => renderNote({ ...plan, version: '9.9.9' }, graph, sufficiency)).toThrow(/version/);

    const rehashed = { ...plan, sentence_text_hash: 'f'.repeat(64) };
    expect(() => renderNote(rehashed, graph, sufficiency)).toThrow(/sentence text hash/);
  });
});
