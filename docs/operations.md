# TraceWhy operations

Operational runbook for the scheduler, its triggers and its telemetry
(SPEC-BE §5, §11, §19; plan Task 43, extended by Task 45). Secrets are named
here, never shown: values live in backend env/secret storage only.

## Environment names

| Name | Used by | Notes |
| --- | --- | --- |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | all routes, CLI | durable state; the serving credential is read-only and scoped to the public projection |
| `CRON_SECRET` | `GET /api/scheduler/tick`, `GET /api/telemetry/lag-refresh` | Vercel Cron sends it as `Authorization: Bearer ${CRON_SECRET}` when the variable is set |
| `TICK_TRIGGER_SECRET` | `POST /api/scheduler/manual-tick` | demo trigger bearer; separate from `CRON_SECRET` |
| `COINGECKO_PRO_API_KEY` | pipeline deps | Analyst key; header-based auth |
| `SOLANA_RPC_PRIMARY_URL` / `SOLANA_RPC_FALLBACK_URL` | pipeline deps | Helius + QuickNode; read-only, `finalized` commitment |
| `TRACEWHY_LLM_API_KEY` | narration adapter | OpenRouter key |
| `TICK_FIXTURE_DIR` | routes (test seam) | **never set in production**: routes then build fixture-backed deps with no network |
| `VERCEL_PROTECTION_BYPASS` | `scripts/demo/demo-loop.mjs` | deployment-protection bypass value, read from secret storage, never printed |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | delivery worker (Task 44) | token travels in the request path to `api.telegram.org` only |

Every route that takes a bearer secret fails closed: 401 on a wrong or
missing header, 503 when the secret is not configured. Comparison is
constant-time over SHA-256 digests.

## Cron configuration

`vercel.json` registers three crons (Vercel Pro — per-minute minimum
interval, verified 2026-12-04; Cron is docs-flagged legacy with Schedules as
the recorded migration fallback only if cron deployment fails):

| Path | Schedule | Purpose |
| --- | --- | --- |
| `/api/scheduler/tick` | `0 0,8,16 * * *` (every 8 hours, 00:00/08:00/16:00 UTC — 2026-12-09 RECTOR directive) | the production tick: due tick from DB time, restart repair, missed-tick summary, one run |
| `/api/delivery/sweep` | `* * * * *` | delivery retry sweep (route lands in Task 44) |
| `/api/telemetry/lag-refresh` | `0 6 * * *` | daily field-group lag sampling + percentile/telemetry refresh |

Validate before deploy: `node -e "JSON.parse(require('fs').readFileSync('vercel.json'))"`.

### Cron invocations and Vercel Authentication (recorded answer)

Checked 2026-12-06 with `npx vercel@latest docs inspect` against
`vercel.com/docs/deployment-protection`,
`.../methods-to-protect-deployments/vercel-authentication`,
`.../schedules/cron-jobs` and `.../schedules/cron-jobs/manage-cron-jobs`:

- The Cron documentation covers only the `CRON_SECRET` authorization header;
  it says nothing about Deployment Protection.
- The Deployment Protection documentation states protection "requires
  authentication for all requests, including those to Routing Middleware"
  and names no cron/schedules carve-out.
- `x-vercel-protection-bypass` (Protection Bypass for Automation) is
  documented to skip Vercel Authentication, Password Protection, Trusted
  IPs, system mitigations and bot protection.

**Verdict: unresolved in the docs.** Whether system-initiated cron requests
pass Vercel Authentication on a protected deployment is not stated on either
page. The batch-2 boundary (plan Task 48) verifies this empirically on the
live project; **a cron invocation that arrives blocked by deployment
protection is a RECTOR gate before the merge** (options then: protection
scope stays Standard with production domains unprotected after the Task 65
flip, or an explicit exception is recorded). Until that check, treat every
cron path as potentially protected and keep the demo-loop's bypass header
pattern available.

## Scheduler tick (`GET /api/scheduler/tick`)

One invocation, in order (all scheduling decisions read the database clock
via `dbNow`; database time is authoritative):

1. **Restart repair** (`resumeOrRecover`) runs **before** run creation: a
   terminal predecessor releases the lease; an expired lease terminalizes the
   abandoned run (`FAILED`/`INTERNAL_ERROR`, linked via `previous_run_id`)
   and creates a `RECOVERING` attempt that this invocation then drives to
   completion. A `RESUME` outcome (valid lease on a live run) is left to its
   holder.
2. **Missed-tick summary** (`markMissedTicks`): boundaries since
   `last_completed_tick` without a run get one `skipped_ticks` row each.
   They are never replayed as fresh analyses.
