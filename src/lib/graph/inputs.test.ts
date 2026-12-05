import { describe, expect, it } from 'vitest';

import policy from '../../../scripts/gate/policy.json';
import { loadTargetConfig } from '../../config/target';
import { rawHash } from '../canonical';
import type { MoveClassification } from '../classifier/move';
import {
  AcquisitionSchema,
  ChainEvidenceSchema,
  EventSchema,
  LiquidityPriorSchema,
  MissingDataRecordSchema,
  MoveIntervalSchema,
  ObservationSchema,
  TradeCoverageSchema,
} from '../entities';
import type {
  Acquisition,
  ChainEvidence,
  Event,
  FreshnessAssessment,
  LiquidityPrior,
  Observation,
  TradeCoverage,
} from '../entities';
import { buildGraphInputs, type GraphInput } from './inputs';

const TICK_MS = Date.parse('2026-12-05T12:00:00Z');
const TICK = new Date(TICK_MS);
const MOVE_START = '2026-12-05T11:30:00Z';
const MOVE_END = '2026-12-05T11:45:00Z';
const CONFIG = loadTargetConfig('production');
const JUP_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const WSOL_MINT = 'So11111111111111111111111111111111111111112';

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

function acquisition(overrides: Partial<Acquisition> & Pick<Acquisition, 'call_id' | 'endpoint_template'>): Acquisition {
  return AcquisitionSchema.parse({
    run_id: 'run-1',
    sanitized_params: {},
    request_started_at: '2026-12-05T11:59:30Z',
    http_status: 200,
    attempts: 1,
    data_as_of: '2026-12-05T11:59:00Z',
    schema_version: '1.0.0',
    created_at: '2026-12-05T11:59:31Z',
    ...overrides,
  });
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
      token_y_mint: WSOL_MINT,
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
    chainFact('chain_reserve_y', { owner: 'token-program', mint: WSOL_MINT, amount: '5000000000' }),
    chainFact('chain_jup_mint', { owner: 'token-program', space: 82, decimals: 6 }, { rpc_method: 'getAccountInfo' }),
    chainFact('chain_jup_supply', { amount: '1000000000', decimals: 6 }, { rpc_method: 'getTokenSupply' }),
  ];
}

function liquidityPrior(): LiquidityPrior {
  return LiquidityPriorSchema.parse({
    prior_run_id: 'run-prior-1',
    prior_accepted_at: '2026-12-05T11:05:00Z',
    eligible_within_one_hour: true,
    raw_jup: '1250000',
    raw_sol: '5000000000',
    jup_decimals: 6,
    sol_decimals: 9,
    jup_direction: 'up',
    sol_direction: 'up',
    current_reserve_ratio: '0.2',
    prior_reserve_ratio: '0.25',
    relative_ratio_change: '-20',
    material_threshold_pct: '5',
    status: 'EMITTED',
  });
}

