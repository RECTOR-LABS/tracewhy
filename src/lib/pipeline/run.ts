/**
 * The pipeline stage machine (Task 36; SPEC-BE §4, §5, §6, §9, §10).
 *
 * `runPipeline` drives one run row through the ten stages
 * TRIGGERED → RESOLVED → ACQUIRED_BASE → MOVE_CLASSIFIED → ACQUIRED_WINDOW →
 * VERIFIED → CLASSIFIED → NARRATED → PUBLISHED → COMPLETED. Each completed
 * stage persists its output rows and its stage hash (a chained completion
 * hash over `{stage, runId, at, previous}`, §5 rule 2) in one transaction
 * before advancing. Decided §6 failures follow the precedence order as each
 * code's inputs exist; they terminalize the run at COMPLETED with
 * `FAILED`/`NOT_EVALUATED` and still publish the status-only operational
 * note — never an evidence-based explanatory one (zero hypotheses, §9).
 *
 * An unexpected error mid-stage simulates a crash: nothing beyond the last
 * completed stage persists, the run row stays `RUNNING`, and
 * `PipelineInterrupted` carries the hash chain so far. Re-entry re-executes
 * the analysis with an attempt-scoped acquisition budget and must never
 * duplicate a publication (idempotent content-addressed writes under the
 * unique `published_run_id`).
 *
 * `tickTime` is the run row's `scheduled_at` throughout; database time is
 * authoritative for scheduling (§5), the injected clock only for acquisition
 * instants. The CoinGecko call budget (`MAX_RUN_ACQUISITIONS`, errors
 * included) is enforced per attempt through the acquisition records every
 * call site persists (T24 budget pin). Publication hashes (§15 hash layers):
 * run hash = canonical hash of run metadata + graph hash + validation report
 * + the manifest sans its self-referential fields; publication hash =
 * canonical hash of the final manifest (recomputes from served bytes);
 * `stored_keys.manifest` is the content key of that keyless manifest.
 */

import type { InValue } from '@libsql/client';
import { z } from 'zod';

import { DECIMAL, fmt } from '../decimal';
import { classifyMove, type CandleRow, type MoveClassification } from '../classifier/move';
import type { CgCallBody } from '../coingecko/client';
import {
  MAX_RUN_ACQUISITIONS,
  AcquisitionError,
  fetchAcquisition,
  type CgFetch,
  type EndpointKey,
} from '../coingecko/endpoints';
import { recordAcquisition } from '../coingecko/persist';
import { fetchTradesWindow, TradesBudgetExhaustedError } from '../coingecko/trades';
import { assessTradeCoverage, partitionAnomalous, type TradeCoverageMode } from '../trades/coverage';
import { assessCandleFreshness, assessFreshness } from '../freshness';
import {
  buildGraph,
  computeLiquidityPrior,
  deriveHardFailure,
  type EvidenceGraph,
  type GraphInput,
} from '../graph/graph';
import type { NarrationOutcome } from '../narration/llm';
import { NARRATOR_MODEL } from '../narration/config';
import { validateSelection, type ModelSelection } from '../narration/validate';
import { planFallbackSentencePlan, renderNote } from '../notes/library';
import policy from '../notes/policy.json';
import { heartbeat } from '../scheduler/lease';
import { verifyChainState } from '../solana/verifier';
import { canonicalHash, canonicalJson, rawHash } from '../canonical';
import {
  ManifestSchema,
  RunStage,
  SufficiencyVerdict,
  TerminalFailure,
  type Acquisition,
  type ChainEvidence,
  type Event,
  type FreshnessAssessment,
  type IdentityResolution,
  type LiquidityPrior,
  type Note,
  type Observation,
  type SentencePlan,
  type TradeCoverage,
} from '../entities';
import type { DbClient } from '../db/client';
import type { PipelineDeps } from './deps';
import { resolveIdentity } from './resolve';

const STAGES = [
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
] as const;

type StageName = (typeof STAGES)[number];
type TerminalFailureCode = z.infer<typeof TerminalFailure>;
type SufficiencyCode = z.infer<typeof SufficiencyVerdict>;
type NarrationStatusCode = NarrationOutcome['status'];

export type RunOutcome = {
  runId: string;
  lifecycle: 'SUCCEEDED' | 'FAILED';
  terminalFailure?: TerminalFailureCode;
  sufficiency?: SufficiencyCode;
  noteHash?: string;
  graphHash?: string;
  stageHashes: Record<Exclude<z.infer<typeof RunStage>, 'RECOVERING'>, string>;
};

/**
 * Thrown when a stage dies unexpectedly (the crash simulation): the run row
 * stays `RUNNING` at the last completed stage; recovery re-drives it.
 */
export class PipelineInterrupted extends Error {
  readonly stageHashes: Partial<Record<StageName, string>>;

  constructor(message: string, stageHashes: Partial<Record<StageName, string>>) {
    super(message);
    this.name = 'PipelineInterrupted';
    this.stageHashes = stageHashes;
  }
}

interface RunRow {
  runId: string;
  scheduleTick: string;
  scheduledAt: string;
  mode: string;
  profile: string;
  targetConfigHash: string;
  lifecycle: string;
  stageTimestamps: Record<string, string>;
  stageHashes: Partial<Record<StageName, string>>;
}

// ---------------------------------------------------------------------------
// Wire views the stage machine reads (bodies arrive schema-validated by the
// transport; these parse exactly the fields this module consumes)
// ---------------------------------------------------------------------------

const MarketsRowSchema = z.object({
  id: z.string(),
  current_price: z.number(),
  price_change_percentage_1h_in_currency: z.number(),
  price_change_percentage_24h_in_currency: z.number(),
  total_volume: z.number(),
  last_updated: z.string(),
});

const PoolDetailBodySchema = z.object({
  data: z.object({
    attributes: z.object({
      address: z.string(),
      reserve_in_usd: z.string(),
      volume_usd: z.record(z.string(), z.string()),
      price_change_percentage: z.record(z.string(), z.string().nullable()),
      base_token_balance: z.string().optional(),
      quote_token_balance: z.string().optional(),
    }),
  }),
});

const OhlcvSchema = z.object({
  data: z.object({
    attributes: z.object({
      ohlcv_list: z.array(
        z.tuple([
          z.number(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
          z.number().nullable(),
        ]),
      ),
    }),
  }),
});

const CategoriesRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  market_cap_change_24h: z.number().nullable(),
});

const GlobalBodySchema = z.object({
  data: z.object({
    market_cap_change_percentage_24h_usd: z.number(),
    volume_change_percentage_24h_usd: z.number(),
    updated_at: z.number(),
  }),
});

const TrendingBodySchema = z.object({ coins: z.array(z.object({ id: z.string(), score: z.number() })) });

const MoversBodySchema = z.object({
  top_gainers: z.array(z.object({ id: z.string(), usd_24h_change: z.number().nullable() })),
  top_losers: z.array(z.object({ id: z.string(), usd_24h_change: z.number().nullable() })),
});

