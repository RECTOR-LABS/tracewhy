/**
 * Evidence graph (plan Task 32; SPEC-BE §12.3–12.5, §15; FR-05, FR-13, FR-15).
 *
 * - `computeLiquidityPrior` evaluates the five FR-15 conditions against the
 *   current verified reserves and the persisted prior-run reserves and returns
 *   a schema-valid `LiquidityPrior` in every case: `status: 'EMITTED'` only
 *   when all five hold, otherwise a rejection status whose `detail` records
 *   the reason. The graph carries an emitted prior through Task 31's
 *   `pool:reserve_ratio_change_pct` observation and the `LIQUIDITY_CONTEXT`
 *   candidate — nothing else.
 * - `deriveHypotheses` emits the fixed §12.3 taxonomy (never `UNKNOWN`, which
 *   is a verdict status): every candidate is `UNPROVEN`, carries supporting
 *   and contradictory IDs and names at least one alternative; no supporting
 *   fact or a failed coverage precondition suppresses the candidate; a quiet
 *   tick (no configured move) suppresses all of them.
 * - `computeSufficiency` applies the §10 required-group table. Missing
 *   optional context (news/insights) is disclosed, never insufficiency;
 *   missing required fields yield `INSUFFICIENT_EVIDENCE` naming the group;
 *   a hard failure yields `NOT_EVALUATED` with an operational note class.
 * - `buildGraph` composes the §15 set (observations, events, chain facts,
 *   hypotheses, missing-data records, sufficiency — excluding model output)
 *   and hashes it with `canonicalHash`. The hash covers `sufficiency` with
 *   its own `graph_hash` field pinned to the placeholder, so the published
 *   graph verifies through `graphHashOf` — substitution, no circular hash.
 *
 * Subject conventions this module depends on (pinned for the run-cycle
 * caller, Task 36): required §10 observations `market:current_price_usd`,
 * `market:price_change_percentage_1h`, `market:price_change_percentage_24h`,
 * `market:total_volume_usd`, `market:last_updated`, `pool:reserve_in_usd`,
 * `pool:volume_usd_h24`, `pool:price_change_percentage`; hypothesis support
 * observations `trades:anomalous_count` (count ≥ 1) and subjects prefixed
 * `trending:` / `top_movers:`; Task 31's derived subjects
 * `category:{slug}:24h_change_pct`, `global:24h_market_cap_change_pct`,
 * `global:24h_volume_change_pct`, `pool:reserve_ratio`,
 * `pool:reserve_ratio_change_pct`.
 */

import type { TargetConfig } from '../../config/target';
import { canonicalHash } from '../canonical';
import type { MoveClassification } from '../classifier/move';
import { DECIMAL, fmt } from '../decimal';
import {
  LiquidityPriorSchema,
  SufficiencySchema,
  type ChainEvidence,
  type Event,
  type FreshnessAssessment,
  type Hypothesis,
  type LiquidityPrior,
  type MissingDataRecord,
  type MoveInterval,
  type Observation,
  type Run,
  type Sufficiency,
  type TradeCoverage,
} from '../entities';
import { QUOTE_MINT } from '../solana/verifier';
import { buildGraphInputs, type GraphInput } from './inputs';

export type { GraphInput };

/** Liquidity-prior availability vocabulary (SPEC-BE §12.4 disclosures + materiality guard). */
export const LIQUIDITY_PRIOR_STATUS = {
  EMITTED: 'EMITTED',
  PRIOR_UNAVAILABLE: 'LIQUIDITY_PRIOR_UNAVAILABLE',
  DIRECTION_MISMATCH: 'LIQUIDITY_DIRECTION_MISMATCH',
  NOT_MATERIAL: 'LIQUIDITY_CHANGE_NOT_MATERIAL',
} as const;

/** Note classes a published note may take, derived from the sufficiency verdict. */
export const NOTE_CLASS = {
  EXPLANATORY: 'EXPLANATORY',
  INSUFFICIENT: 'INSUFFICIENT',
  STATUS_ONLY: 'STATUS_ONLY',
} as const;

/**
 * Placeholder substituted for `sufficiency.graph_hash` while the graph hash
 * is computed (the hash covers sufficiency, so the field is pinned, not
 * excluded). `graphHashOf` re-applies the substitution for verification.
 */
export const GRAPH_HASH_PLACEHOLDER = '0'.repeat(64);

/** Everything the hypothesis and sufficiency derivations read, plus the §15 set. */
export type GraphParts = {
  config: TargetConfig;
  observations: Observation[];
  events: Event[];
  chainFacts: ChainEvidence[];
  missing: MissingDataRecord[];
  move: MoveClassification;
  coverage: TradeCoverage | null;
  freshness: FreshnessAssessment[];
  liquidityPrior: LiquidityPrior | null;
  /** Terminal failure already decided upstream; null when the run has none. */
  hardFailure: TerminalFailureCode | null;
};

