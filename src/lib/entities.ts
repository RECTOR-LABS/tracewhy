/**
 * Entity schemas and independent status enums (SPEC-BE §6, §12, §15, §17; plan Task 21).
 *
 * The §6 status enums are deliberately independent: no value of one parses as
 * another, `INSUFFICIENT_EVIDENCE` exists only in `SufficiencyVerdict`, and a
 * `TerminalFailure` exists only on a FAILED run. Field names follow the §15
 * entities of record (snake_case, matching the durable schema); the
 * `IdentityResolution`, `PriorReserves` and `MissingDataRecord` shapes are the
 * plan-prescribed consumer contracts (Tasks 22/31/32/36/37).
 *
 * Hashes are lowercase SHA-256 hex (§15 hashing); every application timestamp
 * is a UTC RFC 3339 string (§15 timestamp semantics). Decimal values are exact
 * strings, never floats.
 */

import { z } from 'zod';

/** §15: hashes are lowercase hex SHA-256 digests. */
export const Sha256Hex = z.string().regex(/^[0-9a-f]{64}$/, 'lowercase sha256 hex');

// ---------------------------------------------------------------------------
// Independent status enums (§6, §15 RunStage, §17 DeliveryStatus projection)
// ---------------------------------------------------------------------------

export const RunLifecycle = z.enum(['RUNNING', 'SUCCEEDED', 'FAILED']);

export const TerminalFailure = z.enum([
  'IDENTITY_MISMATCH',
  'POOL_UNSUPPORTED',
  'STALE_DATA',
  'COVERAGE_INSUFFICIENT',
  'THIN_LIQUIDITY',
  'RPC_UNVERIFIED',
  'DEPENDENCY_UNAVAILABLE',
  'INTERNAL_ERROR',
]);

export const RetryDisposition = z.enum([
  'DUPLICATE_NO_PUBLISH',
  'RESUME',
  'RECOVER',
  'SKIP_MISSED',
  'NEW_TICK_PUBLISH',
]);

export const NarrationStatus = z.enum(['LLM_ACCEPTED', 'LLM_REJECTED', 'FALLBACK']);

export const SufficiencyVerdict = z.enum([
  'CONTEXT_SUFFICIENT',
  'INSUFFICIENT_EVIDENCE',
  'NOT_EVALUATED',
]);

export const RunStage = z.enum([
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
]);

// NOT_SENT is the projection value for a run that had no push trigger (§17).
export const DeliveryStatus = z.enum(['PENDING', 'SENT', 'FAILED', 'NOT_SENT']);

export const CoverageState = z.enum([
  'FULL',
  'START_NOT_COVERED',
  'END_NOT_COVERED',
  'TRUNCATED',
  'NO_TRADES_OBSERVED',
  'QUIET_BASELINE',
]);

export const TimeRelation = z.enum([
  'BEFORE_MOVE',
  'DURING_MOVE',
  'AFTER_MOVE',
  'TIME_UNKNOWN',
  'QUIET_BASELINE',
]);

export const MissingDataCode = z.enum([
  'PRESENT',
  'NULL',
  'NOT_RETURNED',
  'STALE',
  'TRUNCATED',
  'UNSUPPORTED',
  'PROVIDER_ERROR',
  'NOT_APPLICABLE',
  'INVALID_SCHEMA',
]);

export const ObservationClass = z.enum([
  'MARKET_OBSERVATION',
  'POOL_OBSERVATION',
  'TRADE_OBSERVATION',
  'DERIVED_OBSERVATION',
  'CATEGORY_OBSERVATION',
  'GLOBAL_OBSERVATION',
  'CHAIN_OBSERVATION',
  'PROVIDER_STATUS',
]);

export const EventClass = z.enum([
  'NEWS',
  'INSIGHT',
  'CATEGORY_MOVE',
  'GLOBAL_MOVE',
  'POOL_ACTIVITY',
  'TRADE_ANOMALY',
  'LIQUIDITY_CHANGE',
  'RPC_ACTIVITY',
]);

