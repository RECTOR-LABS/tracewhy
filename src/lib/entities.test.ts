import { describe, expect, it } from 'vitest';

import {
  AcquisitionSchema,
  ChainEvidenceSchema,
  CoverageState,
  DeliverySchema,
  DeliveryStatus,
  EventClass,
  EventSchema,
  FreshnessAssessmentSchema,
  HypothesisSchema,
  HypothesisType,
  IdentityResolutionSchema,
  LiquidityPriorSchema,
  ManifestSchema,
  MissingDataCode,
  MissingDataRecordSchema,
  MoveIntervalSchema,
  NarrationStatus,
  ObservationClass,
  ObservationSchema,
  PriorReservesSchema,
  PublicationSchema,
  RetryDisposition,
  RunLifecycle,
  RunSchema,
  RunStage,
  SchedulerStateSchema,
  SentencePlanSchema,
  SufficiencySchema,
  SufficiencyVerdict,
  TerminalFailure,
  TimeRelation,
  TradeCoverageSchema,
  NoteSchema,
} from './entities';

// Exact enum membership of record: SPEC-BE §6 (status separation), §15
// (RunStage, DeliveryStatus, CoverageState, missing-data taxonomy), §12.1
// (observation classes), §12.2 (event classes, time relations), §12.3
// (hypothesis taxonomy).
const ENUM_MEMBERS = {
  RunLifecycle: ['RUNNING', 'SUCCEEDED', 'FAILED'],
  TerminalFailure: [
    'IDENTITY_MISMATCH',
    'POOL_UNSUPPORTED',
    'STALE_DATA',
    'COVERAGE_INSUFFICIENT',
    'THIN_LIQUIDITY',
    'RPC_UNVERIFIED',
    'DEPENDENCY_UNAVAILABLE',
    'INTERNAL_ERROR',
  ],
  RetryDisposition: [
    'DUPLICATE_NO_PUBLISH',
    'RESUME',
    'RECOVER',
    'SKIP_MISSED',
    'NEW_TICK_PUBLISH',
  ],
  NarrationStatus: ['LLM_ACCEPTED', 'LLM_REJECTED', 'FALLBACK'],
  SufficiencyVerdict: ['CONTEXT_SUFFICIENT', 'INSUFFICIENT_EVIDENCE', 'NOT_EVALUATED'],
  RunStage: [
    'TRIGGERED',
    'RESOLVED',
    'ACQUIRED_BASE',
    'MOVE_CLASSIFIED',
    'ACQUIRED_WINDOW',
    'VERIFIED',
    'CLASSIFIED',
    'NARRATED',
    'PUBLISHED',
    'COMPLETED',
    'RECOVERING',
  ],
  DeliveryStatus: ['PENDING', 'SENT', 'FAILED', 'NOT_SENT'],
  CoverageState: [
    'FULL',
    'START_NOT_COVERED',
    'END_NOT_COVERED',
    'TRUNCATED',
    'NO_TRADES_OBSERVED',
    'QUIET_BASELINE',
  ],
  TimeRelation: ['BEFORE_MOVE', 'DURING_MOVE', 'AFTER_MOVE', 'TIME_UNKNOWN', 'QUIET_BASELINE'],
  MissingDataCode: [
    'PRESENT',
    'NULL',
    'NOT_RETURNED',
    'STALE',
    'TRUNCATED',
    'UNSUPPORTED',
    'PROVIDER_ERROR',
    'NOT_APPLICABLE',
    'INVALID_SCHEMA',
  ],
  ObservationClass: [
    'MARKET_OBSERVATION',
    'POOL_OBSERVATION',
    'TRADE_OBSERVATION',
    'DERIVED_OBSERVATION',
    'CATEGORY_OBSERVATION',
    'GLOBAL_OBSERVATION',
    'CHAIN_OBSERVATION',
    'PROVIDER_STATUS',
  ],
  EventClass: [
    'NEWS',
    'INSIGHT',
    'CATEGORY_MOVE',
    'GLOBAL_MOVE',
    'POOL_ACTIVITY',
    'TRADE_ANOMALY',
    'LIQUIDITY_CHANGE',
    'RPC_ACTIVITY',
  ],
  HypothesisType: [
    'TOKEN_SPECIFIC_REPORT',
    'CATEGORY_CONTEXT',
    'BROAD_MARKET_CONTEXT',
    'POOL_ACTIVITY_CONTEXT',
    'LIQUIDITY_CONTEXT',
    'ANOMALOUS_TRADE_CONTEXT',
    'ATTENTION_CONTEXT',
    'UNKNOWN',
  ],
} as const;