/** The §15 graph artifact: full evidence set, hypotheses, sufficiency. */
export type EvidenceGraph = {
  schemaVersion: '1.0.0';
  runId: string;
  observations: Observation[];
  events: Event[];
  chainFacts: ChainEvidence[];
  missing: MissingDataRecord[];
  moveInterval: MoveInterval | null;
  tradeCoverage: TradeCoverage | null;
  hypotheses: Hypothesis[];
  sufficiency: Sufficiency;
};

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseDecimal(text: string): InstanceType<typeof DECIMAL> | null {
  try {
    const value = new DECIMAL(text);
    return value.isFinite() ? value : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Hard-failure derivation (§6 precedence over the failures decidable here)
// ---------------------------------------------------------------------------

const STALE_FRESHNESS_GROUPS: ReadonlyArray<FreshnessAssessment['field_group']> = ['market_24h', 'pool_trade', 'candles'];

/**
 * The terminal failures decidable inside the graph input, in §6 precedence
 * order: `STALE_DATA` (stale market/pool/candle fields or the classifier's
 * own stale verdict) → `COVERAGE_INSUFFICIENT` → `RPC_UNVERIFIED` (expired
 * RPC freshness or any unverified chain fact). Identity, dependency and
 * thin-liquidity failures abort the pipeline before classification and never
 * reach the graph builder.
 */
export function deriveHardFailure(input: {
  move: MoveClassification;
  freshness: FreshnessAssessment[];
  chainFacts: ChainEvidence[];
}): TerminalFailureCode | null {
  const stale =
    input.move.status === 'STALE_DATA' ||
    input.freshness.some((assessment) => STALE_FRESHNESS_GROUPS.includes(assessment.field_group) && !assessment.passed);
  if (stale) return 'STALE_DATA';
  if (input.move.status === 'COVERAGE_INSUFFICIENT') return 'COVERAGE_INSUFFICIENT';
  const rpcUnverified =
    input.freshness.some((assessment) => assessment.field_group === 'rpc' && !assessment.passed) ||
    input.chainFacts.some((fact) => fact.verification_status !== 'VERIFIED');
  if (rpcUnverified) return 'RPC_UNVERIFIED';
  return null;
}

// ---------------------------------------------------------------------------
// Liquidity prior (FR-15, §12.4)
// ---------------------------------------------------------------------------

/** TerminalFailure exists only as a zod enum in entities; its member type is derived. */
type TerminalFailureCode = Exclude<Run['terminal_failure'], undefined>;

type CurrentReserves = { rawJup: string; jupDecimals: number; rawSol: string; solDecimals: number };
type PriorReserves = { runId: string; acceptedAt: Date; rawJup: string; rawSol: string };

/** Raw reserves are integer base-unit strings (u64 semantics; never USD). */
const RAW_RESERVE_PATTERN = /^[0-9]+$/;

/**
 * Evaluates the five FR-15 conditions in order and always returns a
 * schema-valid record. Condition 2's "with `CONTEXT_SUFFICIENT` and accepted
 * reserve evidence" clause is certified by the caller: `PriorReserves` rows
 * are materialized only from prior runs with a `CONTEXT_SUFFICIENT` verdict
 * and accepted reserve evidence, so a present row certifies that clause.
 * Condition 3's pool identity is likewise certified by the config-scoped
 * prior lookup; the decimals/layout compatibility and integer base-unit
 * raw reserves for both runs are checked here.
 *
 * Directions compare RAW reserves (never USD). The schema's direction enum
 * has no 'flat': `current ≥ prior` maps to 'up', and an unchanged reserve
 * always rejects under condition 4 with the flatness named in `detail`.
 */
export function computeLiquidityPrior(
  current: CurrentReserves,
  prior: PriorReserves | null,
  config: TargetConfig,
  tickTime: Date,
): LiquidityPrior {
  const threshold = config.liquidity_prior_policy.material_change_pct;

  const buildRecord = (fields: {
    status: string;
    detail: string;
    eligible: boolean;
    priorRunId: string;
    priorAcceptedAt: string;
    jupDirection: 'up' | 'down';
    solDirection: 'up' | 'down';
    currentRatio: string;
    priorRatio: string;
    changePct: string;
    jupDecimals: number;
    solDecimals: number;
  }): LiquidityPrior =>
    LiquidityPriorSchema.parse({
      prior_run_id: fields.priorRunId,
      prior_accepted_at: fields.priorAcceptedAt,
      eligible_within_one_hour: fields.eligible,
      raw_jup: current.rawJup,
      raw_sol: current.rawSol,
      jup_decimals: fields.jupDecimals,
      sol_decimals: fields.solDecimals,
      jup_direction: fields.jupDirection,
      sol_direction: fields.solDirection,
      current_reserve_ratio: fields.currentRatio,
      prior_reserve_ratio: fields.priorRatio,
      relative_ratio_change: fields.changePct,
      material_threshold_pct: threshold,
      status: fields.status,
      detail: fields.detail,
    });

  const decimalsValid =
    Number.isInteger(current.jupDecimals) &&
    current.jupDecimals >= 0 &&
    current.jupDecimals <= 255 &&
    Number.isInteger(current.solDecimals) &&
    current.solDecimals >= 0 &&
    current.solDecimals <= 255;
  // The schema's decimal fields are integers; an invalid input is disclosed
  // in detail and serialized as 0 on the rejected record.
  const jupDecimalsField = decimalsValid ? current.jupDecimals : 0;
  const solDecimalsField = decimalsValid ? current.solDecimals : 0;

  // Condition 2 — a prior run exists and is within the configured window.
  if (prior === null) {
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE,
      detail: 'no accepted prior run within the configured liquidity-prior window',
      eligible: false,
      priorRunId: '',
      priorAcceptedAt: '',
      jupDirection: 'up',
      solDirection: 'up',
      currentRatio: '',
      priorRatio: '',
      changePct: '',
      jupDecimals: jupDecimalsField,
      solDecimals: solDecimalsField,
    });
  }
  const priorAcceptedAt = prior.acceptedAt.toISOString();
  const ageMs = tickTime.getTime() - prior.acceptedAt.getTime();
  const withinWindow = ageMs >= 0 && ageMs <= config.liquidity_prior_policy.prior_window_seconds * 1000;
  if (!withinWindow) {
    const reason =
      ageMs < 0
        ? `prior run ${prior.runId} accepted ${priorAcceptedAt} is in the future`
        : `prior run ${prior.runId} accepted ${priorAcceptedAt} is older than the one-hour window`;
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE,
      detail: reason,
      eligible: false,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection: 'up',
      solDirection: 'up',
      currentRatio: '',
      priorRatio: '',
      changePct: '',
      jupDecimals: jupDecimalsField,
      solDecimals: solDecimalsField,
    });
  }

  // Condition 3 — compatible decimals/layout with raw reserves both runs.
  const rawsInteger =
    RAW_RESERVE_PATTERN.test(current.rawJup) &&
    RAW_RESERVE_PATTERN.test(current.rawSol) &&
    RAW_RESERVE_PATTERN.test(prior.rawJup) &&
    RAW_RESERVE_PATTERN.test(prior.rawSol);
  const currentJup = rawsInteger ? parseDecimal(current.rawJup) : null;
  const currentSol = rawsInteger ? parseDecimal(current.rawSol) : null;
  const priorJup = rawsInteger ? parseDecimal(prior.rawJup) : null;
  const priorSol = rawsInteger ? parseDecimal(prior.rawSol) : null;
  if (!decimalsValid || currentJup === null || currentSol === null || priorJup === null || priorSol === null) {
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE,
      detail: !decimalsValid
        ? `incompatible token decimals (jup=${current.jupDecimals}, sol=${current.solDecimals})`
        : 'a raw reserve is not an integer base units string',
      eligible: true,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection: 'up',
      solDirection: 'up',
      currentRatio: '',
      priorRatio: '',
      changePct: '',
      jupDecimals: jupDecimalsField,
      solDecimals: solDecimalsField,
    });
  }
  const scale = (raw: InstanceType<typeof DECIMAL>, decimals: number): InstanceType<typeof DECIMAL> =>
    raw.div(new DECIMAL(10).pow(decimals));
  const currentSolScaled = scale(currentSol, current.solDecimals);
  const priorSolScaled = scale(priorSol, current.solDecimals);
  if (currentSolScaled.isZero() || priorSolScaled.isZero()) {
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE,
      detail: 'zero quote reserve cannot form a reserve ratio',
      eligible: true,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection: currentJup.cmp(priorJup) >= 0 ? 'up' : 'down',
      solDirection: currentSol.cmp(priorSol) >= 0 ? 'up' : 'down',
      currentRatio: '',
      priorRatio: '',
      changePct: '',
      jupDecimals: current.jupDecimals,
      solDecimals: current.solDecimals,
    });
  }

  // Directions over raw reserves; equality serializes 'up' and rejects below.
  const jupDirection: 'up' | 'down' = currentJup.cmp(priorJup) >= 0 ? 'up' : 'down';
  const solDirection: 'up' | 'down' = currentSol.cmp(priorSol) >= 0 ? 'up' : 'down';
  const currentRatio = scale(currentJup, current.jupDecimals).div(currentSolScaled);
  const priorRatio = scale(priorJup, current.jupDecimals).div(priorSolScaled);
  const changePct = currentRatio.minus(priorRatio).div(priorRatio).times(100);
  const ratios = {
    currentRatio: fmt(currentRatio, 12),
    priorRatio: fmt(priorRatio, 12),
    changePct: fmt(changePct, 8),
    jupDecimals: current.jupDecimals,
    solDecimals: current.solDecimals,
  };

  // Condition 4 — both raw reserves moved, in the same direction.
  if (currentJup.cmp(priorJup) === 0 || currentSol.cmp(priorSol) === 0) {
    const flat = currentJup.cmp(priorJup) === 0 ? 'JUP' : 'SOL';
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.DIRECTION_MISMATCH,
      detail: `raw ${flat} unchanged between runs; a ratio shift alone is insufficient`,
      eligible: true,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection,
      solDirection,
      ...ratios,
    });
  }
  if (jupDirection !== solDirection) {
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.DIRECTION_MISMATCH,
      detail: `raw reserves moved in opposite directions (JUP ${jupDirection}, SOL ${solDirection})`,
      eligible: true,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection,
      solDirection,
      ...ratios,
    });
  }

  // Condition 5 — the ratio change is material under the configured threshold.
  const thresholdValue = parseDecimal(threshold);
  if (thresholdValue === null || changePct.abs().cmp(thresholdValue) < 0) {
    return buildRecord({
      status: LIQUIDITY_PRIOR_STATUS.NOT_MATERIAL,
      detail: `reserve-ratio change ${fmt(changePct, 8)}% is below the ${threshold}% material threshold`,
      eligible: true,
      priorRunId: prior.runId,
      priorAcceptedAt,
      jupDirection,
      solDirection,
      ...ratios,
    });
  }

  return buildRecord({
    status: LIQUIDITY_PRIOR_STATUS.EMITTED,
    detail: `reserve-ratio change ${fmt(changePct, 8)}% since accepted run ${prior.runId}`,
    eligible: true,
    priorRunId: prior.runId,
    priorAcceptedAt,
    jupDirection,
    solDirection,
    ...ratios,
  });
}

