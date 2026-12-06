/**
 * Task 44 tests — the delivery worker (§22; SPEC-UIUX §13).
 *
 * Every scenario drives the real `enqueueDelivery`/`processPendingDeliveries`
 * over a migrated SQLite file holding a real published run (Task 37's
 * `publishRun`), with a scripted deliverer seam standing in for Telegram:
 *
 * - qualification — only a non-empty move interval or a terminal failure on a
 *   LIVE run enqueues one PENDING row; quiet ticks and replays send nothing;
 * - the bounded retry ladder — 3 attempts with [60, 300] s backoff ends SENT
 *   or FAILED while run/publication rows stay byte-identical (delivery writes
 *   only Delivery rows and the mutable projection, §22);
 * - push hygiene — the shared note validator (§12.6/§16, no forked
 *   validator) gates the push; failure publishes the deterministic minimal
 *   template; no emojis, no attribution text, no causal verb on failure
 *   pushes;
 * - secret discipline (§18) — the bot token never appears in any recorded
 *   error string.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import { rawHash } from '../canonical';
import { migrate, openDb, type DbClient } from '../db/client';
import { MoveIntervalSchema, TerminalFailure, type MoveInterval, type Run } from '../entities';
import { assessCandleFreshness, assessFreshness } from '../freshness';
import { buildGraph, type EvidenceGraph, type GraphInput } from '../graph/graph';
import { planFallbackSentencePlan, renderNote } from '../notes/library';
import {
  publishRun,
  type PublishCandle,
  type PublishFreshness,
  type PublishResult,
} from '../pipeline/publish';
import { FakeClock, type Clock } from '../scheduler/clock';
import { FIXTURE_INDEX } from '../../../tests/fixtures/index';
import { createDeliverer, type DeliverOutcome, type Deliverer, type FetchLike } from './telegram';
import {
  buildPushText,
  enqueueDelivery,
  processPendingDeliveries,
  readPublicationOfRecord,
  shouldDeliver,
  type ProcessSummary,
  type PushArtifacts,
} from './worker';

const TICK = '2026-12-06T12:15:00.000Z';
const TICK_MS = Date.parse(TICK);
const STEP_MS = 15 * 60 * 1000;
const CONFIG = loadTargetConfig('production');
const BASE = 'https://tracewhy.example';
const BOT_TOKEN = '123456:ABC-not-a-real-token';

/** The five recorded closes of the §20 canonical case, chronological. */
const CLOSES: PublishCandle[] = [
  { closeTimeMs: TICK_MS - 5 * STEP_MS, close: '1.0' },
  { closeTimeMs: TICK_MS - 4 * STEP_MS, close: '1.0' },
  { closeTimeMs: TICK_MS - 3 * STEP_MS, close: '1.03' },
  { closeTimeMs: TICK_MS - 2 * STEP_MS, close: '1.0609' },
  { closeTimeMs: TICK_MS - 1 * STEP_MS, close: '1.092727' },
];

const MOVE_INTERVAL: MoveInterval = MoveIntervalSchema.parse({
  classifier_version: 'delivery-fixture',
  threshold: '8',
  direction: 'up',
  move_start: new Date(TICK_MS - 4 * STEP_MS).toISOString(),
  move_end: new Date(TICK_MS - 1 * STEP_MS).toISOString(),
  pre_extension_start: new Date(TICK_MS - 3 * STEP_MS).toISOString(),
  pre_extension_end: new Date(TICK_MS - 1 * STEP_MS).toISOString(),
  cumulative_return_pre_extension: '3.03',
  cumulative_return_extended: '9.2727',
  candle_count: 5,
  search_cap_intervals: 96,
  no_configured_move: false,
  candle_coverage_status: 'FULL',
  source_call_ids: ['call-ohlcv'],
});

