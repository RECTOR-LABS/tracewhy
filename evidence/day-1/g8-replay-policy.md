# G8 — Replay-window policy (Day-1 record)

**Status: PENDING-LIVE.** This task records the policy only. G8 closes at the batch-2 boundary (Task 48), when the production scheduler is live and live-run replay candidates have accumulated; the live timestamp and the selected candidate rows are appended to this file by the next batch's branch (per the Task 48 ledger convention).

**Ratified decision 4 (G0, decision instant 2026-12-04T18:27:28Z):** "one `CONTEXT_SUFFICIENT` movement + one quiet tick + available stale/truncated/failed windows, selected from **live runs only**." Ratification record: `evidence/day-1/g0-design-approval.md` (§ Ratified defaults — Open decision 4).

**Docs of record for replay semantics:** SPEC-BE §5 ("Replay semantics"), SPEC-BE §3 gate table (G8 row), plan Task 10 (this file), Task 38 (replay engine — consumer), Task 45 (operations.md G8 recording procedure — consumer), Task 48 (live milestone — closes this gate).

## Policy

### 1. Day 1 identifies candidate windows only; it never manufactures replay evidence

Day-1 work defines **which** recorded runs qualify as replay candidates and how they are selected. It produces no replay bundle, no synthetic candles, no reconstructed graph, no hand-built fixture masquerading as a recorded run. Replay bundles are materialized exclusively by Task 38's `replayRun` from bytes stored at publication time (`artifacts` rows keyed by the acquisitions' `raw_sha256`; graph/verdict from the published canonical bytes).

**No fabricated replay:** a run whose raw acquisition bodies were not stored at publication is not a replay candidate — its bundle cannot be reconstructed, and reconstructing it from anything else is fabrication. **No sparse manual captures:** a short burst of hand-triggered runs does not satisfy the gate; the requirement is continuous scheduled production running from the deadline below through the recording session, so that candidates exist as a byproduct of normal operation.

### 2. Candidate set (ratified decision 4, live runs only)

Exactly one candidate per class, selected from production runs (`Run.mode = LIVE`, trigger = the production scheduler):

| # | Class | Selection criterion |
|---|---|---|
| 1 | Movement | `RunLifecycle=SUCCEEDED`, `SufficiencyVerdict=CONTEXT_SUFFICIENT`, non-empty `MoveInterval` |
| 2 | Quiet tick | `RunLifecycle=SUCCEEDED`, `SufficiencyVerdict=CONTEXT_SUFFICIENT`, empty `MoveInterval` (no configured move; note = `QUIET_BASELINE`, zero hypotheses) |
| 3 | Stale | a live run with `TerminalFailure=STALE_DATA` — required when at least one has occurred by recording time |
| 4 | Truncated | a live run whose trade coverage recorded `TRUNCATED` (two-page cap reached with a non-null cursor) — required when at least one has occurred by recording time |
| 5 | Failed | a live run with a `TerminalFailure` other than `STALE_DATA` (e.g. `DEPENDENCY_UNAVAILABLE`) — required when at least one has occurred by recording time |

Classes 3–5 are "available": each is mandatory **iff** such a run exists in the recorded production history at selection time; none may be provoked by degrading the production system on purpose (no staged outages, no induced staleness, no throttled calls). Failure to have any stale/truncated/failed run by recording time is itself recorded — it means production ran clean, not that a candidate was invented.

Selection prefers the most recent qualifying run in each class unless an earlier run is the only one carrying the class (e.g. a transient provider outage early in the window). The movement and quiet candidates must be distinct ticks; a run is never a candidate for two classes.

### 3. Original hashes are mandatory

Every candidate is recorded **with its original hashes at selection time**: `graph_hash`, plus the publication chain it anchors (`run_hash`, `note_hash`, `publication_hash`, `previous_publication_hash`) from the original `publications` row, and the `sufficiency` hash it carries. Task 38's golden replay requires `graphHashMatch` and `sufficiencyHashMatch` equality against exactly these recorded values — a candidate recorded without its original graph hash cannot be replayed and is discarded. Hashes are recorded verbatim (full hex), never recomputed or shortened in the evidence record.

Before selection, each candidate's stored bundle is verified intact against its hashes (raw bytes present in `artifacts` for every acquisition of the run; published canonical bytes verify). A run that fails this integrity check is not a candidate.

### 4. Scheduler continuity

The production scheduler must be live **no later than 2026-12-08** (Day 7; plan Deadline row) and run continuously — every :00/:15/:30/:45 UTC tick — through the recording session. The G8 clock starts at the Task 48 boundary merge (controller-run; first-app-deploy confirmations, cron proof, and the recorded G8 start timestamp + first run ID live in that boundary's ledger). Replay cannot satisfy the fresh-scheduler demonstration and does not count as a current publication (SPEC-BE §5); candidate windows are drawn only from that continuous live history.

A scheduler gap during the accumulation window is an operational incident, not a policy problem: the gap is recorded (missed ticks appear as `SKIP_MISSED` rows), and any candidate whose run predates an unexplained gap is re-validated against its stored bundle before selection — the hash-integrity check of §3 governs.

### 5. Selection procedure (executed at recording time, next batch's branch)

1. Read the production run history (controller-side query of `runs`/`publications`, cross-checked against the public `/runs/index.json`).
2. Apply the §2 table to produce at most five candidates; verify each per §3.
3. Record in this file (append block): per candidate — `run_id`, `scheduled_at`/`tick_time`, class, `SufficiencyVerdict`, `TerminalFailure` (if any), move interval boundaries (if any), full `graph_hash` + publication-chain hashes, integrity-check result, selection timestamp (UTC RFC 3339).
4. Task 45 fixes the operational procedure in `docs/operations.md` (candidate windows per this policy; replay export via the CLI once Task 62 lands); Task 65's capture session screenshotted the replay view from a candidate selected under this policy.

### 6. Replay-labeling invariants the policy inherits (SPEC-BE §5)

- The replay note shows original evidence timestamp, replay timestamp, original run ID, and `REPLAY — recorded evidence, not live`; the original evidence time is never refreshed.
- `replay` contacts no CoinGecko, RPC, or LLM endpoint (Task 38 pins this with the sentinel-`fetchImpl` test).
- Any non-`CONTEXT_SUFFICIENT` fresh outcome may be followed by a labeled replay without implying the fresh run succeeded.

## Provenance

- Ratified default: G0 open decision 4 — `evidence/day-1/g0-design-approval.md` (decision instant 2026-12-04T18:27:28Z).
- Replay semantics: `docs/SPEC-BE.md` §5 ("Replay semantics"), §3 gate table G8 row.
- Plan of record: `docs/plans/2026-12-04-tracewhy-implementation-plan.md` — Task 10 (this record), Task 38 (replay engine), Task 45 (operations procedure), Task 48 (live milestone, G8 clock start), Deadline row (scheduler ≤ 2026-12-08).