// ---------------------------------------------------------------------------
// Hypotheses (§12.3, FR-13)
// ---------------------------------------------------------------------------

/** Fixed taxonomy in emission order; `UNKNOWN` is a verdict status, never emitted. */
type HypothesisTypeName = Hypothesis['type'];
const TAXONOMY: readonly HypothesisTypeName[] = [
  'TOKEN_SPECIFIC_REPORT',
  'CATEGORY_CONTEXT',
  'BROAD_MARKET_CONTEXT',
  'POOL_ACTIVITY_CONTEXT',
  'LIQUIDITY_CONTEXT',
  'ANOMALOUS_TRADE_CONTEXT',
  'ATTENTION_CONTEXT',
];

/**
 * Fixed alternative sets (FR-13: every candidate names at least one
 * alternative explanation), expressed as taxonomy candidate IDs.
 */
const ALTERNATIVES: Record<Exclude<HypothesisTypeName, 'UNKNOWN'>, string[]> = {
  TOKEN_SPECIFIC_REPORT: ['HYP:CATEGORY_CONTEXT', 'HYP:BROAD_MARKET_CONTEXT'],
  CATEGORY_CONTEXT: ['HYP:TOKEN_SPECIFIC_REPORT', 'HYP:BROAD_MARKET_CONTEXT'],
  BROAD_MARKET_CONTEXT: ['HYP:TOKEN_SPECIFIC_REPORT', 'HYP:CATEGORY_CONTEXT'],
  POOL_ACTIVITY_CONTEXT: ['HYP:ANOMALOUS_TRADE_CONTEXT', 'HYP:LIQUIDITY_CONTEXT'],
  LIQUIDITY_CONTEXT: ['HYP:POOL_ACTIVITY_CONTEXT', 'HYP:ANOMALOUS_TRADE_CONTEXT'],
  ANOMALOUS_TRADE_CONTEXT: ['HYP:POOL_ACTIVITY_CONTEXT', 'HYP:LIQUIDITY_CONTEXT'],
  ATTENTION_CONTEXT: ['HYP:TOKEN_SPECIFIC_REPORT', 'HYP:POOL_ACTIVITY_CONTEXT'],
};

