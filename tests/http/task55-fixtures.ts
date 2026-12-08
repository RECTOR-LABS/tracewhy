/**
 * Task 55 — shared fixture builders for the FE verification matrix
 * (pages.test.ts, csp.test.ts) and the browser a11y suite (axe.test.ts).
 *
 * The builders mirror the Task 42/53 bundle shapes byte-for-byte; suites seed
 * them under their own run-id prefixes at a tick older than every other
 * suite's fixtures, so runs-index ordering stays untouched and the suites
 * stay order-independent (the http project forbids parallel DB writes but
 * does not guarantee file order).
 */

import { readFileSync } from 'node:fs';

import { canonicalHash, canonicalJson, rawHash } from '../../src/lib/canonical';
import type { DbClient } from '../../src/lib/db/client';

export const TASK55_SCHEDULED_AT = '2026-12-04T00:00:00.000Z';

// Loaded by fs (not src/config/target) so the Playwright runner — whose
// loader cannot import JSON modules without attributes — can consume these
// builders; the hash matches loadTargetConfig('production').config_hash.
interface Task55Config {
  config_hash: string;
  coin_id: string;
  mint: string;
  network: string;
  pool: string;
  dex_family: string;
}

const CONFIG = (() => {
  const raw = JSON.parse(
    readFileSync(new URL('../../src/config/target.production.json', import.meta.url), 'utf8'),
  ) as Omit<Task55Config, 'config_hash'>;
  return { ...raw, config_hash: canonicalHash(raw) } satisfies Task55Config;
})();
const ENCODER = new TextEncoder();

export const task55Sha = (seed: string): string => rawHash(ENCODER.encode(seed));

export type Task55Kind = 'move' | 'quiet' | 'failure';

export const TASK55_SPARKLINE = ENCODER.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 160" role="img">' +
    '<title>Candle closes across the classified move window</title>' +
    '<polyline fill="none" stroke="currentColor" points="8,80 712,60"/>' +
    '<text data-fact-id="F-move-return">3.42%</text>' +
    '</svg>',
);

export interface Task55ManifestSpec {
  runId: string;
  verdict: string;
  mode: 'LIVE' | 'REPLAY';
  kind: Task55Kind;
  profile?: string;
}

export function task55Manifest(spec: Task55ManifestSpec): unknown {
  const { runId, verdict, mode, kind } = spec;
  return {
    run_id: runId,
    lifecycle: kind === 'failure' ? 'FAILED' : 'SUCCEEDED',
    sufficiency_verdict: verdict,
    mode,
    profile: spec.profile ?? 'production',
    scheduled_at: TASK55_SCHEDULED_AT,
    graph_hash: task55Sha(`${runId}-graph`),
    note_hash: task55Sha(`${runId}-note`),
    run_hash: task55Sha(`${runId}-run`),
    stored_keys: { manifest: task55Sha(`${runId}-m`), graph: task55Sha(`${runId}-g`), note: task55Sha(`${runId}-n`) },
    published_at: TASK55_SCHEDULED_AT,
    attributions: {
      coingecko_market: 'Market figures derived from CoinGecko OHLCV via the /range endpoint.',
      geckoterminal: 'Pool and token figures derived from GeckoTerminal pool OHLCV.',
      solana_rpc: 'Onchain figures read directly from Solana RPC (getAccountInfo, finalized).',
    },
    model_version: 'deterministic',
    prompt_version: 'PROMPT_V1',
    config_hash: CONFIG.config_hash,
    p95_evidence: { pool_trade: 0 },
    identity_resolution: {
      coinId: CONFIG.coin_id,
      mint: CONFIG.mint,
      network: CONFIG.network,
      pool: CONFIG.pool,
      dexFamily: CONFIG.dex_family,
      checks: [
        { name: 'pool_mint_pair_matches_config', expected: CONFIG.mint, observed: CONFIG.mint, pass: true },
      ],
      sourceCallIds: ['call-1'],
    },
    acquisitions: [
      {
        call_id: 'call-1',
        endpoint: '/api/v3/coins/market-chart',
        data_as_of: TASK55_SCHEDULED_AT,
        status: 200,
        raw_sha256: task55Sha('raw-1'),
      },
    ],
    freshness: [
      {
        field_group: 'market_24h',
        provider_timestamp: TASK55_SCHEDULED_AT,
        acquisition_at: TASK55_SCHEDULED_AT,
        measured_lag_seconds: 12,
        applicable_limit_seconds: 300,
        p50_seconds: 10,
        p95_seconds: 12,
        proxy_timestamp: false,
        passed: true,
      },
    ],
  };
}