const ENUM_SCHEMAS = {
  RunLifecycle,
  TerminalFailure,
  RetryDisposition,
  NarrationStatus,
  SufficiencyVerdict,
  RunStage,
  DeliveryStatus,
  CoverageState,
  TimeRelation,
  MissingDataCode,
  ObservationClass,
  EventClass,
  HypothesisType,
};

const STATUS_ENUMS = [
  RunLifecycle,
  TerminalFailure,
  RetryDisposition,
  NarrationStatus,
  SufficiencyVerdict,
] as const;

const T0 = '2026-12-05T00:00:00Z';
const HASH = 'a'.repeat(64);
const HASH_UPPER = HASH.toUpperCase();
const TICK_KEY = 'tracewhy:v1:jup:2026-12-05T00:00:00Z';

const runFixture = {
  run_id: 'r-1',
  schedule_tick: TICK_KEY,
  scheduled_at: T0,
  trigger_type: 'SCHEDULED',
  idempotency_key: TICK_KEY,
  target_config_hash: HASH,
  mode: 'LIVE',
  profile: 'production',
  stage: 'TRIGGERED',
  lifecycle: 'RUNNING',
  created_at: T0,
  updated_at: T0,
};

const acquisitionFixture = {
  call_id: 'c-1',
  run_id: 'r-1',
  endpoint_template: '/coins/{id}',
  sanitized_params: { id: 'jupiter-exchange-solana' },
  request_started_at: T0,
  http_status: 200,
  attempts: 1,
  data_as_of: null,
  raw_sha256: HASH,
  canonical_sha256: HASH,
  response_bytes: 1024,
  schema_version: null,
  created_at: T0,
};

const freshnessFixture = {
  field_group: 'market_24h',
  provider_timestamp: T0,
  acquisition_at: T0,
  measured_lag_seconds: 12.5,
  applicable_limit_seconds: 900,
  p50_seconds: 8,
  p95_seconds: 20,
  proxy_timestamp: false,
  passed: true,
};

const moveIntervalFixture = {
  classifier_version: '1.0.0',
  threshold: '3',
  direction: 'up',
  move_start: '2026-12-04T23:30:00Z',
  move_end: T0,
  pre_extension_start: '2026-12-04T23:45:00Z',
  pre_extension_end: T0,
  cumulative_return_pre_extension: '3.03010000',
  cumulative_return_extended: '5.10100501',
  candle_count: 5,
  search_cap_intervals: 96,
  no_configured_move: false,
  candle_coverage_status: 'FULL',
  source_call_ids: ['c-7'],
};

const tradeCoverageFixture = {
  requested_start: T0,
  requested_end: '2026-12-05T00:05:00Z',
  padded_start: '2026-12-04T23:55:00Z',
  padded_end: '2026-12-05T00:10:00Z',
  returned_rows: 10,
  first_trade_time: T0,
  last_trade_time: '2026-12-05T00:04:00Z',
  next_cursor: null,
  truncated: false,
  coverage_state: 'FULL',
  allowed_hypotheses: ['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT'],
};

const observationFixture = {
  fact_id: 'F-0001',
  run_id: 'r-1',
  class: 'MARKET_OBSERVATION',
  subject: 'jupiter-exchange-solana:current_price',
  value: '0.42',
  unit: 'usd',
  as_of: T0,
  source_call_ids: ['c-1'],
};

const eventFixture = {
  event_id: 'E-0001',
  class: 'NEWS',
  title: 'Protocol upgrade announced',
  source_name: 'Example News',
  source_url: 'https://example.com/article',
  event_time: T0,
  posted_at: T0,
  retrieved_at: T0,
  related_coin_ids: ['jupiter-exchange-solana'],
  content_hash: HASH,
  time_relation: 'BEFORE_MOVE',
  trust: 'UNTRUSTED_SOURCE_TEXT',
  source_text: true,
};

