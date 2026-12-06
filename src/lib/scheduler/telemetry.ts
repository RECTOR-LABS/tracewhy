/**
 * Scheduler telemetry refresh (§15 SchedulerState, §19 operations telemetry).
 *
 * Two responsibilities, one module:
 * - `refreshSchedulerTelemetry` — recomputes the scheduler_state telemetry
 *   columns of record from persisted state: the latest **completed
 *   production** run's tick (`last_completed_tick`), its accepted graph hash
 *   and publication hash, and the latest succeeded `CONTEXT_SUFFICIENT`
 *   run's identity (`last_sufficient_run_id/at`). The tick route calls it
 *   after every completed pipeline attempt; the daily lag refresh calls it as
 *   a recompute-from-history backstop. Source-of-truth derived and
 *   idempotent — never a second convention for writing these columns.
 * - `refreshSamplePercentiles` — the daily `provider_lag_p50/p95` refresh
 *   (§19: telemetry, not enforcement): nearest-rank percentiles (the G11
 *   method — slow outliers never discarded) over every measurable sample of
 *   a field group, stamped onto that group's `freshness_samples` rows. The
 *   frozen `TargetConfig.freshness_limits` limit is never rewritten here — a
 *   limit change is a new registered config.
 *
 * Both writes run in one transaction each and touch only `scheduler_state`
 * and `freshness_samples`. Demo-profile runs are excluded: the shared
 * scheduler_state row belongs to the production scheduler (Task 43 ruling on
 * the T23 review carry — demo telemetry must never overwrite production
 * pointers).
 */

import type { InValue } from '@libsql/client';

import type { DbClient } from '../db/client';
import { dbNow } from './clock';

/** Nearest-rank percentile over an ascending-sorted copy (G11 method). */
export function nearestRank(values: number[], pct: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(Math.max(Math.ceil((pct / 100) * sorted.length), 1), sorted.length);
  return sorted[rank - 1]!;
}

export interface SchedulerTelemetrySnapshot {
  lastCompletedTick: string | null;
  lastAcceptedGraphHash: string | null;
  lastPublicationHash: string | null;
  lastSufficientRunId: string | null;
  lastSufficientRunAt: string | null;
}

interface LatestRunRow {
  run_id: unknown;
  scheduled_at: unknown;
  graph_hash: unknown;
}

async function latestCompletedProductionRun(db: DbClient): Promise<LatestRunRow | null> {
  const result = await db.execute(
    `SELECT run_id, scheduled_at, graph_hash FROM runs
     WHERE completed_at IS NOT NULL AND profile = 'production'
     ORDER BY completed_at DESC, run_id DESC LIMIT 1`,
  );
  const row = result.rows[0];
  return row
    ? { run_id: row.run_id, scheduled_at: row.scheduled_at, graph_hash: row.graph_hash }
    : null;
}

/**
 * Recomputes and writes the scheduler_state telemetry columns from the runs
 * and publications tables. `last_completed_tick` records the completed
 * tick's **scheduled_at instant** — `markMissedTicks` derives the missed
 * boundaries from it (Task 23). `last_sufficient_run_*` keep their previous
 * value when no sufficient run exists (they record the latest sufficient
 * run ever, consumers window on the timestamp); everything else mirrors the
 * latest completed production run, including nulls (an operational note
 * without a publication must not leave a stale publication hash behind).
 */
export async function refreshSchedulerTelemetry(db: DbClient): Promise<SchedulerTelemetrySnapshot> {
  const now = await dbNow(db);
  const nowIso = now.toISOString();
  const latest = await latestCompletedProductionRun(db);
  const lastCompletedTick =
    latest === null || latest.scheduled_at === null ? null : String(latest.scheduled_at);
  const lastAcceptedGraphHash = latest === null || latest.graph_hash === null ? null : String(latest.graph_hash);

  let lastPublicationHash: string | null = null;
  if (latest !== null) {
    const publication = await db.execute({
      sql: 'SELECT publication_hash FROM publications WHERE published_run_id = ? LIMIT 1',
      args: [String(latest.run_id)],
    });
    const row = publication.rows[0];
    lastPublicationHash = row ? String(row.publication_hash) : null;
  }

  const sufficient = await db.execute(
    `SELECT run_id, completed_at FROM runs
     WHERE lifecycle = 'SUCCEEDED' AND sufficiency_verdict = 'CONTEXT_SUFFICIENT'
       AND profile = 'production' AND completed_at IS NOT NULL
     ORDER BY completed_at DESC, run_id DESC LIMIT 1`,
  );
  const sufficientRow = sufficient.rows[0];

  const statements: Array<{ sql: string; args: InValue[] }> = [
    {
      sql: `UPDATE scheduler_state
            SET last_completed_tick = ?, last_accepted_graph_hash = ?, last_publication_hash = ?,
                updated_at = ?
            WHERE state_id = 1`,
      args: [lastCompletedTick, lastAcceptedGraphHash, lastPublicationHash, nowIso],
    },
  ];
  if (sufficientRow) {
    statements.push({
      sql: `UPDATE scheduler_state
            SET last_sufficient_run_id = ?, last_sufficient_run_at = ?, updated_at = ?
            WHERE state_id = 1`,
      args: [String(sufficientRow.run_id), String(sufficientRow.completed_at), nowIso],
    });
  }
  await db.batch(statements, 'write');

  return {
    lastCompletedTick,
    lastAcceptedGraphHash,
    lastPublicationHash,
    lastSufficientRunId: sufficientRow ? String(sufficientRow.run_id) : null,
    lastSufficientRunAt: sufficientRow ? String(sufficientRow.completed_at) : null,
  };
}

/**
 * Stamps nearest-rank p50/p95 lag over each field group's measurable samples
 * onto that group's `freshness_samples` rows (the daily §19 refresh). Rows
 * whose measured lag is NULL (failed or proxy-immeasurable samples) keep
 * their group's refreshed percentiles but contribute none. Returns the
 * refreshed per-group percentiles.
 */
export async function refreshSamplePercentiles(
  db: DbClient,
  groups: ReadonlyArray<'market_24h' | 'pool_trade' | 'rpc' | 'candles'>,
): Promise<Record<string, { p50Seconds: number | null; p95Seconds: number | null }>> {
  const refreshed: Record<string, { p50Seconds: number | null; p95Seconds: number | null }> = {};
  for (const group of groups) {
    const result = await db.execute({
      sql: 'SELECT measured_lag_seconds FROM freshness_samples WHERE field_group = ?',
      args: [group],
    });
    const lags = result.rows
      .map((row) => row.measured_lag_seconds)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    const p50Seconds = nearestRank(lags, 50);
    const p95Seconds = nearestRank(lags, 95);
    refreshed[group] = { p50Seconds, p95Seconds };
    await db.execute({
      sql: 'UPDATE freshness_samples SET p50_seconds = ?, p95_seconds = ? WHERE field_group = ?',
      args: [p50Seconds, p95Seconds, group],
    });
  }
  return refreshed;
}