function sortedIds(ids: readonly string[]): string[] {
  return [...ids].sort(compareStrings);
}

function sign(value: string): number {
  const parsed = parseDecimal(value);
  return parsed === null ? 0 : parsed.cmp(0);
}

/** ISO instants compare lexicographically; inclusive interval overlap. */
function windowOverlaps(observation: Observation, interval: MoveInterval): boolean {
  return (
    observation.window_start !== undefined &&
    observation.window_end !== undefined &&
    observation.window_start <= interval.move_end &&
    observation.window_end >= interval.move_start
  );
}

/**
 * Emits the fixed taxonomy over the graph parts. `NO_CONFIGURED_MOVE` (or any
 * classification without an interval) yields zero move-explanation
 * hypotheses — `LIQUIDITY_CONTEXT` and `ATTENTION_CONTEXT` explicitly
 * suppressed with the rest; a decided hard failure yields zero evidence-based
 * hypotheses. A candidate without supporting evidence, or failing its
 * coverage precondition (`coverage.allowed_hypotheses` from Task 30), is not
 * emitted.
 */
export function deriveHypotheses(parts: GraphParts, config: TargetConfig): Hypothesis[] {
  const interval = parts.move.interval;
  if (parts.hardFailure !== null || interval === null) return [];

  const supporting = (ev: Event): boolean => ev.time_relation === 'BEFORE_MOVE' || ev.time_relation === 'DURING_MOVE';
  const contradictory = (ev: Event): boolean => ev.time_relation === 'AFTER_MOVE';
  const moveSign = interval.direction === 'up' ? 1 : -1;

  const candidates: Hypothesis[] = [];
  const candidate = (
    type: Exclude<HypothesisTypeName, 'UNKNOWN'>,
    fields: {
      supportingFactIds: string[];
      supportingEventIds: string[];
      contradictoryFactIds?: string[];
      contradictoryEventIds?: string[];
      requiredCoverage?: 'FULL';
    },
  ): void => {
    candidates.push({
      hypothesis_id: `HYP:${type}`,
      type,
      status: 'UNPROVEN',
      supporting_fact_ids: sortedIds(fields.supportingFactIds),
      supporting_event_ids: sortedIds(fields.supportingEventIds),
      contradictory_fact_ids: sortedIds(fields.contradictoryFactIds ?? []),
      contradictory_event_ids: sortedIds(fields.contradictoryEventIds ?? []),
      alternative_hypothesis_ids: ALTERNATIVES[type],
      ...(fields.requiredCoverage === undefined ? {} : { required_coverage: fields.requiredCoverage }),
    });
  };

  // TOKEN_SPECIFIC_REPORT — coin-related news/insight reports before or
  // during the move; after-move reports are the temporal contradiction.
  const coinEvents = parts.events.filter(
    (ev) => (ev.class === 'NEWS' || ev.class === 'INSIGHT') && ev.related_coin_ids.includes(config.coin_id),
  );
  const tokenSupport = coinEvents.filter(supporting);
  if (tokenSupport.length > 0) {
    candidate('TOKEN_SPECIFIC_REPORT', {
      supportingFactIds: [],
      supportingEventIds: tokenSupport.map((ev) => ev.event_id),
      contradictoryEventIds: coinEvents.filter(contradictory).map((ev) => ev.event_id),
    });
  }

  // CATEGORY_CONTEXT — same-direction category 24h change or category-move
  // events inside the window; opposite-direction categories contradict.
  const categoryChanges = parts.observations.filter(
    (obs) => obs.subject.startsWith('category:') && obs.subject.endsWith(':24h_change_pct'),
  );
  const categorySupportFacts = categoryChanges.filter((obs) => sign(obs.value) === moveSign);
  const categorySupportEvents = parts.events.filter((ev) => ev.class === 'CATEGORY_MOVE' && supporting(ev));
  if (categorySupportFacts.length + categorySupportEvents.length > 0) {
    candidate('CATEGORY_CONTEXT', {
      supportingFactIds: categorySupportFacts.map((obs) => obs.fact_id),
      supportingEventIds: categorySupportEvents.map((ev) => ev.event_id),
      contradictoryFactIds: categoryChanges.filter((obs) => sign(obs.value) === -moveSign).map((obs) => obs.fact_id),
    });
  }

  // BROAD_MARKET_CONTEXT — same-direction global 24h changes or global-move
  // events inside the window.
  const globalChanges = parts.observations.filter(
    (obs) => obs.subject === 'global:24h_market_cap_change_pct' || obs.subject === 'global:24h_volume_change_pct',
  );
  const globalSupportFacts = globalChanges.filter((obs) => sign(obs.value) === moveSign);
  const globalSupportEvents = parts.events.filter((ev) => ev.class === 'GLOBAL_MOVE' && supporting(ev));
  if (globalSupportFacts.length + globalSupportEvents.length > 0) {
    candidate('BROAD_MARKET_CONTEXT', {
      supportingFactIds: globalSupportFacts.map((obs) => obs.fact_id),
      supportingEventIds: globalSupportEvents.map((ev) => ev.event_id),
      contradictoryFactIds: globalChanges.filter((obs) => sign(obs.value) === -moveSign).map((obs) => obs.fact_id),
    });
  }

  // POOL_ACTIVITY_CONTEXT — requires FULL trade coverage (Task 30's
  // allowed_hypotheses gate) plus pool-activity evidence: pool observations
  // windowing the move interval or pool-activity events before/during it.
  const coverageAllows = (type: HypothesisTypeName): boolean =>
    parts.coverage !== null && parts.coverage.allowed_hypotheses.includes(type);
  const poolEvents = parts.events.filter((ev) => ev.class === 'POOL_ACTIVITY');
  const poolSupportFacts = parts.observations.filter(
    (obs) => obs.class === 'POOL_OBSERVATION' && windowOverlaps(obs, interval),
  );
  const poolSupportEvents = poolEvents.filter(supporting);
  if (coverageAllows('POOL_ACTIVITY_CONTEXT') && poolSupportFacts.length + poolSupportEvents.length > 0) {
    candidate('POOL_ACTIVITY_CONTEXT', {
      supportingFactIds: poolSupportFacts.map((obs) => obs.fact_id),
      supportingEventIds: poolSupportEvents.map((ev) => ev.event_id),
      contradictoryEventIds: poolEvents.filter(contradictory).map((ev) => ev.event_id),
      requiredCoverage: 'FULL',
    });
  }

  // LIQUIDITY_CONTEXT — all five FR-15 conditions hold (certified by the
  // emitted prior); its support is the reserve-ratio-change observation.
  const prior = parts.liquidityPrior;
  if (prior !== null && prior.status === LIQUIDITY_PRIOR_STATUS.EMITTED) {
    const ratioChange = parts.observations.filter((obs) => obs.subject === 'pool:reserve_ratio_change_pct');
    const ratio = parts.observations.filter((obs) => obs.subject === 'pool:reserve_ratio');
    if (ratioChange.length > 0) {
      candidate('LIQUIDITY_CONTEXT', {
        supportingFactIds: [...ratioChange, ...ratio].map((obs) => obs.fact_id),
        supportingEventIds: [],
      });
    }
  }

  // ANOMALOUS_TRADE_CONTEXT — requires FULL coverage plus anomalous-trade
  // evidence: flagged anomalous trades (count ≥ 1) or trade-anomaly events.
  const anomalousEvents = parts.events.filter((ev) => ev.class === 'TRADE_ANOMALY');
  const anomalousCounts = parts.observations.filter(
    (obs) => obs.subject === 'trades:anomalous_count' && (parseDecimal(obs.value)?.cmp(1) ?? -1) >= 0,
  );
  const anomalousSupportEvents = anomalousEvents.filter(supporting);
  if (coverageAllows('ANOMALOUS_TRADE_CONTEXT') && anomalousCounts.length + anomalousSupportEvents.length > 0) {
    candidate('ANOMALOUS_TRADE_CONTEXT', {
      supportingFactIds: anomalousCounts.map((obs) => obs.fact_id),
      supportingEventIds: anomalousSupportEvents.map((ev) => ev.event_id),
      contradictoryEventIds: anomalousEvents.filter(contradictory).map((ev) => ev.event_id),
      requiredCoverage: 'FULL',
    });
  }

  // ATTENTION_CONTEXT — the token appears in attention surfaces (trending
  // list rank, top-movers lists).
  const attentionFacts = parts.observations.filter(
    (obs) => obs.subject.startsWith('trending:') || obs.subject.startsWith('top_movers:'),
  );
  if (attentionFacts.length > 0) {
    candidate('ATTENTION_CONTEXT', {
      supportingFactIds: attentionFacts.map((obs) => obs.fact_id),
      supportingEventIds: [],
    });
  }

  return TAXONOMY.map((type) => candidates.find((hypothesis) => hypothesis.type === type)).filter(
    (hypothesis): hypothesis is Hypothesis => hypothesis !== undefined,
  );
}

