/**
 * Atomic publication (Task 37; SPEC-BE §4 Publish, §15 hash layers, §17/§18).
 *
 * `publishRun` is the one-transaction write that makes a run public:
 * content-addressed canonical bytes of manifest, graph, note and validation
 * report into `artifacts` (`visibility='public'`), their serving copies into
 * `public_artifacts` (kinds `manifest`/`graph`/`note`, plus the
 * publisher-generated sparkline SVG on move runs), and one `publications`
 * row. The raw licensed bodies of record stay `visibility='private'` —
 * serving code never references them.
 *
 * Hash layers (§15): the graph hash is the placeholder-pinned canonical hash
 * (`graphHashOf`); the note hash is the raw hash of the canonical note bytes;
 * the run hash is the canonical hash of run metadata + graph hash +
 * validation report + the manifest sans its self-referential fields;
 * `stored_keys.manifest` is the content key of that keyless manifest;
 * the publication hash is the canonical hash of the final manifest — the
 * manifest never stores its own hash, it chains via the publications row's
 * `previous_publication_hash`.
 *
 * Duplicate publication for a tick is impossible: `publishRun` pre-checks
 * the unique `published_run_id` and rejects a second attempt through the
 * `DUPLICATE_NO_PUBLISH` disposition (scheduler counter incremented), with
 * the constraint itself as the race backstop.
 *
 * Candle freshness assessments leave `acquisition_at` null at the freshness
 * layer (both branches); the publisher completes them with the candle
 * request's acquisition instant before manifest validation (Task 26 review
 * carry) — a null never reaches a published manifest.
 *
 * The sparkline (SPEC-FE §1.3) is deterministic publisher-generated SVG from
 * the recorded closes: a plain polyline, no chart runtime, no script, and
 * every axis numeric wrapped in a `data-fact-id`-carrying `<text>` element
 * resolving to the move-window return fact — no display-time recomputation.
 */

import type { InValue } from '@libsql/client';

import { canonicalHash, canonicalJson, rawHash } from '../canonical';
import type { DbClient } from '../db/client';
import {
  ManifestSchema,
  type FreshnessAssessment,
  type IdentityResolution,
  type Note,
} from '../entities';
import { graphHashOf, type EvidenceGraph } from '../graph/graph';
import policy from '../notes/policy.json';
import type { Clock } from '../scheduler/clock';

/**
 * The Task 34 validation report as published. The publisher hashes it and
 * never interprets it; every violation shape the narration layer produces
 * (narrow `ViolationCode`s included) is assignable.
 */
export type PublishValidationReport = { ok: boolean; violations: Array<{ code: string; detail: string }> };

/** FR-24: RPC evidence is attributed independently of the market feeds. */
export const SOLANA_RPC_ATTRIBUTION =
  'Independent Solana RPC evidence read at finalized commitment (context_slot recorded)';

/** One recorded candle close the sparkline plots (null closes are never plotted). */
export type PublishCandle = { closeTimeMs: number; close: string };

/**
 * Freshness assessments as the freshness layer emits them: candle rows may
 * still carry a null `acquisition_at`; non-candle rows always carry one.
 */
export type PublishFreshness = Omit<FreshnessAssessment, 'acquisition_at'> & { acquisition_at: string | null };

export type PublishRunInput = {
  runId: string;
  graph: EvidenceGraph;
  note: Note;
  validationReport: PublishValidationReport;
  /** The publication hash this run chains from (null for the first run). */
  previousPublicationHash: string | null;
  clock: Clock;
  // -- Run-cycle-owned §15 manifest inputs, not durably reconstructible ----
  identity: IdentityResolution;
  freshness: PublishFreshness[];
  /** The candle request's acquisition instant (completes candle rows). */
  candleAcquiredAt: string;
  /** The recorded closes the sparkline plots (publisher-generated). */
  candleCloses: ReadonlyArray<PublishCandle>;
  p95PoolTradeSeconds: number;
  /**
   * The per-call acquisition metadata the manifest records (sanitized
   * call_id/endpoint/as-of/status/raw hash only). Defaults to the run's own
   * acquisition rows; the replay engine (Task 38) passes the original run's
   * records — the replay consumed exactly those calls' recorded bytes.
   */
  acquisitionMeta?: AcquisitionMeta[];
};