3. **Due tick**: the 8-hour anchor (00:00/08:00/16:00 UTC) at or just before DB time; the tick
   key is `tracewhy:v1:jup:{scheduled_at}`. The route never accepts a tick
   instant from the request, so a caller cannot replay a summarized tick.
4. **Run creation** (`createRun`) and the target lease are one transaction:
   `NEW_TICK_PUBLISH`, `DUPLICATE_NO_PUBLISH` (same-key retry →
   `published: false`), or `BUSY_SKIPPED` (a foreign unexpired lease holds
   the target → the response carries the **requested** tick key and no run
   identity). A same-instant cross-instance race surfaces as a failed
   invocation (SQLITE_BUSY), not a duplicate run.
5. **Pipeline** (`runPipeline`) drives the new run; a mid-stage crash leaves
   the run `RUNNING` for recovery and the invocation answers 500
   (`INTERRUPTED`). A completed attempt — success or decided failure —
   refreshes the scheduler telemetry columns of record.

Restart behavior summary: crashed runs are repaired on the next invocation
by `resumeOrRecover` or by `createRun`'s expired-lease takeover; no phantom
`RUNNING` row survives; leases expire after 900 s without the 300 s
heartbeat.

## Demo profile (`POST /api/scheduler/manual-tick`)

Accepts `{"profile":"demo"}` **only** — any other body is a 400; the manual
surface can never create production runs. The demo tick's `scheduled_at` is
the UTC minute floor of DB time, so retries within the same minute
deduplicate onto one run. Demo runs share the database and the target lease
with production but never touch production pointers:

- the `scheduler_state` row always carries the production `config_hash` and
  due pointer (a fresh insert made by a demo run included);
- `next_due_tick` advances only on production runs;
- the active-run pointer is shared on purpose — `resumeOrRecover` needs it
  to repair a terminal predecessor's lease, whatever profile held it;
- scheduler telemetry (`last_*` columns) is refreshed from
  `profile = 'production'` rows only;
- a production boundary that lands while a demo run holds the lease is
  summarized into `skipped_ticks` like any busy tick.

### Demo procedure (judge path, step 2)

1. Source the secret env (`TICK_TRIGGER_SECRET`,
   `VERCEL_PROTECTION_BYPASS`), never literals in shells or logs.
2. Run `node scripts/demo/demo-loop.mjs` — it POSTs the manual route every
   60 s with the bearer secret and the `x-vercel-protection-bypass` header
   (documented to skip Vercel Authentication; protection is on until the
   Task 65 submission flip) and prints one line per attempt.
3. Stop with Ctrl-C; the loop exits cleanly. Demo runs appear in the runs
   index with `profile: 'demo'`.

A planned hardening on this route is owed, not yet implemented: respond
409 Conflict + `Retry-After` when the next quarter boundary is near or a
production run holds the lease (judge-clicks-demo-near-boundary window;
T43 residual). Disposition is required at final review — see the readiness
record in `evidence/day-1/g8-replay-policy.md`.

## G8 recording procedure

- The scheduler runs **continuously from ≤ 2026-12-08** through recording;
  production ticks come from cron, not the manual route (first live run is
  confirmed on the Cron Jobs tab at Task 48). The local readiness
  verification behind this procedure is recorded in
  `evidence/day-1/g8-replay-policy.md` (Task 45); the LIVE flip itself — the
  cron-enabled deploy to production — is RECTOR-gated at the batch-2
  boundary (Task 48), not part of this lane.
- Candidate windows follow the Task 10 pre-registration
  (`evidence/day-1/g8-replay-policy.md`): at most five candidates, one per
  class, live runs only, each verified intact against its original hashes
  before selection; the recording-time selection procedure is §5 of that
  file.
- Every tick publishes (no cooldown), quiet ticks included.
- Replay export runs via the CLI once Task 62 lands; replay runs are
  `mode = 'REPLAY'`, never re-delivered, and hash-equal to their originals.
- Dead-man monitoring is v1 instrumentation (external uptime ping on the
  publication heartbeat); note it, don't build it in this lane.

## Operational metrics map (PRD §8)

Every PRD §8 operational metric is queryable from the durable tables — no
fabricated aggregate quality score; all production metrics filter
`mode = 'LIVE' AND profile = 'production'` unless stated otherwise.

