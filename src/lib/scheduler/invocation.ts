/**
 * The scheduler invocation layer (§5; Task 43).
 *
 * `invokeScheduledTick` is the one code path both HTTP triggers share — the
 * cron route (`GET /api/scheduler/tick`, production profile) and the demo
 * manual route (`POST /api/scheduler/manual-tick`, demo profile). One
 * invocation, in order:
 *
 * 1. `dbNow(db)` — database time is authoritative (§5); the scheduler Clock
 *    for every lease/idempotency decision is pinned to that instant (the
 *    module API stays Clock-injected; the route pins it here).
 * 2. `resumeOrRecover` **before** `createRun` — restart repair first: a
 *    terminal-but-leased predecessor releases the lease; an expired lease
 *    terminalizes the abandoned run and links a RECOVERING attempt, which
 *    this invocation then drives to completion (best-effort: its own
 *    interruption never blocks the new tick; T23 review carry).
 * 3. `markMissedTicks` — older boundaries summarize into `skipped_ticks`,
 *    never replayed as fresh analyses.
 * 4. The due tick is computed here from the same `dbNow` instant — the
 *    production anchor at or just before DB time, or the UTC minute floor
 *    for the demo profile. **Caller contract:** routes never accept a tick
 *    instant from the request, so a caller cannot replay a summarized tick
 *    or resurrect its `skipped_ticks` row (T23 review carry).
 * 5. `createRun` → `runPipeline` for the newly created run; `refreshSchedulerTelemetry`
 *    after every completed attempt.
 *
 * Arms (§6 RetryDisposition mapping):
 * - `NEW_TICK_PUBLISH` — the invocation's own run; `published` reports the
 *   PUBLISHED stage's completion.
 * - `DUPLICATE_NO_PUBLISH` — a same-tick retry; always `published: false`
 *   (the run of record is reported with its persisted lifecycle).
 * - `BUSY_SKIPPED` — a newer tick arrived under a foreign, unexpired lease:
 *   a distinct response carrying the **requested** tick key and no run id —
 *   never another run's identity (T23 review carry).
 * - `INTERRUPTED` — the pipeline crashed mid-stage; the run row stays
 *   RUNNING and recovery owns it.
 */

import type { DbClient } from '../db/client';
import { buildPipelineDeps, type PipelineDeps } from '../pipeline/deps';
import { PipelineInterrupted, runPipeline } from '../pipeline/run';
import { dbNow, minuteFloorUtc, PRODUCTION_TICK_INTERVAL_MS, tickKey, type Clock } from './clock';
import { createRun, markMissedTicks, resumeOrRecover } from './lease';
import { refreshSchedulerTelemetry } from './telemetry';
import type { TargetProfile } from '../../config/target';

export type TickDisposition =
  | 'NEW_TICK_PUBLISH'
  | 'DUPLICATE_NO_PUBLISH'
  | 'BUSY_SKIPPED'
  | 'INTERRUPTED';

export interface TickResult {
  disposition: TickDisposition;
  tickKey: string;
  runId: string | null;
  lifecycle: string | null;
  sufficiency: string | null;
  published: boolean;
}

/** The production anchor at or just before `now` — the tick this invocation covers. */
export function anchorAtOrBefore(now: Date): Date {
  return new Date(Math.floor(now.getTime() / PRODUCTION_TICK_INTERVAL_MS) * PRODUCTION_TICK_INTERVAL_MS);
}

async function runLifecycleOf(db: DbClient, runId: string): Promise<{ lifecycle: string | null; sufficiency: string | null }> {
  const result = await db.execute({
    sql: 'SELECT lifecycle, sufficiency_verdict FROM runs WHERE run_id = ?',
    args: [runId],
  });
  const row = result.rows[0];
  if (!row) return { lifecycle: null, sufficiency: null };
  return {
    lifecycle: row.lifecycle === null ? null : String(row.lifecycle),
    sufficiency: row.sufficiency_verdict === null ? null : String(row.sufficiency_verdict),
  };
}