export type PublishResult = {
  publishedRunId: string;
  runHash: string;
  publicationHash: string;
  noteHash: string;
  graphHash: string;
};

/**
 * Thrown when a publication already exists for the run: the attempted
 * duplicate is rejected (`DUPLICATE_NO_PUBLISH`), the scheduler counter is
 * incremented, and the existing hashes ride on the error so a recovering
 * caller continues idempotently with the publication of record.
 */
export class DuplicatePublicationError extends Error {
  readonly publicationHash: string;
  readonly runHash: string;
  readonly noteHash: string;
  readonly graphHash: string;

  constructor(existing: PublicationRow) {
    super('duplicate publication for the run (DUPLICATE_NO_PUBLISH)');
    this.name = 'DuplicatePublicationError';
    this.publicationHash = String(existing.publication_hash);
    this.runHash = String(existing.run_hash);
    this.noteHash = String(existing.note_hash);
    this.graphHash = String(existing.graph_hash);
  }
}

export type PublicationVerification = { ok: true } | { ok: false; reason: string };

// ---------------------------------------------------------------------------
// Manifest assembly
// ---------------------------------------------------------------------------

/**
 * Completes the candle assessments' acquisition instants (Task 26 review
 * carry): both branches leave `acquisition_at` null at the freshness layer;
 * the candle request's acquisition instant completes them here, before
 * manifest validation. A null outside the candle group is an invariant
 * break (non-candle assessments reference a provider or acquisition
 * instant) and fails loudly.
 */
function completeCandleAcquisitionAt(freshness: PublishFreshness[], acquiredAt: string): FreshnessAssessment[] {
  return freshness.map((assessment) => {
    if (assessment.acquisition_at !== null) {
      // The freshness layer guarantees a string reference for non-candle
      // rows; the type system cannot see the null was excluded above.
      return assessment as FreshnessAssessment;
    }
    if (assessment.field_group !== 'candles') {
      throw new Error('publishRun: a non-candle freshness assessment carries no acquisition instant');
    }
    return { ...assessment, acquisition_at: acquiredAt };
  });
}

interface RunRowFields {
  scheduleTick: string;
  scheduledAt: string;
  mode: string;
  profile: string;
  targetConfigHash: string;
  supersedesRunId: string | null;
}