function acquisitionFixture(
  callId: string,
  template: string,
  seed: string,
): GraphInput['acquisitions'][number] {
  return {
    call_id: callId,
    run_id: '',
    endpoint_template: template,
    sanitized_params: {},
    request_started_at: TICK,
    request_completed_at: TICK,
    http_status: 200,
    attempts: 1,
    data_as_of: TICK,
    raw_sha256: rawHash(new TextEncoder().encode(`raw:${seed}`)),
    response_bytes: 128,
    schema_version: '1',
    truncated: false,
    created_at: TICK,
  };
}

const ACQUISITIONS = [
  acquisitionFixture('call-markets', '/coins/markets?vs_currency=usd', 'markets'),
  acquisitionFixture('call-pool', '/onchain/networks/solana/pools/{pool}', 'pool'),
  acquisitionFixture('call-ohlcv', '/onchain/networks/solana/pools/{pool}/ohlcv/minute', 'ohlcv'),
];

function freshnessFixture(): PublishFreshness[] {
  const tick = new Date(TICK);
  return [
    assessFreshness('market_24h', '2026-12-06T12:14:00Z', tick, CONFIG.freshness_limits),
    assessFreshness('pool_trade', null, tick, CONFIG.freshness_limits),
    {
      ...assessCandleFreshness(CLOSES[CLOSES.length - 1]!.closeTimeMs, tick),
      acquisition_at: null,
      requested_rows: 99,
      returned_rows: CLOSES.length,
      ineligible_rows: 0,
      eligible_rows: CLOSES.length,
      prior_close_time: new Date(CLOSES[0]!.closeTimeMs).toISOString(),
      contiguity_result: 'CONTIGUOUS',
    },
  ];
}

function graphInput(
  runId: string,
  options: { move: boolean; hardFailure?: TerminalFailureCode },
): GraphInput {
  return {
    runId,
    tickTime: new Date(TICK),
    config: CONFIG,
    acquisitions: ACQUISITIONS,
    move:
      options.move === true
        ? {
            status: 'MOVE',
            interval: MOVE_INTERVAL,
            eligibleCloses: CLOSES.length,
            returnIntervals: 4,
          }
        : {
            status: 'NO_CONFIGURED_MOVE',
            interval: null,
            eligibleCloses: CLOSES.length,
            returnIntervals: 0,
          },
    coverage: null,
    chainFacts: [],
    freshness: freshnessFixture().map((row) => ({
      ...row,
      acquisition_at: row.acquisition_at ?? CANDLE_ACQUIRED_AT,
    })),
    liquidityPrior: null,
    news: [],
    insights: [],
    categoryContext: [],
    globalContext: [],
    trending: null,
    topMovers: null,
    hardFailure: options.hardFailure ?? null,
  };
}

const CANDLE_ACQUIRED_AT = '2026-12-06T12:14:41.000Z';

/** TerminalFailure exists only as a zod enum in entities; its member type is derived. */
type TerminalFailureCode = Exclude<Run['terminal_failure'], undefined>;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-delivery-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function openTestDb(name: string): Promise<DbClient> {
  const db = await openDb({ url: `file:${join(workDir, name)}` });
  await migrate(db);
  return db;
}

interface PublishedFixture {
  result: PublishResult;
  noteHash: string;
  runHash: string;
}

/**
 * Publishes one run through the real publisher and mirrors the pipeline's
 * run-row updates (PUBLISHED writes the hashes; COMPLETED writes the
 * terminal fields). `graphOverride` lets a test publish a hostile graph —
 * exactly what the immutable serving rows would hold if a provider value
 * carried forbidden language.
 */
