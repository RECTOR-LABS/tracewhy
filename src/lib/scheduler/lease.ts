/**
 * Target lease, idempotent run creation, recovery, missed-tick summary
 * (§5, Task 23).
 *
 * Invariants carried here:
 * - Run creation and lease acquisition are **one transaction** (§5.1):
 *   transaction serialization plus the schedule_tick retry check admit
 *   exactly one live attempt per tick key (the unique `idempotency_key` is
 *   the schema-level backstop); a retry of the same tick returns the latest
 *   existing attempt as `DUPLICATE_NO_PUBLISH` and increments
 *   `scheduler_state.duplicate_suppressed_count`.
 * - The target lease lives on `scheduler_state` (active run, owner, expiry)
 *   and is mirrored onto the owning run row's lease columns. It prevents
 *   concurrent active runs for the single pre-registered target.
 * - Restart, in both its forms, terminalizes the abandoned run uniformly: the
 *   `resumeOrRecover` RECOVER branch and `createRun`'s expired-lease takeover
 *   both mark the crashed predecessor `FAILED`/`INTERNAL_ERROR` (lease
 *   columns cleared, `completed_at` set), link the successor via
 *   `previous_run_id`, and increment `restart_recovery_count` — no phantom
 *   `RUNNING` row survives a recovery (§5.3, §17 runs index). (Standalone
 *   `acquireLease` is not a restart form: it manages only the state-row lease
 *   record and never terminalizes or links runs.) RECOVER retries
 *   the same logical tick (`RunStage='RECOVERING'`,
 *   `RetryDisposition='RECOVER'`, derived idempotency key so the original
 *   key stays consumed and createRun still deduplicates the tick); the
 *   takeover starts the new tick normally (`NEW_TICK_PUBLISH`).
 * - A newer tick arriving while a foreign lease is actively held never
 *   becomes a run: it is summarized into `skipped_ticks` (never replayed as
 *   fresh analysis) and reports `BUSY_SKIPPED` with the requested tick key —
 *   `DUPLICATE_NO_PUBLISH` stays reserved for same-key retries (§5.5).
 * - An expired-lease takeover over a still-`RUNNING` active run folds the
 *   recovery chain into the takeover: the abandoned run is terminalized
 *   (`FAILED`/`INTERNAL_ERROR`, lease cleared), the new run links it via
 *   `previous_run_id`, `restart_recovery_count` increments — and the new tick
 *   still publishes (`NEW_TICK_PUBLISH`).
 * - Missed older ticks are summarized, never replayed (§5.7): one
 *   `skipped_ticks` row per boundary, bounded below by
 *   `last_completed_tick`, excluding boundaries that already have a run.
 *
 * Every mutation runs under `BEGIN IMMEDIATE` through libsql `write`
 * transactions, and under an in-process lock per connection: a single libsql
 * connection cannot host parallel transactions, so same-connection callers
 * (tests, the migrate CLI) serialize deterministically. Cross-instance
 * serialization is the database write lock; exactly-once run creation holds
 * there too (a racing invocation fails at the write path, never creating a
 * second run), but it surfaces as an error — libsql's default busy timeout
 * fails immediately, so a true same-instant race on `file:` databases throws
 * SQLITE_BUSY rather than resolving to `DUPLICATE_NO_PUBLISH`. The graceful
 * duplicate path covers sequential retries; a tick route should expect a 500
 * (not a duplicate 200) on a genuine same-instant race, self-healing at the
 * next boundary's invocation.
 */

import { randomUUID } from 'node:crypto';

import type { Transaction } from '@libsql/client';

import { loadTargetConfig, type TargetProfile } from '../../config/target';
import { canonicalJson } from '../canonical';
import type { DbClient } from '../db/client';
import { computeNextTick, idempotencyKey, tickKey, PRODUCTION_TICK_INTERVAL_MS } from './clock';
import type { Clock } from './clock';

const HEARTBEAT_SECONDS = 300;
const LEASE_EXPIRY_SECONDS = 900;
const SCHEMA_VERSION = 'v1';

// ---------------------------------------------------------------------------
// Lease primitives
// ---------------------------------------------------------------------------

export interface LeaseOptions {
  clock: Clock;
  heartbeatSeconds?: typeof HEARTBEAT_SECONDS;
  expirySeconds?: typeof LEASE_EXPIRY_SECONDS;
}

