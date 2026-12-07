#!/usr/bin/env node
/**
 * Demo loop (§2, ADR-7; Task 43) — drives the labeled 60-second demo profile
 * against the deployed app by POSTing the manual tick route every 60 s.
 * RECTOR/judge-run only; never part of the production schedule.
 *
 * Secrets come from the environment, never literals, and are never printed:
 * - `TICK_TRIGGER_SECRET`  — bearer secret of POST /api/scheduler/manual-tick (required)
 * - `VERCEL_PROTECTION_BYPASS` — deployment-protection bypass header value
 *   (required while protection is on, until the Task 65 flip)
 * - `TRACEWHY_BASE_URL`    — defaults to https://tracewhy.rectorspace.com
 *
 * Output is one line per attempt: timestamp, HTTP status, and the route's
 * public JSON (disposition/run id). Values of secrets never appear anywhere.
 */

const base = process.env['TRACEWHY_BASE_URL'] ?? 'https://tracewhy.rectorspace.com';
const tickTriggerSecret = process.env['TICK_TRIGGER_SECRET'];
const protectionBypass = process.env['VERCEL_PROTECTION_BYPASS'];

const missing = [];
if (!tickTriggerSecret) missing.push('TICK_TRIGGER_SECRET');
if (!protectionBypass) missing.push('VERCEL_PROTECTION_BYPASS');
if (missing.length > 0) {
  console.error(`demo-loop: missing required env vars: ${missing.join(', ')}`);
  process.exit(2);
}

const url = `${base.replace(/\/+$/, '')}/api/scheduler/manual-tick`;
const headers = {
  'content-type': 'application/json',
  authorization: `Bearer ${tickTriggerSecret}`,
  'x-vercel-protection-bypass': protectionBypass,
};

let running = true;
process.on('SIGINT', () => {
  running = false;
});

const INTERVAL_MS = 60_000;

console.log(`demo-loop: POST ${url} every ${INTERVAL_MS / 1000}s (Ctrl-C to stop)`);

for (let attempt = 1; running; attempt += 1) {
  const startedAt = new Date().toISOString();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profile: 'demo' }),
    });
    const body = await response.text();
    console.log(`[${startedAt}] #${attempt} status=${response.status} body=${body.slice(0, 500)}`);
  } catch (error) {
    console.log(`[${startedAt}] #${attempt} fetch failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  await new Promise((resolve) => setTimeout(resolve, INTERVAL_MS));
}
console.log('demo-loop: stopped');
