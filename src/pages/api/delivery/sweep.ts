/**
 * `GET /api/delivery/sweep` — the per-minute delivery sweep (§22, Task 44).
 *
 * vercel.json registers this route on `* * * * *`: PENDING deliveries whose
 * `next_attempt_at` is due (pinned from `dbNow` — database time is
 * authoritative) retry up to the 3-attempt ladder with [60, 300] s backoff,
 * ending SENT or FAILED. The first attempt itself is not this route's job —
 * it posts post-response via `waitUntil` inside the tick invocation; the
 * sweep is the bounded retry driver.
 *
 * Auth: `Authorization: Bearer ${CRON_SECRET}` (Vercel Cron sends it when
 * the env var is set; 401 otherwise). The route fails closed (503) when the
 * delivery lane (Telegram token/chat pair) is unconfigured — an unconfigured
 * lane never silently consumes retries. The bot token travels in the request
 * path to api.telegram.org only; every recorded error string is sanitized by
 * the deliverer before storage (§18/§22).
 */

import type { APIRoute } from 'astro';

import { openDb } from '../../../lib/db/client';
import { createDeliverer } from '../../../lib/delivery/telegram';
import { deliveryLaneFrom, processPendingDeliveries } from '../../../lib/delivery/worker';
import { jsonError, jsonOk, requireBearer } from '../../../lib/http/bearer';
import { dbNow } from '../../../lib/scheduler/clock';

export const GET: APIRoute = async ({ request }) => {
  const denied = requireBearer(request, 'CRON_SECRET');
  if (denied !== null) return denied;

  const lane = deliveryLaneFrom(process.env);
  if (lane === null) {
    return jsonError({ error: 'delivery lane is not configured; refusing to sweep' }, 503);
  }

  const db = await openDb();
  try {
    const now = await dbNow(db);
    const summary = await processPendingDeliveries(db, {
      clock: { now: () => now },
      deliverer: createDeliverer({ botToken: lane.botToken, chatId: lane.chatId }),
    });
    return jsonOk(summary);
  } finally {
    await db.close();
  }
};