export interface LeaseAcquisition {
  acquired: boolean;
  reason?: 'ACTIVE_RUN' | 'EXPIRED_TAKEN';
}

export interface CreateRunInput {
  tickKey: string;
  scheduledAt: string;
  profile: TargetProfile;
  clock: Clock;
}

/**
 * Module-level createRun result (not a §6 `RetryDisposition`: a busy skip
 * writes no run row, so there is nothing for the run-row enum to describe).
 * - `NEW_TICK_PUBLISH` / `DUPLICATE_NO_PUBLISH` carry the run's id.
 * - `BUSY_SKIPPED` carries the *requested* tick key: a newer tick arrived
 *   while another tick's run held an unexpired lease, so this invocation
 *   publishes nothing and never exposes another run's identity.
 */
export type CreateRunResult =
  | { disposition: 'NEW_TICK_PUBLISH'; runId: string }
  | { disposition: 'DUPLICATE_NO_PUBLISH'; runId: string }
  | { disposition: 'BUSY_SKIPPED'; tickKey: string };

export interface RecoveryOutcome {
  runId?: string;
  action: 'RESUME' | 'RECOVER' | 'NONE';
}

interface StateRow {
  active_run_id: string | null;
  lease_owner: string | null;
  lease_expires_at: string | null;
  last_completed_tick: string | null;
}

// ---------------------------------------------------------------------------
// Per-connection scheduler lock
// ---------------------------------------------------------------------------

const stateLocks = new WeakMap<DbClient, Promise<unknown>>();

/**
 * Serializes scheduler mutations on one connection. The stored chain never
 * rejects (a failing mutation must not poison later ones); the caller still
 * observes the original error through the returned promise.
 */
function withStateLock<T>(db: DbClient, mutation: () => Promise<T>): Promise<T> {
  const prior = stateLocks.get(db) ?? Promise.resolve();
  const next = prior.then(mutation, mutation);
  stateLocks.set(db, next.catch(() => undefined));
  return next;
}

// ---------------------------------------------------------------------------
// Transaction helpers
// ---------------------------------------------------------------------------

/** Inserts the pinned single scheduler_state row when absent. */
async function ensureState(tx: Transaction, profile: TargetProfile, now: Date): Promise<void> {
  await tx.execute({
    sql: `INSERT INTO scheduler_state (
            state_id, config_hash, next_due_tick,
            duplicate_suppressed_count, restart_recovery_count,
            replay_count, duplicate_publication_count,
            schema_version, updated_at
          )
          VALUES (1, ?, ?, 0, 0, 0, 0, ?, ?)
          ON CONFLICT (state_id) DO NOTHING`,
    args: [
      loadTargetConfig(profile).config_hash,
      computeNextTick(now, profile).toISOString(),
      SCHEMA_VERSION,
      now.toISOString(),
    ],
  });
}

async function readState(tx: Transaction): Promise<StateRow> {
  const result = await tx.execute(
    'SELECT active_run_id, lease_owner, lease_expires_at, last_completed_tick FROM scheduler_state WHERE state_id = 1',
  );
  const row = result.rows[0];
  if (!row) throw new Error('lease: scheduler_state row missing after ensureState');
  return {
    active_run_id: row.active_run_id === null ? null : String(row.active_run_id),
    lease_owner: row.lease_owner === null ? null : String(row.lease_owner),
    lease_expires_at: row.lease_expires_at === null ? null : String(row.lease_expires_at),
    last_completed_tick: row.last_completed_tick === null ? null : String(row.last_completed_tick),
  };
}

/** Lease still valid? Unparseable expiries are treated as expired (self-healing). */
function leaseHeld(expiresAt: string | null, nowMs: number): boolean {
  if (expiresAt === null) return false;
  const expiresMs = Date.parse(expiresAt);
  return !Number.isNaN(expiresMs) && expiresMs > nowMs;
}

/**
 * Terminalizes an abandoned crashed run: `FAILED`/`INTERNAL_ERROR`, lease
 * columns cleared, `completed_at` set. Both restart paths — the
 * `resumeOrRecover` RECOVER branch and `createRun`'s expired-lease takeover —
 * call this, so no phantom `RUNNING` row survives a recovery in the §17 runs
 * index.
 */
