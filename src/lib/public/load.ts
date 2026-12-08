/**
 * Public artifact serving (Task 42; SPEC-BE §17/§18).
 *
 * Serving scope (§18): the loader reads the `runs` row's public fields and
 * the `public_artifacts` projection rows only — never `artifacts` (raw
 * licensed bodies, `visibility='private'`) or `deliveries` (the delivery
 * worker's operational rows). Both names sit outside the `publicQuery`
 * serving allowlist and any serving SQL naming them throws (B5 pin).
 *
 * Byte exactness (§17): `manifest.json`, `graph.json` and `note.json` are
 * served exactly as stored — routes never re-encode. The only synthesized
 * bytes are the `NOT_SENT` delivery projection for runs that had no push
 * trigger (quiet ticks and replay runs send nothing, §22), deterministic
 * canonical JSON from the run id.
 *
 * Integrity (§15): every projection row's sha256 must match its bytes
 * before anything is served — a modified projection fails closed instead of
 * serving tampered bytes.
 *
 * Cache classes (§17): content-addressed artifacts are `immutable`;
 * `/runs/index.json` is `no-cache` with an ETag over the payload; the
 * mutable `delivery.json` is `no-store` and sits outside the run hash and
 * the publication hash chain.
 */

import { z } from 'zod';

import { canonicalJson, rawHash } from '../canonical';
import { openPublicDb, publicQuery, type DbClient } from '../db/client';
import {
  DeliveryStatus,
  NarrationStatus,
  RunLifecycle,
  RunMode,
  RunSchema,
  SufficiencyVerdict,
  TerminalFailure,
  type Run,
} from '../entities';

type DeliveryStatusValue = z.infer<typeof DeliveryStatus>;

/** The run row's public fields — lease and stage-hash scheduler internals stay private. */
const RUN_COLUMNS = [
  'run_id',
  'idempotency_key',
  'schedule_tick',
  'scheduled_at',
  'trigger_type',
  'target_config_hash',
  'mode',
  'profile',
  'replay_of_run_id',
  'stage',
  'stage_timestamps',
  'lifecycle',
  'terminal_failure',
  'retry_disposition',
  'narration_status',
  'sufficiency_verdict',
  'started_at',
  'completed_at',
  'previous_run_id',
  'supersedes_run_id',
  'graph_hash',
  'note_hash',
  'run_hash',
  'created_at',
  'updated_at',
];

function runFromRow(row: Record<string, unknown>): Run {
  return RunSchema.parse({
    run_id: String(row.run_id),
    idempotency_key: String(row.idempotency_key),
    schedule_tick: String(row.schedule_tick),
    scheduled_at: String(row.scheduled_at),
    trigger_type: String(row.trigger_type),
    target_config_hash: String(row.target_config_hash),
    mode: String(row.mode),
    profile: String(row.profile),
    replay_of_run_id: row.replay_of_run_id === null ? undefined : String(row.replay_of_run_id),
    stage: String(row.stage),
    lifecycle: String(row.lifecycle),
    // Stored as canonical JSON text; null for runs that never entered a stage.
    stage_timestamps:
      row.stage_timestamps === null
        ? undefined
        : (JSON.parse(String(row.stage_timestamps)) as Partial<Record<string, string>>),
    terminal_failure: row.terminal_failure === null ? undefined : String(row.terminal_failure),
    retry_disposition: row.retry_disposition === null ? undefined : String(row.retry_disposition),
    narration_status: row.narration_status === null ? undefined : String(row.narration_status),
    sufficiency_verdict: row.sufficiency_verdict === null ? undefined : String(row.sufficiency_verdict),
    started_at: row.started_at === null ? undefined : String(row.started_at),
    completed_at: row.completed_at === null ? undefined : String(row.completed_at),
    previous_run_id: row.previous_run_id === null ? undefined : String(row.previous_run_id),
    supersedes_run_id: row.supersedes_run_id === null ? undefined : String(row.supersedes_run_id),
    graph_hash: row.graph_hash === null ? undefined : String(row.graph_hash),
    note_hash: row.note_hash === null ? undefined : String(row.note_hash),
    run_hash: row.run_hash === null ? undefined : String(row.run_hash),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  });
}

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

// ---------------------------------------------------------------------------
// The delivery projection (§17: the mutable delivery row's served bytes)
// ---------------------------------------------------------------------------

