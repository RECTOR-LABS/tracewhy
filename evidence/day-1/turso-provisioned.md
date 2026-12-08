# Turso provisioning — tracewhy (Task 47, controller-run 2026-12-08)

Provisioned through the Vercel Marketplace `tursocloud/database` integration, controller CLI on
RECTOR's authorization (leg 12 decision form: "cli_add_starter").

- **Resource:** `tracewhy-turso` — status Available, ownership OWNED (no `claim_status` sandbox)
- **Billing plan:** Starter — deviation of record: the plan text names the "Free plan", which no
  longer exists on the Turso marketplace (plans are starter/developer/scaler/pro; same deviation
  as lpverdict's T28). Starter is the successor cheapest tier; removable/downgradable if it
  proves metered.
- **Connected project:** `tracewhy` — production, preview, development (all three carry the
  injected `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN`; secret storage holds the same pair for
  local runs, count-verified, values never printed)
- **Schema:** `scripts/db/migrate.ts` applied `001_init.sql` (exit 0) — 9 domain tables +
  `_migrations` ledger on the dedicated database; `scheduler_state` present, 0 rows
- **Correction of record:** an initial mis-install (2026-12-08) attached the shared
  `lpverdict-turso` resource to this project; disconnected surgically (lpverdict's own
  attachment untouched), stray tables cleaned from that database with counts-of-record, and the
  dedicated database re-migrated. See `slate/rector-asks.md` (leg 12) and
  `slate/tracewhy-turso-verify-report.md`.
- **Consumers:** Task 20's `openDb()`; schema applied by Task 48 Step 1 (verified) — the
  scheduler tick and delivery sweep run against this database in production (G8 proven live
  2026-12-08 23:45:22 UTC, first run `6d97dda1`).