export const HypothesisType = z.enum([
  'TOKEN_SPECIFIC_REPORT',
  'CATEGORY_CONTEXT',
  'BROAD_MARKET_CONTEXT',
  'POOL_ACTIVITY_CONTEXT',
  'LIQUIDITY_CONTEXT',
  'ANOMALOUS_TRADE_CONTEXT',
  'ATTENTION_CONTEXT',
  'UNKNOWN',
]);

// ---------------------------------------------------------------------------
// Shared fragments
// ---------------------------------------------------------------------------

export const RunMode = z.enum(['LIVE', 'REPLAY']);

const RunProfile = z.enum(['production', 'demo']);

/** Server-injected attribution strings (FR-24), one per derived data block. */
const AttributionRecord = z.object({
  coingecko_market: z.string(),
  geckoterminal: z.string(),
  solana_rpc: z.string(),
});

/** Narration validator result carried by plans and notes (Task 34 shape). */
const ValidationReport = z.object({
  ok: z.boolean(),
  violations: z.array(z.object({ code: z.string(), detail: z.string() })),
});

// ---------------------------------------------------------------------------
// Entities (§15 binding field-level schemas)
// ---------------------------------------------------------------------------

export const MissingDataRecordSchema = z.object({
  code: MissingDataCode,
  subject: z.string(),
  detail: z.string().optional(),
});

export const IdentityResolutionSchema = z.object({
  coinId: z.string(),
  mint: z.string(),
  network: z.string(),
  pool: z.string(),
  dexFamily: z.string(),
  checks: z.array(
    z.object({
      name: z.string(),
      expected: z.string(),
      observed: z.string(),
      pass: z.boolean(),
    }),
  ),
  sourceCallIds: z.array(z.string()),
});

export const FreshnessAssessmentSchema = z.object({
  field_group: z.enum(['market_24h', 'pool_trade', 'rpc', 'candles']),
  provider_timestamp: z.string().nullable(),
  acquisition_at: z.string(),
  measured_lag_seconds: z.number().nullable(),
  applicable_limit_seconds: z.number(),
  p50_seconds: z.number().nullable(),
  p95_seconds: z.number().nullable(),
  proxy_timestamp: z.boolean(),
  passed: z.boolean(),
  // Candle rows additionally record row accounting and contiguity (§15).
  candle_open_time: z.string().optional(),
  candle_close_time: z.string().optional(),
  expected_row_index: z.number().int().optional(),
  explicit_empty: z.boolean().optional(),
  contiguity_result: z.string().optional(),
  requested_rows: z.number().int().optional(),
  returned_rows: z.number().int().optional(),
  ineligible_rows: z.number().int().optional(),
  eligible_rows: z.number().int().optional(),
  prior_close_time: z.string().optional(),
});

export const MoveIntervalSchema = z.object({
  classifier_version: z.string(),
  threshold: z.string(),
  direction: z.enum(['up', 'down']),
  move_start: z.string(),
  move_end: z.string(),
  pre_extension_start: z.string(),
  pre_extension_end: z.string(),
  cumulative_return_pre_extension: z.string(),
  cumulative_return_extended: z.string(),
  candle_count: z.number().int(),
  search_cap_intervals: z.number().int(),
  no_configured_move: z.boolean().default(false),
  candle_coverage_status: z.string(),
  source_call_ids: z.array(z.string()),
});

export const TradeCoverageSchema = z.object({
  requested_start: z.string(),
  requested_end: z.string(),
  padded_start: z.string(),
  padded_end: z.string(),
  returned_rows: z.number().int().nonnegative(),
  first_trade_time: z.string().nullable(),
  last_trade_time: z.string().nullable(),
  next_cursor: z.string().nullable(),
  truncated: z.boolean(),
  coverage_state: CoverageState,
  allowed_hypotheses: z.array(HypothesisType),
});

