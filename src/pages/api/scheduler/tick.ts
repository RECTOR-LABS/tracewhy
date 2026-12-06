/**
 * `GET /api/scheduler/tick` — the Vercel Cron entry point (§5, Task 43).
 *
 * Auth: `Authorization: Bearer ${CRON_SECRET}` (Vercel Cron sends it when
 * the env var is set); the route fails closed (503) when the secret is not
 * configured and 401s on any other caller. Everything else is the shared
 * invocation layer: DB-time-authoritative tick computation, restart repair
 * before run creation, missed-tick summarization, one `createRun` →
 * `runPipeline` attempt, scheduler telemetry refresh. The due tick is
 * computed from `dbNow` inside the invocation — the route never accepts a
 * tick instant from the request, so a caller cannot replay a summarized
 * tick or resurrect its `skipped_ticks` row (T23 review carry; `createRun`
 * itself has no staleness gate and is unreachable with stale keys here).
 *
 * Responses (application/json):
 * - 200 `{ disposition: 'NEW_TICK_PUBLISH', runId, tickKey, lifecycle,
 *   sufficiency, published }` — the invocation's own run;
 * - 200 `disposition: 'DUPLICATE_NO_PUBLISH'` with `published: false` —
 *   same-tick retry, reports the run of record;
 * - 200 `disposition: 'BUSY_SKIPPED'` — the requested tick key only, no
 *   other run's identity;
 * - 500 `disposition: 'INTERRUPTED'` — pipeline crash mid-stage; the run
 *   stays RUNNING for recovery.
 */

import type { APIRoute } from 'astro';

import { jsonError, jsonOk, requireBearer } from '../../../lib/http/bearer';
import { invokeScheduledTick } from '../../../lib/scheduler/invocation';

export const GET: APIRoute = async ({ request }) => {
  const denied = requireBearer(request, 'CRON_SECRET');
  if (denied !== null) return denied;

  const result = await invokeScheduledTick(process.env, { profile: 'production' });
  if (result.disposition === 'INTERRUPTED') {
    return jsonError(result, 500);
  }
  return jsonOk(result);
};