export const DeliveryProjectionSchema = z.object({
  run_id: z.string(),
  delivery_status: DeliveryStatus,
  channel: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  next_attempt_at: z.string().nullable(),
  terminal_at: z.string().nullable(),
  failure_reason: z.string().nullable(),
  permalink: z.string().nullable(),
});

export type DeliveryProjection = z.infer<typeof DeliveryProjectionSchema>;

/**
 * Parses stored `delivery` projection bytes — the runs index' delivery_status
 * source. Fails closed on unparsable bytes, an unknown delivery status, or a
 * projection naming another run: a broken or tampered mutable row is a
 * loud 500, never a silently wrong status token.
 */
export function deliveryProjectionFromBytes(runId: string, bytes: Uint8Array): DeliveryProjection {
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new Error(`delivery projection for run ${runId} is not JSON`);
  }
  const projection = DeliveryProjectionSchema.parse(parsed);
  if (projection.run_id !== runId) {
    throw new Error(`delivery projection for run ${runId} names run ${projection.run_id}`);
  }
  return projection;
}

/** The deterministic `NOT_SENT` projection bytes for a run with no push trigger (§22). */
export function notSentDeliveryBytes(runId: string): Uint8Array {
  const projection: DeliveryProjection = {
    run_id: runId,
    delivery_status: 'NOT_SENT',
    channel: null,
    attempts: 0,
    next_attempt_at: null,
    terminal_at: null,
    failure_reason: null,
    permalink: null,
  };
  return new TextEncoder().encode(canonicalJson(projection));
}

// ---------------------------------------------------------------------------
// Run bundle (shared with the Task 53 permalink page and Task 54 island page)
// ---------------------------------------------------------------------------

export interface RunBundle {
  run: Run;
  manifest: Uint8Array;
  graph: Uint8Array;
  note: Uint8Array;
  delivery: Uint8Array;
  sparkline: Uint8Array | null;
}

interface StoredArtifact {
  bytes: Uint8Array;
  sha256: string;
}

function requireStoredArtifact(
  byKind: Map<string, StoredArtifact>,
  kind: string,
  runId: string,
): Uint8Array {
  const artifact = byKind.get(kind);
  if (artifact === undefined) {
    throw new Error(`published bundle for run ${runId} is missing its ${kind} projection`);
  }
  return artifact.bytes;
}

/**
 * Loads one published run's bundle: the `runs` row's public fields plus the
 * `public_artifacts` projection rows, each integrity-checked against its
 * stored sha256. Returns null only when the run is unknown; a known run with
 * an incomplete or modified projection throws (the permalink surface exists
 * for published runs — fail closed, never serve a half bundle).
 */
export async function loadRunBundle(db: DbClient, runId: string): Promise<RunBundle | null> {
  const runResult = await publicQuery(
    db,
    `SELECT ${RUN_COLUMNS.join(', ')} FROM runs WHERE run_id = ?`,
    [runId],
  );
  const runRow = runResult.rows[0];
  if (runRow === undefined) return null;
  const run = runFromRow(runRow);

  const artifactResult = await publicQuery(
    db,
    'SELECT artifact_kind, bytes, sha256 FROM public_artifacts WHERE run_id = ?',
    [runId],
  );
  const byKind = new Map<string, StoredArtifact>();
  for (const row of artifactResult.rows) {
    const kind = String(row.artifact_kind);
    const bytes = asBytes(row.bytes);
    const sha256 = String(row.sha256);
    if (rawHash(bytes) !== sha256) {
      throw new Error(`serving projection for run ${runId} fails its sha256 check (${kind})`);
    }
    byKind.set(kind, { bytes, sha256 });
  }

  const delivery = byKind.get('delivery');
  return {
    run,
    manifest: requireStoredArtifact(byKind, 'manifest', runId),
    graph: requireStoredArtifact(byKind, 'graph', runId),
    note: requireStoredArtifact(byKind, 'note', runId),
    delivery: delivery === undefined ? notSentDeliveryBytes(runId) : delivery.bytes,
    sparkline: byKind.get('sparkline')?.bytes ?? null,
  };
}

// ---------------------------------------------------------------------------
// Runs index (§17: last 50 runs with the delivery projection)
// ---------------------------------------------------------------------------