async function terminalizeAbandonedRun(
  tx: Transaction,
  runId: string,
  nowIso: string,
): Promise<void> {
  await tx.execute({
    sql: `UPDATE runs
          SET lifecycle = 'FAILED', terminal_failure = 'INTERNAL_ERROR',
              lease_owner = NULL, lease_acquired_at = NULL, lease_expires_at = NULL,
              completed_at = ?, updated_at = ?
          WHERE run_id = ?`,
    args: [nowIso, nowIso, runId],
  });
}

/**
 * Takes the target lease on behalf of `key` unless an unexpired lease record
 * is still held (with or without an active run — standalone leases hold none).
 * An expiry that has passed is a takeover (`EXPIRED_TAKEN`). Writes
 * owner/expiry into scheduler_state; the caller commits.
 */
async function takeLease(
  tx: Transaction,
  state: StateRow,
  key: string,
  now: Date,
  expirySeconds: number,
): Promise<LeaseAcquisition> {
  const nowMs = now.getTime();
  if (leaseHeld(state.lease_expires_at, nowMs)) {
    return { acquired: false, reason: 'ACTIVE_RUN' };
  }
  const takeover = state.lease_expires_at !== null;
  const expiresAt = new Date(nowMs + expirySeconds * 1000).toISOString();
  await tx.execute({
    sql: 'UPDATE scheduler_state SET lease_owner = ?, lease_expires_at = ?, updated_at = ? WHERE state_id = 1',
    args: [key, expiresAt, now.toISOString()],
  });
  return takeover ? { acquired: true, reason: 'EXPIRED_TAKEN' } : { acquired: true };
}

