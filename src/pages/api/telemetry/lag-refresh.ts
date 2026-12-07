/**
 * `GET /api/telemetry/lag-refresh` — the daily §19 operations-telemetry
 * refresh (Task 43 cron `0 6 * * *`).
 *
 * Auth: `Authorization: Bearer ${CRON_SECRET}` (same gate as the tick
 * route). The refresh is telemetry, never enforcement:
 *
 * - samples the `market_24h` and `pool_trade` field groups against the live
 *   CoinGecko facade (`src/lib/telemetry/lag-sample.ts`), persisting one
 *   `freshness_samples` row per group attached to the latest run;
 * - stamps nearest-rank `p50_seconds`/`p95_seconds` per field group over all
 *   measurable samples onto that group's rows (G11 percentile method) —
 *   `provider_lag_p50/p95` stays queryable from `freshness_samples`
 *   (Task 45 metrics map);
 * - recomputes the `scheduler_state` telemetry columns of record from the
 *   runs and publications tables (production profile only).
 *
 * The frozen `TargetConfig.freshness_limits` (including `p95_seconds`) is
 * never rewritten — a limit change is a new registered config. With no runs
 * yet (before Day 1) the route samples nothing and reports `refreshed:
 * false`; secrets and provider URLs never appear in any response.
 */

import type { APIRoute } from 'astro';

import { jsonError, jsonOk, requireBearer } from '../../../lib/http/bearer';
import { buildPipelineDeps } from '../../../lib/pipeline/deps';
import { refreshSamplePercentiles, refreshSchedulerTelemetry } from '../../../lib/scheduler/telemetry';
import { sampleFieldLag } from '../../../lib/telemetry/lag-sample';

export const GET: APIRoute = async ({ request }) => {
  const denied = requireBearer(request, 'CRON_SECRET');
  if (denied !== null) return denied;

  const deps = await buildPipelineDeps(process.env);
  try {
    if (deps.cg === null) {
      return jsonError({ error: 'CoinGecko client not configured' }, 503);
    }
    const latest = await deps.db.execute(
      'SELECT run_id FROM runs ORDER BY created_at DESC, run_id DESC LIMIT 1',
    );
    const row = latest.rows[0];
    if (!row) {
      return jsonOk({ refreshed: false, reason: 'no_runs' });
    }
    const runId = String(row.run_id);
    const samples = await sampleFieldLag(deps.db, deps.cg, deps.config, runId);
    const sampled = Object.fromEntries(samples.map((sample) => [sample.field_group, sample]));
    const percentiles = await refreshSamplePercentiles(deps.db, ['market_24h', 'pool_trade']);
    const telemetry = await refreshSchedulerTelemetry(deps.db);
    return jsonOk({ refreshed: true, runId, sampled, percentiles, telemetry });
  } finally {
    await deps.db.close();
  }
};
