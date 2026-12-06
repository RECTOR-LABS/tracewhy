/**
 * Task 37 tests — atomic publication (SPEC-BE §4 Publish, §15 hash layers,
 * §17/§18 serving projection).
 *
 * Every scenario drives the real `publishRun` over a migrated SQLite file:
 * one transaction writes the content-addressed canonical bytes, the serving
 * projection and the publication row; a second publication for the same run
 * is rejected through the duplicate disposition with the scheduler counter
 * incremented. The sparkline is publisher-generated SVG from recorded closes
 * (SPEC-FE §1.3) — no chart runtime anywhere.
 */

import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canonicalHash, canonicalJson, rawHash } from '../canonical';
import { migrate, openDb, type DbClient } from '../db/client';
import { loadTargetConfig } from '../../config/target';
import type { MoveInterval, Note } from '../entities';
import { MoveIntervalSchema } from '../entities';
import { buildGraph, type EvidenceGraph, type GraphInput } from '../graph/graph';
import { assessCandleFreshness, assessFreshness } from '../freshness';
import { planFallbackSentencePlan, renderNote } from '../notes/library';
import { FakeClock } from '../scheduler/clock';
import {
  DuplicatePublicationError,
  publishRun,
  verifyPublication,
  type PublishCandle,
  type PublishFreshness,
  type PublishRunInput,
} from './publish';

const TICK = '2026-12-06T12:15:00.000Z';
const TICK_MS = Date.parse(TICK);
const STEP_MS = 15 * 60 * 1000;
const CONFIG = loadTargetConfig('production');

/** The five recorded closes of the §20 canonical case, chronological. */
const CLOSES: PublishCandle[] = [
  { closeTimeMs: TICK_MS - 5 * STEP_MS, close: '1.0' },
  { closeTimeMs: TICK_MS - 4 * STEP_MS, close: '1.0' },
  { closeTimeMs: TICK_MS - 3 * STEP_MS, close: '1.03' },
  { closeTimeMs: TICK_MS - 2 * STEP_MS, close: '1.0609' },
  { closeTimeMs: TICK_MS - 1 * STEP_MS, close: '1.092727' },
];