async function publishedRun(
  db: DbClient,
  runId: string,
  options: {
    move: boolean;
    hardFailure?: TerminalFailureCode;
    mode?: 'LIVE' | 'REPLAY';
    graphOverride?: (graph: EvidenceGraph) => EvidenceGraph;
  },
): Promise<PublishedFixture> {
  const mode = options.mode ?? 'LIVE';
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, stage, lifecycle,
            stage_timestamps, started_at, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, ?, 'production', 'NARRATED', 'RUNNING', ?, ?, ?, ?)`,
    args: [
      runId,
      `tracewhy:v1:jup:${TICK}`,
      TICK,
      `idem:${runId}`,
      CONFIG.config_hash,
      mode,
      JSON.stringify({ NARRATED: TICK }),
      TICK,
      TICK,
      TICK,
    ],
  });
  for (const acquisition of ACQUISITIONS) {
    await db.execute({
      sql: `INSERT INTO acquisitions (
              call_id, run_id, endpoint_template, sanitized_params,
              request_started_at, request_completed_at, http_status, attempts,
              data_as_of, raw_sha256, response_bytes, schema_version, truncated, created_at
            )
            VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      args: [
        `${runId}-${acquisition.call_id}`,
        runId,
        acquisition.endpoint_template,
        acquisition.request_started_at,
        acquisition.request_completed_at ?? null,
        acquisition.http_status ?? null,
        acquisition.attempts,
        acquisition.data_as_of,
        acquisition.raw_sha256 ?? null,
        acquisition.response_bytes ?? null,
        acquisition.schema_version ?? null,
        acquisition.created_at,
      ],
    });
  }
  await db.execute({
    sql: `INSERT INTO scheduler_state (
            state_id, config_hash, next_due_tick,
            duplicate_suppressed_count, restart_recovery_count,
            replay_count, duplicate_publication_count, schema_version, updated_at
          )
          VALUES (1, ?, ?, 0, 0, 0, 0, 'v1', ?)`,
    args: [CONFIG.config_hash, TICK, TICK],
  });

  const built = buildGraph(
    graphInput(runId, { move: options.move, hardFailure: options.hardFailure }),
  );
  const graph =
    options.graphOverride === undefined ? built.graph : options.graphOverride(built.graph);
  const sufficiency = graph.sufficiency;
  const plan = planFallbackSentencePlan(graph, sufficiency);
  const note = renderNote(plan, graph, sufficiency);
  const clock = new FakeClock(TICK);
  const result = await publishRun(db, {
    runId,
    graph,
    note,
    validationReport: { ok: true, violations: [] },
    previousPublicationHash: null,
    clock,
    identity: {
      coinId: CONFIG.coin_id,
      mint: CONFIG.mint,
      network: CONFIG.network,
      pool: CONFIG.pool,
      dexFamily: CONFIG.dex_family,
      checks: [
        {
          name: 'identity_resolution',
          expected: 'resolved against the pre-registered target',
          observed: 'fixture',
          pass: true,
        },
      ],
      sourceCallIds: [],
    },
    freshness: freshnessFixture().map((row) => ({
      ...row,
      acquisition_at: row.acquisition_at ?? CANDLE_ACQUIRED_AT,
    })),
    candleAcquiredAt: CANDLE_ACQUIRED_AT,
    candleCloses: CLOSES,
    p95PoolTradeSeconds: CONFIG.freshness_limits.pool_trade.p95_seconds,
  });

  const terminal = options.hardFailure ?? null;
  await db.execute({
    sql: `UPDATE runs SET lifecycle = ?, terminal_failure = ?, sufficiency_verdict = ?,
          narration_status = 'FALLBACK', completed_at = ?, updated_at = ? WHERE run_id = ?`,
    args: [
      terminal === null ? 'SUCCEEDED' : 'FAILED',
      terminal,
      terminal === null ? sufficiency.verdict : 'NOT_EVALUATED',
      TICK,
      TICK,
      runId,
    ],
  });
  return { result, noteHash: result.noteHash, runHash: result.runHash };
}

/** A scripted deliverer: each call consumes the next entry (last repeats). */
function scriptedDeliverer(
  script: Array<DeliverOutcome | Error>,
  sent: Array<{ text: string }>,
): { deliverer: Deliverer; state: { calls: number } } {
  const state = { calls: 0 };
  const deliverer: Deliverer = {
    async deliver(message) {
      const step = script[Math.min(state.calls, script.length - 1)]!;
      state.calls += 1;
      if (step instanceof Error) throw step;
      sent.push({ text: message.text });
      return step;
    },
  };
  return { deliverer, state };
}