export interface InvokeOptions {
  profile: TargetProfile;
  /**
   * Test seam (DI boundary): prebuilt pipeline deps. The HTTP routes always
   * build deps from the environment via `buildPipelineDeps(env, { fixtureDir })`
   * per the brief; tests inject fixture-backed deps with a deterministic
   * clock so the full happy path is verifiable at any wall-clock position.
   * The caller owns the injected deps' lifecycle (the invocation never
   * closes them).
   */
  deps?: PipelineDeps;
}

/**
 * Drives one scheduled-tick invocation end to end on `deps.db`. The scheduler
 * Clock is pinned from `dbNow` — database time is authoritative (§5). The
 * pipeline's acquisition clock comes from the deps (SystemClock in
 * production, injected by tests); every scheduler decision uses the pinned
 * dbNow instant.
 */
export async function invokeScheduledTick(env: NodeJS.ProcessEnv, opts: InvokeOptions): Promise<TickResult> {
  const owned = opts.deps === undefined;
  const deps: PipelineDeps = opts.deps ?? (await buildPipelineDeps(env, { profile: opts.profile }));
  try {
    const now = await dbNow(deps.db);
    const schedulerClock: Clock = { now: () => now };

    // Restart repair first (T23 carry): release a terminal predecessor's
    // lease, or terminalize an expired one and drive its recovery attempt.
    const recovery = await resumeOrRecover(deps.db, schedulerClock);
    if (recovery.action === 'RECOVER' && recovery.runId !== undefined) {
      try {
        await runPipeline(deps, recovery.runId);
        await refreshSchedulerTelemetry(deps.db);
      } catch (error) {
        if (!(error instanceof PipelineInterrupted)) throw error;
        // Best-effort: the recovering attempt stays RUNNING for the next
        // invocation; the new tick below still proceeds.
      }
    }
    await markMissedTicks(deps.db, schedulerClock);

    const scheduledAt =
      opts.profile === 'demo' ? minuteFloorUtc(now) : anchorAtOrBefore(now);
    // Demo-scoped namespace (T43 fix 1): demo keys can never collide with —
    // duplicate against, or race away — a production tick's key.
    const key = tickKey(scheduledAt.toISOString(), opts.profile);
    const created = await createRun(deps.db, {
      tickKey: key,
      scheduledAt: scheduledAt.toISOString(),
      profile: opts.profile,
      clock: schedulerClock,
    });

    if (created.disposition === 'BUSY_SKIPPED') {
      return {
        disposition: 'BUSY_SKIPPED',
        tickKey: created.tickKey,
        runId: null,
        lifecycle: null,
        sufficiency: null,
        published: false,
      };
    }
    if (created.disposition === 'DUPLICATE_NO_PUBLISH') {
      const row = await runLifecycleOf(deps.db, created.runId);
      return {
        disposition: 'DUPLICATE_NO_PUBLISH',
        tickKey: key,
        runId: created.runId,
        lifecycle: row.lifecycle,
        sufficiency: row.sufficiency,
        published: false,
      };
    }

    try {
      const outcome = await runPipeline(deps, created.runId);
      await refreshSchedulerTelemetry(deps.db);
      return {
        disposition: 'NEW_TICK_PUBLISH',
        tickKey: key,
        runId: outcome.runId,
        lifecycle: outcome.lifecycle,
        sufficiency: outcome.sufficiency ?? null,
        published: outcome.stageHashes['PUBLISHED'] !== undefined,
      };
    } catch (error) {
      if (!(error instanceof PipelineInterrupted)) throw error;
      return {
        disposition: 'INTERRUPTED',
        tickKey: key,
        runId: created.runId,
        lifecycle: 'RUNNING',
        sufficiency: null,
        published: false,
      };
    }
  } finally {
    if (owned) await deps.db.close();
  }
}
