/**
 * The delivery worker (§22; SPEC-UIUX §13; Task 44).
 *
 * Post-publication push with a bounded retry ladder. Delivery fires strictly
 * after atomic publication, only on qualifying runs — a non-empty move
 * interval or a present terminal failure on a LIVE run; quiet ticks and
 * replays (and, per the T43 ruling of record, every non-published
 * disposition including a BUSY_SKIPPED boundary) send nothing.
 *
 * The lane has two drivers:
 * - the tick invocation's first attempt posts strictly after the HTTP
 *   response, via `waitUntil` in `src/pages/api/scheduler/tick.ts`
 *   (`deliverNewPublication`) — the invocation path never blocks on
 *   delivery. Only the production cron route wires this: demo-profile runs
 *   never enqueue;
 * - the per-minute sweep (`GET /api/delivery/sweep`, `* * * * *` in
 *   vercel.json) retries PENDING rows whose `next_attempt_at` is due, up to
 *   3 attempts with [60, 300] s backoff, ending SENT or FAILED.
 *
 * Writes (§22): Delivery rows and the mutable `delivery` projection row in
 * `public_artifacts` — never Run/lease/publication rows; `delivery.json`
 * stays outside the run hash and the publication hash chain (§17). The
 * projection carries the FE's human-label data (`TELEGRAM — sent/retrying/
 * failed` renders from `delivery_status` + `attempts` + `channel`).
 *
 * Validator reuse (ADR-1/§12.6): the push text passes the same
 * `validateNoteText` the notes task pinned — no forked validator — and a
 * validation failure publishes the deterministic minimal template (verdict
 * token + run ID + link only). Push text carries no emojis, no urgency
 * styling, and no attribution text (SPEC-UIUX §13).
 *
 * Exactly one message per qualifying run: a run's delivery row is UNIQUE
 * (`run_id`), only a first-attempt publication-push enqueues, and each
 * attempt is claimed by a conditional UPDATE that pushes `next_attempt_at`
 * past every concurrent sweep until the transition lands. A crash between
 * claim and transition leaves the in-flight sentinel; the sweep reclaims a
 * sentinel row only after a 10-minute stale window (a live attempt finishes
 * in seconds), trading a possible duplicate-after-crash for a row that
 * cannot silently stall forever.
 */

import type { InValue } from '@libsql/client';

import { canonicalJson, rawHash } from '../canonical';
import { openDb, type DbClient } from '../db/client';
import { ManifestSchema, type Manifest, type MoveInterval, type Run } from '../entities';
import type { EvidenceGraph } from '../graph/graph';
import { TOKEN_DISPLAY, renderSentence } from '../notes/library';
import { validateNoteText } from '../narration/validate';
import { dbNow } from '../scheduler/clock';
import type { Clock } from '../scheduler/clock';
import { createDeliverer, type DeliverOutcome, type Deliverer } from './telegram';

const CHANNEL = 'TELEGRAM';
const MAX_ATTEMPTS_DEFAULT = 3;
const BACKOFF_SECONDS_DEFAULT = [60, 300] as const;
/** Hash short forms in the deliveries row and the push text (§22 structure). */
const HASH_SHORT_CHARS = 12;
/** The in-flight claim sentinel: lexicographically past every real instant. */
const IN_FLIGHT_SENTINEL = '9999-12-31T23:59:59.999Z';
/** A sentinel row older than this is crash debris and may be reclaimed. */
const CLAIM_STALE_SECONDS = 600;
const MOVE_RETURN_SUBJECT = 'move:cumulative_return_extended_pct';

/** TerminalFailure exists only as a zod enum in entities; its member type is derived. */
type TerminalFailureCode = Exclude<Run['terminal_failure'], undefined>;

// ---------------------------------------------------------------------------
// Qualification (§22: quiet ticks and replays send nothing)
// ---------------------------------------------------------------------------

/** The run facts qualification reads — the runs row plus the published graph. */
export interface DeliveryRunFacts {
  mode: 'LIVE' | 'REPLAY';
  moveInterval: MoveInterval | null;
  terminalFailure: TerminalFailureCode | null;
}

/**
 * True only for a LIVE run with a non-empty move interval or a present
 * terminal failure — the same predicate the publisher uses for the
 * sparkline, so the push trigger and the move surface cannot drift.
 */
export function shouldDeliver(run: DeliveryRunFacts): boolean {
  if (run.mode !== 'LIVE') return false;
  const hasMove = run.moveInterval !== null && !run.moveInterval.no_configured_move;
  return hasMove || run.terminalFailure !== null;
}