// ---------------------------------------------------------------------------
// Sufficiency (§10, §12.5; ADR-4)
// ---------------------------------------------------------------------------

type SufficiencyGroup = Sufficiency['required_checks'][number]['group'];
type RequiredCheck = Sufficiency['required_checks'][number];

/** Required §10 observation subjects per group (subjects pinned for Task 36). */
const REQUIRED_SUBJECTS: ReadonlyArray<readonly [group: SufficiencyGroup, subject: string]> = [
  ['CURRENT_MARKET', 'market:current_price_usd'],
  ['CURRENT_MARKET', 'market:price_change_percentage_1h'],
  ['CURRENT_MARKET', 'market:price_change_percentage_24h'],
  ['CURRENT_MARKET', 'market:total_volume_usd'],
  ['CURRENT_MARKET', 'market:last_updated'],
  ['CURRENT_POOL', 'pool:reserve_in_usd'],
  ['CURRENT_POOL', 'pool:volume_usd_h24'],
  ['CURRENT_POOL', 'pool:price_change_percentage'],
];

/** Verified Task 27 verifier facts required per group (§10). */
const REQUIRED_CHAIN_FACTS: ReadonlyArray<readonly [group: SufficiencyGroup, factId: string]> = [
  ['IDENTITY', 'chain_pool_account'],
  ['IDENTITY', 'chain_jup_mint'],
  ['SOLANA_RPC', 'chain_reserve_x'],
  ['SOLANA_RPC', 'chain_reserve_y'],
  ['SOLANA_RPC', 'chain_jup_supply'],
];