const chainEvidenceFixture = {
  chain_fact_id: 'C-0001',
  run_id: 'r-1',
  rpc_method: 'getAccountInfo',
  rpc_provider: 'primary',
  address: 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg',
  commitment: 'finalized',
  context_slot: 12345,
  retrieved_at: T0,
  raw_response_sha256: HASH,
  decoded_fields: { owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo' },
  verification_status: 'VERIFIED',
};

const liquidityPriorFixture = {
  prior_run_id: 'r-0',
  prior_accepted_at: '2026-12-04T23:30:00Z',
  eligible_within_one_hour: true,
  raw_jup: '1000000',
  raw_sol: '500000',
  jup_decimals: 6,
  sol_decimals: 9,
  jup_direction: 'up',
  sol_direction: 'up',
  current_reserve_ratio: '2.0',
  prior_reserve_ratio: '1.9',
  relative_ratio_change: '5.26',
  material_threshold_pct: '5',
  status: 'AVAILABLE',
};

const hypothesisFixture = {
  hypothesis_id: 'H-0001',
  type: 'POOL_ACTIVITY_CONTEXT',
  status: 'UNPROVEN',
  supporting_fact_ids: ['F-0001'],
  supporting_event_ids: [],
  contradictory_fact_ids: [],
  contradictory_event_ids: [],
  alternative_hypothesis_ids: ['H-0002'],
  required_coverage: 'FULL',
};

const sufficiencyFixture = {
  verdict: 'CONTEXT_SUFFICIENT',
  required_checks: [{ group: 'IDENTITY', field: 'coin_id', passed: true }],
  missing_required: [],
  missing_optional: [{ code: 'NOT_RETURNED', subject: 'news' }],
  allowed_note_class: 'MOVE',
  graph_hash: HASH,
  deterministic_reasons: ['all required groups present'],
};

const sentencePlanFixture = {
  version: '1.0.0',
  hypothesis_order: ['H-0001'],
  sentences: [{ sentence_id: 'headline.move', fact_slot_ids: ['token', 'percent'] }],
  sentence_text_hash: HASH,
  validation: { ok: true, violations: [] },
};

const noteFixture = {
  note_id: 'n-1',
  run_id: 'r-1',
  mode: 'LIVE',
  evidence_anchor: '/runs/r-1',
  headline: 'JUP moved 3.03 percent.',
  facts: ['F-0001'],
  contemporaneous_event_ids: ['E-0001'],
  candidate_hypothesis_ids: ['H-0001'],
  missing_or_unknown_text: 'Cause: unknown',
  verdict: 'CONTEXT_SUFFICIENT',
  cause_unknown: 'CAUSE_UNKNOWN',
  word_count: 24,
  narration_mode: 'LLM_ACCEPTED',
  sentence_plan_hash: HASH,
  model_version: 'z-ai/glm-5.3-flash',
  prompt_version: '1.0.0',
  validation_report: { ok: true, violations: [] },
  attribution: {
    coingecko_market: 'Data powered by CoinGecko API',
    geckoterminal: 'On-chain data provided by GeckoTerminal',
    solana_rpc: 'RPC evidence via Helius',
  },
  source_text_sections: [{ label: 'SOURCE TEXT — not an agent assertion', text: 'Upgrade shipped' }],
};

const publicationFixture = {
  publication_hash: HASH,
  published_run_id: 'r-1',
  note_hash: HASH,
  graph_hash: HASH,
  run_hash: HASH,
  stored_keys: { manifest: HASH, graph: HASH, note: HASH },
  published_at: T0,
};

const identityResolutionFixture = {
  coinId: 'jupiter-exchange-solana',
  mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
  network: 'solana',
  pool: 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg',
  dexFamily: 'meteora_dlmm',
  checks: [
    {
      name: 'pool_program_owner',
      expected: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
      observed: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
      pass: true,
    },
  ],
  sourceCallIds: ['c-1', 'c-2'],
};

const manifestFixture = {
  run_id: 'r-1',
  lifecycle: 'SUCCEEDED',
  sufficiency_verdict: 'CONTEXT_SUFFICIENT',
  mode: 'LIVE',
  profile: 'production',
  scheduled_at: T0,
  graph_hash: HASH,
  note_hash: HASH,
  run_hash: HASH,
  stored_keys: { manifest: HASH, graph: HASH, note: HASH },
  published_at: T0,
  attributions: {
    coingecko_market: 'Data powered by CoinGecko API',
    geckoterminal: 'On-chain data provided by GeckoTerminal',
    solana_rpc: 'RPC evidence via Helius',
  },
  model_version: 'z-ai/glm-5.3-flash',
  prompt_version: 'FALLBACK',
  config_hash: HASH,
  p95_evidence: { pool_trade: 260 },
  identity_resolution: identityResolutionFixture,
  acquisitions: [
    { call_id: 'c-1', endpoint: '/coins/{id}', data_as_of: null, status: 200, raw_sha256: HASH },
  ],
  freshness: [freshnessFixture],
};

const deliveryFixture = {
  delivery_id: 'd-1',
  run_id: 'r-1',
  channel: 'TELEGRAM',
  delivery_status: 'PENDING',
  attempts: 0,
  created_at: T0,
  updated_at: T0,
};

const schedulerStateFixture = {
  config_hash: HASH,
  next_due_tick: T0,
  duplicate_suppressed_count: 0,
  restart_recovery_count: 0,
  replay_count: 0,
  duplicate_publication_count: 0,
  schema_version: '1.0.0',
  updated_at: T0,
};

describe('status enums (§6/§12/§15 exact membership)', () => {
  it('each enum carries exactly its documented members in order', () => {
    for (const [name, members] of Object.entries(ENUM_MEMBERS)) {
      // @ts-expect-error indexed access over a closed schema map
      expect(ENUM_SCHEMAS[name].options).toEqual(members);
    }
  });

  it('every member parses and each enum rejects a neighboring value', () => {
    for (const [name, members] of Object.entries(ENUM_MEMBERS)) {
      // @ts-expect-error indexed access over a closed schema map
      const schema = ENUM_SCHEMAS[name];
      for (const member of members) {
        expect(schema.safeParse(member).success, `${name} parses ${member}`).toBe(true);
      }
      expect(schema.safeParse('NOT_A_MEMBER').success, `${name} rejects unknown`).toBe(false);
    }
    expect(TerminalFailure.safeParse('INSUFFICIENT_EVIDENCE').success).toBe(false);
    expect(TerminalFailure.safeParse('CONTEXT_SUFFICIENT').success).toBe(false);
    expect(TerminalFailure.safeParse('NOT_EVALUATED').success).toBe(false);
    expect(RunLifecycle.safeParse('INSUFFICIENT_EVIDENCE').success).toBe(false);
    expect(RunLifecycle.safeParse('STALE_DATA').success).toBe(false);
    expect(SufficiencyVerdict.safeParse('STALE_DATA').success).toBe(false);
    expect(SufficiencyVerdict.safeParse('FAILED').success).toBe(false);
    expect(RetryDisposition.safeParse('RECOVERING').success).toBe(false);
    expect(RetryDisposition.safeParse('RESUMED').success).toBe(false);
    expect(NarrationStatus.safeParse('RUNNING').success).toBe(false);
    expect(NarrationStatus.safeParse('FALLBACKS').success).toBe(false);
    expect(RunStage.safeParse('RUNNING').success).toBe(false);
    expect(RunStage.safeParse('RECOVER').success).toBe(false);
    expect(DeliveryStatus.safeParse('SKIPPED').success).toBe(false);
    expect(DeliveryStatus.safeParse('QUEUED').success).toBe(false);
    expect(CoverageState.safeParse('PARTIAL').success).toBe(false);
    expect(CoverageState.safeParse('FULL_COVERAGE').success).toBe(false);
    expect(TimeRelation.safeParse('BEFORE').success).toBe(false);
    expect(TimeRelation.safeParse('AFTER').success).toBe(false);
    expect(MissingDataCode.safeParse('MISSING').success).toBe(false);
    expect(MissingDataCode.safeParse('ZERO').success).toBe(false);
    expect(ObservationClass.safeParse('EVENT').success).toBe(false);
    expect(ObservationClass.safeParse('MARKET').success).toBe(false);
    expect(EventClass.safeParse('NEWS_ITEM').success).toBe(false);
    expect(EventClass.safeParse('INSIGHTS').success).toBe(false);
    expect(HypothesisType.safeParse('UNPROVEN').success).toBe(false);
    expect(HypothesisType.safeParse('CAUSE').success).toBe(false);
  });

  it('keeps the five §6 status enums mutually independent', () => {
    for (const outer of STATUS_ENUMS) {
      for (const inner of STATUS_ENUMS) {
        if (outer === inner) continue;
        for (const member of outer.options) {
          expect(
            inner.safeParse(member).success,
            `${member} must not parse as a foreign §6 enum`,
          ).toBe(false);
        }
      }
    }
  });

  it('DeliveryStatus includes NOT_SENT for runs without a push trigger', () => {
    expect(DeliveryStatus.options).toContain('NOT_SENT');
    expect(DeliveryStatus.safeParse('NOT_SENT').success).toBe(true);
  });

  it('NarrationStatus parses all three values (§6)', () => {
    expect(NarrationStatus.safeParse('LLM_ACCEPTED').success).toBe(true);
    expect(NarrationStatus.safeParse('LLM_REJECTED').success).toBe(true);
    expect(NarrationStatus.safeParse('FALLBACK').success).toBe(true);
  });
});

describe('RunSchema §6 separation', () => {
  it('requires identity, lifecycle and stage fields', () => {
    expect(RunSchema.safeParse(runFixture).success).toBe(true);
    expect(RunSchema.safeParse({ ...runFixture, lifecycle: undefined }).success).toBe(false);
    expect(RunSchema.safeParse({ ...runFixture, stage: undefined }).success).toBe(false);
    expect(RunSchema.safeParse({ ...runFixture, idempotency_key: undefined }).success).toBe(false);
  });

  it('rejects a run carrying TerminalFailure with RunLifecycle SUCCEEDED (refine)', () => {
    expect(
      RunSchema.safeParse({ ...runFixture, lifecycle: 'FAILED', terminal_failure: 'STALE_DATA' })
        .success,
    ).toBe(true);
    expect(
      RunSchema.safeParse({
        ...runFixture,
        lifecycle: 'SUCCEEDED',
        terminal_failure: 'STALE_DATA',
      }).success,
    ).toBe(false);
    expect(
      RunSchema.safeParse({ ...runFixture, terminal_failure: 'STALE_DATA' }).success,
    ).toBe(false);
    expect(RunSchema.safeParse({ ...runFixture, lifecycle: 'SUCCEEDED' }).success).toBe(true);
  });
});

describe('entity required fields (one per §15 entity)', () => {
  it('AcquisitionSchema requires call/run identity and request metadata', () => {
    expect(AcquisitionSchema.safeParse(acquisitionFixture).success).toBe(true);
    expect(AcquisitionSchema.safeParse({ ...acquisitionFixture, call_id: undefined }).success).toBe(
      false,
    );
    expect(
      AcquisitionSchema.safeParse({ ...acquisitionFixture, schema_version: undefined }).success,
    ).toBe(false);
  });

  it('FreshnessAssessmentSchema requires group, limits and verdict; candle rows extend it', () => {
    expect(FreshnessAssessmentSchema.safeParse(freshnessFixture).success).toBe(true);
    expect(
      FreshnessAssessmentSchema.safeParse({ ...freshnessFixture, applicable_limit_seconds: undefined })
        .success,
    ).toBe(false);
    expect(
      FreshnessAssessmentSchema.safeParse({
        ...freshnessFixture,
        field_group: 'candles',
        candle_open_time: '2026-12-04T23:45:00Z',
        candle_close_time: T0,
        explicit_empty: false,
      }).success,
    ).toBe(true);
  });

  it('MoveIntervalSchema requires classifier identity, boundaries and both returns', () => {
    expect(MoveIntervalSchema.safeParse(moveIntervalFixture).success).toBe(true);
    expect(
      MoveIntervalSchema.safeParse({ ...moveIntervalFixture, cumulative_return_extended: undefined })
        .success,
    ).toBe(false);
    expect(
      MoveIntervalSchema.safeParse({ ...moveIntervalFixture, direction: 'sideways' }).success,
    ).toBe(false);
  });

  it('TradeCoverageSchema requires window, cursor and coverage state', () => {
    expect(TradeCoverageSchema.safeParse(tradeCoverageFixture).success).toBe(true);
    expect(
      TradeCoverageSchema.safeParse({ ...tradeCoverageFixture, coverage_state: undefined }).success,
    ).toBe(false);
    expect(
      TradeCoverageSchema.safeParse({ ...tradeCoverageFixture, next_cursor: undefined }).success,
    ).toBe(false);
  });

  it('ObservationSchema requires fact identity, class and decimal value', () => {
    expect(ObservationSchema.safeParse(observationFixture).success).toBe(true);
    expect(
      ObservationSchema.safeParse({ ...observationFixture, fact_id: undefined }).success,
    ).toBe(false);
    expect(
      ObservationSchema.safeParse({
        ...observationFixture,
        class: 'DERIVED_OBSERVATION',
        derivation_formula: 'a / b - 1',
        derivation_input_fact_ids: ['F-0000', 'F-0001'],
      }).success,
    ).toBe(true);
  });

  it('EventSchema requires source discipline and exactly one time relation', () => {
    expect(EventSchema.safeParse(eventFixture).success).toBe(true);
    expect(EventSchema.safeParse({ ...eventFixture, trust: undefined }).success).toBe(false);
    expect(EventSchema.safeParse({ ...eventFixture, source_text: false }).success).toBe(false);
    expect(EventSchema.safeParse({ ...eventFixture, time_relation: undefined }).success).toBe(
      false,
    );
  });

  it('ChainEvidenceSchema requires finalized RPC evidence with slot and hash', () => {
    expect(ChainEvidenceSchema.safeParse(chainEvidenceFixture).success).toBe(true);
    expect(
      ChainEvidenceSchema.safeParse({ ...chainEvidenceFixture, context_slot: undefined }).success,
    ).toBe(false);
    expect(
      ChainEvidenceSchema.safeParse({ ...chainEvidenceFixture, commitment: 'confirmed' }).success,
    ).toBe(false);
  });

  it('LiquidityPriorSchema requires prior identity, reserves, ratios and status', () => {
    expect(LiquidityPriorSchema.safeParse(liquidityPriorFixture).success).toBe(true);
    expect(
      LiquidityPriorSchema.safeParse({ ...liquidityPriorFixture, prior_run_id: undefined }).success,
    ).toBe(false);
    expect(
      LiquidityPriorSchema.safeParse({ ...liquidityPriorFixture, sol_direction: undefined }).success,
    ).toBe(false);
  });

  it('HypothesisSchema requires UNPROVEN status and alternatives', () => {
    expect(HypothesisSchema.safeParse(hypothesisFixture).success).toBe(true);
    expect(HypothesisSchema.safeParse({ ...hypothesisFixture, status: 'PROVEN' }).success).toBe(
      false,
    );
    expect(
      HypothesisSchema.safeParse({ ...hypothesisFixture, alternative_hypothesis_ids: undefined })
        .success,
    ).toBe(false);
  });

  it('SufficiencySchema requires verdict, checks, missing lists and graph hash', () => {
    expect(SufficiencySchema.safeParse(sufficiencyFixture).success).toBe(true);
    expect(
      SufficiencySchema.safeParse({ ...sufficiencyFixture, verdict: undefined }).success,
    ).toBe(false);
    expect(
      SufficiencySchema.safeParse({ ...sufficiencyFixture, graph_hash: undefined }).success,
    ).toBe(false);
  });

  it('SentencePlanSchema requires version, order, sentences, hash and validation', () => {
    expect(SentencePlanSchema.safeParse(sentencePlanFixture).success).toBe(true);
    expect(
      SentencePlanSchema.safeParse({ ...sentencePlanFixture, validation: undefined }).success,
    ).toBe(false);
    expect(
      SentencePlanSchema.safeParse({ ...sentencePlanFixture, sentence_text_hash: undefined })
        .success,
    ).toBe(false);
  });

  it('NoteSchema requires verdict, CAUSE_UNKNOWN marker and plan hash', () => {
    expect(NoteSchema.safeParse(noteFixture).success).toBe(true);
    expect(NoteSchema.safeParse({ ...noteFixture, cause_unknown: undefined }).success).toBe(false);
    expect(NoteSchema.safeParse({ ...noteFixture, sentence_plan_hash: undefined }).success).toBe(
      false,
    );
  });

  it('PublicationSchema requires hash chain fields and lowercase sha256 keys', () => {
    expect(PublicationSchema.safeParse(publicationFixture).success).toBe(true);
    expect(
      PublicationSchema.safeParse({ ...publicationFixture, run_hash: undefined }).success,
    ).toBe(false);
    expect(
      PublicationSchema.safeParse({ ...publicationFixture, run_hash: HASH_UPPER }).success,
    ).toBe(false);
    expect(
      PublicationSchema.safeParse({ ...publicationFixture, stored_keys: { manifest: HASH, graph: HASH } })
        .success,
    ).toBe(false);
  });

  it('DeliverySchema requires channel, status and run identity', () => {
    expect(DeliverySchema.safeParse(deliveryFixture).success).toBe(true);
    expect(DeliverySchema.safeParse({ ...deliveryFixture, channel: 'EMAIL' }).success).toBe(false);
    expect(DeliverySchema.safeParse({ ...deliveryFixture, delivery_status: undefined }).success).toBe(
      false,
    );
  });

  it('SchedulerStateSchema requires due tick, counters and schema version', () => {
    expect(SchedulerStateSchema.safeParse(schedulerStateFixture).success).toBe(true);
    expect(
      SchedulerStateSchema.safeParse({ ...schedulerStateFixture, next_due_tick: undefined }).success,
    ).toBe(false);
    expect(
      SchedulerStateSchema.safeParse({ ...schedulerStateFixture, schema_version: undefined })
        .success,
    ).toBe(false);
  });

  it('IdentityResolutionSchema requires the §4 Resolve evidence', () => {
    expect(IdentityResolutionSchema.safeParse(identityResolutionFixture).success).toBe(true);
    expect(
      IdentityResolutionSchema.safeParse({ ...identityResolutionFixture, sourceCallIds: undefined })
        .success,
    ).toBe(false);
    expect(
      IdentityResolutionSchema.safeParse({
        ...identityResolutionFixture,
        checks: [{ name: 'x', expected: 'e', observed: 'o' }],
      }).success,
    ).toBe(false);
    expect(
      IdentityResolutionSchema.safeParse({
        ...identityResolutionFixture,
        checks: [{ name: 'x', expected: 'e', observed: 'o', pass: 'yes' }],
      }).success,
    ).toBe(false);
  });

  it('MissingDataRecordSchema requires a taxonomy code and subject', () => {
    expect(MissingDataRecordSchema.safeParse({ code: 'NOT_RETURNED', subject: 'news' }).success).toBe(
      true,
    );
    expect(
      MissingDataRecordSchema.safeParse({ code: 'NULL', subject: 'reserve', detail: 'provider null' })
        .success,
    ).toBe(true);
    expect(MissingDataRecordSchema.safeParse({ code: 'MISSING', subject: 'news' }).success).toBe(
      false,
    );
    expect(MissingDataRecordSchema.safeParse({ code: undefined, subject: 'news' }).success).toBe(
      false,
    );
  });

  it('PriorReservesSchema requires raw reserve strings and a Date acceptance time', () => {
    expect(
      PriorReservesSchema.safeParse({
        runId: 'r-0',
        acceptedAt: new Date('2026-12-04T23:30:00Z'),
        rawJup: '1000000',
        rawSol: '500000',
      }).success,
    ).toBe(true);
    expect(
      PriorReservesSchema.safeParse({ runId: 'r-0', acceptedAt: '2026-12-04T23:30:00Z', rawJup: '1', rawSol: '1' })
        .success,
    ).toBe(false);
    expect(
      PriorReservesSchema.safeParse({ runId: 'r-0', acceptedAt: new Date(), rawSol: '1' }).success,
    ).toBe(false);
  });
});

describe('ManifestSchema (public publication manifest)', () => {
  it('parses the full manifest including the FALLBACK prompt version', () => {
    const parsed = ManifestSchema.safeParse(manifestFixture);
    expect(parsed.success).toBe(true);
  });

  it('accepts a semver prompt_version alongside the FALLBACK literal', () => {
    expect(
      ManifestSchema.safeParse({ ...manifestFixture, prompt_version: '1.0.0' }).success,
    ).toBe(true);
  });

  it('requires the run-row public fields and the identity/acquisition context', () => {
    expect(ManifestSchema.safeParse({ ...manifestFixture, lifecycle: undefined }).success).toBe(
      false,
    );
    expect(ManifestSchema.safeParse({ ...manifestFixture, profile: undefined }).success).toBe(
      false,
    );
    expect(ManifestSchema.safeParse({ ...manifestFixture, scheduled_at: undefined }).success).toBe(
      false,
    );
    expect(
      ManifestSchema.safeParse({ ...manifestFixture, identity_resolution: undefined }).success,
    ).toBe(false);
    expect(ManifestSchema.safeParse({ ...manifestFixture, p95_evidence: undefined }).success).toBe(
      false,
    );
  });

  it('validates embedded acquisitions and freshness items', () => {
    expect(
      ManifestSchema.safeParse({
        ...manifestFixture,
        acquisitions: [{ call_id: 'c-1', endpoint: '/coins/{id}', data_as_of: null, status: 200 }],
      }).success,
    ).toBe(false);
    expect(
      ManifestSchema.safeParse({
        ...manifestFixture,
        freshness: [{ field_group: 'market_24h' }],
      }).success,
    ).toBe(false);
  });
});