export const ObservationSchema = z.object({
  fact_id: z.string(),
  run_id: z.string(),
  class: ObservationClass,
  subject: z.string(),
  value: z.string(),
  unit: z.string(),
  window_start: z.string().optional(),
  window_end: z.string().optional(),
  as_of: z.string(),
  source_call_ids: z.array(z.string()),
  derivation_formula: z.string().optional(),
  derivation_input_fact_ids: z.array(z.string()).optional(),
  provisional: z.boolean().default(false),
  stale: z.boolean().default(false),
  truncated: z.boolean().default(false),
});

export const EventSchema = z.object({
  event_id: z.string(),
  class: EventClass,
  title: z.string(),
  description: z.string().optional(),
  source_name: z.string(),
  source_url: z.string(),
  event_time: z.string().nullable(),
  posted_at: z.string().nullable(),
  retrieved_at: z.string(),
  related_coin_ids: z.array(z.string()),
  content_hash: Sha256Hex,
  time_relation: TimeRelation,
  trust: z.literal('UNTRUSTED_SOURCE_TEXT'),
  source_text: z.literal(true),
});

export const ChainEvidenceSchema = z.object({
  chain_fact_id: z.string(),
  run_id: z.string(),
  rpc_method: z.string(),
  rpc_provider: z.enum(['primary', 'fallback']),
  address: z.string(),
  commitment: z.literal('finalized'),
  context_slot: z.number().int().nonnegative(),
  api_version: z.string().optional(),
  retrieved_at: z.string(),
  raw_response_sha256: Sha256Hex,
  decoded_fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  verification_status: z.enum(['VERIFIED', 'RPC_UNVERIFIED']),
  verification_error: z.string().optional(),
});

export const LiquidityPriorSchema = z.object({
  prior_run_id: z.string(),
  prior_accepted_at: z.string(),
  eligible_within_one_hour: z.boolean(),
  raw_jup: z.string(),
  raw_sol: z.string(),
  jup_decimals: z.number().int(),
  sol_decimals: z.number().int(),
  jup_direction: z.enum(['up', 'down']),
  sol_direction: z.enum(['up', 'down']),
  current_reserve_ratio: z.string(),
  prior_reserve_ratio: z.string(),
  relative_ratio_change: z.string(),
  material_threshold_pct: z.string(),
  status: z.string(),
  detail: z.string().optional(),
});

export const HypothesisSchema = z.object({
  hypothesis_id: z.string(),
  type: HypothesisType,
  status: z.literal('UNPROVEN'),
  supporting_fact_ids: z.array(z.string()),
  supporting_event_ids: z.array(z.string()),
  contradictory_fact_ids: z.array(z.string()),
  contradictory_event_ids: z.array(z.string()),
  alternative_hypothesis_ids: z.array(z.string()),
  required_coverage: CoverageState.optional(),
  missing_evidence: z.array(z.string()).optional(),
  rejection_reason: z.string().optional(),
});

export const SufficiencySchema = z.object({
  verdict: SufficiencyVerdict,
  required_checks: z.array(
    z.object({
      group: z.enum(['IDENTITY', 'CURRENT_MARKET', 'CURRENT_POOL', 'CANDLE_SERIES', 'SOLANA_RPC']),
      field: z.string(),
      passed: z.boolean(),
    }),
  ),
  missing_required: z.array(MissingDataRecordSchema),
  missing_optional: z.array(MissingDataRecordSchema),
  allowed_note_class: z.string(),
  graph_hash: Sha256Hex,
  deterministic_reasons: z.array(z.string()),
});

export const SentencePlanSchema = z.object({
  version: z.string(),
  hypothesis_order: z.array(z.string()),
  sentences: z.array(
    z.object({
      sentence_id: z.string(),
      fact_slot_ids: z.array(z.string()),
    }),
  ),
  sentence_text_hash: Sha256Hex,
  validation: ValidationReport,
});

