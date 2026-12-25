# PARKED — 2026-12-25

Hackathon lost; announcement published. Site stays live as portfolio at tracewhy.rectorspace.com.

Stopped: all 3 `crons` in vercel.json (scheduler tick, delivery sweep, lag-refresh). No local processes were running.

Restore: `cp vercel.json.parked-backup vercel.json` then redeploy with `vercel --prod`.

## API gate — 2026-12-25

`src/middleware.ts` returns `410 {"status":"parked","reason":"project parked — hackathon wind-down 2026-12-25"}` (JSON, strict CSP) for every `/api/*` request before any handler, provider, DB, or KV work runs. Set `API_PARKED=0` to disable the gate; unset or any other value keeps it on. Pages and read-only `/runs/*.json` artifacts pass through unchanged. The HTTP test harness sets `API_PARKED=0` so the existing handler assertions keep exercising the real routes.

Degradation: pages stay live and `/runs/*.json` artifacts keep serving from the read-only DB. Scheduled jobs (tick, sweep, lag-refresh) stay stopped via the parked `vercel.json`; the gate closes the remaining live API surface (scheduler/tick, scheduler/manual-tick, delivery/sweep, telemetry/lag-refresh).