function defaultClock(atMs: number): Clock {
  return new FakeClock(new Date(atMs).toISOString());
}

async function enqueue(
  db: DbClient,
  runId: string,
  atMs: number,
  permalinkBase: string | null = BASE,
): Promise<{ enqueued: boolean }> {
  const publication = await readPublicationOfRecord(db, runId);
  expect(publication).not.toBeNull();
  return enqueueDelivery(db, publication!, defaultClock(atMs), { permalinkBase });
}

async function process(
  db: DbClient,
  atMs: number,
  deliverer: Deliverer,
  maxAttempts = 3,
): Promise<ProcessSummary> {
  return processPendingDeliveries(db, {
    clock: defaultClock(atMs),
    deliverer,
    maxAttempts,
    backoffSeconds: [60, 300],
  });
}

interface DeliveryRow {
  delivery_id: string;
  run_id: string;
  channel: string;
  delivery_status: string;
  attempts: number;
  next_attempt_at: string | null;
  terminal_at: string | null;
  failure_reason: string | null;
  permalink: string | null;
  run_hash_short: string | null;
  note_hash_short: string | null;
}

async function deliveryRow(db: DbClient, runId: string): Promise<DeliveryRow | null> {
  const result = await db.execute({
    sql: `SELECT delivery_id, run_id, channel, delivery_status, attempts, next_attempt_at,
          terminal_at, failure_reason, permalink, run_hash_short, note_hash_short
          FROM deliveries WHERE run_id = ?`,
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    delivery_id: String(row.delivery_id),
    run_id: String(row.run_id),
    channel: String(row.channel),
    delivery_status: String(row.delivery_status),
    attempts: Number(row.attempts),
    next_attempt_at: row.next_attempt_at === null ? null : String(row.next_attempt_at),
    terminal_at: row.terminal_at === null ? null : String(row.terminal_at),
    failure_reason: row.failure_reason === null ? null : String(row.failure_reason),
    permalink: row.permalink === null ? null : String(row.permalink),
    run_hash_short: row.run_hash_short === null ? null : String(row.run_hash_short),
    note_hash_short: row.note_hash_short === null ? null : String(row.note_hash_short),
  };
}

interface Projection {
  run_id: string;
  delivery_status: string;
  channel: string | null;
  attempts: number;
  next_attempt_at: string | null;
  terminal_at: string | null;
  failure_reason: string | null;
  permalink: string | null;
}

async function deliveryProjection(db: DbClient, runId: string): Promise<Projection | null> {
  const result = await db.execute({
    sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'delivery'`,
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) return null;
  return JSON.parse(new TextDecoder().decode(bytesOf(row.bytes))) as Projection;
}

/** The byte snapshot of everything delivery must never touch (§22). */
async function coreSnapshot(db: DbClient, runId: string): Promise<string> {
  const runs = await db.execute({ sql: 'SELECT * FROM runs WHERE run_id = ?', args: [runId] });
  const publications = await db.execute('SELECT * FROM publications');
  const artifacts = await db.execute(
    'SELECT sha256, bytes, content_type, visibility, created_at FROM artifacts ORDER BY sha256',
  );
  const immutableServing = await db.execute(
    `SELECT run_id, artifact_kind, bytes, sha256, updated_at FROM public_artifacts
     WHERE artifact_kind <> 'delivery' ORDER BY run_id, artifact_kind`,
  );
  return JSON.stringify([runs.rows, publications.rows, artifacts.rows, immutableServing.rows]);
}

const EMOJI_RANGE = /[\u{1F300}-\u{1FAFF}]/u;
const ATTRIBUTION_STRINGS = ['CoinGecko', 'GeckoTerminal', 'powered by', 'provided by'];
const FORBIDDEN_CAUSAL = [
  'caused',
  'drove',
  'led to',
  'because of',
  'responsible for',
  'the reason',
  'proves',
  'confirms',
  'demonstrates causation',
];

/**
 * The published manifest's sufficiency verdict — the push's verdict token.
 * The fixture run carries INSUFFICIENT_EVIDENCE (its graph holds a move
 * interval but no chain/market evidence by design), which is itself a
 * qualifying §22 push: the token is whatever verdict the manifest holds.
 */
async function manifestVerdict(db: DbClient, runId: string): Promise<string> {
  const result = await db.execute({
    sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'manifest'`,
    args: [runId],
  });
  const manifest = JSON.parse(new TextDecoder().decode(bytesOf(result.rows[0]!['bytes']))) as {
    sufficiency_verdict: string;
  };
  return manifest.sufficiency_verdict;
}

/** Serving/artifact cells arrive as byte blobs; same pattern as publish.ts. */
function bytesOf(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

/** Sent texts collected across the suite; the hygiene test scans them all. */
const sentTexts: Array<{ text: string }> = [];

// ---------------------------------------------------------------------------
// Qualification (§22: quiet ticks and replays send nothing)
// ---------------------------------------------------------------------------

describe('delivery worker', () => {
  it('move run → exactly one PENDING → SENT', async () => {
    const db = await openTestDb('move.db');
    try {
      const runId = 'run-move-44';
      const fixture = await publishedRun(db, runId, { move: true });
      const atMs = TICK_MS + 5_000;
      const first = await enqueue(db, runId, atMs);
      expect(first.enqueued).toBe(true);
      // Idempotent: a second enqueue for the published run adds no row.
      const second = await enqueue(db, runId, atMs + 1_000);
      expect(second.enqueued).toBe(false);

      const row = await deliveryRow(db, runId);
      expect(row).toMatchObject({
        run_id: runId,
        channel: 'TELEGRAM',
        delivery_status: 'PENDING',
        attempts: 0,
        next_attempt_at: new Date(atMs).toISOString(),
        terminal_at: null,
        failure_reason: null,
        permalink: `${BASE}/runs/${runId}`,
        run_hash_short: fixture.runHash.slice(0, 12),
        note_hash_short: fixture.noteHash.slice(0, 12),
      });
      // The mutable projection exists from enqueue (PENDING).
      const pendingProjection = await deliveryProjection(db, runId);
      expect(pendingProjection).toMatchObject({
        run_id: runId,
        delivery_status: 'PENDING',
        channel: 'TELEGRAM',
        attempts: 0,
      });

      const { deliverer, state } = scriptedDeliverer([{ ok: true }], sentTexts);
      const summary = await process(db, atMs + 2_000, deliverer);
      expect(summary).toEqual({ scanned: 1, sent: 1, retried: 0, failed: 0 });
      expect(state.calls).toBe(1);

      const sent = await deliveryRow(db, runId);
      expect(sent).toMatchObject({
        delivery_status: 'SENT',
        attempts: 1,
        next_attempt_at: null,
        terminal_at: new Date(atMs + 2_000).toISOString(),
        failure_reason: null,
      });
      const projection = await deliveryProjection(db, runId);
      expect(projection).toMatchObject({
        delivery_status: 'SENT',
        attempts: 1,
        terminal_at: sent?.terminal_at,
      });

      // §22 push structure: verdict token, one template sentence, run ID,
      // note-hash short form, permalink.
      const text = sentTexts[sentTexts.length - 1]!.text;
      expect(text.split('\n')[0]).toBe(await manifestVerdict(db, runId));
      expect(text).toContain(`Run ${runId}`);
      expect(text).toContain(fixture.noteHash.slice(0, 12));
      expect(text).toContain(`${BASE}/runs/${runId}`);
      expect(text).toContain('moved');
    } finally {
      await db.close();
    }
  });

  it('quiet run → no row', async () => {
    const db = await openTestDb('quiet.db');
    try {
      const runId = 'run-quiet-44';
      await publishedRun(db, runId, { move: false });
      const outcome = await enqueue(db, runId, TICK_MS + 5_000);
      expect(outcome.enqueued).toBe(false);
      expect(await deliveryRow(db, runId)).toBeNull();
      // No projection either: the run serves its deterministic NOT_SENT bytes.
      expect(await deliveryProjection(db, runId)).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('replay run → no row', async () => {
    const db = await openTestDb('replay.db');
    try {
      const runId = 'run-replay-44';
      await publishedRun(db, runId, { move: true, mode: 'REPLAY' });
      expect(
        shouldDeliver({ mode: 'REPLAY', moveInterval: MOVE_INTERVAL, terminalFailure: null }),
      ).toBe(false);
      const outcome = await enqueue(db, runId, TICK_MS + 5_000);
      expect(outcome.enqueued).toBe(false);
      expect(await deliveryRow(db, runId)).toBeNull();
    } finally {
      await db.close();
    }
  });

  it('terminal-failure run → one message carrying the non-explanatory status token and no causal verb', async () => {
    const db = await openTestDb('failed.db');
    try {
      const runId = 'run-thin-44';
      await publishedRun(db, runId, { move: false, hardFailure: 'THIN_LIQUIDITY' });
      const atMs = TICK_MS + 5_000;
      await enqueue(db, runId, atMs);

      const { deliverer } = scriptedDeliverer([{ ok: true }], sentTexts);
      const summary = await process(db, atMs + 1_000, deliverer);
      expect(summary.sent).toBe(1);

      const text = sentTexts[sentTexts.length - 1]!.text;
      expect(text.split('\n')[0]).toBe('THIN_LIQUIDITY');
      for (const phrase of FORBIDDEN_CAUSAL) {
        expect(text.toLowerCase()).not.toContain(phrase);
      }
      expect(text).toContain(`Run ${runId}`);
      expect(text).toContain(`${BASE}/runs/${runId}`);
    } finally {
      await db.close();
    }
  });

  it('deliverer throws twice then succeeds → SENT after the [60, 300] backoff ladder', async () => {
    const db = await openTestDb('backoff.db');
    try {
      const runId = 'run-backoff-44';
      await publishedRun(db, runId, { move: true });
      const atMs = TICK_MS + 5_000;
      await enqueue(db, runId, atMs);

      const { deliverer } = scriptedDeliverer(
        [
          new Error('simulated telegram outage'),
          new Error('simulated telegram outage'),
          { ok: true },
        ],
        sentTexts,
      );
      const sentBefore = sentTexts.length;

      // Attempt 1 fails → attempts 1, next due in 60 s.
      const first = await process(db, atMs, deliverer);
      expect(first).toEqual({ scanned: 1, sent: 0, retried: 1, failed: 0 });
      const afterFirst = await deliveryRow(db, runId);
      expect(afterFirst).toMatchObject({
        delivery_status: 'PENDING',
        attempts: 1,
        next_attempt_at: new Date(atMs + 60_000).toISOString(),
        failure_reason: 'simulated telegram outage',
      });
      expect((await deliveryProjection(db, runId))?.next_attempt_at).toBe(
        new Date(atMs + 60_000).toISOString(),
      );

      // Attempt 2 fails → attempts 2, next due in 300 s.
      const second = await process(db, atMs + 60_000, deliverer);
      expect(second).toEqual({ scanned: 1, sent: 0, retried: 1, failed: 0 });
      const afterSecond = await deliveryRow(db, runId);
      expect(afterSecond).toMatchObject({
        delivery_status: 'PENDING',
        attempts: 2,
        next_attempt_at: new Date(atMs + 360_000).toISOString(),
      });

      // Attempt 3 succeeds → SENT, terminal.
      const third = await process(db, atMs + 360_000, deliverer);
      expect(third).toEqual({ scanned: 1, sent: 1, retried: 0, failed: 0 });
      expect(deliverer === undefined ? 0 : (await deliveryRow(db, runId))?.attempts).toBe(3);
      const finalRow = await deliveryRow(db, runId);
      expect(finalRow).toMatchObject({
        delivery_status: 'SENT',
        attempts: 3,
        next_attempt_at: null,
        terminal_at: new Date(atMs + 360_000).toISOString(),
        failure_reason: null,
      });
      expect(sentTexts.length - sentBefore).toBe(1);
      expect(sentTexts[sentTexts.length - 1]!.text.split('\n')[0]).toBe(
        await manifestVerdict(db, runId),
      );
    } finally {
      await db.close();
    }
  });

  it('three failures → FAILED, no further attempts, run/publication rows byte-identical before and after', async () => {
    const db = await openTestDb('exhausted.db');
    try {
      const runId = 'run-exhausted-44';
      await publishedRun(db, runId, { move: true });
      const atMs = TICK_MS + 5_000;
      await enqueue(db, runId, atMs);
      const before = await coreSnapshot(db, runId);

      const { deliverer, state } = scriptedDeliverer(
        [new Error('simulated telegram outage')],
        sentTexts,
      );
      await process(db, atMs, deliverer);
      await process(db, atMs + 60_000, deliverer);
      const third = await process(db, atMs + 360_000, deliverer);
      expect(third).toEqual({ scanned: 1, sent: 0, retried: 0, failed: 1 });
      expect(state.calls).toBe(3);

      const row = await deliveryRow(db, runId);
      expect(row).toMatchObject({
        delivery_status: 'FAILED',
        attempts: 3,
        next_attempt_at: null,
        terminal_at: new Date(atMs + 360_000).toISOString(),
        failure_reason: 'simulated telegram outage',
      });
      expect((await deliveryProjection(db, runId))?.delivery_status).toBe('FAILED');

      // The exhausted row is never attempted again.
      const later = await process(db, atMs + 3_600_000, deliverer);
      expect(later).toEqual({ scanned: 0, sent: 0, retried: 0, failed: 0 });
      expect(state.calls).toBe(3);

      expect(await coreSnapshot(db, runId)).toBe(before);
    } finally {
      await db.close();
    }
  });

  it('push text failing validation → minimal template sent', async () => {
    const db = await openTestDb('hostile.db');
    try {
      const runId = 'run-hostile-44';
      // A provider-controlled graph value carries forbidden causal language:
      // the push template interpolates it, the shared validator rejects the
      // whole text, and only the deterministic minimal template may be sent.
      await publishedRun(db, runId, {
        move: true,
        graphOverride: (graph) => ({
          ...graph,
          observations: graph.observations.map((observation) =>
            observation.subject === 'move:cumulative_return_extended_pct'
              ? { ...observation, value: '9.2727 led to the move' }
              : observation,
          ),
        }),
      });
      const atMs = TICK_MS + 5_000;
      await enqueue(db, runId, atMs);

      const { deliverer } = scriptedDeliverer([{ ok: true }], sentTexts);
      const summary = await process(db, atMs + 1_000, deliverer);
      expect(summary.sent).toBe(1);

      const text = sentTexts[sentTexts.length - 1]!.text;
      // Verdict token + run ID + link only; no sentence survived validation.
      expect(text).toBe(`${await manifestVerdict(db, runId)}\nRun ${runId}\n${BASE}/runs/${runId}`);
      expect(text.toLowerCase()).not.toContain('led to');
    } finally {
      await db.close();
    }
  });

  it('no emojis (U+1F300–U+1FAFF absent) and no attribution string in any sent text', async () => {
    expect(sentTexts.length).toBeGreaterThanOrEqual(4);
    for (const { text } of sentTexts) {
      expect(EMOJI_RANGE.test(text)).toBe(false);
      for (const attribution of ATTRIBUTION_STRINGS) {
        expect(text).not.toContain(attribution);
      }
    }
  });

  it('the token substring never appears in any recorded error', async () => {
    // The real deliverer is the sanitizer of record (§22): request errors and
    // thrown network failures lose the token substring before they are
    // returned for storage.
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const okFetch: FetchLike = async (url, init) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const deliverer = createDeliverer({
      botToken: BOT_TOKEN,
      chatId: 'CHAT456',
      fetchImpl: okFetch,
    });
    const outcome = await deliverer.deliver({ text: 'hello' });
    expect(outcome).toEqual({ ok: true });
    expect(seen[0]!.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);
    expect(JSON.parse(String(seen[0]!.init?.body))).toEqual({
      chat_id: 'CHAT456',
      text: 'hello',
      link_preview_options: { is_disabled: true },
    });

    const echoBody: FetchLike = async () =>
      new Response(
        JSON.stringify({
          ok: false,
          description: `Bad Request: chat not found for bot ${BOT_TOKEN}`,
        }),
        { status: 400 },
      );
    const failing = createDeliverer({
      botToken: BOT_TOKEN,
      chatId: 'CHAT456',
      fetchImpl: echoBody,
    });
    const failed = await failing.deliver({ text: 'hello' });
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.error.includes(BOT_TOKEN)).toBe(false);

    const throwsUrl: FetchLike = async (url) => {
      throw new Error(`connect ECONNREFUSED ${String(url)}`);
    };
    const throwing = createDeliverer({
      botToken: BOT_TOKEN,
      chatId: 'CHAT456',
      fetchImpl: throwsUrl,
    });
    const thrown = await throwing.deliver({ text: 'hello' });
    expect(thrown.ok).toBe(false);
    if (!thrown.ok) expect(thrown.error.includes(BOT_TOKEN)).toBe(false);

    // Worker-level: the recorded failure_reason and the mutable projection
    // carry only the deliverer's sanitized output — never the token.
    const db = await openTestDb('token.db');
    try {
      const runId = 'run-token-44';
      await publishedRun(db, runId, { move: true });
      const atMs = TICK_MS + 5_000;
      await enqueue(db, runId, atMs);
      const laneDeliverer = createDeliverer({
        botToken: BOT_TOKEN,
        chatId: 'CHAT456',
        fetchImpl: throwsUrl,
      });
      const summary = await process(db, atMs + 1_000, laneDeliverer);
      expect(summary.retried).toBe(1);

      const row = await deliveryRow(db, runId);
      expect(row?.failure_reason).not.toBeNull();
      expect(row?.failure_reason?.includes(BOT_TOKEN)).toBe(false);
      const projectionBytes = await db.execute({
        sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'delivery'`,
        args: [runId],
      });
      const projected = new TextDecoder().decode(bytesOf(projectionBytes.rows[0]!['bytes']));
      expect(projected.includes(BOT_TOKEN)).toBe(false);
    } finally {
      await db.close();
    }
  });

  it('delivery fixtures appended to FIXTURE_INDEX and total still ≥ 48', () => {
    const deliveryEntries = FIXTURE_INDEX.filter((entry) => entry.layer === 'delivery');
    expect(deliveryEntries.length).toBeGreaterThanOrEqual(1);
    for (const entry of deliveryEntries) {
      expect(entry.id.startsWith('delivery/')).toBe(true);
      expect(entry.specRef.length).toBeGreaterThan(0);
    }
    expect(FIXTURE_INDEX.length).toBeGreaterThanOrEqual(48);
    expect(TerminalFailure.options).toContain('THIN_LIQUIDITY');
  });

  it('buildPushText throws on an invariant-broken graph (move verdict without an interval)', () => {
    // Guarded loudly: enqueue gates on shouldDeliver, so this shape cannot be
    // produced by the worker itself.
    const artifacts = {
      manifest: { note_hash: 'a'.repeat(64), sufficiency_verdict: 'CONTEXT_SUFFICIENT' },
      graph: { events: [], moveInterval: null },
      terminalFailure: null,
      permalink: `${BASE}/runs/run-x`,
    } as unknown as PushArtifacts;
    expect(() => buildPushText({ runId: 'run-x' }, artifacts)).toThrow();
  });
});