const NewsBodySchema = z.array(
  z.object({
    title: z.string(),
    url: z.string(),
    posted_at: z.string(),
    source_name: z.string(),
    related_coin_ids: z.array(z.string()),
  }),
);

const InsightsBodySchema = z.array(
  z.object({
    title: z.string(),
    description: z.string(),
    posted_at: z.string(),
    related_coin_ids: z.array(z.string()),
  }),
);

const CoinDetailBodySchema = z.object({
  id: z.string(),
  categories: z.array(z.string()),
});

// ---------------------------------------------------------------------------
// Pinned policy constants (§11 floors — the run cycle is their enforcement site)
// ---------------------------------------------------------------------------

const RESERVE_FLOOR_USD = '100000';
const VOLUME_FLOOR_USD = '50000';
const SOLANA_RPC_ATTRIBUTION =
  'Independent Solana RPC evidence read at finalized commitment (context_slot recorded)';
const TRADE_WINDOW_PAD_MS = 300_000;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

/** Exact decimal rendering of a wire number — never a float serialization. */
function decimalText(value: number): string {
  return new DECIMAL(String(value)).toString();
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString();
}

/**
 * CoinGecko wire timestamps are unix seconds (T6 capture); a millisecond
 * value (≥ 10¹²) passes through unchanged so a provider unit change surfaces
 * as an implausible instant instead of a silent mis-scale.
 */
function wireTsToMs(ts: number): number {
  return ts >= 1_000_000_000_000 ? ts : ts * 1000;
}

function observation(fields: {
  runId: string;
  class: Observation['class'];
  subject: string;
  value: string;
  unit: string;
  asOf: string;
  sourceCallIds: string[];
  windowStart?: string;
  windowEnd?: string;
}): Observation {
  return {
    fact_id: '',
    run_id: fields.runId,
    class: fields.class,
    subject: fields.subject,
    value: fields.value,
    unit: fields.unit,
    ...(fields.windowStart === undefined ? {} : { window_start: fields.windowStart }),
    ...(fields.windowEnd === undefined ? {} : { window_end: fields.windowEnd }),
    as_of: fields.asOf,
    source_call_ids: fields.sourceCallIds,
    provisional: false,
    stale: false,
    truncated: false,
  };
}

function toEvent(input: {
  cls: Event['class'];
  title: string;
  description?: string;
  sourceName: string;
  sourceUrl: string;
  postedAt: string;
  relatedCoinIds: string[];
  retrievedAt: string;
}): Event {
  // event_id/content_hash/time_relation/trust are recomputed by the graph
  // input normalizer; these placeholders satisfy the entity type only.
  return {
    event_id: `pending-${canonicalHash({ title: input.title, posted_at: input.postedAt }).slice(0, 16)}`,
    class: input.cls,
    title: input.title,
    ...(input.description === undefined ? {} : { description: input.description }),
    source_name: input.sourceName,
    source_url: input.sourceUrl,
    event_time: input.postedAt,
    posted_at: input.postedAt,
    retrieved_at: input.retrievedAt,
    related_coin_ids: input.relatedCoinIds,
    content_hash: canonicalHash({ class: input.cls, title: input.title, posted_at: input.postedAt }),
    time_relation: 'TIME_UNKNOWN',
    trust: 'UNTRUSTED_SOURCE_TEXT',
    source_text: true,
  };
}

function planToSelection(plan: SentencePlan): ModelSelection {
  return {
    hypothesis_order: [...plan.hypothesis_order],
    sentence_plan: plan.sentences.map((sentence) => [sentence.sentence_id, [...sentence.fact_slot_ids]]),
  };
}

/** Provider instant for the manifest's per-call metadata (markets/global only). */
function dataAsOf(key: EndpointKey, parsed: unknown): string | null {
  if (key === 'markets' && Array.isArray(parsed)) {
    const first = parsed[0];
    if (first !== null && typeof first === 'object' && 'last_updated' in first) {
      const value = (first as Record<string, unknown>)['last_updated'];
      return typeof value === 'string' ? value : null;
    }
    return null;
  }
  if (key === 'global' && parsed !== null && typeof parsed === 'object' && 'data' in parsed) {
    const data = (parsed as Record<string, unknown>)['data'];
    if (data !== null && typeof data === 'object' && 'updated_at' in data) {
      const value = (data as Record<string, unknown>)['updated_at'];
      return typeof value === 'number' ? isoOf(wireTsToMs(value)) : null;
    }
  }
  return null;
}

interface RunState {
  failure: TerminalFailureCode | null;
  failureDetail: string | null;
  identity: IdentityResolution | null;
  coinDetailCategories: string[];
  acquisitions: Acquisition[];
  freshness: FreshnessAssessment[];
  pendingFreshness: FreshnessAssessment[];
  candleRows: CandleRow[];
  ohlcvCallId: string | null;
  move: MoveClassification;
  coverage: TradeCoverage | null;
  chainFacts: ChainEvidence[];
  contextObservations: Observation[];
  globalObservations: Observation[];
  trending: Observation | null;
  topMovers: Observation | null;
  news: Event[];
  insights: Event[];
  liquidityPrior: LiquidityPrior | null;
  graph: EvidenceGraph | null;
  graphHash: string | null;
  narrationStatus: NarrationStatusCode;
  narrationPlan: SentencePlan | null;
  note: Note | null;
  publication: { publicationHash: string; runHash: string; noteHash: string; graphHash: string } | null;
  cgCalls: number;
}

interface Acquired {
  acquisition: Acquisition;
  body: CgCallBody;
  callId: string;
  completedAt: Date;
}