export const NoteSchema = z.object({
  note_id: z.string(),
  run_id: z.string(),
  mode: RunMode,
  evidence_anchor: z.string(),
  headline: z.string(),
  facts: z.array(z.string()),
  contemporaneous_event_ids: z.array(z.string()),
  candidate_hypothesis_ids: z.array(z.string()),
  missing_or_unknown_text: z.string(),
  verdict: SufficiencyVerdict,
  cause_unknown: z.literal('CAUSE_UNKNOWN'),
  word_count: z.number().int().nonnegative(),
  narration_mode: NarrationStatus,
  sentence_plan_hash: Sha256Hex,
  model_version: z.string(),
  prompt_version: z.string(),
  validation_report: ValidationReport,
  attribution: AttributionRecord,
  source_text_sections: z.array(
    z.object({
      label: z.literal('SOURCE TEXT — not an agent assertion'),
      text: z.string(),
    }),
  ),
});

export const PublicationSchema = z.object({
  publication_hash: Sha256Hex,
  published_run_id: z.string(),
  note_hash: Sha256Hex,
  graph_hash: Sha256Hex,
  run_hash: Sha256Hex,
  stored_keys: z.object({ manifest: Sha256Hex, graph: Sha256Hex, note: Sha256Hex }),
  published_at: z.string(),
  previous_publication_hash: Sha256Hex.optional(),
  supersedes_run_id: z.string().optional(),
});

export const AcquisitionSchema = z.object({
  call_id: z.string(),
  run_id: z.string(),
  endpoint_template: z.string(),
  sanitized_params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
  request_started_at: z.string(),
  request_completed_at: z.string().optional(),
  http_status: z.number().int().optional(),
  attempts: z.number().int().min(1),
  retry_after_seconds: z.number().int().optional(),
  data_as_of: z.string().nullable(),
  raw_sha256: Sha256Hex.optional(),
  canonical_sha256: Sha256Hex.optional(),
  response_bytes: z.number().int().nonnegative().optional(),
  schema_version: z.string().nullable(),
  missing_reason: MissingDataCode.optional(),
  truncation_cursor: z.string().optional(),
  truncated: z.boolean().default(false),
  created_at: z.string(),
});