interface RunRowFacts {
  mode: string;
  terminalFailure: TerminalFailureCode | null;
}

async function readRunFacts(db: DbClient, runId: string): Promise<RunRowFacts | null> {
  const result = await db.execute({
    sql: 'SELECT mode, terminal_failure FROM runs WHERE run_id = ?',
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    mode: String(row.mode),
    terminalFailure:
      row.terminal_failure === null ? null : (String(row.terminal_failure) as TerminalFailureCode),
  };
}

/** The run's published graph, parsed from the serving projection; null when absent. */
async function readPublishedGraph(db: DbClient, runId: string): Promise<EvidenceGraph | null> {
  const result = await db.execute({
    sql: `SELECT bytes FROM public_artifacts WHERE run_id = ? AND artifact_kind = 'graph'`,
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) return null;
  return JSON.parse(new TextDecoder().decode(asBytes(row.bytes))) as EvidenceGraph;
}

async function shouldDeliverRun(db: DbClient, runId: string): Promise<boolean> {
  const runFacts = await readRunFacts(db, runId);
  if (runFacts === null) throw new Error(`delivery worker: unknown run ${runId}`);
  const graph = await readPublishedGraph(db, runId);
  return shouldDeliver({
    mode: runFacts.mode === 'REPLAY' ? 'REPLAY' : 'LIVE',
    moveInterval: graph?.moveInterval ?? null,
    terminalFailure: runFacts.terminalFailure,
  });
}

// ---------------------------------------------------------------------------
// The publication of record and enqueue
// ---------------------------------------------------------------------------

export interface PublicationOfRecord {
  runId: string;
  noteHash: string;
  runHash: string;
}

/** The publications row of record for a run (hashes the push quotes). */
export async function readPublicationOfRecord(
  db: DbClient,
  runId: string,
): Promise<PublicationOfRecord | null> {
  const result = await db.execute({
    sql: 'SELECT published_run_id, note_hash, run_hash FROM publications WHERE published_run_id = ?',
    args: [runId],
  });
  const row = result.rows[0];
  if (row === undefined) return null;
  return {
    runId: String(row.published_run_id),
    noteHash: String(row.note_hash),
    runHash: String(row.run_hash),
  };
}

export interface EnqueueOptions {
  /** Absolute permalink base; null stores the path-form permalink. */
  permalinkBase?: string | null;
}

export function permalinkForBase(base: string, runId: string): string {
  return `${base.replace(/\/+$/, '')}/runs/${runId}`;
}

/**
 * Enqueues the one PENDING delivery of a qualifying published run — in its
 * own transaction, strictly after the publication commit. Never writes
 * Run/lease/publication rows. Idempotent: an existing delivery row (any
 * status) makes the call a no-op; a concurrent enqueue for the same run
 * loses loudly on the UNIQUE(run_id) constraint instead of duplicating.
 */
export async function enqueueDelivery(
  db: DbClient,
  publication: PublicationOfRecord,
  clock: Clock,
  opts: EnqueueOptions = {},
): Promise<{ enqueued: boolean }> {
  if (!(await shouldDeliverRun(db, publication.runId))) return { enqueued: false };

  const existing = await db.execute({
    sql: 'SELECT delivery_id FROM deliveries WHERE run_id = ?',
    args: [publication.runId],
  });
  if (existing.rows.length > 0) return { enqueued: false };

  const at = clock.now().toISOString();
  const permalink =
    opts.permalinkBase === undefined || opts.permalinkBase === null || opts.permalinkBase === ''
      ? `/runs/${publication.runId}`
      : permalinkForBase(opts.permalinkBase, publication.runId);
  await db.batch(
    [
      {
        sql: `INSERT INTO deliveries (
                delivery_id, run_id, channel, delivery_status, attempts,
                next_attempt_at, permalink, run_hash_short, note_hash_short,
                created_at, updated_at
              )
              VALUES (?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?, ?)`,
        args: [
          `${CHANNEL.toLowerCase()}:${publication.runId}`,
          publication.runId,
          CHANNEL,
          at,
          permalink,
          publication.runHash.slice(0, HASH_SHORT_CHARS),
          publication.noteHash.slice(0, HASH_SHORT_CHARS),
          at,
          at,
        ],
      },
      projectionStatement(
        publication.runId,
        canonicalJson({
          run_id: publication.runId,
          delivery_status: 'PENDING',
          channel: CHANNEL,
          attempts: 0,
          next_attempt_at: at,
          terminal_at: null,
          failure_reason: null,
          permalink,
        }),
        at,
      ),
    ],
    'write',
  );
  return { enqueued: true };
}

// ---------------------------------------------------------------------------
// Push text (§22 structure; the shared note validator)
// ---------------------------------------------------------------------------

export interface PushRun {
  runId: string;
}

export interface PushArtifacts {
  /** The run's published manifest (parsed serving bytes). */
  manifest: Manifest;
  /** The run's published graph — also the shared validator's input. */
  graph: EvidenceGraph;
  /** The runs row's terminal failure; null when the run carries none. */
  terminalFailure: TerminalFailureCode | null;
  /** The permalink recorded at enqueue (absolute, or path-form). */
  permalink: string;
}

/** The verdict/status token the push opens with (§22 structure). */
function pushToken(artifacts: PushArtifacts): string {
  return artifacts.terminalFailure ?? artifacts.manifest.sufficiency_verdict;
}

/**
 * Builds the push text: the verdict/status token, one library template
 * sentence (the note's own headline machinery — no second template system),
 * the run ID, the note-hash short form and the permalink. No emojis, no
 * urgency styling, no attribution text (SPEC-UIUX §13).
 */
export function buildPushText(run: PushRun, artifacts: PushArtifacts): string {
  const token = pushToken(artifacts);
  const sentence =
    artifacts.terminalFailure !== null
      ? renderSentence('headline.failure', { status: artifacts.terminalFailure })
      : renderSentence('headline.move', {
          token: TOKEN_DISPLAY,
          percent: moveReturnValue(artifacts.graph),
          start: moveIntervalOf(artifacts.graph).move_start,
          end: moveIntervalOf(artifacts.graph).move_end,
        });
  return [
    token,
    sentence,
    `Run ${run.runId}`,
    `Note ${artifacts.manifest.note_hash.slice(0, HASH_SHORT_CHARS)}`,
    artifacts.permalink,
  ].join('\n');
}

/** The deterministic minimal template (§22: verdict token + run ID + link only). */
function minimalPushText(token: string, runId: string, permalink: string): string {
  return [token, `Run ${runId}`, permalink].join('\n');
}

function moveIntervalOf(graph: EvidenceGraph): MoveInterval {
  const interval = graph.moveInterval;
  if (interval === null) {
    throw new Error(
      'buildPushText: a move push names a run whose published graph has no move interval',
    );
  }
  return interval;
}

function moveReturnValue(graph: EvidenceGraph): string {
  const observation = graph.observations.find(
    (candidate) => candidate.subject === MOVE_RETURN_SUBJECT,
  );
  if (observation === undefined) {
    throw new Error(
      'buildPushText: the move-window return fact is absent from the published graph',
    );
  }
  return observation.value;
}

// ---------------------------------------------------------------------------
// The mutable delivery projection (§17) and row transitions
// ---------------------------------------------------------------------------

export interface DeliveryProjectionShape {
  run_id: string;
  delivery_status: 'PENDING' | 'SENT' | 'FAILED';
  channel: typeof CHANNEL;
  attempts: number;
  next_attempt_at: string | null;
  terminal_at: string | null;
  failure_reason: string | null;
  permalink: string;
}

function projectionStatement(
  runId: string,
  projectionJson: string,
  at: string,
): { sql: string; args: InValue[] } {
  const bytes = new TextEncoder().encode(projectionJson);
  return {
    sql: `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
          VALUES (?, 'delivery', ?, ?, ?)
          ON CONFLICT (run_id, artifact_kind) DO UPDATE
          SET bytes = excluded.bytes, sha256 = excluded.sha256, updated_at = excluded.updated_at`,
    args: [runId, bytes, rawHash(bytes), at],
  };
}

/** Serving/artifact cells arrive as byte blobs (the publisher's own discipline). */
function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

interface TransitionShape {
  status: DeliveryProjectionShape['delivery_status'];
  attempts: number;
  nextAttemptAt: string | null;
  terminalAt: string | null;
  failureReason: string | null;
  permalink: string;
}

/** One transaction: the Delivery row's transition plus its projection rewrite. */
async function writeTransition(
  db: DbClient,
  runId: string,
  deliveryId: string,
  transition: TransitionShape,
  at: string,
): Promise<void> {
  const projection: DeliveryProjectionShape = {
    run_id: runId,
    delivery_status: transition.status,
    channel: CHANNEL,
    attempts: transition.attempts,
    next_attempt_at: transition.nextAttemptAt,
    terminal_at: transition.terminalAt,
    failure_reason: transition.failureReason,
    permalink: transition.permalink,
  };
  await db.batch(
    [
      {
        sql: `UPDATE deliveries SET delivery_status = ?, attempts = ?, next_attempt_at = ?,
              terminal_at = ?, failure_reason = ?, updated_at = ? WHERE delivery_id = ?`,
        args: [
          transition.status,
          transition.attempts,
          transition.nextAttemptAt,
          transition.terminalAt,
          transition.failureReason,
          at,
          deliveryId,
        ],
      },
      projectionStatement(runId, canonicalJson(projection), at),
    ],
    'write',
  );
}

// ---------------------------------------------------------------------------
// The sweep
// ---------------------------------------------------------------------------

export interface ProcessOptions {
  /** The Clock pinned from `dbNow` by the caller — DB time is authoritative. */
  clock: Clock;
  deliverer: Deliverer;
  maxAttempts?: number;
  backoffSeconds?: readonly [number, number];
}

export interface ProcessSummary {
  scanned: number;
  sent: number;
  retried: number;
  failed: number;
}

/** The run's published manifest + graph + terminal failure, for push building. */
interface DeliveryFacts {
  manifest: Manifest;
  graph: EvidenceGraph;
  terminalFailure: TerminalFailureCode | null;
}

async function readDeliveryFacts(db: DbClient, runId: string): Promise<DeliveryFacts | null> {
  const serving = await db.execute({
    sql: `SELECT artifact_kind, bytes FROM public_artifacts
          WHERE run_id = ? AND artifact_kind IN ('manifest', 'graph')`,
    args: [runId],
  });
  const byKind = new Map(
    serving.rows.map((row) => [String(row.artifact_kind), asBytes(row.bytes)]),
  );
  const manifestBytes = byKind.get('manifest');
  const graphBytes = byKind.get('graph');
  const runFacts = await readRunFacts(db, runId);
  if (manifestBytes === undefined || graphBytes === undefined || runFacts === null) return null;
  return {
    manifest: ManifestSchema.parse(JSON.parse(new TextDecoder().decode(manifestBytes))),
    graph: JSON.parse(new TextDecoder().decode(graphBytes)) as EvidenceGraph,
    terminalFailure: runFacts.terminalFailure,
  };
}

/**
 * Sweeps PENDING deliveries whose `next_attempt_at` is due (pinned DB-time
 * clock): each due row claims one attempt, delivers the validated push (or
 * the minimal template), and lands SENT, the next backoff, or FAILED — its
 * projection rewritten in the same transaction. Rows a concurrent sweep
 * already claimed are skipped; an exhausted row is never attempted again.
 */
export async function processPendingDeliveries(
  db: DbClient,
  opts: ProcessOptions,
): Promise<ProcessSummary> {
  const maxAttempts = opts.maxAttempts ?? MAX_ATTEMPTS_DEFAULT;
  const backoff = opts.backoffSeconds ?? BACKOFF_SECONDS_DEFAULT;
  const nowMs = opts.clock.now().getTime();
  const now = new Date(nowMs).toISOString();
  const staleBefore = new Date(nowMs - CLAIM_STALE_SECONDS * 1000).toISOString();

  const due = await db.execute({
    sql: `SELECT delivery_id, run_id, attempts, permalink FROM deliveries
          WHERE delivery_status = 'PENDING'
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?
                 OR (next_attempt_at = ? AND updated_at <= ?))
          ORDER BY created_at, delivery_id`,
    args: [now, IN_FLIGHT_SENTINEL, staleBefore],
  });

  const summary: ProcessSummary = { scanned: 0, sent: 0, retried: 0, failed: 0 };
  for (const row of due.rows) {
    summary.scanned += 1;
    const deliveryId = String(row.delivery_id);
    const runId = String(row.run_id);
    const attempts = Number(row.attempts) + 1;
    const permalink = row.permalink === null ? `/runs/${runId}` : String(row.permalink);

    const claim = await db.execute({
      sql: `UPDATE deliveries SET attempts = ?, next_attempt_at = ?, updated_at = ?
            WHERE delivery_id = ? AND delivery_status = 'PENDING'
              AND (next_attempt_at IS NULL OR next_attempt_at <= ?
                   OR (next_attempt_at = ? AND updated_at <= ?))`,
      args: [attempts, IN_FLIGHT_SENTINEL, now, deliveryId, now, IN_FLIGHT_SENTINEL, staleBefore],
    });
    if (claim.rowsAffected !== 1) continue;

    let outcome: DeliverOutcome;
    try {
      const facts = await readDeliveryFacts(db, runId);
      if (facts === null) {
        throw new Error(`publication artifacts missing for run ${runId}`);
      }
      const text = buildPushText({ runId }, { ...facts, permalink });
      const report = validateNoteText(text, facts.graph);
      const finalText = report.ok
        ? text
        : minimalPushText(pushToken({ ...facts, permalink }), runId, permalink);
      outcome = await opts.deliverer.deliver({ text: finalText });
    } catch (error) {
      // Worker-side failures (missing artifacts, an invariant-broken graph)
      // burn the attempt like a delivery failure — bounded, never silent.
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    if (outcome.ok) {
      summary.sent += 1;
      await writeTransition(
        db,
        runId,
        deliveryId,
        {
          status: 'SENT',
          attempts,
          nextAttemptAt: null,
          terminalAt: now,
          failureReason: null,
          permalink,
        },
        now,
      );
    } else if (attempts >= maxAttempts) {
      summary.failed += 1;
      await writeTransition(
        db,
        runId,
        deliveryId,
        {
          status: 'FAILED',
          attempts,
          nextAttemptAt: null,
          terminalAt: now,
          failureReason: outcome.error,
          permalink,
        },
        now,
      );
    } else {
      summary.retried += 1;
      const delaySeconds = backoff[Math.min(attempts - 1, backoff.length - 1)]!;
      const nextAttemptAt = new Date(nowMs + delaySeconds * 1000).toISOString();
      await writeTransition(
        db,
        runId,
        deliveryId,
        {
          status: 'PENDING',
          attempts,
          nextAttemptAt,
          terminalAt: null,
          failureReason: outcome.error,
          permalink,
        },
        now,
      );
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------
// Environment wiring (the routes' seam)
// ---------------------------------------------------------------------------

export interface DeliveryLane {
  botToken: string;
  chatId: string;
  permalinkBase: string | null;
}

/**
 * The delivery lane from the environment, or null when the Telegram secret
 * pair is unconfigured — the lane is off entirely: no enqueue, no sweep
 * (routes fail closed), and the affected runs keep their honest NOT_SENT
 * projection. `TRACEWHY_PERMALINK_BASE` overrides the platform-injected
 * production domain for the permalink the push carries.
 */
export function deliveryLaneFrom(env: NodeJS.ProcessEnv): DeliveryLane | null {
  const botToken = env['TELEGRAM_BOT_TOKEN'];
  const chatId = env['TELEGRAM_CHAT_ID'];
  if (botToken === undefined || botToken === '' || chatId === undefined || chatId === '')
    return null;
  const overrideBase = env['TRACEWHY_PERMALINK_BASE'];
  const productionBase = env['VERCEL_PROJECT_PRODUCTION_URL'];
  let permalinkBase: string | null;
  if (overrideBase !== undefined && overrideBase !== '') {
    permalinkBase = overrideBase.replace(/\/+$/, '');
  } else if (productionBase !== undefined && productionBase !== '') {
    permalinkBase = `https://${productionBase.replace(/\/+$/, '')}`;
  } else {
    permalinkBase = null;
  }
  return { botToken, chatId, permalinkBase };
}

/**
 * The tick route's post-response work (`waitUntil`): enqueues the published
 * run's delivery when it qualifies and drives the first attempt, so the
 * invocation path never blocks on delivery. Opens and closes its own
 * database connection — the invocation's client is already closed.
 */
export async function deliverNewPublication(
  env: NodeJS.ProcessEnv,
  runId: string,
): Promise<{ enqueued: boolean; sent: boolean }> {
  const lane = deliveryLaneFrom(env);
  if (lane === null) return { enqueued: false, sent: false };
  const db = await openDb();
  try {
    const now = await dbNow(db);
    const clock: Clock = { now: () => now };
    const publication = await readPublicationOfRecord(db, runId);
    if (publication === null) {
      throw new Error(`deliverNewPublication: no publication of record for ${runId}`);
    }
    const { enqueued } = await enqueueDelivery(db, publication, clock, {
      permalinkBase: lane.permalinkBase,
    });
    const summary = await processPendingDeliveries(db, {
      clock,
      deliverer: createDeliverer({ botToken: lane.botToken, chatId: lane.chatId }),
    });
    return { enqueued, sent: summary.sent > 0 };
  } finally {
    await db.close();
  }
}