async function readRunRow(db: DbClient, runId: string): Promise<RunRowFields> {
  const result = await db.execute({
    sql: `SELECT schedule_tick, scheduled_at, mode, profile, target_config_hash, supersedes_run_id
          FROM runs WHERE run_id = ?`,
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) throw new Error(`publishRun: unknown run ${runId}`);
  return {
    scheduleTick: String(row.schedule_tick),
    scheduledAt: String(row.scheduled_at),
    mode: String(row.mode),
    profile: String(row.profile),
    targetConfigHash: String(row.target_config_hash),
    supersedesRunId: row.supersedes_run_id === null ? null : String(row.supersedes_run_id),
  };
}

/** Sanitized per-call metadata the manifest records — call_id, endpoint, as-of, status, raw hash. */
export interface AcquisitionMeta {
  callId: string;
  endpoint: string;
  dataAsOf: string | null;
  status: number;
  rawSha256: string;
}

/** The run's recorded acquisition metadata, in persisted row order. */
async function readAcquisitionMeta(db: DbClient, runId: string): Promise<AcquisitionMeta[]> {
  const result = await db.execute({
    sql: `SELECT call_id, endpoint_template, data_as_of, http_status, raw_sha256
          FROM acquisitions WHERE run_id = ? AND raw_sha256 IS NOT NULL ORDER BY rowid`,
    args: [runId],
  });
  return result.rows.map((row) => ({
    callId: String(row.call_id),
    endpoint: String(row.endpoint_template),
    dataAsOf: row.data_as_of === null ? null : String(row.data_as_of),
    status: row.http_status === null ? 0 : Number(row.http_status),
    rawSha256: String(row.raw_sha256),
  }));
}

// ---------------------------------------------------------------------------
// Sparkline (SPEC-FE §1.3: publisher-generated SVG, no chart runtime)
// ---------------------------------------------------------------------------

const SPARKLINE_WIDTH = 720;
const SPARKLINE_HEIGHT = 160;
const SPARKLINE_PAD_X = 8;
const SPARKLINE_TOP = 24;
const SPARKLINE_BOTTOM = 132;

function escapeXml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

/**
 * Renders the deterministic candle-close sparkline. The polyline is
 * decoration drawn from the recorded closes; the only rendered numerics are
 * the axis labels — the move window's bounds and its cumulative return —
 * and each is wrapped in a `data-fact-id`-carrying `<text>` resolving to the
 * move-window return fact, so the SVG keeps hash fidelity (SPEC-FE §1.3).
 */
export function renderSparklineSvg(graph: EvidenceGraph, closes: ReadonlyArray<PublishCandle>): string {
  const returnFact = graph.observations.find((observation) => observation.subject === 'move:cumulative_return_extended_pct');
  if (returnFact === undefined || returnFact.window_start === undefined || returnFact.window_end === undefined) {
    throw new Error('renderSparklineSvg: the move-window return fact with its bounds is absent from the graph');
  }
  const plotted = [...closes].sort((a, b) => a.closeTimeMs - b.closeTimeMs);
  if (plotted.length < 2) throw new Error('renderSparklineSvg: a move sparkline needs at least two recorded closes');
  const values = plotted.map((candle) => Number(candle.close));
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error('renderSparklineSvg: a recorded close is not a finite number');
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const valueSpan = max === min ? 1 : max - min;
  const firstTime = plotted[0]!.closeTimeMs;
  const timeSpan = plotted[plotted.length - 1]!.closeTimeMs - firstTime || 1;
  const points = plotted
    .map((candle, index) => {
      const x = SPARKLINE_PAD_X + ((candle.closeTimeMs - firstTime) / timeSpan) * (SPARKLINE_WIDTH - 2 * SPARKLINE_PAD_X);
      const y = SPARKLINE_BOTTOM - ((values[index]! - min) / valueSpan) * (SPARKLINE_BOTTOM - SPARKLINE_TOP);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(' ');
  const factId = escapeXml(returnFact.fact_id);
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SPARKLINE_WIDTH} ${SPARKLINE_HEIGHT}" ` +
    'role="img" aria-label="Publisher-rendered candle-close sparkline for the classified move window">' +
    `<title>Candle closes across the classified move window</title>` +
    `<polyline fill="none" stroke="currentColor" points="${points}"/>` +
    `<text x="${SPARKLINE_PAD_X}" y="${SPARKLINE_HEIGHT - 8}" data-fact-id="${factId}">${escapeXml(returnFact.window_start)}</text>` +
    `<text x="${SPARKLINE_WIDTH - SPARKLINE_PAD_X}" y="${SPARKLINE_HEIGHT - 8}" text-anchor="end" data-fact-id="${factId}">${escapeXml(returnFact.window_end)}</text>` +
    `<text x="${SPARKLINE_WIDTH - SPARKLINE_PAD_X}" y="14" text-anchor="end" data-fact-id="${factId}">${escapeXml(returnFact.value)}%</text>` +
    `</svg>`
  );
}

// ---------------------------------------------------------------------------
// Publication
// ---------------------------------------------------------------------------

/** The publications row fields a rejected duplicate carries to its caller. */
type PublicationRow = {
  publication_hash: unknown;
  run_hash: unknown;
  note_hash: unknown;
  graph_hash: unknown;
};

async function findPublication(db: DbClient, runId: string): Promise<PublicationRow | null> {
  const result = await db.execute({
    sql: 'SELECT publication_hash, run_hash, note_hash, graph_hash FROM publications WHERE published_run_id = ?',
    args: [runId],
  });
  return result.rows[0] === undefined ? null : (result.rows[0] as unknown as PublicationRow);
}

/** The `DUPLICATE_NO_PUBLISH` accounting: one attempted duplicate, one count. */
async function countDuplicatePublication(db: DbClient, at: string): Promise<void> {
  await db.execute({
    sql: 'UPDATE scheduler_state SET duplicate_publication_count = duplicate_publication_count + 1, updated_at = ? WHERE state_id = 1',
    args: [at],
  });
}

export async function publishRun(db: DbClient, input: PublishRunInput): Promise<PublishResult> {
  // Duplicate pre-check first: a rejected attempt never builds bytes.
  const existing = await findPublication(db, input.runId);
  if (existing !== null) {
    await countDuplicatePublication(db, input.clock.now().toISOString());
    throw new DuplicatePublicationError(existing);
  }

  const runRow = await readRunRow(db, input.runId);
  const acquisitionMeta = input.acquisitionMeta ?? (await readAcquisitionMeta(db, input.runId));
  const freshness = completeCandleAcquisitionAt(input.freshness, input.candleAcquiredAt);

  const at = input.clock.now().toISOString();
  const encode = new TextEncoder();
  const graphBytes = encode.encode(canonicalJson(input.graph));
  const noteBytes = encode.encode(canonicalJson(input.note));
  const reportBytes = encode.encode(canonicalJson(input.validationReport));
  const graphHash = graphHashOf(input.graph);
  const noteHash = rawHash(noteBytes);

  // A terminal failure is the only FAILED lifecycle (§6): the graph's
  // NOT_EVALUATED verdict is its only published trace.
  const failed = input.graph.sufficiency.verdict === 'NOT_EVALUATED';
  const manifestCore = {
    run_id: input.runId,
    lifecycle: failed ? ('FAILED' as const) : ('SUCCEEDED' as const),
    sufficiency_verdict: failed ? ('NOT_EVALUATED' as const) : input.graph.sufficiency.verdict,
    mode: runRow.mode,
    profile: runRow.profile,
    scheduled_at: runRow.scheduledAt,
    graph_hash: graphHash,
    note_hash: noteHash,
    published_at: at,
    attributions: {
      coingecko_market: policy.ATTRIBUTION_CG,
      geckoterminal: policy.ATTRIBUTION_GT,
      solana_rpc: SOLANA_RPC_ATTRIBUTION,
    },
    model_version: input.note.model_version,
    prompt_version: input.note.prompt_version,
    config_hash: runRow.targetConfigHash,
    p95_evidence: { pool_trade_p95_seconds: input.p95PoolTradeSeconds },
    identity_resolution: input.identity,
    acquisitions: acquisitionMeta.map((meta) => ({
      call_id: meta.callId,
      endpoint: meta.endpoint,
      data_as_of: meta.dataAsOf,
      status: meta.status,
      raw_sha256: meta.rawSha256,
    })),
    freshness,
  };

  // Non-circular hash composition (§15 hash layers; module header).
  const runHash = canonicalHash({
    run: {
      run_id: input.runId,
      schedule_tick: runRow.scheduleTick,
      scheduled_at: runRow.scheduledAt,
      mode: runRow.mode,
      profile: runRow.profile,
    },
    graph_hash: graphHash,
    validation_report: input.validationReport,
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
  const manifestBytes = encode.encode(canonicalJson(manifest));

  const interval = input.graph.moveInterval;
  const hasMove = interval !== null && !interval.no_configured_move;
  const sparklineBytes = hasMove ? encode.encode(renderSparklineSvg(input.graph, input.candleCloses)) : null;

  const artifactStatement = (bytes: Uint8Array, createdAt: string): { sql: string; args: InValue[] } => ({
    sql: `INSERT INTO artifacts (sha256, bytes, content_type, visibility, created_at)
          VALUES (?, ?, 'application/json', 'public', ?)
          ON CONFLICT (sha256) DO NOTHING`,
    args: [rawHash(bytes), bytes, createdAt],
  });
  const servingStatement = (kind: string, bytes: Uint8Array, updatedAt: string): { sql: string; args: InValue[] } => ({
    sql: `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (run_id, artifact_kind) DO UPDATE
          SET bytes = excluded.bytes, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
    args: [input.runId, kind, bytes, rawHash(bytes), updatedAt],
  });

  const statements = [
    artifactStatement(manifestBytes, at),
    artifactStatement(graphBytes, at),
    artifactStatement(noteBytes, at),
    artifactStatement(reportBytes, at),
    servingStatement('manifest', manifestBytes, at),
    servingStatement('graph', graphBytes, at),
    servingStatement('note', noteBytes, at),
    ...(sparklineBytes === null ? [] : [servingStatement('sparkline', sparklineBytes, at)]),
    {
      sql: `INSERT INTO publications (
              publication_hash, published_run_id, note_hash, graph_hash, run_hash,
              previous_publication_hash, stored_keys, supersedes_run_id, published_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        publicationHash,
        input.runId,
        noteHash,
        graphHash,
        runHash,
        input.previousPublicationHash,
        canonicalJson(storedKeys),
        runRow.supersedesRunId,
        at,
      ],
    },
  ];
  try {
    await db.batch(statements, 'write');
  } catch (error) {
    // Race backstop: the unique published_run_id won the publication.
    const raced = await findPublication(db, input.runId);
    if (raced !== null) {
      await countDuplicatePublication(db, input.clock.now().toISOString());
      throw new DuplicatePublicationError(raced);
    }
    throw error;
  }

  return { publishedRunId: input.runId, runHash, publicationHash, noteHash, graphHash };
}

// ---------------------------------------------------------------------------
// Verification (tamper detection, §15: chaining detects modification)
// ---------------------------------------------------------------------------

/**
 * Verifies a run's publication against its served bytes: every serving row's
 * sha256 matches its bytes, the manifest's canonical hash reproduces the
 * publication hash, and the stored keys reproduce the served graph and note
 * bytes. Modification anywhere breaks at least one link.
 */
export async function verifyPublication(db: DbClient, runId: string): Promise<PublicationVerification> {
  const publication = await findPublication(db, runId);
  if (publication === null) return { ok: false, reason: `no publication row for ${runId}` };
  const publicationHash = String(publication.publication_hash);

  const serving = await db.execute({
    sql: 'SELECT artifact_kind, bytes, sha256 FROM public_artifacts WHERE run_id = ?',
    args: [runId],
  });
  const byKind = new Map(serving.rows.map((row) => [String(row.artifact_kind), row]));
  for (const row of serving.rows) {
    if (rawHash(asBytes(row.bytes)) !== String(row.sha256)) {
      return { ok: false, reason: `serving bytes do not match their sha256 (${String(row.artifact_kind)})` };
    }
  }

  const manifestRow = byKind.get('manifest');
  const graphRow = byKind.get('graph');
  const noteRow = byKind.get('note');
  if (manifestRow === undefined || graphRow === undefined || noteRow === undefined) {
    return { ok: false, reason: 'serving rows missing (manifest, graph and note are required)' };
  }

  const manifest = JSON.parse(new TextDecoder().decode(asBytes(manifestRow.bytes))) as Record<string, unknown>;
  if (canonicalHash(manifest) !== publicationHash) {
    return { ok: false, reason: 'manifest canonical hash does not reproduce the publication hash' };
  }
  const storedKeys = manifest.stored_keys as Record<string, unknown>;
  if (storedKeys.graph !== rawHash(asBytes(graphRow.bytes))) {
    return { ok: false, reason: 'stored graph key does not match the served graph bytes' };
  }
  if (storedKeys.note !== rawHash(asBytes(noteRow.bytes))) {
    return { ok: false, reason: 'stored note key does not match the served note bytes' };
  }
  if (manifest.graph_hash !== publication.graph_hash || manifest.note_hash !== publication.note_hash) {
    return { ok: false, reason: 'manifest hashes disagree with the publication row' };
  }
  return { ok: true };
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}