const MOVE_INTERVAL: MoveInterval = MoveIntervalSchema.parse({
  classifier_version: 'publish-fixture',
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

function acquisitionFixture(callId: string, template: string, seed: string): GraphInput['acquisitions'][number] {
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
    raw_sha256: createHash('sha256').update(`raw:${seed}`).digest('hex'),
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

/**
 * Freshness exactly as the freshness module returns it: the candle summary
 * row leaves `acquisition_at` null (the Task 26 review carry) — the
 * publisher must complete it with the candle request's acquisition instant
 * before manifest validation.
 */
function freshnessFixture(options: { nullCloseBranch?: boolean } = {}): PublishFreshness[] {
  const tick = new Date(TICK);
  const rows: PublishFreshness[] = [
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
  if (options.nullCloseBranch === true) {
    rows.push({
      ...assessCandleFreshness(null, tick),
      acquisition_at: null,
      requested_rows: 99,
      returned_rows: CLOSES.length,
      ineligible_rows: 0,
      eligible_rows: 0,
      contiguity_result: 'INSUFFICIENT',
    });
  }
  return rows;
}

function graphInput(runId: string, options: { move: boolean; nullCloseBranch?: boolean }): GraphInput {
  return {
    runId,
    tickTime: new Date(TICK),
    config: CONFIG,
    acquisitions: ACQUISITIONS,
    move:
      options.move === true
        ? { status: 'MOVE', interval: MOVE_INTERVAL, eligibleCloses: CLOSES.length, returnIntervals: 4 }
        : { status: 'NO_CONFIGURED_MOVE', interval: null, eligibleCloses: CLOSES.length, returnIntervals: 0 },
    coverage: null,
    chainFacts: [],
    // The graph builder sees the freshness module's rows with their
    // acquisition instants completed (the pipeline completes candle rows at
    // acquisition); the publisher receives the raw nullable rows and owns
    // the completion before manifest validation.
    freshness: freshnessFixture({ nullCloseBranch: options.nullCloseBranch }).map((row) => ({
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
    hardFailure: null,
  };
}

/** The fixture bundle for one run: graph, its placeholder-pinned hash, note. */
function fixtureFor(runId: string, options: { move: boolean; nullCloseBranch?: boolean }): PublishFixture {
  const built = buildGraph(graphInput(runId, options));
  const sufficiency = built.graph.sufficiency;
  const plan = planFallbackSentencePlan(built.graph, sufficiency);
  return { graph: built.graph, graphHash: built.graphHash, note: renderNote(plan, built.graph, sufficiency) };
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-publish-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function openTestDb(name: string): Promise<DbClient> {
  const db = await openDb({ url: `file:${join(workDir, name)}` });
  await migrate(db);
  return db;
}

async function seedRun(db: DbClient, runId: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, stage, lifecycle,
            stage_timestamps, started_at, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, 'LIVE', 'production', 'NARRATED', 'RUNNING',
                  ?, ?, ?, ?)`,
    args: [
      runId,
      `tracewhy:v1:jup:${TICK}`,
      TICK,
      `idem:${runId}`,
      CONFIG.config_hash,
      canonicalJson({ NARRATED: TICK }),
      TICK,
      TICK,
      TICK,
    ],
  });
}

async function seedAcquisitions(db: DbClient, runId: string): Promise<void> {
  for (const acquisition of ACQUISITIONS) {
    await db.execute({
      sql: `INSERT INTO acquisitions (
              call_id, run_id, endpoint_template, sanitized_params,
              request_started_at, request_completed_at, http_status, attempts,
              data_as_of, raw_sha256, response_bytes, schema_version, truncated, created_at
            )
            VALUES (?, ?, ?, '{}', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      args: [
        acquisition.call_id.replace('call-', `call-${runId}-`),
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
}

async function seedSchedulerState(db: DbClient): Promise<void> {
  await db.execute({
    sql: `INSERT INTO scheduler_state (
            state_id, config_hash, next_due_tick,
            duplicate_suppressed_count, restart_recovery_count,
            replay_count, duplicate_publication_count, schema_version, updated_at
          )
          VALUES (1, ?, ?, 0, 0, 0, 0, 'v1', ?)`,
    args: [CONFIG.config_hash, TICK, TICK],
  });
}

async function seedPrivateBody(db: DbClient, bytes: Uint8Array): Promise<void> {
  await db.execute({
    sql: `INSERT INTO artifacts (sha256, bytes, content_type, visibility, created_at)
          VALUES (?, ?, 'application/json', 'private', ?)
          ON CONFLICT (sha256) DO NOTHING`,
    args: [rawHash(bytes), bytes, TICK],
  });
}

const CANDLE_ACQUIRED_AT = '2026-12-06T12:14:41.000Z';

type PublishFixture = { graph: EvidenceGraph; graphHash: string; note: Note };

function inputFor(
  runId: string,
  fixture: PublishFixture,
  overrides: {
    previousPublicationHash?: string | null;
    candleCloses?: PublishCandle[];
  } = {},
): PublishRunInput {
  return {
    runId,
    graph: fixture.graph,
    note: fixture.note,
    validationReport: fixture.note.validation_report,
    previousPublicationHash: overrides.previousPublicationHash ?? null,
    clock: new FakeClock(TICK),
    identity: {
      coinId: CONFIG.coin_id,
      mint: CONFIG.mint,
      network: CONFIG.network,
      pool: CONFIG.pool,
      dexFamily: CONFIG.dex_family,
      checks: [
        {
          name: 'pool_program_owner',
          expected: CONFIG.expected_owners.pool_program,
          observed: CONFIG.expected_owners.pool_program,
          pass: true,
        },
      ],
      sourceCallIds: [`call-${runId}-call-markets`],
    },
    freshness: freshnessFixture({ nullCloseBranch: true }),
    candleAcquiredAt: CANDLE_ACQUIRED_AT,
    candleCloses: overrides.candleCloses ?? CLOSES,
    p95PoolTradeSeconds: CONFIG.freshness_limits.pool_trade.p95_seconds,
  };
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

async function publicArtifactRows(db: DbClient, runId: string): Promise<Array<Record<string, unknown>>> {
  const result = await db.execute({
    sql: 'SELECT artifact_kind, bytes, sha256 FROM public_artifacts WHERE run_id = ? ORDER BY artifact_kind',
    args: [runId],
  });
  return result.rows as Array<Record<string, unknown>>;
}

async function publicationRow(db: DbClient, runId: string): Promise<Record<string, unknown>> {
  const result = await db.execute({
    sql: 'SELECT * FROM publications WHERE published_run_id = ?',
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) throw new Error(`publication row missing for ${runId}`);
  return row as Record<string, unknown>;
}

function decoded(row: Record<string, unknown>): string {
  return new TextDecoder().decode(asBytes(row.bytes));
}

// ---------------------------------------------------------------------------
// The publication transaction
// ---------------------------------------------------------------------------

describe('publishRun', () => {
  it('two publications for the same run/tick → second rejected, exactly one row, counter incremented', async () => {
    const runId = 'run-dup';
    const db = await openTestDb('duplicate.sqlite');
    await seedRun(db, runId);
    await seedAcquisitions(db, runId);
    await seedSchedulerState(db);
    const fixture = fixtureFor(runId, { move: true });

    const first = await publishRun(db, inputFor(runId, fixture));
    expect(first.publishedRunId).toBe(runId);
    expect(first.publicationHash).toMatch(/^[0-9a-f]{64}$/);

    const attempted = inputFor(runId, fixture);
    await expect(publishRun(db, attempted)).rejects.toBeInstanceOf(DuplicatePublicationError);
    const caught = await publishRun(db, attempted).catch((error: unknown) => error as DuplicatePublicationError);
    expect(caught.publicationHash).toBe(first.publicationHash);
    expect(caught.runHash).toBe(first.runHash);

    const count = await db.execute({ sql: 'SELECT COUNT(*) AS n FROM publications', args: [] });
    expect(Number(count.rows[0]?.n)).toBe(1);
    const counter = await db.execute({
      sql: 'SELECT duplicate_publication_count AS n FROM scheduler_state WHERE state_id = 1',
      args: [],
    });
    expect(Number(counter.rows[0]?.n)).toBe(2);
  });

  it('artifact bytes hash-verified (rawHash(bytes) === stored sha256)', async () => {
    const runId = 'run-bytes';
    const db = await openTestDb('bytes.sqlite');
    await seedRun(db, runId);
    await seedAcquisitions(db, runId);
    const fixture = fixtureFor(runId, { move: true });

    await publishRun(db, inputFor(runId, fixture));

    const originals = await db.execute({
      sql: "SELECT sha256, bytes FROM artifacts WHERE visibility = 'public'",
      args: [],
    });
    expect(originals.rows.length).toBe(4); // manifest, graph, note, validation report
    for (const row of originals.rows) {
      expect(rawHash(asBytes(row.bytes))).toBe(String(row.sha256));
    }
    for (const row of await publicArtifactRows(db, runId)) {
      expect(rawHash(asBytes(row.bytes))).toBe(String(row.sha256));
    }
  });

  it('public_artifacts serving rows are exactly manifest/graph/note (+ sparkline on move runs) — no raw licensed body bytes anywhere', async () => {
    const moveRun = 'run-serving-move';
    const quietRun = 'run-serving-quiet';
    const db = await openTestDb('serving.sqlite');
    for (const runId of [moveRun, quietRun]) {
      await seedRun(db, runId);
      await seedAcquisitions(db, runId);
    }
    // A raw licensed body lives only in the private store.
    const rawBody = new TextEncoder().encode('{"licensed":"raw provider body — never served"}');
    await seedPrivateBody(db, rawBody);

    await publishRun(db, inputFor(moveRun, fixtureFor(moveRun, { move: true })));
    await publishRun(db, inputFor(quietRun, fixtureFor(quietRun, { move: false }), { candleCloses: [] }));

    const moveKinds = (await publicArtifactRows(db, moveRun)).map((row) => String(row.artifact_kind));
    expect(moveKinds).toEqual(['graph', 'manifest', 'note', 'sparkline']);
    const quietKinds = (await publicArtifactRows(db, quietRun)).map((row) => String(row.artifact_kind));
    expect(quietKinds).toEqual(['graph', 'manifest', 'note']);

    for (const runId of [moveRun, quietRun]) {
      for (const row of await publicArtifactRows(db, runId)) {
        expect(decoded(row)).not.toContain('raw provider body');
      }
    }
    // The private store keeps the raw body for replay (never for serving).
    const privateRows = await db.execute({
      sql: "SELECT COUNT(*) AS n FROM artifacts WHERE visibility = 'private'",
      args: [],
    });
    expect(Number(privateRows.rows[0]?.n)).toBe(1);
  });

  it('hash chain: second run\'s previous_publication_hash equals first run\'s publicationHash', async () => {
    const runA = 'run-chain-a';
    const runB = 'run-chain-b';
    const db = await openTestDb('chain.sqlite');
    for (const runId of [runA, runB]) {
      await seedRun(db, runId);
      await seedAcquisitions(db, runId);
    }

    const first = await publishRun(db, inputFor(runA, fixtureFor(runA, { move: false }), { candleCloses: [] }));
    const second = await publishRun(
      db,
      inputFor(runB, fixtureFor(runB, { move: false }), {
        previousPublicationHash: first.publicationHash,
        candleCloses: [],
      }),
    );

    const rowB = await publicationRow(db, runB);
    expect(rowB.previous_publication_hash).toBe(first.publicationHash);
    expect(rowB.publication_hash).toBe(second.publicationHash);
    expect(await verifyPublication(db, runB)).toEqual({ ok: true });
  });

  it('publicationHash equals canonicalHash(manifest) and recomputes from served manifest bytes', async () => {
    const runId = 'run-recompute';
    const db = await openTestDb('recompute.sqlite');
    await seedRun(db, runId);
    await seedAcquisitions(db, runId);
    const fixture = fixtureFor(runId, { move: true });

    const result = await publishRun(db, inputFor(runId, fixture));

    const stored = await publicationRow(db, runId);
    expect(stored.publication_hash).toBe(result.publicationHash);
    const manifestRow = (await publicArtifactRows(db, runId)).find((row) => row.artifact_kind === 'manifest');
    expect(manifestRow).toBeDefined();
    const served = JSON.parse(decoded(manifestRow!)) as Record<string, unknown>;
    expect(canonicalHash(served)).toBe(result.publicationHash);
    expect(served.run_hash).toBe(result.runHash);
    const storedKeys = served.stored_keys as Record<string, string>;
    expect(storedKeys.graph).toBe(rawHash(new TextEncoder().encode(canonicalJson(fixture.graph))));
    expect(storedKeys.note).toBe(rawHash(new TextEncoder().encode(canonicalJson(fixture.note))));
  });

  it('manifest tampering detected by verifyPublication(db, runId)', async () => {
    const runId = 'run-tamper';
    const db = await openTestDb('tamper.sqlite');
    await seedRun(db, runId);
    await seedAcquisitions(db, runId);
    const fixture = fixtureFor(runId, { move: false });

    await publishRun(db, inputFor(runId, fixture, { candleCloses: [] }));
    await expect(verifyPublication(db, runId)).resolves.toEqual({ ok: true });

    const manifestRow = (await publicArtifactRows(db, runId)).find((row) => row.artifact_kind === 'manifest');
    const tampered = new TextEncoder().encode(decoded(manifestRow!).replace('"SUCCEEDED"', '"FAILED"'));
    await db.execute({
      sql: "UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = 'manifest'",
      args: [tampered, rawHash(tampered), runId],
    });

    const verdict = await verifyPublication(db, runId);
    if (verdict.ok) throw new Error('tampered manifest verified clean');
    expect(verdict.reason).toBeDefined();
  });

  it('sparkline written only for move runs, deterministic across two publishes of identical candles, and its axis numerics carry data-fact-id', async () => {
    const runA = 'run-spark-a';
    const runB = 'run-spark-b';
    const quietRun = 'run-spark-quiet';
    const db = await openTestDb('sparkline.sqlite');
    for (const runId of [runA, runB, quietRun]) {
      await seedRun(db, runId);
      await seedAcquisitions(db, runId);
    }

    const fixtureA = fixtureFor(runA, { move: true });
    const resultA = await publishRun(db, inputFor(runA, fixtureA));
    const resultB = await publishRun(db, inputFor(runB, fixtureFor(runB, { move: true })));
    await publishRun(db, inputFor(quietRun, fixtureFor(quietRun, { move: false }), { candleCloses: [] }));

    const sparkA = (await publicArtifactRows(db, runA)).find((row) => row.artifact_kind === 'sparkline');
    const sparkB = (await publicArtifactRows(db, runB)).find((row) => row.artifact_kind === 'sparkline');
    expect(sparkA).toBeDefined();
    const svgA = decoded(sparkA!);
    expect(decoded(sparkB!)).toBe(svgA); // identical candles → identical bytes
    expect(rawHash(asBytes(sparkA!.bytes))).toBe(String(sparkA!.sha256));
    expect((await publicArtifactRows(db, quietRun)).some((row) => row.artifact_kind === 'sparkline')).toBe(false);

    // A plain path polyline from the recorded closes — no script, no runtime.
    expect(svgA).toContain('<polyline');
    expect(svgA).not.toContain('<script');

    // Every axis numeric carries a data-fact-id resolving to a graph fact.
    const factIds = new Set(fixtureA.graph.observations.map((observation) => observation.fact_id));
    const cited = [...svgA.matchAll(/data-fact-id="([^"]+)"/g)].map((match) => match[1]!);
    expect(cited.length).toBeGreaterThan(0);
    for (const id of cited) expect(factIds.has(id)).toBe(true);
    // The move-window return percent is the y-axis numeric of record.
    const returnFact = fixtureA.graph.observations.find((o) => o.subject === 'move:cumulative_return_extended_pct');
    expect(returnFact).toBeDefined();
    expect(svgA).toContain(`${returnFact!.value}%`);
    expect(resultA.publicationHash).not.toBe(resultB.publicationHash); // distinct runs chain separately
  });

  it('completes candle acquisition_at on both branches with the candle request instant before manifest validation', async () => {
    const runId = 'run-acquisition';
    const db = await openTestDb('acquisition.sqlite');
    await seedRun(db, runId);
    await seedAcquisitions(db, runId);
    // The null-close branch fails freshness (missing data, never zero) — the
    // run publishes honestly FAILED while both rows carry the completion.
    const fixture = fixtureFor(runId, { move: true, nullCloseBranch: true });

    const result = await publishRun(db, inputFor(runId, fixture));
    expect(result.publicationHash).toMatch(/^[0-9a-f]{64}$/);

    const manifestRow = (await publicArtifactRows(db, runId)).find((row) => row.artifact_kind === 'manifest');
    const served = JSON.parse(decoded(manifestRow!)) as { freshness: Array<{ field_group: string; acquisition_at: string }> };
    const candleRows = served.freshness.filter((row) => row.field_group === 'candles');
    expect(candleRows.length).toBe(2); // close-known branch and null-close branch
    for (const row of candleRows) {
      expect(row.acquisition_at).toBe(CANDLE_ACQUIRED_AT);
    }
    for (const row of served.freshness) {
      expect(row.acquisition_at).not.toBeNull();
    }
  });
});