export function task55Graph(runId: string, kind: Task55Kind): unknown {
  if (kind === 'failure') {
    return {
      schemaVersion: '1.0.0',
      runId,
      observations: [],
      events: [],
      chainFacts: [],
      missing: [],
      moveInterval: null,
      tradeCoverage: null,
      hypotheses: [],
      sufficiency: {
        verdict: 'NOT_EVALUATED',
        required_checks: [],
        missing_required: [],
        missing_optional: [],
        allowed_note_class: 'STATUS_ONLY',
        graph_hash: task55Sha(`${runId}-graph`),
        deterministic_reasons: ['DEPENDENCY_UNAVAILABLE'],
      },
    };
  }
  const quiet = kind === 'quiet';
  return {
    schemaVersion: '1.0.0',
    runId,
    observations: [
      {
        fact_id: 'F-move-return',
        run_id: runId,
        class: 'DERIVED_OBSERVATION',
        subject: 'move:cumulative_return_extended_pct',
        value: '3.42',
        unit: '%',
        as_of: TASK55_SCHEDULED_AT,
        source_call_ids: ['call-1'],
        derivation_formula: '(end - start) / start * 100',
        derivation_input_fact_ids: ['F-start', 'F-end'],
        provisional: false,
        stale: false,
        truncated: false,
      },
    ],
    events: [],
    chainFacts: [],
    missing: [],
    moveInterval: quiet
      ? null
      : {
          classifier_version: 'v1',
          threshold: '2.0',
          direction: 'up',
          move_start: TASK55_SCHEDULED_AT,
          move_end: TASK55_SCHEDULED_AT,
          pre_extension_start: TASK55_SCHEDULED_AT,
          pre_extension_end: TASK55_SCHEDULED_AT,
          cumulative_return_pre_extension: '1.00',
          cumulative_return_extended: '3.42',
          candle_count: 4,
          search_cap_intervals: 96,
          no_configured_move: false,
          candle_coverage_status: 'FULL',
          source_call_ids: ['call-1'],
        },
    tradeCoverage: quiet
      ? null
      : {
          requested_start: TASK55_SCHEDULED_AT,
          requested_end: TASK55_SCHEDULED_AT,
          padded_start: TASK55_SCHEDULED_AT,
          padded_end: TASK55_SCHEDULED_AT,
          returned_rows: 4,
          first_trade_time: TASK55_SCHEDULED_AT,
          last_trade_time: TASK55_SCHEDULED_AT,
          next_cursor: null,
          truncated: false,
          coverage_state: 'FULL',
          allowed_hypotheses: ['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT'],
        },
    hypotheses: quiet
      ? []
      : [
          {
            hypothesis_id: 'HYP:1',
            type: 'POOL_ACTIVITY_CONTEXT',
            status: 'UNPROVEN',
            supporting_fact_ids: ['F-move-return'],
            supporting_event_ids: [],
            contradictory_fact_ids: [],
            contradictory_event_ids: [],
            alternative_hypothesis_ids: [],
          },
        ],
    sufficiency: {
      verdict: 'CONTEXT_SUFFICIENT',
      required_checks: [],
      missing_required: [],
      missing_optional: [{ code: 'NOT_RETURNED', subject: 'attention context', detail: 'feeds empty' }],
      allowed_note_class: 'EXPLANATORY',
      graph_hash: task55Sha(`${runId}-graph`),
      deterministic_reasons: [],
    },
  };
}

export function task55Note(runId: string, kind: Task55Kind): unknown {
  if (kind === 'failure') {
    return {
      note_id: `note:${runId}`,
      run_id: runId,
      mode: 'LIVE',
      evidence_anchor: task55Sha(`${runId}-graph`),
      headline: 'market data provider unavailable',
      facts: ['required data could not be acquired within its freshness limit'],
      contemporaneous_event_ids: [],
      candidate_hypothesis_ids: [],
      missing_or_unknown_text: 'the run failed before evidence could be evaluated',
      verdict: 'NOT_EVALUATED',
      cause_unknown: 'CAUSE_UNKNOWN',
      word_count: 14,
      narration_mode: 'FALLBACK',
      sentence_plan_hash: task55Sha(`${runId}-plan`),
      model_version: 'deterministic',
      prompt_version: 'PROMPT_V1',
      validation_report: { ok: true, violations: [] },
      attribution: { coingecko_market: 'cg', geckoterminal: 'gt', solana_rpc: 'rpc' },
      source_text_sections: [],
    };
  }
  const quiet = kind === 'quiet';
  const headline = quiet
    ? 'no configured move was found in closed candles'
    : 'JUP moved 3.42% higher during the classified move window';
  const facts = quiet
    ? ['available evidence does not support a candidate explanation']
    : ['the move window closed 4 candles after it began'];
  const words = `${headline} ${facts.join(' ')}`.trim().split(/\s+/).length;
  return {
    note_id: `note:${runId}`,
    run_id: runId,
    mode: 'LIVE',
    evidence_anchor: task55Sha(`${runId}-graph`),
    headline,
    facts,
    contemporaneous_event_ids: [],
    candidate_hypothesis_ids: quiet ? [] : ['HYP:1'],
    missing_or_unknown_text: 'the evidence does not support a defensible single cause',
    verdict: 'CONTEXT_SUFFICIENT',
    cause_unknown: 'CAUSE_UNKNOWN',
    word_count: words,
    narration_mode: 'FALLBACK',
    sentence_plan_hash: task55Sha(`${runId}-plan`),
    model_version: 'deterministic',
    prompt_version: 'PROMPT_V1',
    validation_report: { ok: true, violations: [] },
    attribution: { coingecko_market: 'cg', geckoterminal: 'gt', solana_rpc: 'rpc' },
    source_text_sections: [],
  };
}