async function runInTransaction<T>(db: DbClient, body: (tx: Transaction) => Promise<T>): Promise<T> {
  const tx = await db.transaction('write');
  try {
    const outcome = await body(tx);
    await tx.commit();
    return outcome;
  } catch (error) {
    if (!tx.closed) await tx.rollback();
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Lease acquisition
// ---------------------------------------------------------------------------

/**
 * Takes the target lease without creating a run. `expirySeconds` bounds how
 * long the lease survives without a heartbeat; `heartbeatSeconds` documents
 * the refresh cadence the holder must honor (the heartbeat step applies it).
 *
 * This standalone takeover deliberately does **not** terminalize or link any
 * run (it is lease acquisition, not a restart form): it manages only the
 * state-row lease record. A predecessor left `RUNNING` under it stays
 * reachable — `active_run_id` is untouched — so `resumeOrRecover` still owns
 * its recovery chain.
 */
export async function acquireLease(
  db: DbClient,
  key: string,
  opts: LeaseOptions,
): Promise<LeaseAcquisition> {
  const expirySeconds = opts.expirySeconds ?? LEASE_EXPIRY_SECONDS;
  return withStateLock(db, () =>
    runInTransaction(db, async (tx) => {
      const now = opts.clock.now();
      await ensureState(tx, 'production', now);
      const state = await readState(tx);
      return takeLease(tx, state, key, now, expirySeconds);
    }),
  );
}

// ---------------------------------------------------------------------------
// Idempotent run creation (lease + run + placeholder, one transaction)
// ---------------------------------------------------------------------------

/**
 * Creates the run for one tick, or recognizes a retry of the same tick. The
 * "placeholder" of the trigger stage is the run row itself: `TRIGGERED` /
 * `RUNNING`, graph and note hashes still NULL, awaiting the pipeline.
 *
 * A retry is any run already claiming the tick: the original run (same
 * idempotency key) or a recovery attempt of it (same `schedule_tick`; the
 * latest attempt wins). Retries return the existing run as
 * `DUPLICATE_NO_PUBLISH` and count the suppression — §5.5 reserves that
 * disposition for same-key retries alone.
 *
 * A newer tick arriving under a foreign, unexpired lease is summarized into
 * `skipped_ticks` (it never becomes a run) and reports `BUSY_SKIPPED` with
 * the requested tick key; this invocation publishes nothing.
 *
 * An expired-lease takeover over a still-`RUNNING` active run (crash + expiry
 * + next boundary) terminalizes the abandoned run (`FAILED`/`INTERNAL_ERROR`,
 * lease cleared), links the new run to it via `previous_run_id`, increments
 * `restart_recovery_count` — the same chain `resumeOrRecover` builds, by the
 * shared `terminalizeAbandonedRun` helper — while the new tick still
 * publishes (`NEW_TICK_PUBLISH`).
 */
export async function createRun(db: DbClient, input: CreateRunInput): Promise<CreateRunResult> {
  const scheduled = new Date(input.scheduledAt);
  if (Number.isNaN(scheduled.getTime())) {
    throw new TypeError(`createRun: scheduledAt is not a valid instant: ${input.scheduledAt}`);
  }
  const key = idempotencyKey(input.tickKey);
  const expirySeconds = LEASE_EXPIRY_SECONDS;

  return withStateLock(db, () =>
    runInTransaction(db, async (tx) => {
      const now = input.clock.now();
      const nowIso = now.toISOString();
      // The single scheduler_state row belongs to the production scheduler
      // (Task 43 ruling on the T23 review carry): a fresh insert made by a
      // demo run still carries the production config hash and due pointer.
      await ensureState(tx, 'production', now);

      // A retry is any run already claiming the tick: the original or the
      // latest of its recovery attempts (both share schedule_tick).
      const existing = await tx.execute({
        sql: `SELECT run_id FROM runs WHERE schedule_tick = ?
              ORDER BY created_at DESC, run_id DESC LIMIT 1`,
        args: [input.tickKey],
      });
      const prior = existing.rows[0];
      if (prior) {
        const runId = String(prior.run_id);
        await tx.execute({
          sql: 'UPDATE scheduler_state SET duplicate_suppressed_count = duplicate_suppressed_count + 1, updated_at = ? WHERE state_id = 1',
          args: [nowIso],
        });
        return { runId, disposition: 'DUPLICATE_NO_PUBLISH' };
      }

      const state = await readState(tx);
      const lease = await takeLease(tx, state, input.tickKey, now, expirySeconds);
      if (!lease.acquired) {
        // The active run (from an earlier tick) still holds the target: this
        // invocation must not publish. Summarize the tick; the next
        // invocation's recovery path owns the chain. Only production
        // boundaries enter the §5.7 ledger (T43 fix 2): a busy demo minute
        // is not a missed production boundary, so demo invocations return
        // BUSY_SKIPPED without writing a skipped_ticks row.
        if (input.profile === 'production') {
          await tx.execute({
            sql: 'INSERT OR IGNORE INTO skipped_ticks (tick_key, scheduled_at, recorded_at) VALUES (?, ?, ?)',
            args: [input.tickKey, input.scheduledAt, nowIso],
          });
        }
        return { disposition: 'BUSY_SKIPPED', tickKey: input.tickKey };
      }

      // EXPIRED_TAKEN over a still-RUNNING active run: the crashed run is
      // terminalized honestly and the new run joins its recovery chain
      // (§5.3), while the new tick itself still publishes.
      let previousRunId: string | null = null;
      if (lease.reason === 'EXPIRED_TAKEN' && state.active_run_id !== null) {
        const active = await tx.execute({
          sql: 'SELECT lifecycle FROM runs WHERE run_id = ?',
          args: [state.active_run_id],
        });
        const activeRow = active.rows[0];
        if (activeRow && String(activeRow.lifecycle) === 'RUNNING') {
          const abandonedRunId = state.active_run_id;
          await terminalizeAbandonedRun(tx, abandonedRunId, nowIso);
          await tx.execute({
            sql: 'UPDATE scheduler_state SET restart_recovery_count = restart_recovery_count + 1, updated_at = ? WHERE state_id = 1',
            args: [nowIso],
          });
          previousRunId = abandonedRunId;
        }
      }

      const runId = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + expirySeconds * 1000).toISOString();
      await tx.execute({
        sql: `INSERT INTO runs (
                run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
                target_config_hash, mode, profile,
                stage, lifecycle, retry_disposition,
                stage_timestamps, started_at,
                lease_owner, lease_acquired_at, lease_expires_at,
                previous_run_id,
                created_at, updated_at
              )
              VALUES (?, ?, ?, 'SCHEDULED', ?, ?, 'LIVE', ?, 'TRIGGERED', 'RUNNING', 'NEW_TICK_PUBLISH',
                      ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          runId,
          input.tickKey,
          input.scheduledAt,
          key,
          loadTargetConfig(input.profile).config_hash,
          input.profile,
          canonicalJson({ TRIGGERED: nowIso }),
          nowIso,
          input.tickKey,
          nowIso,
          leaseExpiresAt,
          previousRunId,
          nowIso,
          nowIso,
        ],
      });
      // The active-run pointer is shared (a demo run under the lease must
      // stay visible to resumeOrRecover's terminal-repair path), but the
      // production due pointer is not: demo semantics never advance it
      // (Task 43 ruling on the T23 review carry).
      await tx.execute({
        sql: `UPDATE scheduler_state
              SET active_run_id = ?, updated_at = ?
              WHERE state_id = 1`,
        args: [runId, nowIso],
      });
      if (input.profile === 'production') {
        await tx.execute({
          sql: `UPDATE scheduler_state
                SET next_due_tick = ?, updated_at = ?
                WHERE state_id = 1`,
          args: [computeNextTick(scheduled, input.profile).toISOString(), nowIso],
        });
      }
      // A tick that ultimately produced a run is not a skipped tick: drop any
      // summary recorded while the lease was busy.
      await tx.execute({
        sql: 'DELETE FROM skipped_ticks WHERE tick_key = ?',
        args: [input.tickKey],
      });
      return { runId, disposition: 'NEW_TICK_PUBLISH' };
    }),
  );
}

// ---------------------------------------------------------------------------
// Heartbeat
// ---------------------------------------------------------------------------

/**
 * Extends the run's lease by the heartbeat window (300 s). A run that is no
 * longer `RUNNING` is a silent no-op (heartbeats race completion); an unknown
 * run id is a caller error.
 */
export async function heartbeat(db: DbClient, runId: string, clock: Clock): Promise<void> {
  await withStateLock(db, () =>
    runInTransaction(db, async (tx) => {
      const now = clock.now();
      const nowIso = now.toISOString();
      const leaseExpiresAt = new Date(now.getTime() + HEARTBEAT_SECONDS * 1000).toISOString();

      const result = await tx.execute({
        sql: 'SELECT lifecycle FROM runs WHERE run_id = ?',
        args: [runId],
      });
      const row = result.rows[0];
      if (!row) throw new Error(`heartbeat: unknown run ${runId}`);
      if (String(row.lifecycle) !== 'RUNNING') return;

      await tx.execute({
        sql: 'UPDATE runs SET lease_expires_at = ?, updated_at = ? WHERE run_id = ?',
        args: [leaseExpiresAt, nowIso, runId],
      });
      await tx.execute({
        sql: `UPDATE scheduler_state
              SET lease_expires_at = ?, updated_at = ?
              WHERE state_id = 1 AND active_run_id = ?`,
        args: [leaseExpiresAt, nowIso, runId],
      });
    }),
  );
}

// ---------------------------------------------------------------------------
// Restart: resume or recover
// ---------------------------------------------------------------------------

/**
 * The restart decision (§5.3). A valid lease on the active run → `RESUME`;
 * an expired lease → terminalize the abandoned run (uniformly with the
 * takeover path) and create the linked `RECOVERING` attempt; no active run
 * (or one that already reached a terminal lifecycle) → `NONE`.
 */
export async function resumeOrRecover(db: DbClient, clock: Clock): Promise<RecoveryOutcome> {
  return withStateLock(db, () =>
    runInTransaction(db, async (tx): Promise<RecoveryOutcome> => {
      const now = clock.now();
      const nowIso = now.toISOString();
      await ensureState(tx, 'production', now);
      const state = await readState(tx);

      if (state.active_run_id === null) return { action: 'NONE' };

      const active = await tx.execute({
        sql: `SELECT run_id, schedule_tick, scheduled_at, trigger_type, target_config_hash,
                     mode, profile, lifecycle, lease_expires_at
              FROM runs WHERE run_id = ?`,
        args: [state.active_run_id],
      });
      const run = active.rows[0];
      if (!run) {
        // Dangling pointer repair: nothing to resume or recover.
        await clearActiveLease(tx, nowIso);
        return { action: 'NONE' };
      }
      if (String(run.lifecycle) !== 'RUNNING') {
        await clearActiveLease(tx, nowIso);
        return { action: 'NONE' };
      }

      const runExpiry = run.lease_expires_at === null ? null : String(run.lease_expires_at);
      const heldExpiry = leaseHeld(runExpiry, now.getTime())
        ? runExpiry
        : leaseHeld(state.lease_expires_at, now.getTime())
          ? state.lease_expires_at
          : null;
      if (heldExpiry !== null) {
        return { runId: String(run.run_id), action: 'RESUME' };
      }

      // Expired: terminalize the abandoned run (uniformly with the takeover
      // path — no phantom RUNNING row) and create the clearly linked recovery
      // attempt for the same logical tick.
      const scheduleTick = String(run.schedule_tick);
      const abandonedRunId = String(run.run_id);
      const priorAttempts = await tx.execute({
        sql: 'SELECT COUNT(*) AS n FROM runs WHERE schedule_tick = ?',
        args: [scheduleTick],
      });
      const attempt = Number(priorAttempts.rows[0]?.n ?? 0);
      const recoveryKey = `${scheduleTick}:recovery:${attempt}`;

      const runId = randomUUID();
      const leaseExpiresAt = new Date(now.getTime() + LEASE_EXPIRY_SECONDS * 1000).toISOString();
      await tx.execute({
        sql: `INSERT INTO runs (
                run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
                target_config_hash, mode, profile,
                stage, lifecycle, retry_disposition,
                stage_timestamps, started_at,
                lease_owner, lease_acquired_at, lease_expires_at,
                previous_run_id,
                created_at, updated_at
              )
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'RECOVERING', 'RUNNING', 'RECOVER',
                      ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          runId,
          scheduleTick,
          String(run.scheduled_at),
          String(run.trigger_type),
          recoveryKey,
          String(run.target_config_hash),
          String(run.mode),
          String(run.profile),
          canonicalJson({ RECOVERING: nowIso }),
          nowIso,
          scheduleTick,
          nowIso,
          leaseExpiresAt,
          abandonedRunId,
          nowIso,
          nowIso,
        ],
      });
      await terminalizeAbandonedRun(tx, abandonedRunId, nowIso);
      await tx.execute({
        sql: `UPDATE scheduler_state
              SET active_run_id = ?, lease_owner = ?, lease_expires_at = ?,
                  restart_recovery_count = restart_recovery_count + 1, updated_at = ?
              WHERE state_id = 1`,
        args: [runId, scheduleTick, leaseExpiresAt, nowIso],
      });
      return { runId, action: 'RECOVER' };
    }),
  );
}