async function readRunRow(db: DbClient, runId: string): Promise<RunRow> {
  const result = await db.execute({
    sql: `SELECT run_id, schedule_tick, scheduled_at, mode, profile,
                 target_config_hash, lifecycle, stage_timestamps, stage_hashes
          FROM runs WHERE run_id = ?`,
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) throw new Error(`runPipeline: unknown run ${runId}`);
  const parseJson = (value: unknown): Record<string, unknown> => {
    if (typeof value !== 'string' || value === '') return {};
    try {
      const parsed: unknown = JSON.parse(value);
      return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  return {
    runId: String(row.run_id),
    scheduleTick: String(row.schedule_tick),
    scheduledAt: String(row.scheduled_at),
    mode: String(row.mode),
    profile: String(row.profile),
    targetConfigHash: String(row.target_config_hash),
    lifecycle: String(row.lifecycle),
    stageTimestamps: parseJson(row.stage_timestamps) as Record<string, string>,
    stageHashes: parseJson(row.stage_hashes) as Partial<Record<StageName, string>>,
  };
}

export async function runPipeline(deps: PipelineDeps, runId: string): Promise<RunOutcome> {
  const { db, clock, config } = deps;
  const row = await readRunRow(db, runId);
  if (row.lifecycle !== 'RUNNING') {
    throw new Error(`runPipeline: run ${runId} is ${row.lifecycle}, not RUNNING`);
  }
  const tickTime = new Date(row.scheduledAt);
  if (Number.isNaN(tickTime.getTime())) {
    throw new Error(`runPipeline: run ${runId} has an unparsable scheduled_at ${row.scheduledAt}`);
  }
  const tickMs = tickTime.getTime();
  const limits = config.freshness_limits;

  // Each attempt runs its own completion-hash chain: a deterministic re-entry
  // recomputes identical hashes for the stages its predecessor completed (the
  // §20 hash-continuation invariant), while a non-deterministic recovery
  // simply records its own progress markers.
  const stageHashes: Partial<Record<StageName, string>> = { ...row.stageHashes };
  const stageTimestamps: Record<string, string> = { ...row.stageTimestamps };
  let previousStageHash: string | null = null;

  const state: RunState = {
    failure: null,
    failureDetail: null,
    identity: null,
    coinDetailCategories: [],
    acquisitions: [],
    freshness: [],
    pendingFreshness: [],
    candleRows: [],
    ohlcvCallId: null,
    move: { status: 'COVERAGE_INSUFFICIENT', interval: null, eligibleCloses: 0, returnIntervals: 0 },
    coverage: null,
    chainFacts: [],
    contextObservations: [],
    globalObservations: [],
    trending: null,
    topMovers: null,
    news: [],
    insights: [],
    liquidityPrior: null,
    graph: null,
    graphHash: null,
    narrationStatus: 'FALLBACK',
    narrationPlan: null,
    note: null,
    publication: null,
    cgCalls: 0,
  };

  const fail = (code: TerminalFailureCode, detail: string): void => {
    if (state.failure === null) {
      state.failure = code;
      state.failureDetail = detail;
    }
  };

  const artifactStatement = (
    bytes: Uint8Array,
    visibility: 'public' | 'private',
    createdAt: string,
  ): { sql: string; args: InValue[] } => ({
    sql: `INSERT INTO artifacts (sha256, bytes, content_type, visibility, created_at)
          VALUES (?, ?, 'application/json', ?, ?)
          ON CONFLICT (sha256) DO NOTHING`,
    args: [rawHash(bytes), bytes, visibility, createdAt],
  });

  const persistStage = async (
    stage: StageName,
    outputs: Record<string, unknown>,
    extraStatements: Array<{ sql: string; args: InValue[] }> = [],
  ): Promise<void> => {
    const at = clock.now().toISOString();
    const hash = canonicalHash({ stage, runId, at, previous: previousStageHash });
    const hashesBefore = previousStageHash;
    previousStageHash = hash;
    stageHashes[stage] = hash;
    stageTimestamps[stage] = at;
    const hashes: Partial<Record<StageName, string>> = { ...stageHashes };

    const statements: Array<{ sql: string; args: InValue[] }> = [];
    if (Object.keys(outputs).length > 0) {
      const docBytes = new TextEncoder().encode(canonicalJson({ stage, runId, at, outputs }));
      statements.push(artifactStatement(docBytes, 'private', at));
    }
    for (const assessment of state.pendingFreshness.splice(0)) {
      statements.push({
        sql: `INSERT INTO freshness_samples (
                run_id, field_group, provider_timestamp, acquisition_at, measured_lag_seconds,
                applicable_limit_seconds, p50_seconds, p95_seconds, proxy_timestamp, passed,
                candle_open_time, candle_close_time, expected_row_index, explicit_empty,
                contiguity_result, requested_rows, returned_rows, ineligible_rows, eligible_rows,
                prior_close_time, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          runId,
          assessment.field_group,
          assessment.provider_timestamp,
          assessment.acquisition_at,
          assessment.measured_lag_seconds,
          assessment.applicable_limit_seconds,
          assessment.p50_seconds,
          assessment.p95_seconds,
          assessment.proxy_timestamp ? 1 : 0,
          assessment.passed ? 1 : 0,
          assessment.candle_open_time ?? null,
          assessment.candle_close_time ?? null,
          assessment.expected_row_index ?? null,
          assessment.explicit_empty ?? null,
          assessment.contiguity_result ?? null,
          assessment.requested_rows ?? null,
          assessment.returned_rows ?? null,
          assessment.ineligible_rows ?? null,
          assessment.eligible_rows ?? null,
          assessment.prior_close_time ?? null,
          at,
        ],
      });
    }
    statements.push(...extraStatements);
    const nextStage = STAGES[STAGES.indexOf(stage) + 1] ?? stage;
    statements.push({
      sql: `UPDATE runs SET stage = ?, stage_timestamps = ?, stage_hashes = ?, updated_at = ? WHERE run_id = ?`,
      args: [nextStage, canonicalJson(stageTimestamps), canonicalJson(hashes), at, runId],
    });
    try {
      await db.batch(statements, 'write');
    } catch (error) {
      // §5 rule 2: the stage did not complete — roll the chain back so the
      // interrupted attempt's partial map names only completed stages.
      delete stageHashes[stage];
      delete stageTimestamps[stage];
      previousStageHash = hashesBefore;
      throw error;
    }
  };

  /**
   * One allowlisted acquisition: recorded first (every call — errors included
   * — is a budgeted, persisted §15 record), then judged. Required calls fail
   * the run `DEPENDENCY_UNAVAILABLE`; optional calls leave the section empty
   * and disclose through the acquisition record.
   */
  const acquire = async (
    key: EndpointKey,
    params: Record<string, string>,
    required: boolean,
  ): Promise<Acquired | null> => {
    if (deps.cg === null) throw new Error('acquire called without a CoinGecko client');
    if (state.cgCalls >= MAX_RUN_ACQUISITIONS) {
      if (required) fail('INTERNAL_ERROR', `acquisition budget exhausted before ${key}`);
      return null;
    }
    state.cgCalls += 1;
    let fetched: CgFetch;
    try {
      fetched = await fetchAcquisition(deps.cg, key, params);
    } catch (error) {
      if (error instanceof AcquisitionError) {
        const acquisition = { ...error.acquisition, run_id: runId };
        await recordAcquisition(db, { runId, acquisition, rawBytes: error.rawBytes });
        state.acquisitions.push(acquisition);
        if (required) fail('DEPENDENCY_UNAVAILABLE', `${key} returned a schema-drifted body (INVALID_SCHEMA)`);
        return null;
      }
      throw error;
    }
    const acquisition = {
      ...fetched.acquisition,
      run_id: runId,
      data_as_of: fetched.body === null ? fetched.acquisition.data_as_of : dataAsOf(key, fetched.body.parsed),
    };
    await recordAcquisition(db, { runId, acquisition, rawBytes: fetched.body?.bytes });
    state.acquisitions.push(acquisition);
    if (fetched.body === null) {
      if (required) {
        fail('DEPENDENCY_UNAVAILABLE', `${key} unavailable (http_status=${acquisition.http_status ?? 'absent'})`);
      }
      return null;
    }
    return {
      acquisition,
      body: fetched.body,
      callId: acquisition.call_id,
      completedAt: new Date(acquisition.request_completed_at ?? tickTime.toISOString()),
    };
  };

  /** Candle rows plus the per-row/summary freshness accounting (§7). */
  function candleAccounting(acquired: Acquired): { assessments: FreshnessAssessment[]; rows: CandleRow[] } {
    const list = OhlcvSchema.parse(acquired.body.parsed).data.attributes.ohlcv_list;
    const stepMs = config.candle_coverage_policy.aggregate_minutes * 60_000;
    const bufferMs = config.finality_buffer_seconds * 1000;
    const expectedNewestCloseMs = Math.floor((tickMs - bufferMs) / stepMs) * stepMs;
    const acquiredAt = acquired.completedAt.toISOString();

    const rows: CandleRow[] = list.map(([ts, , , , close, volume]) => {
      const openTimeMs = wireTsToMs(ts);
      return {
        openTimeMs,
        closeTimeMs: openTimeMs + stepMs,
        close: close === null ? null : String(close),
        volume: volume === null ? '0' : String(volume),
        // §7: explicit-empty ⇔ zero volume (provider-documented previous
        // close values accepted); a null close is missing data, never zero.
        isEmpty: volume === 0,
      };
    });

    const eligible = rows
      .filter((row) => row.close !== null && row.closeTimeMs + bufferMs <= tickMs)
      .sort((a, b) => a.closeTimeMs - b.closeTimeMs);
    const contiguous = (index: number): boolean =>
      index === 0 || eligible[index]!.closeTimeMs - eligible[index - 1]!.closeTimeMs === stepMs;

    const assessments: FreshnessAssessment[] = eligible.map((row, index) => ({
      field_group: 'candles',
      provider_timestamp: isoOf(row.closeTimeMs),
      acquisition_at: acquiredAt,
      measured_lag_seconds: (tickMs - row.closeTimeMs) / 1000,
      applicable_limit_seconds: assessCandleFreshness(row.closeTimeMs, tickTime).applicable_limit_seconds,
      p50_seconds: null,
      p95_seconds: null,
      proxy_timestamp: false,
      passed: true,
      candle_open_time: isoOf(row.openTimeMs),
      candle_close_time: isoOf(row.closeTimeMs),
      expected_row_index: Math.round((expectedNewestCloseMs - row.closeTimeMs) / stepMs),
      explicit_empty: row.isEmpty,
      contiguity_result: contiguous(index) ? 'CONTIGUOUS' : 'INTERIOR_GAP',
    }));

    const lastEligibleCloseMs = eligible.length === 0 ? null : eligible[eligible.length - 1]!.closeTimeMs;
    assessments.push({
      ...assessCandleFreshness(lastEligibleCloseMs, tickTime),
      acquisition_at: acquiredAt,
      requested_rows: config.candle_coverage_policy.request_limit,
      returned_rows: rows.length,
      ineligible_rows: rows.length - eligible.length,
      eligible_rows: eligible.length,
      prior_close_time: eligible.length > 0 ? isoOf(eligible[0]!.closeTimeMs) : undefined,
      contiguity_result:
        eligible.length === 0
          ? 'INSUFFICIENT'
          : eligible.every((_, index) => contiguous(index))
            ? 'CONTIGUOUS'
            : 'INTERIOR_GAP',
    });
    return { assessments, rows };
  }

  /** Verified Task 27 facts → the FR-15 current-side reserves. */
  function currentReservesFromChain(facts: ChainEvidence[]): {
    rawJup: string;
    jupDecimals: number;
    rawSol: string;
    solDecimals: number;
  } | null {
    const verified = new Map(
      facts.filter((fact) => fact.verification_status === 'VERIFIED').map((fact) => [fact.chain_fact_id, fact]),
    );
    const pool = verified.get('chain_pool_account');
    const reserveX = verified.get('chain_reserve_x');
    const reserveY = verified.get('chain_reserve_y');
    const jupMint = verified.get('chain_jup_mint');
    if (pool === undefined || reserveX === undefined || reserveY === undefined || jupMint === undefined) return null;
    const jupSide = pool.decoded_fields['jup_side'];
    if (jupSide !== 'token_x' && jupSide !== 'token_y') return null;
    const jupReserve = jupSide === 'token_x' ? reserveX : reserveY;
    const solReserve = jupSide === 'token_x' ? reserveY : reserveX;
    const jupRaw = jupReserve.decoded_fields['amount'];
    const solRaw = solReserve.decoded_fields['amount'];
    const jupDecimals = jupMint.decoded_fields['decimals'];
    if (typeof jupRaw !== 'string' || typeof solRaw !== 'string' || typeof jupDecimals !== 'number') return null;
    return { rawJup: jupRaw, jupDecimals, rawSol: solRaw, solDecimals: 9 };
  }

  // -- Stages ---------------------------------------------------------------

  const skipStage = async (stage: StageName): Promise<boolean> => {
    if (state.failure === null) return false;
    await persistStage(stage, { skipped: state.failure });
    return true;
  };

  const stageTriggered = async (): Promise<void> => {
    // §6 precedence: DEPENDENCY_UNAVAILABLE outranks INTERNAL_ERROR, so the
    // dependency check is decided first when both conditions hold.
    if (deps.cg === null) {
      fail('DEPENDENCY_UNAVAILABLE', 'CoinGecko client unavailable (COINGECKO_PRO_API_KEY missing)');
    }
    if (row.targetConfigHash !== config.config_hash) {
      fail(
        'INTERNAL_ERROR',
        `run targets config ${row.targetConfigHash} but the pipeline carries ${config.config_hash}`,
      );
    }
    await persistStage('TRIGGERED', {
      scheduleTick: row.scheduleTick,
      scheduledAt: row.scheduledAt,
      configHash: row.targetConfigHash,
    });
  };

  const stageResolved = async (): Promise<void> => {
    if (await skipStage('RESOLVED')) return;
    const coinDetail = await acquire('coinDetail', {}, true);
    const tokenInfo = await acquire('tokenInfo', { mint: config.mint }, true);
    const tokenPools = await acquire('tokenPools', { mint: config.mint }, true);
    if (coinDetail === null || tokenInfo === null || tokenPools === null) {
      await persistStage('RESOLVED', { skipped: state.failure });
      return;
    }
    const resolution = resolveIdentity(
      [
        { acquisition: coinDetail.acquisition, body: coinDetail.body },
        { acquisition: tokenInfo.acquisition, body: tokenInfo.body },
        { acquisition: tokenPools.acquisition, body: tokenPools.body },
      ],
      config,
    );
    state.identity = resolution.resolution;
    state.coinDetailCategories = CoinDetailBodySchema.parse(coinDetail.body.parsed).categories;
    if (!resolution.ok) fail(resolution.code, resolution.detail);
    await persistStage('RESOLVED', { identity: resolution.resolution });
  };

  const stageAcquiredBase = async (): Promise<void> => {
    if (await skipStage('ACQUIRED_BASE')) return;
    const markets = await acquire('markets', {}, true);
    const poolDetail = await acquire('poolDetail', { pool: config.pool }, true);
    const ohlcv = await acquire('poolOhlcv', { pool: config.pool }, true);
    if (markets === null || poolDetail === null || ohlcv === null) {
      await persistStage('ACQUIRED_BASE', { skipped: state.failure });
      return;
    }
    const asOf = (acquired: Acquired): string =>
      acquired.acquisition.data_as_of ?? acquired.completedAt.toISOString();

    // Market observations (the §10 CURRENT_MARKET subjects, Task 32 pin).
    const marketsRows = z.array(MarketsRowSchema).parse(markets.body.parsed);
    const marketsRow = marketsRows[0];
    if (marketsRow === undefined) {
      fail('DEPENDENCY_UNAVAILABLE', 'markets returned no rows for the configured coin');
      await persistStage('ACQUIRED_BASE', { skipped: state.failure });
      return;
    }
    const marketCallId = markets.callId;
    const marketAsOf = asOf(markets);
    state.contextObservations.push(
      observation({ runId, class: 'MARKET_OBSERVATION', subject: 'market:current_price_usd', value: decimalText(marketsRow.current_price), unit: 'usd', asOf: marketAsOf, sourceCallIds: [marketCallId] }),
      observation({ runId, class: 'MARKET_OBSERVATION', subject: 'market:price_change_percentage_1h', value: decimalText(marketsRow.price_change_percentage_1h_in_currency), unit: 'percent', asOf: marketAsOf, sourceCallIds: [marketCallId] }),
      observation({ runId, class: 'MARKET_OBSERVATION', subject: 'market:price_change_percentage_24h', value: decimalText(marketsRow.price_change_percentage_24h_in_currency), unit: 'percent', asOf: marketAsOf, sourceCallIds: [marketCallId] }),
      observation({ runId, class: 'MARKET_OBSERVATION', subject: 'market:total_volume_usd', value: decimalText(marketsRow.total_volume), unit: 'usd', asOf: marketAsOf, sourceCallIds: [marketCallId] }),
      observation({ runId, class: 'MARKET_OBSERVATION', subject: 'market:last_updated', value: marketsRow.last_updated, unit: 'iso8601', asOf: marketAsOf, sourceCallIds: [marketCallId] }),
    );

    // Pool observations (the §10 CURRENT_POOL subjects; composition when present).
    const poolBody = PoolDetailBodySchema.parse(poolDetail.body.parsed).data.attributes;
    const poolCallId = poolDetail.callId;
    const poolAsOf = asOf(poolDetail);
    const poolVolume24h = poolBody.volume_usd['h24'] ?? null;
    const poolChange24h = poolBody.price_change_percentage['h24'] ?? null;
    const poolObservations: Observation[] = [
      observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:reserve_in_usd', value: poolBody.reserve_in_usd, unit: 'usd', asOf: poolAsOf, sourceCallIds: [poolCallId] }),
    ];
    if (poolVolume24h !== null) {
      poolObservations.push(
        observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:volume_usd_h24', value: poolVolume24h, unit: 'usd', asOf: poolAsOf, sourceCallIds: [poolCallId] }),
      );
    }
    if (poolChange24h !== null) {
      poolObservations.push(
        observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:price_change_percentage', value: poolChange24h, unit: 'percent', asOf: poolAsOf, sourceCallIds: [poolCallId] }),
      );
    }
    if (poolBody.base_token_balance !== undefined) {
      poolObservations.push(
        observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:base_token_balance', value: poolBody.base_token_balance, unit: 'raw', asOf: poolAsOf, sourceCallIds: [poolCallId] }),
      );
    }
    if (poolBody.quote_token_balance !== undefined) {
      poolObservations.push(
        observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:quote_token_balance', value: poolBody.quote_token_balance, unit: 'raw', asOf: poolAsOf, sourceCallIds: [poolCallId] }),
      );
    }
    state.contextObservations.push(...poolObservations);

    // Field freshness: the provider timestamp is the lag reference (Task 26
    // ruling); the pool wire carries none — a labeled acquisition-time proxy.
    const marketFreshness = assessFreshness('market_24h', marketsRow.last_updated, markets.completedAt, limits);
    const poolFreshness = assessFreshness('pool_trade', null, poolDetail.completedAt, limits);
    const candles = candleAccounting(ohlcv);
    state.freshness.push(marketFreshness, poolFreshness, ...candles.assessments);
    state.pendingFreshness.push(marketFreshness, poolFreshness, ...candles.assessments);
    state.candleRows = candles.rows;
    state.ohlcvCallId = ohlcv.callId;

    // §6 precedence: STALE_DATA is decidable here and outranks
    // COVERAGE_INSUFFICIENT and THIN_LIQUIDITY — decide it before both.
    const staleGroups: ReadonlyArray<FreshnessAssessment['field_group']> = ['market_24h', 'pool_trade', 'candles'];
    const stale = state.freshness.find(
      (assessment) => staleGroups.includes(assessment.field_group) && !assessment.passed,
    );
    if (stale !== undefined) {
      fail(
        'STALE_DATA',
        `stale ${stale.field_group}: provider_ts=${stale.provider_timestamp ?? 'null'} lag=${stale.measured_lag_seconds ?? 'null'}s limit=${stale.applicable_limit_seconds}s`,
      );
    }

    // §11 liquidity floors — THIN_LIQUIDITY is decidable at ACQUIRED_BASE.
    const reserve = new DECIMAL(poolBody.reserve_in_usd);
    const volume = poolVolume24h === null ? null : new DECIMAL(poolVolume24h);
    if (
      reserve.comparedTo(new DECIMAL(RESERVE_FLOOR_USD)) < 0 ||
      (volume !== null && volume.comparedTo(new DECIMAL(VOLUME_FLOOR_USD)) < 0)
    ) {
      fail(
        'THIN_LIQUIDITY',
        `pool liquidity below floors: reserve_in_usd=${poolBody.reserve_in_usd} volume_usd_h24=${poolVolume24h ?? 'absent'}`,
      );
    }

    await persistStage('ACQUIRED_BASE', {
      marketObservations: 5,
      poolObservations: poolObservations.length,
      thinLiquidityCheck: { reserveInUsd: poolBody.reserve_in_usd, volumeUsdH24: poolVolume24h },
    });
  };

  const stageMoveClassified = async (): Promise<void> => {
    if (await skipStage('MOVE_CLASSIFIED')) return;
    state.move = classifyMove(
      state.candleRows,
      config,
      tickTime,
      state.ohlcvCallId === null ? [] : [state.ohlcvCallId],
    );
    if (state.move.status === 'STALE_DATA') {
      fail('STALE_DATA', 'move classifier: last eligible close exceeded the 1,020 s rule');
    } else if (state.move.status === 'COVERAGE_INSUFFICIENT') {
      fail('COVERAGE_INSUFFICIENT', 'move classifier: candle series incomplete');
    }
    await persistStage('MOVE_CLASSIFIED', {
      status: state.move.status,
      interval: state.move.interval,
      eligibleCloses: state.move.eligibleCloses,
      returnIntervals: state.move.returnIntervals,
    });
  };

  const stageAcquiredWindow = async (): Promise<void> => {
    if (await skipStage('ACQUIRED_WINDOW')) return;
    const interval = state.move.interval;
    const mode: TradeCoverageMode = interval === null ? 'QUIET' : 'MOVE';
    const quietMinutes = config.trade_window_policy.quiet_baseline_minutes;
    const window =
      interval === null
        ? { startMs: tickMs - quietMinutes * 60_000, endMs: tickMs }
        : { startMs: Date.parse(interval.move_start), endMs: Date.parse(interval.move_end) };

    // Trade sample: padded request over the recorded window; a failed trades
    // endpoint leaves the coverage absent — trades are not §10-required, the
    // acquisition record discloses the gap and the hypothesis gate stays shut.
    if (state.cgCalls < MAX_RUN_ACQUISITIONS) {
      try {
        const result = await fetchTradesWindow(deps.cg!, db, {
          runId,
          pool: config.pool,
          startMs: window.startMs - TRADE_WINDOW_PAD_MS,
          endMs: window.endMs + TRADE_WINDOW_PAD_MS,
          budgetRemaining: MAX_RUN_ACQUISITIONS - state.cgCalls,
        });
        state.cgCalls += result.acquisitions.length;
        state.acquisitions.push(...result.acquisitions);
        const received = result.acquisitions.some((acquisition) => acquisition.schema_version !== null);
        if (received) {
          state.coverage = assessTradeCoverage(result.pages, window, mode);
          const rows = result.pages.flatMap((page) => page.rows);
          const partition = partitionAnomalous(rows);
          const windowStart = isoOf(window.startMs);
          const windowEnd = isoOf(window.endMs);
          const callIds = result.acquisitions.map((acquisition) => acquisition.call_id);
          const volumeTotal = rows.reduce((total, row) => total.plus(new DECIMAL(row.volumeInUsd)), new DECIMAL(0));
          state.contextObservations.push(
            observation({ runId, class: 'POOL_OBSERVATION', subject: 'pool:volume_usd_window', value: fmt(volumeTotal, 8), unit: 'usd', asOf: windowEnd, sourceCallIds: callIds, windowStart, windowEnd }),
          );
          if (mode === 'MOVE') {
            // T30/T31 carry: the anomalous partition counts persist on the
            // trade observations and feed the anomalous.trades count slot.
            state.contextObservations.push(
              observation({ runId, class: 'TRADE_OBSERVATION', subject: 'trades:anomalous_count', value: String(partition.anomalous), unit: 'count', asOf: windowEnd, sourceCallIds: callIds, windowStart, windowEnd }),
              observation({ runId, class: 'TRADE_OBSERVATION', subject: 'trades:normal_count', value: String(partition.normal), unit: 'count', asOf: windowEnd, sourceCallIds: callIds, windowStart, windowEnd }),
            );
          }
        }
      } catch (error) {
        if (error instanceof AcquisitionError) {
          state.acquisitions.push({ ...error.acquisition, run_id: runId });
        } else if (!(error instanceof TradesBudgetExhaustedError)) {
          throw error;
        }
      }
    }

    // Context feeds — optional (§10): failures disclose, never fail the run.
    const retrievedAt = clock.now().toISOString();
    const categories = await acquire('categories', {}, false);
    if (categories !== null) {
      const rows = z.array(CategoriesRowSchema).parse(categories.body.parsed);
      const byName = new Map(rows.map((row) => [row.name, row]));
      for (const categoryName of state.coinDetailCategories) {
        const row = byName.get(categoryName);
        if (row === undefined || row.market_cap_change_24h === null) continue;
        state.contextObservations.push(
          observation({ runId, class: 'CATEGORY_OBSERVATION', subject: `category:${row.id}:market_cap_change_24h`, value: decimalText(row.market_cap_change_24h), unit: 'percent', asOf: retrievedAt, sourceCallIds: [categories.callId] }),
        );
      }
    }
    const globalFeed = await acquire('global', {}, false);
    if (globalFeed !== null) {
      const body = GlobalBodySchema.parse(globalFeed.body.parsed);
      state.globalObservations.push(
        observation({ runId, class: 'GLOBAL_OBSERVATION', subject: 'global:market_cap_change_percentage_24h_usd', value: decimalText(body.data.market_cap_change_percentage_24h_usd), unit: 'percent', asOf: retrievedAt, sourceCallIds: [globalFeed.callId] }),
        observation({ runId, class: 'GLOBAL_OBSERVATION', subject: 'global:volume_change_percentage_24h_usd', value: decimalText(body.data.volume_change_percentage_24h_usd), unit: 'percent', asOf: retrievedAt, sourceCallIds: [globalFeed.callId] }),
      );
    }
    const trendingFeed = await acquire('trending', {}, false);
    if (trendingFeed !== null) {
      // T33 carry ruling (option a): the feed is queried every tick, so the
      // attention sentence's premise (a returned set exists) always holds;
      // the observation materializes only when the token is in the set.
      const jup = TrendingBodySchema.parse(trendingFeed.body.parsed).coins.find((coin) => coin.id === config.coin_id);
      if (jup !== undefined) {
        state.trending = observation({ runId, class: 'MARKET_OBSERVATION', subject: `trending:${config.coin_id}`, value: String(jup.score), unit: 'rank', asOf: retrievedAt, sourceCallIds: [trendingFeed.callId] });
      }
    }
    const moversFeed = await acquire('topGainersLosers', {}, false);
    if (moversFeed !== null) {
      const body = MoversBodySchema.parse(moversFeed.body.parsed);
      const jup = [...body.top_gainers, ...body.top_losers].find((item) => item.id === config.coin_id);
      if (jup !== undefined && jup.usd_24h_change !== null) {
        state.topMovers = observation({ runId, class: 'MARKET_OBSERVATION', subject: `top_movers:${config.coin_id}:24h_change`, value: decimalText(jup.usd_24h_change), unit: 'percent', asOf: retrievedAt, sourceCallIds: [moversFeed.callId] });
      }
    }
    const newsFeed = await acquire('news', {}, false);
    if (newsFeed !== null) {
      state.news = NewsBodySchema.parse(newsFeed.body.parsed).map((item) =>
        toEvent({
          cls: 'NEWS',
          title: item.title,
          sourceName: item.source_name,
          sourceUrl: item.url,
          postedAt: item.posted_at,
          relatedCoinIds: item.related_coin_ids,
          retrievedAt,
        }),
      );
    }
    const insightsFeed = await acquire('insights', {}, false);
    if (insightsFeed !== null) {
      state.insights = InsightsBodySchema.parse(insightsFeed.body.parsed).map((item) =>
        toEvent({
          cls: 'INSIGHT',
          title: item.title,
          description: item.description,
          sourceName: 'CoinGecko Coin Insights',
          sourceUrl: '',
          postedAt: item.posted_at,
          relatedCoinIds: item.related_coin_ids,
          retrievedAt,
        }),
      );
    }

    await persistStage('ACQUIRED_WINDOW', {
      mode,
      coverage: state.coverage,
      contextObservations: state.contextObservations.length,
      events: state.news.length + state.insights.length,
    });
  };

  const stageVerified = async (): Promise<void> => {
    if (await skipStage('VERIFIED')) return;
    if (deps.verifier === null) {
      fail('RPC_UNVERIFIED', 'no Solana RPC verifier configured');
      await persistStage('VERIFIED', { skipped: state.failure });
      return;
    }
    const verified = await verifyChainState(deps.verifier, config, tickTime, runId);
    state.chainFacts = verified.facts;
    const latestRetrievalMs = verified.facts
      .map((fact) => Date.parse(fact.retrieved_at))
      .reduce((latest, at) => (at > latest ? at : latest), tickMs);
    const rpcFreshness = assessFreshness('rpc', null, new Date(Math.max(latestRetrievalMs, tickMs)), limits, tickTime);
    state.freshness.push(rpcFreshness);
    state.pendingFreshness.push(rpcFreshness);
    if (verified.status !== 'VERIFIED') {
      fail('RPC_UNVERIFIED', verified.error ?? 'rpc unverified');
    }
    await persistStage('VERIFIED', {
      facts: verified.facts.map((fact) => ({
        id: fact.chain_fact_id,
        status: fact.verification_status,
        method: fact.rpc_method,
        provider: fact.rpc_provider,
      })),
    });
  };

  const stageClassified = async (): Promise<void> => {
    // FR-15 condition 1 (T32 CV1 carry): the prior is computed only after a
    // non-empty move interval AND verified chain reserves; quiet ticks pass
    // null so no emitted prior can exist on a quiet tick.
    if (state.failure === null && state.move.interval !== null) {
      const current = currentReservesFromChain(state.chainFacts);
      if (current !== null) {
        const prior = await deps.liquidityPriorLookup(db, config);
        state.liquidityPrior = computeLiquidityPrior(current, prior, config, tickTime);
      }
    }
    // Defense in depth: any §6 code decidable here that earlier gates missed
    // still fails the run (never outranking an already-decided earlier code).
    const derived = deriveHardFailure({ move: state.move, freshness: state.freshness, chainFacts: state.chainFacts });
    if (derived !== null && state.failure === null) fail(derived, 'derived at classification');

    const input: GraphInput = {
      runId,
      tickTime,
      config,
      acquisitions: state.acquisitions,
      move: state.move,
      coverage: state.coverage,
      chainFacts: state.chainFacts,
      freshness: state.freshness,
      liquidityPrior: state.liquidityPrior,
      news: state.news,
      insights: state.insights,
      categoryContext: state.contextObservations,
      globalContext: state.globalObservations,
      trending: state.trending,
      topMovers: state.topMovers,
      hardFailure: state.failure,
    };
    const built = buildGraph(input);
    state.graph = built.graph;
    state.graphHash = built.graphHash;
    await persistStage('CLASSIFIED', { graphHash: built.graphHash, verdict: built.graph.sufficiency.verdict });
  };

  const stageNarrated = async (): Promise<void> => {
    const graph = state.graph!;
    const sufficiency = graph.sufficiency;

    let outcome: NarrationOutcome;
    if (deps.narrator === null) {
      // Per-run LLM removal (§9): the deterministic fallback plan carries the
      // note, validated through the same entry point below.
      outcome = { attempts: [], status: 'FALLBACK', plan: planFallbackSentencePlan(graph, sufficiency) };
    } else {
      outcome = await deps.narrator.narrate(graph, sufficiency);
    }
    let status = outcome.status;
    let plan = outcome.plan;
    let report = validateSelection(planToSelection(plan), graph, sufficiency);
    if (!report.ok && status === 'LLM_ACCEPTED') {
      // An accepted plan that fails the run-cycle re-validation degrades to
      // the deterministic plan with the rejection recorded.
      status = 'LLM_REJECTED';
      plan = planFallbackSentencePlan(graph, sufficiency);
      report = validateSelection(planToSelection(plan), graph, sufficiency);
    }
    if (!report.ok) {
      // A broken registry is an internal invariant break (§16): crash
      // semantics — recovery hits the same wall loudly.
      throw new Error(
        `deterministic plan failed validation: ${report.violations.map((violation) => violation.code).join(', ')}`,
      );
    }
    plan = { ...plan, validation: report };
    const note = renderNote(plan, graph, sufficiency);
    // T33 carry: the run cycle overwrites narration_mode/model_version on the
    // rendered note; Task 38 owns the mode overwrite for replayed runs.
    note.narration_mode = status;
    note.model_version = status === 'LLM_ACCEPTED' ? NARRATOR_MODEL : 'deterministic';
    state.narrationStatus = status;
    state.narrationPlan = plan;
    state.note = note;
    await persistStage('NARRATED', {
      narrationStatus: status,
      sentenceTextHash: plan.sentence_text_hash,
      attempts: outcome.attempts,
    });
  };

  const stagePublished = async (): Promise<void> => {
    const graph = state.graph!;
    const note = state.note!;
    const plan = state.narrationPlan!;
    const at = clock.now().toISOString();
    const graphBytes = new TextEncoder().encode(canonicalJson(graph));
    const noteBytes = new TextEncoder().encode(canonicalJson(note));
    const reportBytes = new TextEncoder().encode(canonicalJson(plan.validation));
    // The §15 graph hash is the canonical hash over the placeholder-pinned
    // form (graphHashOf); the served bytes carry the real sufficiency.graph_hash
    // and are content-addressed separately by rawHash.
    const graphHash = state.graphHash!;
    const noteHash = rawHash(noteBytes);

    // Identity for the manifest: the resolution record — or the honest
    // unavailable record when the run failed before resolution completed.
    const identity = state.identity ?? {
      coinId: config.coin_id,
      mint: config.mint,
      network: config.network,
      pool: config.pool,
      dexFamily: config.dex_family,
      checks: [
        {
          name: 'identity_resolution',
          expected: 'resolved against the pre-registered target',
          observed: state.failureDetail ?? state.failure ?? 'not reached',
          pass: false,
        },
      ],
      sourceCallIds: [],
    };

    const acquisitionsMeta = state.acquisitions
      .filter((acquisition) => acquisition.raw_sha256 !== undefined)
      .map((acquisition) => ({
        call_id: acquisition.call_id,
        endpoint: acquisition.endpoint_template,
        data_as_of: acquisition.data_as_of,
        status: acquisition.http_status ?? 0,
        raw_sha256: acquisition.raw_sha256!,
      }));

    const manifestCore = {
      run_id: runId,
      lifecycle: state.failure === null ? ('SUCCEEDED' as const) : ('FAILED' as const),
      sufficiency_verdict: state.failure === null ? graph.sufficiency.verdict : ('NOT_EVALUATED' as const),
      mode: row.mode === 'REPLAY' ? ('REPLAY' as const) : ('LIVE' as const),
      profile: row.profile === 'demo' ? ('demo' as const) : ('production' as const),
      scheduled_at: row.scheduledAt,
      graph_hash: graphHash,
      note_hash: noteHash,
      published_at: at,
      attributions: {
        coingecko_market: policy.ATTRIBUTION_CG,
        geckoterminal: policy.ATTRIBUTION_GT,
        solana_rpc: SOLANA_RPC_ATTRIBUTION,
      },
      model_version: note.model_version,
      prompt_version: note.prompt_version,
      config_hash: config.config_hash,
      p95_evidence: { pool_trade_p95_seconds: config.freshness_limits.pool_trade.p95_seconds },
      identity_resolution: identity,
      acquisitions: acquisitionsMeta,
      freshness: state.freshness,
    };

    // Non-circular hash composition (§15 hash layers; module header).
    const runHash = canonicalHash({
      run: {
        run_id: runId,
        schedule_tick: row.scheduleTick,
        scheduled_at: row.scheduledAt,
        mode: row.mode,
        profile: row.profile,
      },
      graph_hash: graphHash,
      validation_report: plan.validation,
      manifest: manifestCore,
    });
    const manifestCoreWithRunHash = { ...manifestCore, run_hash: runHash };
    const storedKeys = {
      manifest: canonicalHash(manifestCoreWithRunHash),
      graph: rawHash(graphBytes),
      note: rawHash(noteBytes),
    };
    const manifest = ManifestSchema.parse({ ...manifestCoreWithRunHash, stored_keys: storedKeys });
    const publicationHash = canonicalHash(manifest);

    const prior = await db.execute({
      sql: 'SELECT publication_hash FROM publications ORDER BY published_at DESC, publication_hash DESC LIMIT 1',
      args: [],
    });
    const prevPublicationHash = prior.rows[0] === undefined ? null : String(prior.rows[0].publication_hash);

    // One transaction (§4 Publish): content-addressed canonical bytes plus
    // the publication row plus the stage advance. `INSERT OR IGNORE` under
    // the unique published_run_id/publication_hash makes a re-entry's
    // re-publication idempotent — never a duplicate publication for the tick.
    await persistStage(
      'PUBLISHED',
      { publicationHash, runHash, noteHash, graphHash },
      [
        artifactStatement(new TextEncoder().encode(canonicalJson(manifest)), 'public', at),
        artifactStatement(graphBytes, 'public', at),
        artifactStatement(noteBytes, 'public', at),
        artifactStatement(reportBytes, 'public', at),
        {
          sql: `INSERT OR IGNORE INTO publications (
                  publication_hash, published_run_id, note_hash, graph_hash, run_hash,
                  previous_publication_hash, stored_keys, published_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          args: [
            publicationHash,
            runId,
            noteHash,
            graphHash,
            runHash,
            prevPublicationHash,
            canonicalJson(storedKeys),
            at,
          ],
        },
        {
          sql: 'UPDATE runs SET graph_hash = ?, note_hash = ?, run_hash = ?, updated_at = ? WHERE run_id = ?',
          args: [graphHash, noteHash, runHash, at, runId],
        },
      ],
    );

    const stored = await db.execute({
      sql: 'SELECT publication_hash, note_hash, graph_hash, run_hash FROM publications WHERE published_run_id = ?',
      args: [runId],
    });
    const storedRow = stored.rows[0];
    if (storedRow === undefined) {
      throw new Error(`runPipeline: publication for ${runId} vanished after write`);
    }
    state.publication = {
      publicationHash: String(storedRow.publication_hash),
      runHash: String(storedRow.run_hash),
      noteHash: String(storedRow.note_hash),
      graphHash: String(storedRow.graph_hash),
    };
  };

  const stageCompleted = async (): Promise<void> => {
    const at = clock.now().toISOString();
    const lifecycle = state.failure === null ? 'SUCCEEDED' : 'FAILED';
    const sufficiency = state.failure === null ? state.graph!.sufficiency.verdict : 'NOT_EVALUATED';
    await persistStage(
      'COMPLETED',
      { lifecycle, terminalFailure: state.failure, sufficiency },
      [
        {
          sql: `UPDATE runs SET lifecycle = ?, terminal_failure = ?, sufficiency_verdict = ?,
                narration_status = ?, completed_at = ?, updated_at = ? WHERE run_id = ?`,
          args: [lifecycle, state.failure ?? null, sufficiency, state.narrationStatus, at, at, runId],
        },
      ],
    );
    await heartbeat(db, runId, clock);
  };

  // -- Orchestration ---------------------------------------------------------

  let currentStage: StageName = 'TRIGGERED';
  try {
    const stages: Array<[StageName, () => Promise<void>]> = [
      ['TRIGGERED', stageTriggered],
      ['RESOLVED', stageResolved],
      ['ACQUIRED_BASE', stageAcquiredBase],
      ['MOVE_CLASSIFIED', stageMoveClassified],
      ['ACQUIRED_WINDOW', stageAcquiredWindow],
      ['VERIFIED', stageVerified],
      ['CLASSIFIED', stageClassified],
      ['NARRATED', stageNarrated],
      ['PUBLISHED', stagePublished],
      ['COMPLETED', stageCompleted],
    ];
    for (const [stage, run] of stages) {
      currentStage = stage;
      await run();
      if (stage !== 'COMPLETED') await heartbeat(db, runId, clock);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new PipelineInterrupted(`run ${runId} interrupted at ${currentStage}: ${message}`, { ...stageHashes });
  }

  return {
    runId,
    lifecycle: state.failure === null ? 'SUCCEEDED' : 'FAILED',
    ...(state.failure === null ? {} : { terminalFailure: state.failure }),
    sufficiency: state.failure === null ? state.graph!.sufficiency.verdict : 'NOT_EVALUATED',
    ...(state.note === null ? {} : { noteHash: rawHash(new TextEncoder().encode(canonicalJson(state.note))) }),
    ...(state.graphHash === null ? {} : { graphHash: state.graphHash }),
    stageHashes: stageHashes as Record<Exclude<z.infer<typeof RunStage>, 'RECOVERING'>, string>,
  };
}