| Metric | Queryable from |
| --- | --- |
| `runs_total` | `runs` row count |
| `runs_succeeded` | `runs` where `lifecycle = 'SUCCEEDED'` |
| `runs_failed` | `runs` where `lifecycle = 'FAILED'` |
| `notes_published` | `publications` row count (one per published run) |
| `quiet_tick_count` | derived: `runs` with `sufficiency_verdict = 'CONTEXT_SUFFICIENT'` whose stored graph bytes carry `moveInterval = null` (no dedicated counter) |
| `stale_data_count` | `runs` where `terminal_failure = 'STALE_DATA'` |
| `identity_mismatch_count` | `runs` where `terminal_failure = 'IDENTITY_MISMATCH'` |
| `rpc_unverified_count` | `runs` where `terminal_failure = 'RPC_UNVERIFIED'` |
| `dependency_unavailable_count` | `runs` where `terminal_failure = 'DEPENDENCY_UNAVAILABLE'` |
| `unknown_cause_rate` | derived from stored note/manifest bytes: the share of published notes carrying the `CAUSE_UNKNOWN` label (ADR-4 makes this every published note) |
| `llm_fallback_rate` | `runs` where `narration_status = 'FALLBACK'` over published runs |
| `accepted_llm_note_count` | `runs` where `narration_status = 'LLM_ACCEPTED'` joined to `publications` |
| `duplicate_publication_count` | `scheduler_state.duplicate_publication_count` (per-run detail: `runs.retry_disposition = 'DUPLICATE_NO_PUBLISH'`) |
| `restart_recovery_count` | `scheduler_state.restart_recovery_count` (per-run detail: `runs.retry_disposition = 'RECOVER'` / `RECOVERING` rows linked via `previous_run_id`) |
| `replay_count` | `scheduler_state.replay_count` (per-run detail: `runs.mode = 'REPLAY'`) |
| `fresh_data_ratio` | `freshness_samples.passed` ratio, per field group |
| `provider_lag_p50` / `provider_lag_p95` | `freshness_samples.p50_seconds` / `p95_seconds` per `field_group` (daily nearest-rank refresh, §19) |
| `trade_coverage_limited_count` | derived from stored graph bytes: `tradeCoverage.coverage_state = 'TRUNCATED'` (proxy: `acquisitions.truncated = 1`) |
| `liquidity_prior_unavailable_count` | derived from stored graph bytes: the `liquidity_prior` missing-data disclosure (subject `liquidity_prior`) |
| `coin_gecko_calls_per_run` | `acquisitions` rows of the run (CoinGecko endpoint templates), `attempts` summed |
| `run_duration_seconds` | `runs.started_at` → `runs.completed_at` (per-stage detail in `stage_timestamps`) |
| `note_word_count` | stored note bytes, counted at read time (the validator enforces < 170 words at publication) |
| `delivery_sent_count` | `deliveries` where `delivery_status = 'SENT'` |
| `delivery_failed_count` | `deliveries` where `delivery_status = 'FAILED'` |
| `delivery_retry_count` | `deliveries.attempts` (retries = `attempts − 1` per delivery row) |
| `delivery_latency_seconds` | `deliveries.created_at` → `terminal_at` |

**v1 instrumentation** (PRD §8 product metrics — no surface in this slice's
tables; instrument from v1 day one, not here): activation (targets
registered), notification→note-open latency, weekly note-open rate, digest
export count, permalink share rate, plus dead-man monitoring (§ above).

## Telemetry refresh

- After every completed pipeline attempt, the tick/manual invocations
  recompute `scheduler_state` telemetry of record from the tables:
  `last_completed_tick` (the latest completed **production** run's
  `scheduled_at` — the instant `markMissedTicks` derives missed boundaries
  from), its accepted graph hash and publication hash, and the latest
  succeeded `CONTEXT_SUFFICIENT` run's identity.
- The daily lag-refresh route samples `market_24h` and `pool_trade`, writes
  two `freshness_samples` rows (attached to the latest run — the §19 refresh
  runs after Day 1; with no runs it samples nothing), stamps nearest-rank
  p50/p95 per field group onto the group's rows (the G11 method, slow
  outliers never discarded), and refreshes the scheduler telemetry as a
  recompute-from-history backstop.
- Telemetry never mutates `TargetConfig.freshness_limits` — a limit change
  is a new registered config.

## Secret-handling rules

- Secrets exist only in backend env/secret storage; never in the repo, logs,
  responses, screenshots or commit messages.
- Error strings that could carry credentials are sanitized before storage
  (RPC URLs are redacted like keys; the Telegram token is stripped from
  every recorded delivery error; query-string API keys are never built).
- `TICK_FIXTURE_DIR` is the routes' only network seam and is test-only.
- CI runs the secret scan (`scripts/release/secret-scan.mjs`) and fails on
  key patterns; intentional allowlisted literals live in the scan config.
- News URLs are displayed as text, never fetched; the runtime performs no
  arbitrary URL fetches.