export function task55Delivery(
  runId: string,
  status: 'SENT' | 'PENDING' | 'FAILED' | 'NOT_SENT',
  failureReason: string | null,
): Uint8Array {
  return ENCODER.encode(
    canonicalJson({
      run_id: runId,
      delivery_status: status,
      channel: 'TELEGRAM',
      attempts: status === 'NOT_SENT' ? 0 : 1,
      next_attempt_at: status === 'PENDING' ? TASK55_SCHEDULED_AT : null,
      terminal_at: status === 'PENDING' ? null : TASK55_SCHEDULED_AT,
      failure_reason: failureReason,
      permalink: null,
    }),
  );
}

export interface Task55RunRow {
  runId: string;
  lifecycle: string;
  terminalFailure?: string;
  verdict: string;
  mode?: 'LIVE' | 'REPLAY';
  profile?: string;
  replayOf?: string;
  withStages?: boolean;
}

export async function task55SeedRun(db: DbClient, row: Task55RunRow): Promise<void> {
  const stages = row.withStages
    ? {
        TRIGGERED: TASK55_SCHEDULED_AT,
        VERIFIED: TASK55_SCHEDULED_AT,
        PUBLISHED: TASK55_SCHEDULED_AT,
        COMPLETED: TASK55_SCHEDULED_AT,
      }
    : null;
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, replay_of_run_id, stage, stage_timestamps, lifecycle,
            terminal_failure, retry_disposition, narration_status, sufficiency_verdict,
            started_at, completed_at, graph_hash, note_hash, run_hash, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, ?, 'NEW_TICK_PUBLISH', 'FALLBACK', ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.runId,
      `tracewhy:v1:jup:${TASK55_SCHEDULED_AT}`,
      TASK55_SCHEDULED_AT,
      `idem:${row.runId}`,
      CONFIG.config_hash,
      row.mode ?? 'LIVE',
      row.profile ?? 'production',
      row.replayOf ?? null,
      stages === null ? null : canonicalJson(stages),
      row.lifecycle,
      row.terminalFailure ?? null,
      row.verdict,
      TASK55_SCHEDULED_AT,
      TASK55_SCHEDULED_AT,
      task55Sha(`${row.runId}-graph`),
      task55Sha(`${row.runId}-note`),
      task55Sha(`${row.runId}-run`),
      TASK55_SCHEDULED_AT,
      TASK55_SCHEDULED_AT,
    ],
  });
}

export async function task55SeedArtifact(
  db: DbClient,
  runId: string,
  kind: string,
  bytes: Uint8Array,
): Promise<void> {
  await db.execute({
    sql: 'INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at) VALUES (?, ?, ?, ?, ?)',
    args: [runId, kind, bytes, rawHash(bytes), TASK55_SCHEDULED_AT],
  });
}

/** Seeds one full move-run bundle (run row + all projections + SENT delivery). */
export async function task55SeedMoveBundle(db: DbClient, runId: string, profile = 'production'): Promise<void> {
  await task55SeedRun(db, { runId, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', withStages: true, profile });
  await task55SeedArtifact(db, runId, 'manifest', ENCODER.encode(canonicalJson(task55Manifest({ runId, verdict: 'CONTEXT_SUFFICIENT', mode: 'LIVE', kind: 'move', profile }))));
  await task55SeedArtifact(db, runId, 'graph', ENCODER.encode(canonicalJson(task55Graph(runId, 'move'))));
  await task55SeedArtifact(db, runId, 'note', ENCODER.encode(canonicalJson(task55Note(runId, 'move'))));
  await task55SeedArtifact(db, runId, 'sparkline', TASK55_SPARKLINE);
  await task55SeedArtifact(db, runId, 'delivery', task55Delivery(runId, 'SENT', null));
}