const RunsIndexEntrySchema = z.object({
  run_id: z.string(),
  scheduled_at: z.string(),
  mode: RunMode,
  lifecycle: RunLifecycle,
  sufficiency_verdict: SufficiencyVerdict.nullable(),
  narration_status: NarrationStatus.nullable(),
  terminal_failure: TerminalFailure.optional(),
  delivery_status: DeliveryStatus,
  config_hash: z.string(),
  note_hash: z.string().nullable(),
  graph_hash: z.string().nullable(),
});

export type RunsIndexEntry = z.infer<typeof RunsIndexEntrySchema>;

/**
 * The last 50 runs, newest-first, joined to the mutable `delivery`
 * projection row (the serving allowlist has no `deliveries` table — the
 * projected row is the FE's only delivery source). Runs with no delivery
 * artifact row had no push trigger (§22): their status is `NOT_SENT`.
 */
export async function loadRunsIndex(db: DbClient): Promise<RunsIndexEntry[]> {
  const result = await publicQuery(
    db,
    `SELECT r.run_id, r.scheduled_at, r.mode, r.lifecycle, r.sufficiency_verdict,
            r.narration_status, r.terminal_failure, r.target_config_hash,
            r.note_hash, r.graph_hash, pa.bytes AS delivery_bytes, pa.sha256 AS delivery_sha256
     FROM runs r
     LEFT JOIN public_artifacts pa ON pa.run_id = r.run_id AND pa.artifact_kind = 'delivery'
     ORDER BY r.scheduled_at DESC, r.run_id DESC
     LIMIT 50`,
  );
  return result.rows.map((row) => {
    const runId = String(row.run_id);
    const deliveryBytes = row.delivery_bytes === null ? null : asBytes(row.delivery_bytes);
    let deliveryStatus: DeliveryStatusValue = 'NOT_SENT';
    if (deliveryBytes !== null) {
      if (rawHash(deliveryBytes) !== String(row.delivery_sha256)) {
        throw new Error(`delivery projection for run ${runId} fails its sha256 check`);
      }
      deliveryStatus = deliveryProjectionFromBytes(runId, deliveryBytes).delivery_status;
    }
    const entry = RunsIndexEntrySchema.parse({
      run_id: runId,
      scheduled_at: String(row.scheduled_at),
      mode: String(row.mode),
      lifecycle: String(row.lifecycle),
      sufficiency_verdict: row.sufficiency_verdict === null ? null : String(row.sufficiency_verdict),
      narration_status: row.narration_status === null ? null : String(row.narration_status),
      terminal_failure: row.terminal_failure === null ? undefined : String(row.terminal_failure),
      delivery_status: deliveryStatus,
      config_hash: String(row.target_config_hash),
      note_hash: row.note_hash === null ? null : String(row.note_hash),
      graph_hash: row.graph_hash === null ? null : String(row.graph_hash),
    });
    return entry;
  });
}

// ---------------------------------------------------------------------------
// Serving-scope connection and shared response helpers
// ---------------------------------------------------------------------------

let servingClient: Promise<DbClient> | undefined;

/** The serving-scope connection (`openPublicDb`), opened once per warm instance. */
export function servingDb(): Promise<DbClient> {
  servingClient ??= openPublicDb();
  return servingClient;
}

export const CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
export const CACHE_INDEX = 'no-cache';
export const CACHE_DELIVERY = 'no-store';

/**
 * The `no-cache`+ETag class's revalidation check (§17: the index today, the
 * Task 53 HTML routes tomorrow — one owner). Matches the quoted strong
 * etag this app emits, tolerating comma lists and `W/` weak prefixes.
 */
export function matchesEtag(ifNoneMatch: string | null, etag: string): boolean {
  if (ifNoneMatch === null) return false;
  return ifNoneMatch
    .split(',')
    .map((candidate) => candidate.trim().replace(/^W\//, ''))
    .includes(etag);
}

export function artifactResponse(bytes: Uint8Array, cacheControl: string, etag?: string): Response {
  const headers = new Headers({ 'content-type': 'application/json', 'cache-control': cacheControl });
  if (etag !== undefined) headers.set('etag', etag);
  // undici accepts any ArrayBufferView as a request/response body; the typed
  // BodyInit only admits ArrayBuffer-backed views, so the cast is scoped to
  // this serving seam and exact at runtime.
  return new Response(bytes as unknown as BodyInit, { headers });
}

export function notFoundResponse(): Response {
  return new Response(canonicalJson({ error: 'not_found' }), {
    status: 404,
    headers: new Headers({ 'content-type': 'application/json', 'cache-control': 'no-store' }),
  });
}