async function clearActiveLease(tx: Transaction, nowIso: string): Promise<void> {
  await tx.execute({
    sql: `UPDATE scheduler_state
          SET active_run_id = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE state_id = 1`,
    args: [nowIso],
  });
}

// ---------------------------------------------------------------------------
// Missed ticks: summarize, never replay (§5.7)
// ---------------------------------------------------------------------------

/**
 * One `skipped_ticks` row per production boundary that passed since
 * `last_completed_tick` without producing a run. Idempotent (the tick key is
 * the row's primary key); boundaries that already have a run are not missed.
 * Returns the number of rows recorded by this call. Nothing here is ever
 * replayed as a fresh analysis.
 */
export async function markMissedTicks(db: DbClient, clock: Clock): Promise<number> {
  return withStateLock(db, () =>
    runInTransaction(db, async (tx) => {
      const now = clock.now();
      const nowMs = now.getTime();
      await ensureState(tx, 'production', now);
      const state = await readState(tx);
      if (state.last_completed_tick === null) return 0;

      const startMs = Date.parse(state.last_completed_tick);
      if (Number.isNaN(startMs)) {
        // Format drift in a future completion writer must not silently stop
        // SKIP_MISSED summarization (§5.7); fail loudly instead.
        throw new Error(
          `markMissedTicks: last_completed_tick is not a parsable instant: ${state.last_completed_tick}`,
        );
      }

      let first =
        Math.floor(startMs / PRODUCTION_TICK_INTERVAL_MS) * PRODUCTION_TICK_INTERVAL_MS
        + PRODUCTION_TICK_INTERVAL_MS;
      const last = Math.floor(nowMs / PRODUCTION_TICK_INTERVAL_MS) * PRODUCTION_TICK_INTERVAL_MS;

      let recorded = 0;
      for (; first <= last; first += PRODUCTION_TICK_INTERVAL_MS) {
        const scheduledAt = new Date(first).toISOString();
        const missedKey = tickKey(scheduledAt);

        const hasRun = await tx.execute({
          sql: 'SELECT 1 AS present FROM runs WHERE schedule_tick = ? LIMIT 1',
          args: [missedKey],
        });
        if (hasRun.rows.length > 0) continue;

        const inserted = await tx.execute({
          sql: `INSERT OR IGNORE INTO skipped_ticks (tick_key, scheduled_at, recorded_at)
                VALUES (?, ?, ?)`,
          args: [missedKey, scheduledAt, now.toISOString()],
        });
        recorded += inserted.rowsAffected;
      }
      return recorded;
    }),
  );
}
