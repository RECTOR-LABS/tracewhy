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
 *
 * Delivery (§22, Task 44): a first-attempt publication-push on a
 * NEW_TICK_PUBLISH run posts strictly after this response returns, via
 * `waitUntil` — the invocation path never blocks on delivery. Quiet ticks,
 * replays, and every non-published disposition (DUPLICATE_NO_PUBLISH, and
 * BUSY_SKIPPED per the T43 ruling of record) never trigger delivery.
 */

import type { APIRoute } from 'astro';

import { waitUntil } from '@vercel/functions';

import { deliverNewPublication } from '../../../lib/delivery/worker';
import { jsonError, jsonOk, requireBearer } from '../../../lib/http/bearer';
import { invokeScheduledTick } from '../../../lib/scheduler/invocation';

export const GET: APIRoute = async ({ request }) => {
  const denied = requireBearer(request, 'CRON_SECRET');
  if (denied !== null) return denied;

  const result = await invokeScheduledTick(process.env, { profile: 'production' });
  if (result.disposition === 'INTERRUPTED') {
    return jsonError(result, 500);
  }
  if (result.disposition === 'NEW_TICK_PUBLISH' && result.published && result.runId !== null) {
    // Harness safety: the http harness spawns the server without the Telegram
    // pair (tests/http/harness.ts), so the lane is unconfigured there —
    // `deliverNewPublication` returns before touching any state, and a
    // dropped waitUntil promise off Vercel performs nothing.
    waitUntil(deliverNewPublication(process.env, result.runId));
  }
  return jsonOk(result);
};