function contextObservation(
  overrides: Partial<Observation> & Pick<Observation, 'class' | 'subject' | 'value' | 'unit' | 'as_of'>,
): Observation {
  return ObservationSchema.parse({
    fact_id: 'pending',
    run_id: '',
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

function freshness(overrides: Partial<FreshnessAssessment> & Pick<FreshnessAssessment, 'field_group' | 'passed'>): FreshnessAssessment {
  return {
    provider_timestamp: '2026-12-05T11:59:00Z',
    acquisition_at: '2026-12-05T11:59:31Z',
    measured_lag_seconds: 31,
    applicable_limit_seconds: overrides.field_group === 'pool_trade' ? 300 : 900,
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

function baseInput(): GraphInput {
  return {
    runId: 'run-1',
    tickTime: TICK,
    config: CONFIG,
    acquisitions: [
      acquisition({
        call_id: 'cg-ohlcv-1',
        endpoint_template: '/onchain/networks/solana/pools/{pool}/ohlcv/minute',
        data_as_of: MOVE_END,
      }),
      acquisition({ call_id: 'cg-markets-1', endpoint_template: '/coins/markets' }),
    ],
    move: move('MOVE'),
    coverage: coverage(),
    chainFacts: baseChainFacts(),
    freshness: [
      freshness({ field_group: 'market_24h', passed: true }),
      freshness({ field_group: 'pool_trade', passed: true, applicable_limit_seconds: 300 }),
    ],
    liquidityPrior: liquidityPrior(),
    news: [
      event({ class: 'NEWS', title: 'JUP rally announced', event_time: '2026-12-05T11:20:00Z' }),
      event({ class: 'NEWS', title: 'unknown-time item', event_time: null }),
      event({ class: 'NEWS', title: 'post-move note', event_time: '2026-12-05T11:50:00Z' }),
    ],
    insights: [event({ class: 'INSIGHT', title: 'insight mid-move', event_time: '2026-12-05T11:40:00Z' })],
    categoryContext: [
      contextObservation({
        class: 'CATEGORY_OBSERVATION',
        subject: 'category:meme:market_cap_change_24h',
        value: '1.23456789',
        unit: 'percent',
        as_of: '2026-12-05T11:59:00Z',
      }),
    ],
    globalContext: [
      contextObservation({
        class: 'GLOBAL_OBSERVATION',
        subject: 'global:market_cap_change_percentage_24h_usd',
        value: '-0.987654321',
        unit: 'percent',
        as_of: '2026-12-05T11:59:00Z',
      }),
      contextObservation({
        class: 'GLOBAL_OBSERVATION',
        subject: 'global:volume_change_percentage_24h_usd',
        value: '3.14159265358979',
        unit: 'percent',
        as_of: '2026-12-05T11:59:00Z',
      }),
    ],
    trending: null,
    topMovers: contextObservation({
      class: 'MARKET_OBSERVATION',
      subject: 'top_movers:jupiter-exchange-solana:24h_change',
      value: '9.5',
      unit: 'percent',
      as_of: '2026-12-05T11:55:00Z',
    }),
  };
}

/** Re-inserts every array in reverse and every key in a different order. */
function permuted(input: GraphInput): GraphInput {
  return {
    insights: [...input.insights].reverse(),
    config: input.config,
    move: input.move,
    tickTime: input.tickTime,
    chainFacts: [...input.chainFacts].reverse(),
    runId: input.runId,
    trending: input.trending,
    coverage: input.coverage,
    freshness: [...input.freshness].reverse(),
    topMovers: input.topMovers,
    acquisitions: [...input.acquisitions].reverse(),
    categoryContext: [...input.categoryContext].reverse(),
    liquidityPrior: input.liquidityPrior,
    news: [...input.news].reverse(),
    globalContext: [...input.globalContext].reverse(),
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('buildGraphInputs', () => {
  it('assigns stable, ascending fact IDs; identical input → identical output', () => {
    const first = buildGraphInputs(baseInput());
    const second = buildGraphInputs(baseInput());
    expect(first).toEqual(second);

    const ids = first.observations.map((obs) => obs.fact_id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids).toEqual(ids.map((_, index) => `F-${String(index + 1).padStart(4, '0')}`));

    // Chain facts pass through with their verifier-assigned semantic ids.
    expect(first.chainFacts.map((fact) => fact.chain_fact_id)).toEqual(
      [...baseChainFacts().map((fact) => fact.chain_fact_id)].sort(),
    );
  });

  it('input key-order permutation → identical output arrays', () => {
    const direct = buildGraphInputs(baseInput());
    expect(buildGraphInputs(permuted(baseInput()))).toEqual(direct);
  });

  it('computes exactly one TIME_RELATION per event — all five relations reachable', () => {
    const moved = buildGraphInputs(baseInput());
    const relationOf = (fragment: string): string => {
      const match = moved.events.find((ev) => ev.title.includes(fragment));
      expect(match, `event containing ${fragment}`).toBeDefined();
      return match!.time_relation;
    };
    expect(relationOf('rally announced')).toBe('BEFORE_MOVE');
    expect(relationOf('insight mid-move')).toBe('DURING_MOVE');
    expect(relationOf('post-move note')).toBe('AFTER_MOVE');
    expect(relationOf('unknown-time item')).toBe('TIME_UNKNOWN');
    for (const ev of moved.events) {
      expect(ev.trust).toBe('UNTRUSTED_SOURCE_TEXT');
      expect(ev.source_text).toBe(true);
    }

    // Quiet tick: events inside the 30-minute baseline window are
    // QUIET_BASELINE; anything older is TIME_UNKNOWN, never BEFORE_MOVE.
    const quiet = baseInput();
    quiet.move = move('NO_CONFIGURED_MOVE');
    quiet.liquidityPrior = null;
    quiet.news = [
      event({ class: 'NEWS', title: 'baseline item', event_time: '2026-12-05T11:50:00Z' }),
      event({ class: 'NEWS', title: 'old item', event_time: '2026-12-05T09:59:00Z' }),
    ];
    const quietOut = buildGraphInputs(quiet);
    const quietRelationOf = (fragment: string): string => {
      const match = quietOut.events.find((ev) => ev.title.includes(fragment));
      expect(match, `event containing ${fragment}`).toBeDefined();
      return match!.time_relation;
    };
    expect(quietRelationOf('baseline item')).toBe('QUIET_BASELINE');
    expect(quietRelationOf('old item')).toBe('TIME_UNKNOWN');
  });

  it('strips HTML and control characters from source text and caps its length', () => {
    const input = baseInput();
    input.news = [
      event({
        class: 'NEWS',
        title: '<script>alert("x")</script>JUP rally\tannounced\n',
        event_time: '2026-12-05T11:20:00Z',
      }),
      event({ class: 'NEWS', title: 'x'.repeat(300), event_time: '2026-12-05T11:21:00Z' }),
      event({ class: 'NEWS', title: 'no-time item', event_time: null }),
    ];
    const out = buildGraphInputs(input);

    const rally = out.events.find((ev) => ev.title.includes('JUP rally'));
    expect(rally).toBeDefined();
    expect(rally!.title).toBe('alert("x") JUP rally announced');

    const long = out.events.find((ev) => ev.title.startsWith('xxx'));
    expect(long).toBeDefined();
    expect(long!.title.length).toBe(policy.MAX_EXCERPT_CHARS);

    // No HTML or control character survives anywhere in the outputs.
    const strings: string[] = [];
    for (const obs of out.observations) {
      strings.push(obs.subject, obs.value, obs.unit);
      if (obs.derivation_formula !== undefined) strings.push(obs.derivation_formula);
    }
    for (const ev of out.events) {
      strings.push(ev.title, ev.source_name, ev.source_url);
      if (ev.description !== undefined) strings.push(ev.description);
    }
    for (const text of strings) {
      expect(text).not.toContain('<');
      expect(text).not.toMatch(/[\u0000-\u001f\u007f]/);
    }
    // No fabricated time for the null-timestamp event.
    const unknown = out.events.find((ev) => ev.time_relation === 'TIME_UNKNOWN');
    expect(unknown).toBeDefined();
    expect(unknown!.event_time).toBeNull();
  });

  it('emits exactly the derived set with formula, input fact IDs, and declared places', () => {
    const out = buildGraphInputs(baseInput());

    const derived = out.observations.filter((obs) => obs.class === 'DERIVED_OBSERVATION');
    expect(new Set(derived.map((obs) => obs.subject))).toEqual(
      new Set([
        'move:cumulative_return_extended_pct',
        'pool:reserve_ratio',
        'pool:reserve_ratio_change_pct',
        'category:meme:24h_change_pct',
        'global:24h_market_cap_change_pct',
        'global:24h_volume_change_pct',
      ]),
    );

    const factIds = new Set(out.observations.map((obs) => obs.fact_id));
    const chainIds = new Set(out.chainFacts.map((fact) => fact.chain_fact_id));
    const bySubject = new Map(derived.map((obs) => [obs.subject, obs]));

    const placesOf = (subject: string): number => {
      const obs = bySubject.get(subject)!;
      expect(obs.derivation_formula).toBeDefined();
      expect(obs.derivation_input_fact_ids!.length).toBeGreaterThan(0);
      for (const cited of obs.derivation_input_fact_ids!) {
        expect(factIds.has(cited) || chainIds.has(cited), `cited id ${cited} resolves`).toBe(true);
      }
      const places = Number(obs.derivation_formula!.match(/(\d+) places/)?.[1]);
      expect(Number.isInteger(places)).toBe(true);
      return places;
    };

    const expectValue = (subject: string, value: string, places: number): void => {
      const obs = bySubject.get(subject)!;
      expect(placesOf(subject)).toBe(places);
      expect(obs.value).toBe(value);
      expect(obs.value.split('.')[1]?.length).toBe(places);
    };

    expectValue('move:cumulative_return_extended_pct', '10.40808032', 8);
    expectValue('pool:reserve_ratio', '0.200000000000', 12);
    expectValue('pool:reserve_ratio_change_pct', '-20.00000000', 8);
    expectValue('category:meme:24h_change_pct', '1.234568', 6);
    expectValue('global:24h_market_cap_change_pct', '-0.987654', 6);
    expectValue('global:24h_volume_change_pct', '3.141593', 6);

    // The cumulative return cites the OHLCV acquisition's provider status.
    const cumulative = bySubject.get('move:cumulative_return_extended_pct')!;
    const ohlcvObs = out.observations.find(
      (obs) => obs.class === 'PROVIDER_STATUS' && obs.source_call_ids.includes('cg-ohlcv-1'),
    );
    expect(ohlcvObs).toBeDefined();
    expect(cumulative.derivation_input_fact_ids).toContain(ohlcvObs!.fact_id);
    expect(cumulative.window_start).toBe(MOVE_START);
    expect(cumulative.window_end).toBe(MOVE_END);
  });

  it('fmt renders known ratios as fixed-point strings (half and repeating)', () => {
    // 1 JUP (6 dp) / 3 SOL (9 dp) = 1/3, repeating — 12 places, ROUND_HALF_UP.
    const input = baseInput();
    input.chainFacts = [
      chainFact('chain_pool_account', {
        token_x_mint: JUP_MINT,
        token_y_mint: WSOL_MINT,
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
      chainFact('chain_reserve_y', { owner: 'token-program', mint: WSOL_MINT, amount: '3000000000' }),
      chainFact('chain_jup_mint', { owner: 'token-program', space: 82, decimals: 6 }, { rpc_method: 'getAccountInfo' }),
    ];
    input.liquidityPrior = null;
    const out = buildGraphInputs(input);
    const ratio = out.observations.find((obs) => obs.subject === 'pool:reserve_ratio');
    expect(ratio).toBeDefined();
    expect(ratio!.value).toBe('0.333333333333');
  });

  it('marks recent market-layer values provisional; provider status never provisional', () => {
    const out = buildGraphInputs(baseInput());
    const movers = out.observations.find((obs) => obs.subject.startsWith('top_movers:'));
    expect(movers!.provisional).toBe(true);

    const old = baseInput();
    old.topMovers = contextObservation({
      class: 'MARKET_OBSERVATION',
      subject: 'top_movers:jupiter-exchange-solana:24h_change',
      value: '9.5',
      unit: 'percent',
      as_of: '2026-12-02T11:55:00Z',
    });
    const oldOut = buildGraphInputs(old);
    expect(oldOut.observations.find((obs) => obs.subject.startsWith('top_movers:'))!.provisional).toBe(false);

    for (const obs of out.observations.filter((candidate) => candidate.class === 'PROVIDER_STATUS')) {
      expect(obs.provisional).toBe(false);
    }
  });

  it('discloses failed acquisitions, stale freshness, truncated coverage, unverified facts', () => {
    const input = baseInput();
    input.acquisitions = [
      ...input.acquisitions,
      acquisition({
        call_id: 'cg-fail-1',
        endpoint_template: '/coins/categories',
        http_status: 500,
        missing_reason: 'PROVIDER_ERROR',
        data_as_of: null,
      }),
    ];
    input.freshness = [
      freshness({ field_group: 'market_24h', passed: true }),
      freshness({
        field_group: 'pool_trade',
        passed: false,
        measured_lag_seconds: 400,
        applicable_limit_seconds: 300,
      }),
    ];
    input.coverage = coverage({
      truncated: true,
      next_cursor: 'cursor-2',
      coverage_state: 'TRUNCATED',
      allowed_hypotheses: [],
    });
    input.chainFacts = [
      ...input.chainFacts,
      chainFact(
        'chain_reserve_y_extra',
        {},
        { verification_status: 'RPC_UNVERIFIED', verification_error: 'vault owner mismatch' },
      ),
    ];
    const out = buildGraphInputs(input);

    expect(out.missing).toContainEqual({
      code: 'PROVIDER_ERROR',
      subject: 'acquisition:cg-fail-1',
      detail: '/coins/categories http_status=500',
    });
    expect(out.missing).toContainEqual({
      code: 'STALE',
      subject: 'freshness:pool_trade',
      detail: 'provider_ts=2026-12-05T11:59:00Z lag=400s limit=300s',
    });
    expect(out.missing).toContainEqual({ code: 'TRUNCATED', subject: 'trades', detail: 'next_cursor=cursor-2' });
    expect(out.missing).toContainEqual({
      code: 'PROVIDER_ERROR',
      subject: 'chain:chain_reserve_y_extra',
      detail: 'vault owner mismatch',
    });
  });

  it('no liquidity prior → ratio change absent, current ratio still derived', () => {
    const input = baseInput();
    input.liquidityPrior = null;
    const out = buildGraphInputs(input);
    const subjects = out.observations.map((obs) => obs.subject);
    expect(subjects).toContain('pool:reserve_ratio');
    expect(subjects).not.toContain('pool:reserve_ratio_change_pct');
  });

  it('outputs validate against the entity schemas', () => {
    const out = buildGraphInputs(baseInput());
    for (const obs of out.observations) expect(ObservationSchema.safeParse(obs).success).toBe(true);
    for (const ev of out.events) expect(EventSchema.safeParse(ev).success).toBe(true);
    for (const record of out.missing) expect(MissingDataRecordSchema.safeParse(record).success).toBe(true);
    for (const fact of out.chainFacts) expect(ChainEvidenceSchema.safeParse(fact).success).toBe(true);
  });
});
