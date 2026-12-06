/**
 * `POST /api/scheduler/manual-tick` — the demo-only manual trigger (§2, §5,
 * Task 43). The labeled 60-second demo profile is invoked through this route
 * (ADR-7): RECTOR/judge runs drive it via `scripts/demo/demo-loop.mjs`.
 *
 * Auth: `Authorization: Bearer ${TICK_TRIGGER_SECRET}` (401 otherwise; the
 * route fails closed when the secret is unconfigured). The body accepts
 * `{"profile":"demo"}` **only** — any other profile (including
 * `'production'`), missing profile, or invalid JSON is a 400: the manual
 * surface can never create production runs, whose ticks come from cron or
 * the CLI alone. The demo tick's `scheduled_at` is the UTC minute floor of
 * DB time, so retries within the same minute deduplicate onto one run.
 *
 * Responses mirror the cron route (see `src/pages/api/scheduler/tick.ts`).
 */

import type { APIRoute } from 'astro';

import { jsonError, jsonOk, requireBearer } from '../../../lib/http/bearer';
import { invokeScheduledTick } from '../../../lib/scheduler/invocation';

export const POST: APIRoute = async ({ request }) => {
  const denied = requireBearer(request, 'TICK_TRIGGER_SECRET');
  if (denied !== null) return denied;

  let profile: unknown;
  try {
    const body = (await request.json()) as { profile?: unknown } | null;
    profile = body === null ? undefined : body['profile'];
  } catch {
    profile = undefined;
  }
  if (profile !== 'demo') {
    return jsonError({ error: 'manual ticks accept {"profile":"demo"} only' }, 400);
  }

  const result = await invokeScheduledTick(process.env, { profile: 'demo' });
  if (result.disposition === 'INTERRUPTED') {
    return jsonError(result, 500);
  }
  return jsonOk(result);
};