function freshnessFailureDetail(assessment: FreshnessAssessment): string {
  return `provider_ts=${assessment.provider_timestamp ?? 'null'} lag=${assessment.measured_lag_seconds ?? 'null'}s limit=${assessment.applicable_limit_seconds}s`;
}

/**
 * Applies the §10 required-group table over the graph parts.
 *
 * Ruling (graph-level identity): the CoinGecko-side identity fields are
 * enforced at the RESOLVE stage (Task 36 `resolveIdentity`) and a run that
 * reaches classification has them, so the graph-level IDENTITY group
 * re-checks the on-chain identity evidence — the verified pool account and
 * JUP mint against the pre-registered addresses. Identity, dependency and
 * thin-liquidity terminal failures abort before classification; the graph
 * builder's hard-failure path therefore sees only the §6 codes
 * `deriveHardFailure` can decide, supplied explicitly by the caller.
 */
export function computeSufficiency(parts: GraphParts, hypotheses: Hypothesis[]): Sufficiency {
  const checks: RequiredCheck[] = [];
  const missingRequired: MissingDataRecord[] = [];

  const observationsBySubject = new Map<string, Observation[]>();
  for (const obs of parts.observations) {
    const existing = observationsBySubject.get(obs.subject);
    if (existing === undefined) observationsBySubject.set(obs.subject, [obs]);
    else existing.push(obs);
  }

  const requireObservation = (group: SufficiencyGroup, subject: string): void => {
    const present = observationsBySubject.get(subject)?.some((obs) => obs.value !== '') ?? false;
    checks.push({ group, field: subject, passed: present });
    if (!present) {
      missingRequired.push({ code: 'NOT_RETURNED', subject, detail: 'required observation absent from the graph' });
    }
  };

  const requireChainFact = (group: SufficiencyGroup, factId: string): void => {
    const fact = parts.chainFacts.find((candidate) => candidate.chain_fact_id === factId);
    const passed = fact !== undefined && fact.verification_status === 'VERIFIED';
    checks.push({ group, field: factId, passed });
    if (!passed) {
      missingRequired.push(
        fact === undefined
          ? { code: 'NOT_RETURNED', subject: `chain:${factId}`, detail: 'no chain evidence recorded' }
          : { code: 'PROVIDER_ERROR', subject: `chain:${factId}`, detail: fact.verification_error ?? 'rpc unverified' },
      );
    }
  };

  const requireFreshness = (group: SufficiencyGroup, fieldGroup: FreshnessAssessment['field_group']): void => {
    const rows = parts.freshness.filter((assessment) => assessment.field_group === fieldGroup);
    const failed = rows.find((assessment) => !assessment.passed);
    const passed = rows.length > 0 && failed === undefined;
    checks.push({ group, field: `freshness:${fieldGroup}`, passed });
    if (!passed) {
      missingRequired.push(
        failed === undefined
          ? { code: 'NOT_RETURNED', subject: `freshness:${fieldGroup}`, detail: 'no freshness assessment recorded' }
          : { code: 'STALE', subject: `freshness:${fieldGroup}`, detail: freshnessFailureDetail(failed) },
      );
    }
  };

  for (const [group, factId] of REQUIRED_CHAIN_FACTS) requireChainFact(group, factId);

  // IDENTITY — the verified pool account's decoded mints match the
  // pre-registered pair with the JUP orientation recorded.
  {
    const pool = parts.chainFacts.find((candidate) => candidate.chain_fact_id === 'chain_pool_account');
    const jupSide = pool?.decoded_fields['jup_side'];
    const jupMint = jupSide === 'token_x' ? pool?.decoded_fields['token_x_mint'] : pool?.decoded_fields['token_y_mint'];
    const quoteMint = jupSide === 'token_x' ? pool?.decoded_fields['token_y_mint'] : pool?.decoded_fields['token_x_mint'];
    const passed =
      pool !== undefined &&
      pool.verification_status === 'VERIFIED' &&
      (jupSide === 'token_x' || jupSide === 'token_y') &&
      jupMint === parts.config.mint &&
      quoteMint === QUOTE_MINT;
    checks.push({ group: 'IDENTITY', field: 'pool_mint_pair_matches_config', passed });
    if (!passed) {
      missingRequired.push({
        code: pool === undefined ? 'NOT_RETURNED' : 'INVALID_SCHEMA',
        subject: 'chain:pool_mint_pair_matches_config',
        detail: 'verified pool account mints do not match the configured base/quote pair',
      });
    }
  }

  for (const [group, subject] of REQUIRED_SUBJECTS) requireObservation(group, subject);
  requireFreshness('CURRENT_MARKET', 'market_24h');
  requireFreshness('CURRENT_POOL', 'pool_trade');

  // CANDLE_SERIES — the classifier reached a verdict and candle freshness passed.
  {
    const classificationPassed = parts.move.status === 'MOVE' || parts.move.status === 'NO_CONFIGURED_MOVE';
    checks.push({ group: 'CANDLE_SERIES', field: 'move_classification', passed: classificationPassed });
    if (!classificationPassed) {
      missingRequired.push({
        code: 'INVALID_SCHEMA',
        subject: 'move:classification',
        detail: `move classification status ${parts.move.status}`,
      });
    }
    const candleRows = parts.freshness.filter((assessment) => assessment.field_group === 'candles');
    const failedCandle = candleRows.find((assessment) => !assessment.passed);
    const candlesPassed = candleRows.length > 0 && failedCandle === undefined;
    checks.push({ group: 'CANDLE_SERIES', field: 'candle_freshness', passed: candlesPassed });
    if (!candlesPassed) {
      missingRequired.push(
        failedCandle === undefined
          ? { code: 'NOT_RETURNED', subject: 'freshness:candles', detail: 'no candle freshness assessment recorded' }
          : { code: 'STALE', subject: 'freshness:candles', detail: freshnessFailureDetail(failedCandle) },
      );
    }
  }

  requireFreshness('SOLANA_RPC', 'rpc');

  const anyCheckFailed = checks.some((check) => !check.passed);
  const newsPresent = parts.events.some((ev) => ev.class === 'NEWS');
  const insightsPresent = parts.events.some((ev) => ev.class === 'INSIGHT');

  const verdict =
    parts.hardFailure !== null ? 'NOT_EVALUATED' : anyCheckFailed ? 'INSUFFICIENT_EVIDENCE' : 'CONTEXT_SUFFICIENT';
  const allowedNoteClass =
    verdict === 'CONTEXT_SUFFICIENT'
      ? NOTE_CLASS.EXPLANATORY
      : verdict === 'INSUFFICIENT_EVIDENCE'
        ? NOTE_CLASS.INSUFFICIENT
        : NOTE_CLASS.STATUS_ONLY;

  const deterministicReasons: string[] =
    parts.hardFailure !== null
      ? [`hard failure ${parts.hardFailure}`, 'evidence-based hypotheses suppressed', `hypothesis_candidates:${hypotheses.length}`]
      : anyCheckFailed
        ? checks.filter((check) => !check.passed).map((check) => `missing required ${check.field} in group ${check.group}`)
        : [...(newsPresent && insightsPresent ? [] : ['events_missing']), `hypothesis_candidates:${hypotheses.length}`];

  // Optional context is disclosed, never converted into a hard failure; a
  // required subject already listed above is not double-listed as optional.
  const requiredSubjects = new Set(missingRequired.map((record) => record.subject));
  const missingOptional: MissingDataRecord[] = [
    ...(newsPresent ? [] : [{ code: 'NOT_RETURNED' as const, subject: 'news', detail: 'no news items returned for this tick' }]),
    ...(insightsPresent
      ? []
      : [{ code: 'NOT_RETURNED' as const, subject: 'insights', detail: 'no insight items returned for this tick' }]),
    ...parts.missing.filter((record) => !requiredSubjects.has(record.subject)),
  ];

  return SufficiencySchema.parse({
    verdict,
    required_checks: checks,
    missing_required: missingRequired,
    missing_optional: missingOptional,
    allowed_note_class: allowedNoteClass,
    graph_hash: GRAPH_HASH_PLACEHOLDER,
    deterministic_reasons: deterministicReasons,
  });
}

