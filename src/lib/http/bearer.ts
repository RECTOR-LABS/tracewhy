/**
 * Bearer-secret gate for scheduler and telemetry routes (§5, §22).
 *
 * Vercel Cron sends `Authorization: Bearer ${CRON_SECRET}` when the env var
 * is set; the manual route uses the same scheme with `TICK_TRIGGER_SECRET`.
 * Secrets never appear in responses or logs; comparison is constant-time
 * over SHA-256 digests. A route without its configured secret fails closed
 * (503) — it never runs unauthenticated.
 */

import { createHash, timingSafeEqual } from 'node:crypto';

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
  });
}

/**
 * Returns a deny Response (401 wrong/missing bearer, 503 unconfigured
 * secret) or null when the caller is authorized.
 */
export function requireBearer(request: Request, envName: string): Response | null {
  const secret = process.env[envName];
  if (secret === undefined || secret === '') {
    return jsonResponse({ error: `${envName} is not configured; refusing unauthenticated invocation` }, 503);
  }
  const header = request.headers.get('authorization') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
  const expected = new Uint8Array(createHash('sha256').update(secret).digest());
  const observed = new Uint8Array(createHash('sha256').update(provided).digest());
  if (provided === '' || !timingSafeEqual(expected, observed)) {
    return jsonResponse({ error: 'unauthorized' }, 401);
  }
  return null;
}

export function jsonError(body: unknown, status: number): Response {
  return jsonResponse(body, status);
}

export function jsonOk(body: unknown, status = 200): Response {
  return jsonResponse(body, status);
}
