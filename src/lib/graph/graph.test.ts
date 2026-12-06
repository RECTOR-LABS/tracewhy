/**
 * Evidence graph tests (plan Task 32; SPEC-BE §12.3–12.5, §15; FR-05, FR-13, FR-15).
 *
 * Covers the required matrix: quiet-tick hypothesis suppression, coverage-gated
 * pool/anomaly candidates, the five FR-15 liquidity-prior conditions each
 * violated in isolation, sufficiency verdicts (§10 required groups, §12.5
 * sufficiency-versus-causation), and graph-hash determinism including the B9
 * pins (hash changes when a hypothesis or the sufficiency verdict changes).
 */

import { describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import { rawHash } from '../canonical';
import type { MoveClassification } from '../classifier/move';
import { QUOTE_MINT } from '../solana/verifier';
import {
  ChainEvidenceSchema,
  EventSchema,
  HypothesisSchema,
  LiquidityPriorSchema,
  MoveIntervalSchema,
  ObservationSchema,
  SufficiencySchema,
  TradeCoverageSchema,
} from '../entities';
import type {
  ChainEvidence,
  Event,
  FreshnessAssessment,
  Hypothesis,
  LiquidityPrior,
  Observation,
  Run,
  TradeCoverage,
} from '../entities';
import { buildGraphInputs, type GraphInput } from './inputs';
import {
  buildGraph,
  computeLiquidityPrior,
  computeSufficiency,
  deriveHardFailure,
  deriveHypotheses,
  graphHashOf,
  LIQUIDITY_PRIOR_STATUS,
  NOTE_CLASS,
  type GraphParts,
} from './graph';

const TICK_MS = Date.parse('2026-12-05T12:00:00Z');
const TICK = new Date(TICK_MS);
const MOVE_START = '2026-12-05T11:30:00Z';
const MOVE_END = '2026-12-05T11:45:00Z';
const CONFIG = loadTargetConfig('production');
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';

// ---------------------------------------------------------------------------
// Factories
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

function chainFact(
  id: string,
  decodedFields: ChainEvidence['decoded_fields'],
  overrides: Partial<ChainEvidence> = {},
): ChainEvidence {
  return ChainEvidenceSchema.parse({
    chain_fact_id: id,
    run_id: 'run-1',
    rpc_method: 'getMultipleAccounts',
    rpc_provider: 'primary',
    address: `${id.padEnd(20, 'x')}`,
    commitment: 'finalized',
    context_slot: 12345,
    retrieved_at: '2026-12-05T11:59:40Z',
    raw_response_sha256: rawHash(new TextEncoder().encode(id)),
    decoded_fields: decodedFields,
    verification_status: 'VERIFIED',
    ...overrides,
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
    chainFact('chain_jup_mint', { owner: 'token-program', space: 82, decimals: 6 }, { rpc_method: 'getAccountInfo' }),
    chainFact('chain_jup_supply', { amount: '1000000000', decimals: 6 }, { rpc_method: 'getTokenSupply' }),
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

function priorReserves(overrides: Partial<{ runId: string; acceptedAt: Date; rawJup: string; rawSol: string }> = {}): {
  runId: string;
  acceptedAt: Date;
  rawJup: string;
  rawSol: string;
} {
  return {
    runId: 'run-prior-1',
    acceptedAt: new Date(TICK_MS - 30 * 60 * 1000),
    rawJup: '500000',
    rawSol: '4000000000',
    ...overrides,
  };
}

/** Emitted prior matching the base chain facts (ratio 0.2 vs prior 0.125, both up, +60%). */
function liquidityPrior(): LiquidityPrior {
  return LiquidityPriorSchema.parse({
    prior_run_id: 'run-prior-1',
    prior_accepted_at: '2026-12-05T11:30:00Z',
    eligible_within_one_hour: true,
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
    status: 'EMITTED',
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

/**
 * Full move fixture: every required §10 group carries evidence, all seven
 * hypothesis types have support, and the liquidity prior qualifies.
 */
function baseInput(): GraphInput {
  return {
    runId: 'run-1',
    tickTime: TICK,
    config: CONFIG,
    acquisitions: [
      {
        call_id: 'cg-ohlcv-1',
        run_id: 'run-1',
        endpoint_template: '/onchain/networks/solana/pools/{pool}/ohlcv/minute',
        sanitized_params: {},
        request_started_at: '2026-12-05T11:59:30Z',
        http_status: 200,
        attempts: 1,
        data_as_of: MOVE_END,
        schema_version: '1.0.0',
        truncated: false,
        created_at: '2026-12-05T11:59:31Z',
      },
    ],
    move: move('MOVE'),
    coverage: coverage(),
    chainFacts: baseChainFacts(),
    freshness: [
      freshness({ field_group: 'market_24h', passed: true }),
      freshness({ field_group: 'pool_trade', passed: true }),
      freshness({ field_group: 'rpc', passed: true }),
      freshness({ field_group: 'candles', passed: true }),
    ],
    liquidityPrior: liquidityPrior(),
    news: [
      event({ class: 'NEWS', title: 'JUP listing announced', event_time: '2026-12-05T11:20:00Z' }),
      event({ class: 'NEWS', title: 'post-move recap', event_time: '2026-12-05T11:50:00Z' }),
      event({ class: 'POOL_ACTIVITY', title: 'pool swap burst', event_time: '2026-12-05T11:32:00Z' }),
      event({ class: 'POOL_ACTIVITY', title: 'pool activity continued', event_time: '2026-12-05T11:52:00Z' }),
      event({ class: 'TRADE_ANOMALY', title: 'flagged trade cluster', event_time: '2026-12-05T11:38:00Z' }),
    ],
    insights: [
      event({ class: 'INSIGHT', title: 'insight mid-move', event_time: '2026-12-05T11:40:00Z' }),
      event({ class: 'CATEGORY_MOVE', title: 'meme sector moved', event_time: '2026-12-05T11:36:00Z' }),
      event({ class: 'GLOBAL_MOVE', title: 'crypto market moved', event_time: '2026-12-05T11:28:00Z' }),
    ],
    // Task 36 threads §12.1 observations through the context slots; subjects
    // follow the required-field conventions pinned by Task 32's sufficiency table.
    categoryContext: [
      observation({ class: 'MARKET_OBSERVATION', subject: 'market:current_price_usd', value: '1.42', unit: 'usd' }),
      observation({
        class: 'MARKET_OBSERVATION',
        subject: 'market:price_change_percentage_1h',
        value: '9.1',
        unit: 'percent',
      }),
      observation({
        class: 'MARKET_OBSERVATION',
        subject: 'market:price_change_percentage_24h',
        value: '12.3',
        unit: 'percent',
      }),
      observation({ class: 'MARKET_OBSERVATION', subject: 'market:total_volume_usd', value: '123456789', unit: 'usd' }),
      observation({
        class: 'MARKET_OBSERVATION',
        subject: 'market:last_updated',
        value: '2026-12-05T11:59:00Z',
        unit: 'iso8601',
      }),
      observation({
        class: 'POOL_OBSERVATION',
        subject: 'pool:reserve_in_usd',
        value: '1500000',
        unit: 'usd',
      }),
      observation({ class: 'POOL_OBSERVATION', subject: 'pool:volume_usd_h24', value: '800000', unit: 'usd' }),
      observation({
        class: 'POOL_OBSERVATION',
        subject: 'pool:price_change_percentage',
        value: '1.5',
        unit: 'percent',
      }),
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
      observation({
        class: 'CATEGORY_OBSERVATION',
        subject: 'category:meme:market_cap_change_24h',
        value: '4',
        unit: 'percent',
      }),
    ],
    globalContext: [
      observation({
        class: 'GLOBAL_OBSERVATION',
        subject: 'global:market_cap_change_percentage_24h_usd',
        value: '2.5',
        unit: 'percent',
      }),
      observation({
        class: 'GLOBAL_OBSERVATION',
        subject: 'global:volume_change_percentage_24h_usd',
        value: '1.0',
        unit: 'percent',
      }),
    ],
    trending: observation({
      class: 'MARKET_OBSERVATION',
      subject: 'trending:jupiter-exchange-solana',
      value: '3',
      unit: 'rank',
    }),
    topMovers: observation({
      class: 'MARKET_OBSERVATION',
      subject: 'top_movers:jupiter-exchange-solana:24h_change',
      value: '9.5',
      unit: 'percent',
    }),
  };
}

/** Assembles GraphParts from a GraphInput the way buildGraph does. */
type TerminalFailureCode = Exclude<Run['terminal_failure'], undefined>;

function partsOf(input: GraphInput, hardFailure: TerminalFailureCode | null = null): GraphParts {
  return {
    config: input.config,
    ...buildGraphInputs(input),
    move: input.move,
    coverage: input.coverage,
    freshness: input.freshness,
    liquidityPrior: input.liquidityPrior,
    hardFailure,
  };
}

function subjectFactId(parts: GraphParts, subject: string): string {
  const match = parts.observations.find((obs) => obs.subject === subject);
  expect(match, `observation ${subject}`).toBeDefined();
  return match!.fact_id;
}

/** Asserts one hypothesis's shape contract (§12.3: UNPROVEN + support + alternative). */
function expectWellFormed(hypotheses: Hypothesis[]): void {
  for (const hypothesis of hypotheses) {
    expect(hypothesis.status).toBe('UNPROVEN');
    expect(hypothesis.type).not.toBe('UNKNOWN');
    expect(
      hypothesis.supporting_fact_ids.length + hypothesis.supporting_event_ids.length,
      `${hypothesis.type} carries support`,
    ).toBeGreaterThanOrEqual(1);
    expect(hypothesis.alternative_hypothesis_ids.length, `${hypothesis.type} names an alternative`).toBeGreaterThanOrEqual(1);
    HypothesisSchema.parse(hypothesis);
  }
}

// ---------------------------------------------------------------------------
// deriveHypotheses
// ---------------------------------------------------------------------------

describe('deriveHypotheses', () => {
  it('NO_CONFIGURED_MOVE emits zero hypotheses (LIQUIDITY_CONTEXT and ATTENTION_CONTEXT suppressed with the rest)', () => {
    const input = baseInput();
    input.move = move('NO_CONFIGURED_MOVE');
    // A qualifying prior is threaded anyway: the interval gate alone must
    // suppress every move-explanation hypothesis on a quiet tick.
    const parts = partsOf(input);
    const hypotheses = deriveHypotheses(parts, input.config);
    expect(hypotheses).toEqual([]);
    const types = hypotheses.map((hypothesis) => hypothesis.type);
    expect(types).not.toContain('LIQUIDITY_CONTEXT');
    expect(types).not.toContain('ATTENTION_CONTEXT');

    const built = buildGraph(input);
    expect(built.graph.hypotheses).toEqual([]);
  });

  it('move + FULL coverage → pool-activity and anomaly candidates exist', () => {
    const input = baseInput();
    const parts = partsOf(input);
    const hypotheses = deriveHypotheses(parts, input.config);
    const types = hypotheses.map((hypothesis) => hypothesis.type);
    expect(types).toContain('POOL_ACTIVITY_CONTEXT');
    expect(types).toContain('ANOMALOUS_TRADE_CONTEXT');
    expect(types).not.toContain('UNKNOWN');
    expectWellFormed(hypotheses);

    const byType = new Map(hypotheses.map((hypothesis) => [hypothesis.type, hypothesis]));
    const pool = byType.get('POOL_ACTIVITY_CONTEXT')!;
    expect(pool.required_coverage).toBe('FULL');
    expect(pool.supporting_fact_ids).toContain(subjectFactId(parts, 'pool:volume_usd_window'));
    expect(pool.supporting_event_ids.length).toBeGreaterThanOrEqual(1);
    const anomaly = byType.get('ANOMALOUS_TRADE_CONTEXT')!;
    expect(anomaly.required_coverage).toBe('FULL');
    expect(anomaly.supporting_fact_ids).toContain(subjectFactId(parts, 'trades:anomalous_count'));
    expect(anomaly.supporting_event_ids.length).toBeGreaterThanOrEqual(1);
    // Every other taxonomy member with fixture support is emitted too.
    expect(types).toEqual([
      'TOKEN_SPECIFIC_REPORT',
      'CATEGORY_CONTEXT',
      'BROAD_MARKET_CONTEXT',
      'POOL_ACTIVITY_CONTEXT',
      'LIQUIDITY_CONTEXT',
      'ANOMALOUS_TRADE_CONTEXT',
      'ATTENTION_CONTEXT',
    ]);
  });

  it('TRUNCATED coverage → pool-activity and anomaly absent, others intact', () => {
    const input = baseInput();
    input.coverage = coverage({
      truncated: true,
      next_cursor: 'cursor-2',
      coverage_state: 'TRUNCATED',
      allowed_hypotheses: [],
    });
    const parts = partsOf(input);
    const hypotheses = deriveHypotheses(parts, input.config);
    const types = hypotheses.map((hypothesis) => hypothesis.type);
    expect(types).not.toContain('POOL_ACTIVITY_CONTEXT');
    expect(types).not.toContain('ANOMALOUS_TRADE_CONTEXT');
    expect(types).toEqual([
      'TOKEN_SPECIFIC_REPORT',
      'CATEGORY_CONTEXT',
      'BROAD_MARKET_CONTEXT',
      'LIQUIDITY_CONTEXT',
      'ATTENTION_CONTEXT',
    ]);
    expectWellFormed(hypotheses);
  });
});

// ---------------------------------------------------------------------------
// computeLiquidityPrior (FR-15, §12.4)
// ---------------------------------------------------------------------------

describe('computeLiquidityPrior', () => {
  const current = { rawJup: '1000000', jupDecimals: 6, rawSol: '5000000000', solDecimals: 9 };

  it('all five conditions hold → EMITTED with ratios at declared places', () => {
    const prior = priorReserves();
    const result = computeLiquidityPrior(current, prior, CONFIG, TICK);
    expect(result.status).toBe('EMITTED');
    expect(result.eligible_within_one_hour).toBe(true);
    expect(result.current_reserve_ratio).toBe('0.200000000000');
    expect(result.prior_reserve_ratio).toBe('0.125000000000');
    expect(result.relative_ratio_change).toBe('60.00000000');
    expect(result.jup_direction).toBe('up');
    expect(result.sol_direction).toBe('up');
    expect(result.material_threshold_pct).toBe('5');
    expect(result.prior_run_id).toBe('run-prior-1');
    LiquidityPriorSchema.parse(result);
  });

  it('condition 2 violated: no prior run → not emitted, reason recorded', () => {
    const result = computeLiquidityPrior(current, null, CONFIG, TICK);
    expect(result.status).toBe(LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE);
    expect(result.status).not.toBe('EMITTED');
    expect(result.eligible_within_one_hour).toBe(false);
    expect(result.detail).toMatch(/no accepted prior run/);
  });

  it('condition 2 violated: prior older than 1 h rejected; the one-hour boundary itself is eligible', () => {
    const stale = computeLiquidityPrior(current, priorReserves({ acceptedAt: new Date(TICK_MS - 3601_000) }), CONFIG, TICK);
    expect(stale.status).toBe(LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE);
    expect(stale.eligible_within_one_hour).toBe(false);
    expect(stale.detail).toMatch(/older than/);

    const boundary = computeLiquidityPrior(current, priorReserves({ acceptedAt: new Date(TICK_MS - 3600_000) }), CONFIG, TICK);
    expect(boundary.status).toBe('EMITTED');
    expect(boundary.eligible_within_one_hour).toBe(true);
  });

  it('condition 3 violated: incompatible decimals or non-integer raw reserves → not emitted', () => {
    const badDecimals = computeLiquidityPrior({ ...current, jupDecimals: -1 }, priorReserves(), CONFIG, TICK);
    expect(badDecimals.status).toBe(LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE);
    expect(badDecimals.detail).toMatch(/decimals/);

    const fractional = computeLiquidityPrior({ ...current, rawJup: '1000000.5' }, priorReserves(), CONFIG, TICK);
    expect(fractional.status).toBe(LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE);
    expect(fractional.detail).toMatch(/base units/);

    const badPrior = computeLiquidityPrior(current, priorReserves({ rawJup: 'not-a-number' }), CONFIG, TICK);
    expect(badPrior.status).toBe(LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE);
    expect(badPrior.detail).toMatch(/base units/);
  });

  it('condition 4 violated: opposite raw-reserve directions → DIRECTION_MISMATCH', () => {
    const result = computeLiquidityPrior({ ...current, rawJup: '400000' }, priorReserves(), CONFIG, TICK);
    expect(result.status).toBe(LIQUIDITY_PRIOR_STATUS.DIRECTION_MISMATCH);
    expect(result.jup_direction).toBe('down');
    expect(result.sol_direction).toBe('up');
    expect(result.detail).toMatch(/direction/);
  });

  it('condition 4 violated: ratio-only shift rejected (one reserve unchanged)', () => {
    // Ratio 0.1 → 0.2 (+100%, material) but raw SOL never moved: a ratio
    // shift alone is insufficient (§12.4).
    const result = computeLiquidityPrior(
      current,
      priorReserves({ rawJup: '500000', rawSol: '5000000000' }),
      CONFIG,
      TICK,
    );
    expect(result.status).toBe(LIQUIDITY_PRIOR_STATUS.DIRECTION_MISMATCH);
    expect(result.detail).toMatch(/unchanged/);
    expect(result.relative_ratio_change).toBe('100.00000000');
  });

  it('condition 5 violated: change below the 5% threshold → not material, reason recorded', () => {
    // Current ratio 0.2 vs prior ratio 0.2002 (−0.0999%); both reserves up.
    const result = computeLiquidityPrior(
      current,
      priorReserves({ rawJup: '990990', rawSol: '4950000000' }),
      CONFIG,
      TICK,
    );
    expect(result.status).toBe(LIQUIDITY_PRIOR_STATUS.NOT_MATERIAL);
    expect(result.detail).toMatch(/below/);
    expect(result.relative_ratio_change).not.toBe('');
  });

  it('change exactly at the 5% threshold is material', () => {
    // Current ratio 0.21 vs prior ratio 0.2 → exactly +5%; both reserves up.
    const result = computeLiquidityPrior(
      { rawJup: '1050000', jupDecimals: 6, rawSol: '5000000000', solDecimals: 9 },
      priorReserves({ rawJup: '980000', rawSol: '4900000000' }),
      CONFIG,
      TICK,
    );
    expect(result.status).toBe('EMITTED');
    expect(result.relative_ratio_change).toBe('5.00000000');
  });
});

// ---------------------------------------------------------------------------
// computeSufficiency (§10, §12.5; ADR-4)
// ---------------------------------------------------------------------------

describe('computeSufficiency', () => {
  it('required checks all pass on the full fixture → CONTEXT_SUFFICIENT', () => {
    const input = baseInput();
    const parts = partsOf(input, deriveHardFailure(input));
    const sufficiency = computeSufficiency(parts, deriveHypotheses(parts, input.config));
    expect(sufficiency.verdict).toBe('CONTEXT_SUFFICIENT');
    expect(sufficiency.allowed_note_class).toBe(NOTE_CLASS.EXPLANATORY);
    for (const check of sufficiency.required_checks) {
      expect(`${check.group}/${check.field}: ${check.passed}`).toBe(`${check.group}/${check.field}: true`);
    }
    SufficiencySchema.parse({ ...sufficiency, graph_hash: '0'.repeat(64) });
  });

  it('fresh facts + missing news → CONTEXT_SUFFICIENT with the events_missing disclosure (never insufficiency)', () => {
    const input = baseInput();
    input.news = [];
    input.insights = [];
    const parts = partsOf(input, deriveHardFailure(input));
    const sufficiency = computeSufficiency(parts, deriveHypotheses(parts, input.config));
    expect(sufficiency.verdict).toBe('CONTEXT_SUFFICIENT');
    expect(sufficiency.missing_required).toEqual([]);
    expect(sufficiency.missing_optional.map((record) => record.subject)).toEqual(['news', 'insights']);
    expect(sufficiency.deterministic_reasons).toContain('events_missing');

    const built = buildGraph(input);
    expect(built.graph.sufficiency.verdict).toBe('CONTEXT_SUFFICIENT');
  });

  it('missing required RPC field → INSUFFICIENT_EVIDENCE naming the group', () => {
    const input = baseInput();
    input.chainFacts = baseChainFacts().filter((fact) => fact.chain_fact_id !== 'chain_jup_supply');
    const parts = partsOf(input, deriveHardFailure(input));
    const sufficiency = computeSufficiency(parts, deriveHypotheses(parts, input.config));
    expect(sufficiency.verdict).toBe('INSUFFICIENT_EVIDENCE');
    expect(sufficiency.allowed_note_class).toBe(NOTE_CLASS.INSUFFICIENT);
    expect(sufficiency.deterministic_reasons).toContain('missing required chain_jup_supply in group SOLANA_RPC');
    expect(sufficiency.missing_required.map((record) => record.subject)).toContain('chain:chain_jup_supply');
    expect(sufficiency.missing_required.find((record) => record.subject === 'chain:chain_jup_supply')?.code).toBe(
      'NOT_RETURNED',
    );
  });

  it('hard STALE_DATA → NOT_EVALUATED with zero hypotheses', () => {
    const input = baseInput();
    const parts = partsOf(input, 'STALE_DATA');
    const sufficiency = computeSufficiency(parts, []);
    expect(sufficiency.verdict).toBe('NOT_EVALUATED');
    expect(sufficiency.allowed_note_class).toBe(NOTE_CLASS.STATUS_ONLY);
    expect(sufficiency.deterministic_reasons[0]).toContain('STALE_DATA');

    // Reached through the graph input too: a failed pool/trade freshness
    // assessment derives the hard failure inside buildGraph.
    const staleInput = baseInput();
    staleInput.freshness = staleInput.freshness.map((assessment) =>
      assessment.field_group === 'pool_trade' ? { ...assessment, passed: false } : assessment,
    );
    const built = buildGraph(staleInput);
    expect(deriveHardFailure(staleInput)).toBe('STALE_DATA');
    expect(built.graph.hypotheses).toEqual([]);
    expect(built.graph.sufficiency.verdict).toBe('NOT_EVALUATED');
    expect(built.graph.sufficiency.deterministic_reasons.some((reason) => reason.includes('STALE_DATA'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// buildGraph + graph hash (FR-05, B9, §15)
// ---------------------------------------------------------------------------

describe('buildGraph', () => {
  it('identical inputs → identical graph and graphHash (FR-05)', () => {
    const first = buildGraph(baseInput());
    const second = buildGraph(baseInput());
    expect(second.graphHash).toBe(first.graphHash);
    expect(second.graph).toEqual(first.graph);
  });

  it('graph hash changes when a hypothesis changes (B9)', () => {
    const { graph, graphHash } = buildGraph(baseInput());
    expect(graphHashOf(graph)).toBe(graphHash);
    const mutated = structuredClone(graph);
    mutated.hypotheses[0]!.supporting_fact_ids = [...mutated.hypotheses[0]!.supporting_fact_ids, 'F-9999'];
    expect(graphHashOf(mutated)).not.toBe(graphHash);

    const dropped = structuredClone(graph);
    dropped.hypotheses = dropped.hypotheses.slice(1);
    expect(graphHashOf(dropped)).not.toBe(graphHash);
  });

  it('graph hash changes when the sufficiency verdict changes (B9)', () => {
    const base = buildGraph(baseInput());
    const input = baseInput();
    input.chainFacts = baseChainFacts().filter((fact) => fact.chain_fact_id !== 'chain_jup_supply');
    const insufficient = buildGraph(input);
    expect(insufficient.graph.sufficiency.verdict).toBe('INSUFFICIENT_EVIDENCE');
    expect(insufficient.graphHash).not.toBe(base.graphHash);
    expect(graphHashOf(insufficient.graph)).toBe(insufficient.graphHash);
  });

  it('carries the §15 set: observations, events, chain facts, missing records, interval, coverage', () => {
    const input = baseInput();
    const { graph } = buildGraph(input);
    expect(graph.schemaVersion).toBe('1.0.0');
    expect(graph.runId).toBe('run-1');
    const parts = partsOf(input);
    expect(graph.observations).toEqual(parts.observations);
    expect(graph.events).toEqual(parts.events);
    expect(graph.chainFacts).toEqual(parts.chainFacts);
    expect(graph.missing).toEqual(parts.missing);
    expect(graph.moveInterval).toEqual(MOVE_INTERVAL);
    expect(graph.tradeCoverage).toEqual(coverage());
    // The emitted prior feeds the ratio-change observation (Task 31 contract).
    expect(graph.observations.some((obs) => obs.subject === 'pool:reserve_ratio_change_pct')).toBe(true);
    for (const record of graph.missing) {
      expect(['PRESENT', 'NULL', 'NOT_RETURNED', 'STALE', 'TRUNCATED', 'UNSUPPORTED', 'PROVIDER_ERROR', 'NOT_APPLICABLE', 'INVALID_SCHEMA']).toContain(
        record.code,
      );
    }
  });

  it('a rejected liquidity prior is disclosed inside the graph (§12.4)', () => {
    // The EvidenceGraph shape carries no prior slot; the §12.4 disclosures
    // (LIQUIDITY_PRIOR_UNAVAILABLE / LIQUIDITY_DIRECTION_MISMATCH) must still
    // be citable by the note and FE — they surface as missing-data records.
    const input = baseInput();
    input.liquidityPrior = computeLiquidityPrior(
      { rawJup: '400000', jupDecimals: 6, rawSol: '5000000000', solDecimals: 9 },
      priorReserves(),
      CONFIG,
      TICK,
    );
    const { graph } = buildGraph(input);
    const record = graph.missing.find((missing) => missing.subject === 'liquidity_prior');
    expect(record).toBeDefined();
    expect(record!.code).toBe('NOT_APPLICABLE');
    expect(record!.detail).toContain('LIQUIDITY_DIRECTION_MISMATCH');
    expect(graph.sufficiency.missing_optional).toContainEqual(record);
    expect(graph.sufficiency.verdict).toBe('CONTEXT_SUFFICIENT');
    // The non-EMITTED status still suppresses the prior's observations and candidate.
    expect(graph.observations.some((obs) => obs.subject === 'pool:reserve_ratio_change_pct')).toBe(false);
    expect(graph.hypotheses.map((hypothesis) => hypothesis.type)).not.toContain('LIQUIDITY_CONTEXT');

    input.liquidityPrior = computeLiquidityPrior(
      { rawJup: '1000000', jupDecimals: 6, rawSol: '5000000000', solDecimals: 9 },
      null,
      CONFIG,
      TICK,
    );
    const unavailable = buildGraph(input);
    const unavailableRecord = unavailable.graph.missing.find((missing) => missing.subject === 'liquidity_prior');
    expect(unavailableRecord?.code).toBe('NOT_RETURNED');
    expect(unavailableRecord?.detail).toContain('LIQUIDITY_PRIOR_UNAVAILABLE');

    // Emitted priors leave no disclosure.
    expect(buildGraph(baseInput()).graph.missing.some((missing) => missing.subject === 'liquidity_prior')).toBe(false);
  });

  it('deterministic facts and events carry stable identifiers', () => {
    const { graph } = buildGraph(baseInput());
    const ids = graph.observations.map((obs) => obs.fact_id);
    expect(ids).toEqual(ids.map((_, index) => `F-${String(index + 1).padStart(4, '0')}`));
    for (const ev of graph.events) {
      expect(ev.event_id).toMatch(/^EV-[0-9a-f]{16}$/);
    }
    expect(graph.chainFacts.map((fact) => fact.chain_fact_id)).toEqual(
      [...baseChainFacts().map((fact) => fact.chain_fact_id)].sort(),
    );
  });
});