// ---------------------------------------------------------------------------
// Graph assembly and hashing (§15; FR-05)
// ---------------------------------------------------------------------------

/**
 * §12.4 disclosure vehicle: the EvidenceGraph shape carries no prior slot, so
 * a computed liquidity-prior rejection is disclosed as a missing-data record
 * inside the hashed graph — `NOT_RETURNED` when no qualifying prior exists,
 * `NOT_APPLICABLE` when the data exists but fails the direction or
 * materiality guard. Emitted priors and the quiet-tick null (no computation
 * happened) leave no record.
 */
function liquidityPriorDisclosure(prior: LiquidityPrior | null): MissingDataRecord | null {
  if (prior === null || prior.status === LIQUIDITY_PRIOR_STATUS.EMITTED) return null;
  return {
    code: prior.status === LIQUIDITY_PRIOR_STATUS.PRIOR_UNAVAILABLE ? 'NOT_RETURNED' : 'NOT_APPLICABLE',
    subject: 'liquidity_prior',
    detail: prior.detail === undefined ? prior.status : `${prior.status}: ${prior.detail}`,
  };
}

/**
 * Composes the §15 set and hashes it. The returned `graphHash` equals
 * `graphHashOf(graph)`; `graph.sufficiency.graph_hash` carries the value so
 * the published artifact is self-describing.
 */