export const RunSchema = z
  .object({
    run_id: z.string(),
    schedule_tick: z.string(),
    scheduled_at: z.string(),
    trigger_type: z.string(),
    idempotency_key: z.string(),
    target_config_hash: Sha256Hex,
    mode: RunMode,
    profile: RunProfile,
    replay_of_run_id: z.string().optional(),
    stage: RunStage,
    lifecycle: RunLifecycle,
    terminal_failure: TerminalFailure.optional(),
    retry_disposition: RetryDisposition.optional(),
    narration_status: NarrationStatus.optional(),
    sufficiency_verdict: SufficiencyVerdict.optional(),
    stage_timestamps: z.partialRecord(RunStage, z.string()).optional(),
    // §5 rule 2: per-stage completion hash chain (Task 36's stage machine).
    stage_hashes: z.partialRecord(RunStage, Sha256Hex).optional(),
    started_at: z.string().optional(),
    completed_at: z.string().optional(),
    lease_owner: z.string().optional(),
    lease_acquired_at: z.string().optional(),
    lease_expires_at: z.string().optional(),
    previous_run_id: z.string().optional(),
    supersedes_run_id: z.string().optional(),
    graph_hash: Sha256Hex.optional(),
    note_hash: Sha256Hex.optional(),
    run_hash: Sha256Hex.optional(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .refine(
    (run) => run.terminal_failure === undefined || run.lifecycle === 'FAILED',
    'terminal_failure is present only when lifecycle is FAILED (§6)',
  );

export const ManifestSchema = z.object({
  run_id: z.string(),
  // The run row's public fields (private-to-public mapping, README §17).
  lifecycle: RunLifecycle,
  sufficiency_verdict: SufficiencyVerdict,
  mode: RunMode,
  profile: RunProfile,
  scheduled_at: z.string(),
  graph_hash: Sha256Hex,
  note_hash: Sha256Hex,
  run_hash: Sha256Hex,
  stored_keys: z.object({ manifest: Sha256Hex, graph: Sha256Hex, note: Sha256Hex }),
  published_at: z.string(),
  previous_publication_hash: Sha256Hex.optional(),
  supersedes: z.string().optional(),
  attributions: AttributionRecord,
  model_version: z.string(),
  prompt_version: z.union([z.string(), z.literal('FALLBACK')]),
  config_hash: Sha256Hex,
  p95_evidence: z.record(z.string(), z.number()),
  identity_resolution: IdentityResolutionSchema,
  acquisitions: z.array(
    z.object({
      call_id: z.string(),
      endpoint: z.string(),
      data_as_of: z.string().nullable(),
      status: z.number().int(),
      raw_sha256: Sha256Hex,
    }),
  ),
  freshness: z.array(FreshnessAssessmentSchema),
});

export const DeliverySchema = z.object({
  delivery_id: z.string(),
  run_id: z.string(),
  channel: z.literal('TELEGRAM'),
  delivery_status: DeliveryStatus,
  attempts: z.number().int().nonnegative(),
  next_attempt_at: z.string().optional(),
  terminal_at: z.string().optional(),
  failure_reason: z.string().optional(),
  permalink: z.string().optional(),
  run_hash_short: z.string().optional(),
  note_hash_short: z.string().optional(),
  created_at: z.string(),
  updated_at: z.string(),
});

export const SchedulerStateSchema = z.object({
  config_hash: Sha256Hex,
  next_due_tick: z.string(),
  last_completed_tick: z.string().optional(),
  active_run_id: z.string().optional(),
  lease_owner: z.string().optional(),
  lease_expires_at: z.string().optional(),
  last_accepted_graph_hash: Sha256Hex.optional(),
  last_publication_hash: Sha256Hex.optional(),
  last_sufficient_run_id: z.string().optional(),
  last_sufficient_run_at: z.string().optional(),
  duplicate_suppressed_count: z.number().int().nonnegative(),
  restart_recovery_count: z.number().int().nonnegative(),
  replay_count: z.number().int().nonnegative(),
  duplicate_publication_count: z.number().int().nonnegative(),
  schema_version: z.string(),
  updated_at: z.string(),
});

export const PriorReservesSchema = z.object({
  runId: z.string(),
  acceptedAt: z.date(),
  rawJup: z.string(),
  rawSol: z.string(),
});

// ---------------------------------------------------------------------------
// Inferred types (consumed downstream by Tasks 22–44)
// ---------------------------------------------------------------------------

export type Run = z.infer<typeof RunSchema>;
export type Acquisition = z.infer<typeof AcquisitionSchema>;
export type FreshnessAssessment = z.infer<typeof FreshnessAssessmentSchema>;
export type MoveInterval = z.infer<typeof MoveIntervalSchema>;
export type TradeCoverage = z.infer<typeof TradeCoverageSchema>;
export type Observation = z.infer<typeof ObservationSchema>;
export type Event = z.infer<typeof EventSchema>;
export type ChainEvidence = z.infer<typeof ChainEvidenceSchema>;
export type LiquidityPrior = z.infer<typeof LiquidityPriorSchema>;
export type Hypothesis = z.infer<typeof HypothesisSchema>;
export type Sufficiency = z.infer<typeof SufficiencySchema>;
export type SentencePlan = z.infer<typeof SentencePlanSchema>;
export type Note = z.infer<typeof NoteSchema>;
export type Publication = z.infer<typeof PublicationSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;
export type Delivery = z.infer<typeof DeliverySchema>;
export type SchedulerState = z.infer<typeof SchedulerStateSchema>;
export type IdentityResolution = z.infer<typeof IdentityResolutionSchema>;
export type MissingDataRecord = z.infer<typeof MissingDataRecordSchema>;
export type PriorReserves = z.infer<typeof PriorReservesSchema>;