export function buildGraph(input: GraphInput): { graph: EvidenceGraph; graphHash: string } {
  const parts: GraphParts = {
    config: input.config,
    ...buildGraphInputs(input),
    move: input.move,
    coverage: input.coverage,
    freshness: input.freshness,
    liquidityPrior: input.liquidityPrior,
    // A caller-decided §6 code (Task 36's stage machine) wins; otherwise the
    // codes decidable from these inputs are derived here.
    hardFailure: input.hardFailure ?? deriveHardFailure(input),
  };
  // §12.4 disclosure lands before hashing and sufficiency, so the record is
  // inside the graph hash and disclosed in `missing_optional`.
  const disclosure = liquidityPriorDisclosure(input.liquidityPrior);
  if (disclosure !== null) parts.missing = [...parts.missing, disclosure];
  const hypotheses = parts.hardFailure === null ? deriveHypotheses(parts, input.config) : [];
  const sufficiency = computeSufficiency(parts, hypotheses);
  const graph: EvidenceGraph = {
    schemaVersion: '1.0.0',
    runId: input.runId,
    observations: parts.observations,
    events: parts.events,
    chainFacts: parts.chainFacts,
    missing: parts.missing,
    moveInterval: input.move.interval,
    tradeCoverage: input.coverage,
    hypotheses,
    sufficiency: { ...sufficiency, graph_hash: GRAPH_HASH_PLACEHOLDER },
  };
  const graphHash = canonicalHash(graph);
  graph.sufficiency.graph_hash = graphHash;
  return { graph, graphHash };
}

/**
 * Re-derives the graph hash of a (possibly served-back) graph by pinning
 * `sufficiency.graph_hash` to the placeholder — the substitution the hash was
 * computed under. Publication and replay verification use this, never a raw
 * canonical hash over the stored bytes.
 */
export function graphHashOf(graph: EvidenceGraph): string {
  return canonicalHash({ ...graph, sufficiency: { ...graph.sufficiency, graph_hash: GRAPH_HASH_PLACEHOLDER } });
}
