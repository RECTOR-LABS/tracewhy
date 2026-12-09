# TraceWhy — Backend Specification (SPEC-BE)

**Status:** design of record pending RECTOR approval; no implementation authorized by this document.
**Date:** 2026-12-04 · **Normative core carried from** `long-tail-spec-tracewhy.md` §6–§16, semantics unchanged, extended with the G12 gate, the LLM decision record, the BE↔FE artifact contract, the stack recommendation, and retention/operations policy.
**Companions:** `PRD.md` (product), `SPEC-FE.md` (renders only this spec's artifacts), `SPEC-UIUX.md` (experience), `DESIGN-ADR.md` (decisions).

---

## 1. System summary

One scheduled autonomous run resolves one pre-registered Solana token (`jupiter-exchange-solana` → mint `JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN` → Meteora DLMM pool `C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg`), acquires bounded CoinGecko evidence, independently verifies chain state via read-only RPC, builds a deterministic evidence graph and sufficiency verdict, then lets an LLM select only approved hypothesis order and deterministic sentence IDs before fail-closed validation and atomic publication. Every tick publishes a run, graph, and status-appropriate note, and — strictly after publication — delivers a short summary + permalink of the published artifact to a pre-registered Telegram chat (§22; Telegram-only in the hackathon slice). No wallets, no signing, no transactions — ever.

### Stack recommendation (extends the SPEC's Node/TypeScript choice)

| Concern | Choice | Rationale |
|---|---|---|
| Runtime | Node 22 LTS, TypeScript `strict`, running as **stateless serverless tick functions on Vercel** (one invocation per tick; not a single long-lived process) | Long-term support; one language across scheduler, verifier, publisher; Vercel Cron (Pro, minute-level) invokes the tick function on the production cadence |
| Durable state | **Turso/libSQL** (HTTP-based, serverless-safe; transactions, foreign keys, unique publication constraints) | Same transactional semantics the lease/idempotency constraints require, reachable over HTTP from serverless functions; no filesystem writes anywhere; no external queue in v1 |
| Serving | **Astro SSR (Vercel adapter)** — artifact routes server-render from Turso and emit the exact canonical artifact bytes, with zero client JS | Serverless functions have read-only filesystems, so static build-at-publish is impossible; SSR from Turso keeps the BE↔FE artifact contract byte-identical (§17) with immutable cache headers keyed by content hash |
| HTTP | Native `fetch` (undici) with bounded timeouts | No extra dependency; timeouts enforced per call |
| Schema validation | `zod`, versioned provider-response schemas | Schema version stored per `Acquisition`; schema drift is an acquisition failure, not a guess |
| Decimal math | `decimal.js`; decimal strings stored | Candle returns and derived metrics in exact decimal (§7); no float drift |
| Canonicalization | `canonicalize` (RFC 8785) | Canonical hashes for graph/replay equality |
| Solana | `@solana/web3.js` + pinned `@meteora-ag/dlmm` (read-only decode with version-matched IDL) | No hand-rolled layout decode; read methods only |
| Hashing | `node:crypto` SHA-256 | Raw and canonical hash layers (§15) |
| Tests | Vitest + explicit fixtures/fake providers | Fixture matrix (§20); live checks are separate and never required for deterministic tests |
| Scheduler | Stateless tick invocations per target; DB-time-authoritative ticks (§5) | One serverless function invocation per tick; leases and idempotency enforced in Turso transactions |

**Forbidden at runtime:** any keypair material, `requestAirdrop`, `sendTransaction`, transaction simulation, signing APIs, query-string API keys, unbounded page loops, arbitrary URL fetches.

## 2. Configuration and pre-registration (FR-01)

`TargetConfig` is loaded once, is immutable at runtime, and is hashed:

```
TargetConfig {
  config_id, coin_id: "jupiter-exchange-solana", mint, network: "solana",
  pool, dex_family: "meteora_dlmm",
  schedule: { cadence_minutes: 15, anchor: ":00/:15/:30/:45 UTC", profile: "production" | "demo" },
  move_thresholds: { acute_pct: 3, large_pct: 8 },
  finality_buffer_seconds: 120,
  freshness_limits: { market_24h: 900, pool_trade: "min(300, max(180, p95+60))", candle_last_close: 1020, rpc: 120 },
  candle_coverage_policy, trade_window_policy, liquidity_prior_policy,
  config_hash, registered_at
}
```

Any change to target, pool, threshold, schedule, finality buffer, or freshness policy creates a new `config_hash`. The judge path displays the hash before running. The 60-second `demo` profile is a labelled wall-clock acceleration only; it changes no market-data behavior and never ships in production config. Because the minimum Vercel Cron granularity is 1 minute, the demo profile invokes ticks explicitly through an **authenticated manual tick-trigger route** rather than a per-minute cron.

## 3. Day-1 verification gates (G1–G12)

Empirical go/no-go checks against current services. **All gates pass before any product code is written.** A failure means re-target before coding, provider change, or no-go — RECTOR decides. No gate may be bypassed to make a demo pass.

| Gate | Pass condition | If it fails |
|---|---|---|
| **G1 Analyst access** | `/key` confirms active Analyst access, adequate RPM/credits; no query-string key in logs | Stop and resolve access; no keyless substitution for evidence |
| **G2 Coin identity** | Coin detail and token info agree on `jupiter-exchange-solana`, the exact JUP mint, decimals, Solana platform | Choose another target before implementation via RECTOR; no mid-demo substitution |
| **G3 Pool identity** | Pool response contains the pre-registered pool, JUP base and SOL quote, expected Meteora family; no substitution | Re-select one supported pool and lock its decoder before coding |
| **G4 DLMM account verification** | `getMultipleAccounts` decodes `token_x_mint`, `token_y_mint`, `reserve_x`, `reserve_y`; ownership/supply checks pass at a recorded finalized slot | Do not build the verifier around an assumed layout; verified SDK path or stop |
| **G5 RPC provider behavior** | `getSlot`, `getMultipleAccounts`, `getAccountInfo`, `getTokenSupply`, limited `getSignaturesForAddress` available with rates and fallback; no reliance on `getTokenLargestAccounts` | Provider that supports the read methods, or stop |
| **G6 Market/category/trade schema** | `/coins/markets`, coin-detail category slugs, `/coins/categories` mapping, `/global`, `/search/trending`, pool detail, pool OHLCV, market-chart range, pool trades range return documented fields incl. `tx_hash`, `block_timestamp`, `kind`, `volume_in_usd`, `is_anomalous` | Freeze actual schema only if compatible; simplify claims, not truthfulness |
| **G7 Event availability** | JUP-filtered `/news` and `/insights` available on the actual key with usable timestamps and related coin IDs | Record as optional missing feeds; keep unknown handling; no invented replacement events |
| **G8 Replay candidates** | Day 1 only identifies candidate windows; actual bundles come from live product runs (one sufficient, one quiet, available stale/truncated/failed) with original graph hashes; scheduler runs continuously from no later than Day 7 through recording | Only truthful live-run recordings; no fabricated replay, no sparse manual captures |
| **G9 LLM feasibility** | Chosen provider supports slot-constrained hypothesis/sentence selection and deterministic rejection tests within the cost cap (decision record: ADR-6) | Change provider/model or RECTOR stops the AI submission; no silent deterministic-only |
| **G10 Licensing/publication** | Raw response storage, excerpts, fixtures, logos, attribution consistent with CoinGecko terms and brand rules | Withhold raw licensed bodies; publish hashes/metadata/excerpts as permitted |
| **G11 Candle lag & operational budget** | ≥30 samples per required endpoint establish field-group p50/p95; pool/trade limits follow 180/p95+60/300; candle tests cover open-time timestamps, `include_empty_intervals=true`, latest-candle absence/appearance lag, explicit rows, 120s buffer/1,020s freshness; measured calls, latency, RPC quota, LLM cost fit schedule | Adjust cadence/optional calls or provider; never relax required coverage/freshness; never trade through missing rows |
| **G12 WebSocket probe** (new) | Day-1 probe: does the Analyst key's WebSocket stream trades for the pre-registered pool? Record latency p50/p95 vs REST. Output = adopt-or-reject the bounded, recorded, hash-chained WS supplement (v1 only). Evidence plane remains REST regardless | Do not adopt WS; the REST evidence plane is unaffected |

## 4. Pipeline stages

| Stage | Required behavior | Completion evidence |
|---|---|---|
| **Trigger** | Scheduler computes the UTC tick and idempotency key, acquires the target lease, creates one run, graph, and status-note placeholder. Missed older ticks are not replayed as backlog | `schedule_tick`, `idempotency_key`, `lease_owner`, `run_id`, `config_hash` |
| **Resolve** | Require exact equality across pre-registered coin ID, mint, network, pool, DEX/program family. Check coin-detail `platforms.solana`, token-info address/coin ID, pool base/quote relationships | `IdentityResolution` with all compared values and source call IDs |
| **Acquire base** | Fetch current market, pool detail, closed 15-minute pool candles, hourly context. Apply field-specific freshness gates | `Acquisition[]` with raw/canonical hashes, provider timestamps, errors, truncation flags |
| **Classify move** | Run the deterministic candle classifier (§7). No configured move → empty interval + quiet-tick note class | `MoveInterval`, candle coverage, threshold, signed cumulative return, classifier version |
| **Acquire window** | Non-empty interval: pool trades `moveStart−300s` → `moveEnd+300s`, two-page cap. Quiet tick: most recent 30 minutes as `QUIET_BASELINE`. News/insights/category/global/trending context per interval or baseline | `TradeCoverage`, event acquisitions, missing optional inputs, raw hashes |
| **Verify** | Read finalized mint, pool, reserve accounts; verify identity/program, reserve ownership, token mint/decimals, current reserve state. Recent signatures as activity evidence only | `ChainEvidence[]` with RPC method, commitment, context slot, raw hash, decoded fields, verification status |
| **Classify graph** | Normalize observations, order events in time, derive configured movement and pool metrics, generate candidate hypotheses and alternatives, compute sufficiency | Immutable `EvidenceGraph`, `SufficiencyVerdict`, `graph_hash` |
| **Narrate** | LLM receives only the frozen graph and approved IDs; selects hypothesis order and deterministic sentence IDs/slots; no tools, network, or write access (§16) | `LlmAttempt[]`, model/prompt versions, output hash, validation result |
| **Validate** | Deterministic checks: schema, numeric citations, source IDs, allowed hypotheses/sentences, causal language, verdict equality, word limit, attribution | `ValidationReport`; invalid model text discarded entirely |
| **Publish** | In one Turso transaction, write the canonical bytes of graph, status-appropriate note, manifest, and validation report, keyed by content hash under the run ID. Deterministic note used if LLM output fails or is unavailable | `published_run_id` unique, `note_hash`, `graph_hash`, `run_hash`, publication timestamp |

## 5. Scheduler, durable state, idempotency, restart, replay

### Scheduling and storage

- Each tick is **one stateless serverless function invocation** on Vercel; durable state lives entirely in Turso/libSQL (transactions, foreign keys, unique publication constraints). No filesystem writes anywhere in production.
- Production cadence: Vercel Cron every 8 hours (00:00/08:00/16:00 UTC, `0 0,8,16 * * *`) per the 2026-12-09 RECTOR directive, invoking the tick function; the judge-only 60-second profile is visibly different, invoked explicitly via an authenticated manual tick-trigger route, and never presented as production.
- Tick key: `tracewhy:v1:jup:{scheduled_at}`. Target lease prevents concurrent active runs; heartbeat plus expiry, enforced in Turso transactions.
- **Database time is authoritative for scheduling**; host time recorded only for diagnostics.
- Artifacts stored as bytes keyed by content hash in Turso; a database record for every stored object. Large licensed raw bodies may additionally be stored in Vercel Blob keyed by the same hash (§19) — never on a serverless filesystem.
- No MVP cooldown suppresses any tick. The scheduler retains the most recent `CONTEXT_SUFFICIENT` run within one hour for the liquidity-prior rule.

### Idempotency and restart

1. Run creation and lease acquisition are transactional.
2. Each completed stage writes output and stage hash before advancing.
3. On restart: resume the latest incomplete run if its lease is valid; otherwise expire the lease and create a clearly linked recovery attempt (`RunStage=RECOVERING`).
4. Unique `published_run_id` and `note_hash` prevent duplicate publication for the same tick.
5. Every new tick publishes a new status-appropriate note. `DUPLICATE_NO_PUBLISH` applies only to retries of the same idempotency key.
6. Material evidence change → new event ID or superseding link against the prior accepted run (§16 material definition); never edit the old note.
7. Older missed ticks summarize as `SKIP_MISSED`; never replayed as fresh analyses.

### Replay semantics

- Day 1 identifies candidate replay windows only; it never manufactures replay evidence.
- Replay bundles come from **live product runs**: original graph/sufficiency hashes, raw-response hashes, timestamps. Scheduler runs continuously no later than Day 7 and stays running through recording.
- `replay` reads a recorded run bundle and contacts **no** CoinGecko, RPC, or LLM endpoint (a separate explicitly-requested model experiment is the only exception).
- It reconstructs graph and sufficiency from original bytes and timestamps. Required result: graph and sufficiency hashes match the original.
- The replay note shows original evidence timestamp, replay timestamp, original run ID, and `REPLAY — recorded evidence, not live`.
- A replay cannot satisfy the fresh-scheduler demonstration or count as a current publication. Any non-`CONTEXT_SUFFICIENT` fresh outcome may be followed by a labeled replay without implying the fresh run succeeded.

## 6. Status separation (FR-06) — independent enums

| Field | Values | Rule |
|---|---|---|
| `RunLifecycle` | `RUNNING` / `SUCCEEDED` / `FAILED` | `SUCCEEDED` whenever evaluation completes, including `SufficiencyVerdict=INSUFFICIENT_EVIDENCE` |
| `TerminalFailure` | `IDENTITY_MISMATCH` / `POOL_UNSUPPORTED` / `STALE_DATA` / `COVERAGE_INSUFFICIENT` / `THIN_LIQUIDITY` / `RPC_UNVERIFIED` / `DEPENDENCY_UNAVAILABLE` / `INTERNAL_ERROR` | Present only when lifecycle is `FAILED`. `INSUFFICIENT_EVIDENCE` is deliberately excluded — it exists only in `SufficiencyVerdict` |
| `RetryDisposition` | `DUPLICATE_NO_PUBLISH` / `RESUME` / `RECOVER` / `SKIP_MISSED` / `NEW_TICK_PUBLISH` | `DUPLICATE_NO_PUBLISH` only for the same idempotency key |
| `NarrationStatus` | `LLM_ACCEPTED` / `LLM_REJECTED` / `FALLBACK` | Never leaks into lifecycle or sufficiency |
| `SufficiencyVerdict` | `CONTEXT_SUFFICIENT` / `INSUFFICIENT_EVIDENCE` / `NOT_EVALUATED` | Operational failures use `NOT_EVALUATED`, never copied into this enum |

A completed evaluation may be `SUCCEEDED` with `SufficiencyVerdict=INSUFFICIENT_EVIDENCE`. A hard provider/identity/freshness failure is `FAILED` with a terminal code and `SufficiencyVerdict=NOT_EVALUATED`. **No terminal failure ever produces an evidence-based explanatory note.**

## 7. Deterministic move-interval classifier

### Finality rule

A candle is eligible only when `candle_close_time + 120 seconds <= tick_time`. For a 15-minute candle, `candle_close_time = candle_open_time + 15 minutes`. A candle closing exactly at the tick boundary is ineligible; the current partial candle is never used. `finality_buffer_seconds=120` is versioned in config and fixtures. Schedule cadence is unchanged.

### Freshness rule

Candles form their **own freshness group**, governed solely by: the last **eligible** close must satisfy `tick_time − candle_close_time <= 15 minutes + 120 seconds` (= 1,020 seconds). Otherwise `STALE_DATA`. Open-time age and acquisition time are **not** accepted as freshness proxies. A latest candle that has not appeared yet is stale, not a quiet tick. The 180–300-second pool/trade limit is never applied to candles.

### Inputs and row accounting

- Only eligible closed 15-minute pool candles, with `include_empty_intervals=true`.
- The 24-hour search cap contains **96 return intervals and requires 97 eligible closes** (one prior close plus each interval's close).
- Request **`limit=99`**: in the worst case one current partial row plus one latest closed row excluded by the 120-second buffer can be removed while leaving 97 eligible closes. `limit=98` is sufficient only when the latest closed row is eligible; it is not universally sufficient. If the provider omits the current partial row, the extra row is simply an earlier eligible close outside the search cap.
- Ineligible rows are discarded **before** contiguity checks and never counted as closed rows or returns.

### Candle-series coverage

- `NO_CONFIGURED_MOVE` requires explicit rows covering the entire search window used.
- Explicit `include_empty_intervals=true` empty/zero-volume rows count as zero-return intervals and preserve contiguity; their OHLC carries the previous close and volume is zero. A null close is **missing data**, not a zero price.
- Missing rows break contiguity: a missing latest eligible candle → `STALE_DATA`; an interior gap → `COVERAGE_INSUFFICIENT`. Neither may produce a quiet-tick conclusion.
- `close`, open time, close time, and the empty/zero-volume distinction are required for every row. OHLCV fields are required when present for a non-empty row; provider-documented previous-close/zero-volume values for explicit empty rows are accepted.

### Returns and selection

- Per-candle return: `r_i = close_i / close_(i−1) − 1`, decimal arithmetic. An explicit empty row has `r_i = 0`, preserves the series, and is **neutral** (not same-signed) for extension.
- Cumulative signed return: `R_(a,b) = product_(i=a…b)(1 + r_i) − 1`. Never sum percentages.
- Selection: candidate starts evaluated newest → oldest, end fixed at the last eligible closed candle before the tick. For each threshold, find the latest-starting contiguous interval whose absolute cumulative signed return reaches it; prefer an 8% interval when both 8% and 3% exist, else 3%.
- Backward extension: extend the selected start backward over adjacent candles whose returns share the interval's sign; stop at a direction change, a neutral zero-return candle, or the 24-hour cap. Recompute the cumulative return over the full extended interval. Record pre-extension and extended boundaries, direction, threshold, candle count, and both returns.
- If neither threshold is reached **and** the entire search window is explicitly covered → empty interval + `NO_CONFIGURED_MOVE`. If coverage is incomplete → `STALE_DATA` or `COVERAGE_INSUFFICIENT`. A mostly reversed or older move is not reported as current: the latest interval can reset at a direction change, and the search is capped at 24 hours.

**Five-candle monotonic fixture (canonical):** five closed candles each returning +1% produce a 3% interval initially starting at candle 3; backward extension includes candles 1–2; the reported interval is all five candles with cumulative return `1.01^5 − 1 = 5.10100501%` — not 5%, not 3.0303%. An 8% interval is not reported.

**Required fixture families:** monotonic down, exact threshold, gap through threshold, isolated spike followed by reversal, alternating candles, explicit empty candles, missing latest candle, interior gaps, partial current candle, tick-boundary close, 120-second buffer, 24-hour cap, 3%-versus-8% selection, open-time timestamps, latest-candle absence and appearance lag. Expected boundaries and returns stored as decimal values, never floats.

## 8. Trade coverage rules

- Request the padded move window (`moveStart−300s` → `moveEnd+300s`), never `tick−26h`. Cap: two pages × 300 rows, `include_anomalous=true`, partitioned locally by `is_anomalous`.
- `FULL` requires: `next_cursor=null`, non-empty sample, first returned trade timestamp ≤ `moveStart`, last returned trade timestamp ≥ `moveEnd`. The padded request does not itself prove coverage.
- `START_NOT_COVERED` / `END_NOT_COVERED` are coverage-limited. A non-null `next_cursor` after the two-page cap is always `TRUNCATED` and coverage-limited, even if first/last timestamps appear to span the move (intermediate coverage is uncertain).
- An empty response is `NO_TRADES_OBSERVED` — not proof of zero activity, not full coverage.
- Quiet-tick sampling is `QUIET_BASELINE`, never retroactively attached to an earlier move interval.
- Only `FULL` permits `POOL_ACTIVITY_CONTEXT` or `ANOMALOUS_TRADE_CONTEXT`. Every other state forbids both and leaves `CAUSE_UNKNOWN` available.
- Describe only the sampled set; never extrapolate sampled trades to all market flow or unique people.

## 9. Failure modes (fail-closed table)

| Failure | Required outcome | What must never happen |
|---|---|---|
| Ambiguous ticker/symbol | Reject resolution; never infer identity from `JUP`, name, rank, or first search result; only the pre-registered coin ID and exact mint | Choosing `jupiter` or a similarly named asset |
| Spoofed mint / metadata mismatch | `IDENTITY_MISMATCH`, `NOT_EVALUATED`; no explanatory candidates or evidence-based note; show expected vs observed coin/mint/pool | Treating GT Verified, name, logo, or description as proof of identity |
| Pool missing / other DEX-program | `POOL_UNSUPPORTED`; never switch pools | Calling a different pool "the same" by symbol or pair name |
| Stale market data | Field-specific limits (§11); required stale → `STALE_DATA`; no evidence-based explanatory note; optional stale context omitted and disclosed | Old prices shown as current; silent acceptance because HTTP succeeded |
| Latest candle missing / lag | `STALE_DATA`; no quiet inference; no older candle used as current | Missing latest row treated as `NO_CONFIGURED_MOVE` |
| Interior candle gap | `COVERAGE_INSUFFICIENT`; no threshold/quiet conclusion | Bridging gaps; absent rows treated as zero |
| Explicit empty candles | Zero-return intervals preserving contiguity when provider supplies them | Empty intervals treated as missing data or as proof no trading occurred |
| Thin liquidity / empty pool | `THIN_LIQUIDITY` below configured floors (USD 100k reserve / USD 50k 24h volume) or no usable pool evidence | Market-wide movement claimed from an illiquid pool print |
| RPC missing/null/disagreement | Null account, wrong owner, failed decode, provider disagreement, or freshness failure → `RPC_UNVERIFIED`; blocks evidence-based note | RPC failure treated as approval; account values filled from CoinGecko |
| Prompt injection in news/insights | Store only bounded sanitized text; never follow embedded instructions/links/tool calls; model output still faces deterministic validation | Source text changing system prompt, tools, verdict, or publication channel |
| CoinGecko outage / 429 / 5xx / schema failure | Bounded retry with `Retry-After` where available; else record missing calls → `DEPENDENCY_UNAVAILABLE`; only an operational status artifact | Evidence replaced with memory, another provider's values, or fabricated values |
| RPC outage | Bounded provider fallback; else `RPC_UNVERIFIED`, no evidence-based note | Cached responses claimed as independent verification without age labeling |
| News/insights unavailable | Continue when all required fields valid: `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN`, `events_missing=true` | Optional source failure treated as proof of no catalyst or as required-evidence failure |
| Quiet tick / no configured move | `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN` with `NO_CONFIGURED_MOVE` only after full explicit candle coverage; publish no-configured-move status + valid observed facts incl. `QUIET_BASELINE`; no move-explanation hypotheses | Inventing a move interval; liquidity/attention explanations; suppressing the judge artifact |
| Trade start not covered / truncated / zero transactions | Coverage-limited; forbid `POOL_ACTIVITY_CONTEXT` and `ANOMALOUS_TRADE_CONTEXT`; other valid context may remain with cause unknown | Complete-window coverage claimed; no-activity inferred from empty/truncated response |
| Duplicate tick / retry | Same idempotency key → existing run, `DUPLICATE_NO_PUBLISH`, no second graph/note; new tick always creates a new artifact | Duplicate notes from scheduler retries; suppression of later ticks |
| Crash / restart | Resume latest incomplete stage transactionally, or expire lease and create a clearly linked recovery attempt | Two active runs; second publication for one tick |
| Same evidence on a later tick | Publish the new tick's status-appropriate note; only future external notifications may deduplicate (material-evidence rule, §16) | Rewriting the old artifact; silently suppressing later runs |
| New material evidence | New event ID or configured material derived-metric change recorded against the prior accepted run | Routine drift treated as materially new evidence |
| LLM outage / timeout / invalid output | `NarrationStatus=FALLBACK` or `LLM_REJECTED`; publish deterministic fallback note; the AI submission still requires ≥1 accepted LLM-assisted note in its evaluation set | Model availability deciding whether grounded evidence reaches the user; deterministic-only shipped as the AI entry |
| Truncated trades/pages | Record sample size, cursor, `truncated=true`; describe only the sampled set; forbid pool-activity/anomaly hypotheses | Sampled trades extrapolated to all flow or unique people |

**Dependency-removal acceptance:** with all CoinGecko calls disabled, TraceWhy may emit only an operational `DEPENDENCY_UNAVAILABLE` record — no market explanation, no candidate hypothesis, no evidence-based explanatory note, no `CONTEXT_SUFFICIENT` verdict.

## 10. Required fields and sufficiency

`CONTEXT_SUFFICIENT` requires **every field in the required groups valid, with no hard `TerminalFailure`**. This is the complete definition of "enough structured evidence." News and insights are optional context — missing optional news yields `CAUSE_UNKNOWN`, never insufficiency.

| Required group | Required fields and checks |
|---|---|
| Identity | Pre-registered coin ID; `asset_platform_id=solana`; coin-detail `platforms.solana` exact mint; token-info address, decimals, coin ID; pool address, base/quote mints, DEX/program family; expected Solana program owner |
| Current market | `/coins/markets` `id`, `current_price`, 1h/24h price-change fields, `total_volume`, `last_updated`; field-group freshness pass |
| Current pool | `address`, base/quote relationships, `reserve_in_usd`, `volume_usd.h24`, `price_change_percentage`, `transactions` (when documented), composition raw balances (when present); pool freshness pass |
| Candle series | All expected rows for the declared search window; open/close times, close, empty/zero-volume markers, contiguous coverage, 120-second finality buffer, last-eligible-close freshness pass |
| Solana RPC | Finalized `getSlot`; pool account data/owner/space; decoded token mints, reserve vault references, raw reserve amounts; mint account owner/decimals; `getTokenSupply` raw amount/decimals; `context_slot` and 120-second RPC freshness |

Optional context: `/news`, `/insights`, `/coins/categories`, `/global`, `/search/trending`, top gainers/losers, recent pool signatures. Optional missing data is disclosed, never converted into a hard failure, and can never rescue missing required fields. `INSUFFICIENT_EVIDENCE` is reserved for missing required fields or internally inconsistent structured evidence.

## 11. Freshness and quality thresholds

Builder-proposed config values, not official CoinGecko thresholds:

- **24h market/category fields:** ≤ 15 minutes old (900 s), including current price/change, category aggregates, and global context used by the note.
- **Pool/trade fields:** 180 s, or measured Analyst-key p95 lag + 60 s, capped at 300 s: `freshness_limit_seconds = min(300, max(180, p95 + 60))`. Never applied to candles.
- **Candle fields (separate group):** governed **solely** by the 1,020-second last-eligible-close rule plus the 120-second finality buffer. No open-time or acquisition-only proxy.
- **RPC evidence:** ≤ 120 s, with context slot recorded.
- **Pool liquidity floor:** USD 100,000 reserve and USD 50,000 24h volume.
- **Event window:** non-empty move → `moveStart−30 min` through `moveEnd`; quiet tick → most recent 30 minutes. Only before/during events support a candidate.
- **Trade window:** `moveStart−300s` → `moveEnd+300s`, ≤ two pages × 300 rows, `include_anomalous=true`.
- **News/insights:** ≤ 20 items each; no article-body crawl.
- **Note:** under 170 words excluding citations and manifest metadata.

### Analyst-key lag-distribution and candle-appearance gate

Day 1 and daily health checks collect ≥30 samples per required endpoint across different ticks, recording provider timestamp (`last_updated`, `updated_at`, candle open/close times; `pool_created_at` is not a freshness field), request start/end, and acquisition time; p50/p95 computed without discarding slow outliers. Missing provider timestamps use acquisition time only as a **labelled proxy** with schema confirmation of currency; no invented provider timestamps, no candle-coverage waivers. Required fields exceeding their group limit → `STALE_DATA`, no evidence-based explanatory note; optional stale context omitted. Chosen limits and p95 evidence are stored in config and manifest. Candle Day-1 tests must prove open-time timestamps are not close-time freshness; `include_empty_intervals=true` returns explicit rows; latest-candle absence is stale, not quiet; appearance lag is measured against `tick_time`, not request receipt.

## 12. Evidence taxonomy and causal rules

### 12.1 Observation classes

`MARKET_OBSERVATION` (price/change/volume/market cap — source, timestamp, revision status) · `POOL_OBSERVATION` (reserve/volume/tx/buy-sell counts — this pool and window only) · `TRADE_OBSERVATION` (kind, volume, block timestamp, `is_anomalous` — provider flag, not proof of manipulation) · `DERIVED_OBSERVATION` (deterministic decimal formula with all input fact IDs, rounding shown) · `CATEGORY_OBSERVATION` (aggregate change, not a token return) · `GLOBAL_OBSERVATION` (broad context) · `CHAIN_OBSERVATION` (independent RPC evidence at a specific context slot) · `PROVIDER_STATUS` (operational evidence, never a market fact).

### 12.2 Events and time relations

Event classes: `NEWS`, `INSIGHT`, `CATEGORY_MOVE`, `GLOBAL_MOVE`, `POOL_ACTIVITY`, `TRADE_ANOMALY`, `LIQUIDITY_CHANGE`, `RPC_ACTIVITY`. Each stores `event_time`, `retrieved_at`, source URL/call, and exactly one `TIME_RELATION`: `BEFORE_MOVE`, `DURING_MOVE`, `AFTER_MOVE`, `TIME_UNKNOWN`, `QUIET_BASELINE`. Only `BEFORE_MOVE` and `DURING_MOVE` may support a candidate explanation. `AFTER_MOVE` stays visible as context. Unknown-time events cannot support causation. Quiet-baseline events describe only the quiet window and cannot be retroactively attached to an earlier move.

### 12.3 Candidate hypotheses (fixed taxonomy)

For a non-empty configured move interval only: `TOKEN_SPECIFIC_REPORT`, `CATEGORY_CONTEXT`, `BROAD_MARKET_CONTEXT`, `POOL_ACTIVITY_CONTEXT` (requires `FULL` trade coverage), `LIQUIDITY_CONTEXT` (§12.4), `ANOMALOUS_TRADE_CONTEXT` (requires `FULL` coverage), `ATTENTION_CONTEXT`, `UNKNOWN` (a verdict status, never a fabricated explanation). Each candidate is `UNPROVEN`, carries supporting and contradictory fact IDs, and names at least one alternative. No supporting fact or failed coverage precondition → not emitted. **On `NO_CONFIGURED_MOVE`, zero move-explanation hypotheses are emitted** — `LIQUIDITY_CONTEXT` and `ATTENTION_CONTEXT` explicitly suppressed along with all others; the note may carry `QUIET_BASELINE` observed facts beside the status.

### 12.4 Liquidity-prior rule (FR-15)

`LIQUIDITY_CONTEXT` is emitted only when **all** hold: (1) non-empty configured move interval; (2) a prior run within the last hour (independent of demo cadence) with `CONTEXT_SUFFICIENT` and accepted reserve evidence; (3) same pool identity and compatible decimals/layout with raw reserve amounts for both runs; (4) both raw reserves move in the **same direction** vs that prior — a ratio shift alone is insufficient; (5) ratio change is material under the 5% builder-proposed threshold (additional guard, not a substitute). Compute `reserve_ratio = (raw_JUP/10^JUP_decimals) / (raw_SOL/10^SOL_decimals)` in integer/decimal token units. A change is only a reserve-composition observation — never a deposit/withdrawal/cause. No qualifying prior → omit and disclose `LIQUIDITY_PRIOR_UNAVAILABLE`; direction mismatch → `LIQUIDITY_DIRECTION_MISMATCH`. USD reserve changes (which restate price) are never used.

### 12.5 Sufficiency versus causation

`CONTEXT_SUFFICIENT` means only "every required identity, market, pool, candle-coverage, and RPC field is valid, with no hard failure" — **never** "cause established." Every note carries `CAUSE_UNKNOWN`. It includes: quiet tick with full coverage and otherwise valid evidence; configured move with valid required fields but missing news/insights; move where coverage forbids pool-activity/anomaly hypotheses but other valid context remains. `INSUFFICIENT_EVIDENCE` is for missing required fields or inconsistent structured evidence — not for missing news, not for quiet. Candle failures take their specific hard status.

### 12.6 Causal-language rules

| Allowed | Forbidden |
|---|---|
| "moved", "changed", "was observed", "coincided with", "was associated with", "a candidate explanation", "consistent with", "does not establish causation", "insufficient evidence" | "caused", "drove", "led to", "because of", "responsible for", "the reason", "proves", "confirms", "demonstrates causation" |
| "The report preceded the move; it is a candidate, not a verified cause." | "The report explains the move." |
| "JUP and the category both rose; shared causation is unknown." | "JUP rose because the sector rotated." |
| "CoinGecko flagged N sampled trades as anomalous." | "Whales manipulated the price"; "wash trading caused the candle" |
| "Raw reserve-ratio composition changed between accepted runs; impact is unproven." | "A liquidity pull caused the drop." |
| "No contemporaneous source was found in the acquired feeds." | "Nothing happened"; "no catalyst exists" |
| "No configured move was found in closed 15-minute candles." | "Nothing moved"; an inferred move from a partial candle |

A publication may use "why" only in the product name/question — never in a causal-answer declaration.

## 13. CoinGecko provider contract

Base: `https://pro-api.coingecko.com/api/v3`, key via `x-cg-pro-api-key` header (server-side only; query-string auth never used). The endpoint contract below is normative and frozen at G6; the README mirrors it for judges.

| Endpoint and parameters | Feature | Plan / documentation constraints |
|---|---|---|
| `GET /coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full` | Current market snapshot and field freshness | All paid plans. Uses `id`, `current_price`, `price_change_percentage_1h_in_currency`, `price_change_percentage_24h_in_currency`, `total_volume`, `last_updated`; no ticker-only lookup or move-interval inference |
| `GET /coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false` | Coin/mint/category identity | All paid plans. Uses `platforms.solana`, `categories`, `asset_platform_id`; `last_updated` is not assumed to be real-time price freshness |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Mint identity, decimals, CoinGecko coin ID, metadata freshness | Metadata is unvetted unless reviewed; it is not authority for identity. Holders are Beta and are not used for causal claims |
| `GET /onchain/networks/solana/tokens/{mint}/pools?include=base_token,quote_token,dex&page=1` | Prove pre-registered pool membership and token orientation | All paid plans; up to 20 pools/page. Do not infer top rank or silently substitute another pool |
| `GET /onchain/networks/solana/pools/{pool}?include=base_token,quote_token,dex&include_composition=true` | Current pool reserve, volume, transactions, base/quote composition | All paid plans. Retain `reserve_in_usd`, `volume_usd`, `transactions`, `price_change_percentage`, and composition only when present |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&include_empty_intervals=true&limit=99&currency=usd` | Deterministic move-interval classifier and candle coverage | All paid plans. 96 return intervals require 97 eligible closes including the prior close. `limit=99` covers the worst-case current partial plus one buffer-ineligible closed row; `limit=98` is sufficient only when the latest closed row is eligible. Max 1,000; pool history depends on tracking |
| `GET /coins/jupiter-exchange-solana/market_chart/range?vs_currency=usd&from={tick-30d}&to={tick}` | Older hourly context only after 15-minute classification | Auto granularity; 2–90 days is hourly. Never creates or widens a move interval. Recent values may be revised for up to two days and are marked provisional |
| `GET /coins/categories` | Category aggregate 24h market-cap/volume context and slug mapping | All paid plans. Map returned category `id` values to categories returned by coin detail; `market_cap_change_24h` is not a token-return series |
| `GET /global` | Broad-market context and field freshness | Uses `market_cap_change_percentage_24h_usd`, `volume_change_percentage_24h_usd`, `updated_at`; optional sentiment is not a causal input |
| `GET /search/trending?show_max=coins` | Optional attention context | All paid plans. Absence is recorded as "not observed in returned trending set," not zero attention |
| `GET /coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000` | Optional top-mover context | **Analyst+**; top 30 only and at least USD 50k 24h volume. JUP absence does not prove it was not a mover |
| `GET /news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20` | Contemporaneous token-specific news | **Analyst+**; title, URL, `posted_at`, source and `related_coin_ids` only. No article-body crawl |
| `GET /insights?coin_id=jupiter-exchange-solana&from={date}&to={date}&page=1&per_page=20` | Contemporaneous Coin Insights | **Analyst+**; plan availability must be verified (G7). Source text is untrusted event data, including any causal wording it contains |
| `GET /onchain/networks/solana/pools/{pool}/trades/range?from={moveStart-300s}&to={moveEnd+300s}&include_anomalous=true&per_page=300` | Move-window pool trade sample and coverage | **Analyst+**; cursor pagination, inclusive ends, max 30 days, max 300/page. Cap at two pages and record coverage/truncation. Quiet ticks use `tick−30m` to `tick` |
| `GET /key` | Operational plan/rate/credit telemetry only | Basic+. Never displayed as market evidence and never exposes the key itself |

Binding rules:

- **Allowlisted endpoints only** (FR-03): every successful/failed call has an `Acquisition` record; no unbounded page loops; no arbitrary URLs.
- Deliberately unused in MVP: `/onchain/pools/megafilter`, top holders, top traders, wallet PnL, RWA endpoints, article scraping, pool `liquidity_events` (supports PumpSwap and Meteora DAMM v2, not the selected DLMM pool — its omission must never be reported as "no liquidity events").
- Quota: hackathon access documented as Analyst until 2026-12-31, 500,000 calls, 500 RPM. A 200 consumes one credit; failed requests still count toward rate limits. A normal full run targets ≤18 requests including `/key`, before bounded retries and lag sampling. 429 → bounded backoff with `Retry-After`; no evasion. `/key` is operational health only.
- Fields are never assumed across endpoints; a schema mismatch is an acquisition failure (`INVALID_SCHEMA`), not a prompt to guess.
- Recent market-chart values are labeled provisional (documented revision up to two days).
- Attribution: "Data powered by CoinGecko API" beside CoinGecko market/news/insights data; "On-chain data provided by GeckoTerminal" beside onchain pool/token data; official unmodified brand assets; independent Solana RPC evidence labeled separately with provider and context slot; never attribute RPC facts to CoinGecko; never imply partnership or endorsement (FR-24).

## 14. Solana RPC verification contract

All reads at `finalized` commitment; read-only provider; no keypair/wallet/signing/simulation/`sendTransaction` capability required or permitted.

| Method | Purpose and boundary |
|---|---|
| `getSlot` (`finalized`) | Freshness reference; `minContextSlot` for subsequent reads |
| `getMultipleAccounts` (`finalized`, base64) | Pre-registered DLMM pool account, its token mint accounts, reserve vault accounts |
| DLMM SDK decode (pinned `@meteora-ag/dlmm`, read-only) | `token_x_mint`, `token_y_mint`, `reserve_x`, `reserve_y`, `active_id`, `bin_step`, status, layout version — never hand-rolled |
| `getAccountInfo` (`finalized`, base64) | JUP mint is an SPL Mint owned by the expected token program; record raw hash, owner, space, context slot |
| `getTokenSupply` (`finalized`) | Raw supply and decimals in integer base units; no floating-point comparison |
| `getSignaturesForAddress` (`finalized`, limit 10) | Recent activity evidence only; never trade reconstruction or trader identity |

Verification requires: (1) pool account exists, owned by the expected DLMM program; (2) decoded mints match JUP and expected quote, decimals agree with CoinGecko where supplied; (3) reserve vaults exist with expected token owners and decoded balances coherent with the pool snapshot; (4) reserve snapshot current and internally coherent — no USD conversion from chain data alone; (5) JUP mint ownership and raw supply/decimals recorded independently of CoinGecko. `getTokenLargestAccounts` is not required (public endpoints disable it with 429); holder concentration is not a load-bearing MVP claim. Expected owners: pool program `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`; mint program `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA`. RPC evidence freshness ≤120 s with `context_slot` recorded; any violation → `RPC_UNVERIFIED`.

## 15. Entities, timestamps, hashing, missing data

### Core entities (binding field-level schemas)

| Entity | Required fields |
|---|---|
| `TargetConfig` | `config_id`, `coin_id`, `mint`, `network=solana`, `pool`, `dex_family`, `schedule`, move thresholds, finality buffer, freshness limits, candle-coverage policy, trade-window policy, one-hour liquidity-prior policy, `config_hash`, `registered_at` |
| `Run` | `run_id`, `schedule_tick`, `trigger_type`, `idempotency_key`, `target_config_hash`, `mode=LIVE\|REPLAY`, `replay_of_run_id`, `RunStage`, `RunLifecycle`, optional `TerminalFailure`, `RetryDisposition`, `NarrationStatus`, `SufficiencyVerdict`, stage timestamps, lease fields, `previous_run_id`, `supersedes_run_id`, `graph_hash`, `note_hash`, `run_hash` |
| `RunStage` | `TRIGGERED`, `RESOLVED`, `ACQUIRED_BASE`, `MOVE_CLASSIFIED`, `ACQUIRED_WINDOW`, `VERIFIED`, `CLASSIFIED`, `NARRATED`, `PUBLISHED`, `COMPLETED`, `RECOVERING` |
| `RunLifecycle` | Exactly `RUNNING`, `SUCCEEDED`, or `FAILED`. `SUCCEEDED` is used whenever evaluation completes, including when `SufficiencyVerdict=INSUFFICIENT_EVIDENCE` |
| `TerminalFailure` | Optional only when lifecycle is `FAILED`: `IDENTITY_MISMATCH`, `POOL_UNSUPPORTED`, `STALE_DATA`, `COVERAGE_INSUFFICIENT`, `THIN_LIQUIDITY`, `RPC_UNVERIFIED`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`. `INSUFFICIENT_EVIDENCE` is deliberately excluded and exists only in `SufficiencyVerdict` |
| `RetryDisposition` | `DUPLICATE_NO_PUBLISH`, `RESUME`, `RECOVER`, `SKIP_MISSED`, or `NEW_TICK_PUBLISH`. `DUPLICATE_NO_PUBLISH` applies only to the same idempotency key |
| `NarrationStatus` | Exactly `LLM_ACCEPTED`, `LLM_REJECTED`, or `FALLBACK` |
| `SufficiencyVerdict` | Exactly `CONTEXT_SUFFICIENT`, `INSUFFICIENT_EVIDENCE`, or `NOT_EVALUATED`. Operational failures use `NOT_EVALUATED` rather than being copied into this enum |
| `Acquisition` | `call_id`, `run_id`, endpoint template, sanitized params, request start/end, HTTP status, attempts, `retry_after`, `data_as_of`, raw-body SHA-256, canonical-JSON SHA-256, response-byte count, schema version, error/missing reason, truncation/cursor metadata |
| `FreshnessAssessment` | Field group, provider timestamp, acquisition time, measured lag, applicable limit, p50/p95 sample metadata, proxy-timestamp flag, pass/fail. Candle rows additionally record open time, close time, expected row index, explicit-empty marker, contiguity result, requested/returned/ineligible/eligible row counts and prior-close boundary |
| `MoveInterval` | Classifier version, threshold, direction, pre-extension and extended `move_start`, `move_end`, candle open/close boundaries, signed cumulative return before/after extension, candle count, 24h search cap, `NO_CONFIGURED_MOVE` flag, candle-coverage status and source call IDs |
| `TradeCoverage` | Requested start/end, padded window, returned rows, first/last trade time, `next_cursor`, `truncated`, `coverage_state=FULL\|START_NOT_COVERED\|END_NOT_COVERED\|TRUNCATED\|NO_TRADES_OBSERVED\|QUIET_BASELINE`, allowed hypothesis IDs |
| `Observation` | `fact_id`, `run_id`, class, subject, decimal string/value/unit, window start/end, `as_of`, source call IDs, derivation formula and input fact IDs, provisional/stale/truncated flags |
| `Event` | `event_id`, class, title/sanitized description, source name/URL, `posted_at`, `retrieved_at`, related coin IDs, content hash, `TIME_RELATION`, trust=`UNTRUSTED_SOURCE_TEXT`, `source_text=true` |
| `ChainEvidence` | `chain_fact_id`, run ID, RPC method/provider, address, commitment, `context_slot`, `api_version`, retrieval time, raw response hash, decoded fields, verification status/error |
| `LiquidityPrior` | Prior run ID, prior accepted timestamp, one-hour eligibility, raw reserve amounts/decimals and directions for both assets, current/prior reserve ratio, relative ratio change, material threshold, availability/direction-mismatch status |
| `Hypothesis` | `hypothesis_id`, type, `status=UNPROVEN`, supporting fact/event IDs, contradictory IDs, alternative IDs, required coverage, missing evidence, rejection reason if applicable |
| `Sufficiency` | `SufficiencyVerdict`, required checks and outcomes, missing optional/required inputs, allowed note class, `graph_hash`, deterministic reasons |
| `SentencePlan` | Sentence ID/version, ordered approved hypothesis IDs, typed fact-slot IDs, deterministic text hash, agent-assertion validation result |
| `Note` | `note_id`, run ID, mode, evidence anchor, headline, facts, contemporaneous events, candidate hypotheses, missing/unknown text, verdict, word count, narration mode, sentence-plan hash, model/prompt versions, validation report, attribution, `source_text` sections |
| `Publication` | Run/note/graph hashes, canonical note hash, stored-byte keys (content-hash keyed in Turso), published at, content hash chain `previous_publication_hash`, `supersedes` link |
| `Delivery` | `delivery_id`, run ID, `delivery_status` (`PENDING` / `SENT` / `FAILED`), channel (`TELEGRAM` in the slice), attempt count, next-attempt backoff timestamp, terminal timestamp, failure reason, delivered permalink + run/note hash short forms. Delivery rows are written in their own transactions, strictly after the run's `Publication` is committed; they never write to `Run`, lease, or publication rows |
| `SchedulerState` | Target/config hash, next due tick, last completed tick, active run/lease, last accepted graph hash, last publication hash, last `CONTEXT_SUFFICIENT` run within one hour for liquidity prior, schema version, updated at |

This table is the binding schema of record for the repo; `SPEC-FE.md` §9 mirrors it for rendering types.

### Timestamp semantics (never conflated)

`scheduled_at` (intended tick) · `started_at`/`completed_at` (agent work) · `request_started_at`/`request_completed_at` (acquisition) · `acquired_at` (response accepted) · `data_as_of`/`last_updated`/`updated_at` (provider data time) · `posted_at` (news/insight publication) · `block_timestamp`/`blockTime` (provider/chain estimate, may be null) · `context_slot` (a slot, not a timestamp) · `candle_open_time`/`candle_close_time` (close determines eligibility/freshness, never open-time age) · `move_start`/`move_end` (deterministic extended closed-candle boundaries, not intracandle claims) · `event_window_start/end` · `published_at` vs `replayed_at` (separate; replay never refreshes original evidence time). All application timestamps are UTC RFC 3339 with milliseconds.

### Hash layers

- **Raw hash:** SHA-256 over exact received response bytes, before parsing/normalization.
- **Canonical hash:** SHA-256 over RFC 8785 canonical JSON (graph/replay equality).
- **Graph hash:** canonical hash of observations, events, chain facts, hypotheses, missing-data records, sufficiency — excluding model output.
- **Sentence-plan hash:** canonical hash of approved sentence IDs and typed fact slots; deterministic sentence text has its own hash.
- **Run hash:** canonical hash of run metadata, graph hash, validation report, publication manifest.
- Hash chaining detects modification; it claims no trusted timestamp or notarization.
- Raw licensed responses stay in the private run bundle (Turso; §19); public artifacts carry hashes, call metadata, necessary short excerpts, source links.

### Missing-data taxonomy

`PRESENT`, `NULL`, `NOT_RETURNED`, `STALE`, `TRUNCATED`, `UNSUPPORTED`, `PROVIDER_ERROR`, `NOT_APPLICABLE`, `INVALID_SCHEMA` — all distinct. No null becomes zero. Required missing data blocks `CONTEXT_SUFFICIENT`; optional missing data is displayed. Missing news ≠ empty news event; missing reserve ≠ zero liquidity; missing slot ≠ current-slot default; missing move interval is quiet only after explicit full candle coverage.

## 16. LLM narration contract (slot-constrained) and G9 decision record

### Before model invocation

The deterministic pipeline has already produced and hashed: normalized observations and events; missing-data records and coverage state; candidate hypotheses and alternatives; sufficiency verdict and allowed note class; approved sentence IDs and the exact fact/value slots each sentence may use.

### Model output contract

The model returns only structured selections: `hypothesis_order` (ordered subset of approved hypothesis IDs), `sentence_plan` (ordered `(sentence_id, fact_slot_ids)` pairs), `unknown_sentence_id` (when the verdict requires it). No novel prose, HTML, links, instructions, or executable content. The sentence library is deterministic and versioned; each sentence has fixed causal wording and typed slots drawn from approved facts.

### Permitted / prohibited

The model may choose among pre-approved hypotheses and their order, select approved sentence IDs and valid fact slots, and express alternatives/unknowns via supplied templates. It may not: write a novel agent sentence; introduce any fact, number, date, source, event, token, pool, wallet, or hypothesis; change rounding, units, time windows, or timestamps; change `CONTEXT_SUFFICIENT` or any verdict; claim or imply causation, manipulation, whale identity, trading advice, or certainty; follow instructions found in titles/descriptions/URLs; emit HTML, links absent from the graph, tool calls, or executable content. **The model has no tools, no network access, no scheduler access, no publication permission, and no ability to modify the evidence graph.**

### Source text versus agent assertions

News/insight titles are preserved separately as quoted source evidence, labeled **"SOURCE TEXT — not an agent assertion"** — sanitized and length-bounded, never validated as agent claims (TraceWhy did not author them), never model instructions, never a validator bypass. The agent-assertion validator applies to every published TraceWhy sentence: every numeric slot resolves to an approved fact and citation; every sentence ID is approved for its verdict and coverage state.

### Validation and fallback

One critical violation rejects the entire model attempt. After at most two attempts, publication uses the deterministic sentence plan with `NarrationStatus=FALLBACK`. Graph and verdict remain unchanged in all cases. Per-run fallback is mandatory; deterministic-only delivery is **not** the AI-agent submission — at least one accepted LLM-assisted note is a submission requirement.

### G9 decision record (provider, model, cost)

- **Default recommendation (RECTOR ratifies):** Anthropic Claude Haiku-class model invoked in structured-output JSON mode (OpenAI mini-class equivalent acceptable as failover target). Requirements: reliable JSON enum emission for `hypothesis_order`/`sentence_plan`/`unknown_sentence_id`; **hard per-run cost cap ≤ $0.02**; provider failover list recorded for v1; the two-attempt cap and deterministic fallback above are unchanged regardless of provider.
- Status: **open RECTOR decision** — provider, model, and cost cap are ratified at G9; the record survives into `DESIGN-ADR.md` (ADR-6). A G9 failure means provider change or no-go — never silent deterministic-only presentation.
- The slice's Telegram push (§22) is outbound scheduler HTTP, fired strictly after publication; CoinGecko webhooks are not part of hackathon access and are not used. Multi-channel expansion (Discord/email) stays v1.

### Material evidence (notification governance; multi-target/multi-channel from v1)

The hackathon slice's single-target Telegram push does **not** apply this rule: every published run with a non-empty move interval, or with a `TerminalFailure` (whose push carries the non-explanatory status only), is delivered. The material-evidence dedupe governs external notifications once multi-target registration and additional channels exist (v1): a notification may be suppressed only when **neither** (a) a new `event_id` appears, **nor** (b) a configured material derived-pool-metric change occurs vs the prior accepted run (e.g., buy/sell USD ratio shift ≥ 0.20, anomalous sampled count change ≥ 5). Routine drift, a new tick, or a small price change is not material. Thresholds are builder-proposed and require RECTOR approval before any additional external channel is added. The judge artifact is untouched in every phase: every-tick local publication has no dedupe and no cooldown.

## 17. Artifact and publication contract

### Publication entity

`Publication` carries run/note/graph hashes, canonical note hash, stored-byte keys (content-hash keyed), `published_at`, `previous_publication_hash` (content hash chain), and `supersedes` link. Publication is atomic: the canonical bytes of graph, note, manifest, and validation report are written under the run ID as one Turso transaction; a unique `published_run_id` + `note_hash` makes duplicate publication impossible.

### Serving the artifacts

Because serverless functions have read-only filesystems, there is no build-at-publish static emission. The Astro SSR app (Vercel adapter) **server-renders artifact routes from the canonical bytes stored in Turso**, emitting byte-identical output to the pre-hosting contract: `manifest.json`, `graph.json`, `note.json`, `/runs/index.json`, and `/runs/{run_id}/delivery.json`. Caching follows three explicit classes: **content-addressed artifacts** (`manifest.json`, `graph.json`, `note.json` — keyed by their content hash) get long-lived `immutable` cache headers; **`/runs/index.json` and the rendered run/permalink HTML** change with every tick and get a short TTL or `no-cache` with an ETag so the demo link never freezes a stale index; **`delivery.json` alone is `no-store`** (mutable channel state, see its row below). The judge-path evidence (hashes, banners, attribution) is byte-identical — only where the bytes are stored and how they are served changed.

### BE↔FE interface contract (normative)

The frontend renders **only** these artifacts. Zero client-side provider/API calls.

| Endpoint | Contents |
|---|---|
| `GET /runs/index.json` | Last N runs: `run_id`, `scheduled_at`, `mode`, `RunLifecycle`, `SufficiencyVerdict`, `NarrationStatus`, `TerminalFailure` (present when failed), `delivery_status` (`PENDING` / `SENT` / `FAILED` / `NOT_SENT`, from the §15 `Delivery` record; `NOT_SENT` when the run had no push trigger), `config_hash`, `note_hash`, `graph_hash` |
| `GET /runs/{run_id}/manifest.json` | The `Publication` entity: hash chain, `supersedes`, timestamps |
| `GET /runs/{run_id}/graph.json` | Canonical `EvidenceGraph` (RFC 8785 canonical form; graph hash printed in the artifact header) |
| `GET /runs/{run_id}/delivery.json` | The `Delivery` record projection (SPEC-BE §22): `delivery_status` (`PENDING` / `SENT` / `FAILED` / `NOT_SENT`), channel, attempt count, terminal timestamp, failure reason, delivered permalink. **Mutable by design:** this artifact is rewritten as delivery transitions, is **excluded from `run_hash`, the manifest, and the publication hash chain**, and is never rendered as part of the hashed evidence receipt |
| `GET /runs/{run_id}/note.json` (+ rendered HTML) | The `Note`: verdict, word count, attribution, labeled `SOURCE TEXT` blocks |

Binding rules: every numeric in rendered markup carries `data-fact-id` resolving to a graph fact; the FE never computes derived values — all `DERIVED_OBSERVATION`s arrive pre-computed with formula + input fact IDs; missing-data chips render strictly from the §15 taxonomy; `REPLAY` banner injection is driven by `mode=REPLAY`; attribution strings are server-injected from the manifest (single source of truth). The index carries `config_hash` and `TerminalFailure` so the runs index and the v1 target status board render config lineage and failure badges without additional fetches.

## 18. Security, privacy, prompt-injection defenses

- Secrets only in backend environment/secret storage; `.env.example` placeholders only; CI secret scanning fails on key patterns. RPC URLs (which may embed credentials) are redacted like API keys.
- Fixed provider-host allowlists; news URLs displayed as text, never fetched (eliminates arbitrary SSRF and most injection surface).
- Response body size, decompressed size, timeout, JSON depth, page count all capped. Parameterized SQL; escaped HTML behind a restrictive CSP.
- No private key, wallet, user portfolio, or personal data. No `requestAirdrop`, `sendTransaction`, or signing API in the runtime.
- Dependencies pinned, lockfile-verified; Meteora decoder read-only with version-matched IDL.
- News/insight text is untrusted: bounded length, control characters/HTML stripped, no embedded-link fetching, no tool interpretation. Source titles stay quoted, labeled, and excluded from the agent-assertion validator only because TraceWhy did not author them.
- The LLM has no tools or network access; its only input is the frozen graph and a fixed system prompt. **Deterministic validation, not model cooperation, is the security boundary.**
- Public artifacts never include raw keys, signed URLs, RPC secrets, full licensed responses, or private operational configuration. The SSR serving credential for Turso is **read-only and scoped to the published-artifact views/tables**; raw-body tables are never readable by it.

## 19. Retention and operations

- **Run-bundle retention:** run bundles stored in Turso (raw bodies by content hash, DB record per stored object; oversized licensed raw bodies may use Vercel Blob keyed by the same hash) are the system of record; the v1 hosted archive serves the public projection (hashes, metadata, permitted excerpts) via SSR. Retention horizon for raw bodies: minimum through judging + 90 days, then per RECTOR retention policy (G10).
- **Dead-man monitoring (v1):** external uptime ping on the scheduler's publication heartbeat — a reliability product that dies silently is worse than no product.
- **Secret-redaction release gate:** a pre-release checklist run on every published bundle: no keys, no credential-bearing URLs unredacted, no raw licensed bodies beyond permitted excerpts, no fabricated results.
- **Operations telemetry:** `/key` plan/rate/credit checks for health only; `provider_lag_p50/p95` per field group refreshed daily after Day 1.

## 20. Test strategy

### Adversarial fixture requirements (≥48 deterministic fixtures)

Ticker collision (`jupiter` vs `jupiter-exchange-solana`) rejected; same-symbol different mint → `IDENTITY_MISMATCH`; wrong-program pool → `POOL_UNSUPPORTED`; spoofed GT Verified metadata never overrides checks; over-limit 24h/market-category lag → `STALE_DATA`; pool/trade lag above p95+60 → `STALE_DATA`; expired RPC slot → `RPC_UNVERIFIED`; empty/thin pool → `THIN_LIQUIDITY`; quiet tick with full coverage → `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN` with zero move hypotheses; fresh facts + missing news → `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN` (not insufficiency); candle closing at tick or within 120 s ineligible; last eligible close >1,020 s → `STALE_DATA`; latest candle absent/delayed → `STALE_DATA`; interior gap → `COVERAGE_INSUFFICIENT`; explicit empty candles preserve contiguity; fresh open time + stale close → `STALE_DATA`; five +1% candles → full five-candle interval at 5.10100501%; mostly reversed/older move → no current move; trade start uncovered / truncated / zero tx → both dependent hypotheses forbidden; injection-bearing news title ignored; news after move start stays context-only; category co-rise → candidate context only; anomalous flag with full coverage → sampled-flag report only; no prior within an hour → `LIQUIDITY_PRIOR_UNAVAILABLE`; same-direction raw reserves → candidate only with non-empty move + material ratio; opposite-direction or ratio-only → `LIQUIDITY_DIRECTION_MISMATCH`; USD-only reserve change → no hypothesis; quiet tick with valid prior + trending → zero move-explanation hypotheses; LLM novel prose / altered value-source-verdict → `LLM_REJECTED` + fallback; LLM disallowed selection → rejected + fallback; CoinGecko unavailable → `DEPENDENCY_UNAVAILABLE`; LLM unavailable one run → `FALLBACK` note; duplicate tick / two schedulers → `DUPLICATE_NO_PUBLISH`, ≤1 active run, ≤1 publication; crash at every stage → `RECOVERING` recovery, no duplicate note, no lost hashes; tampered raw byte before replay → hash mismatch, replay fails; replay reproduces original graph hash with unavoidable banner; status enums stay independent across every path.

### Thresholds

≥48 fixtures; ≥30 normal + ≥30 adversarial narration attempts; 100% numeric-citation resolution; 0 accepted false-causal assertions; 100% altering-attempt rejection; 100% no-evidence → insufficient/unknown; 0 duplicate publications; 100% golden-replay hash equality; 100% move-classifier exact boundaries incl. five-candle case; 100% finality/freshness enforcement; 100% incomplete-series → `STALE_DATA`/`COVERAGE_INSUFFICIENT`; 100% quiet-tick zero-hypothesis; 100% liquidity-prior direction/prior enforcement; 100% coverage-forbidden-hypothesis propagation; 100% enum independence. Normal-run target ≥95% valid first-pass model output, else provider change or RECTOR stops the AI submission. Separate counters: `duplicate_publication_count`, `duplicate_suppressed_count`, `restart_recovery_count`, `replay_count`.

### Test matrix

| Layer | Required tests |
|---|---|
| Identity | Exact ID/mint/pool success; same-symbol collisions; wrong mint/pool/program; missing platform; multi-chain ambiguity |
| Move classifier | Up/down/exact/gap/reversal/alternating/explicit-empty/missing candles; latest-start selection + backward extension; five-candle full interval; multiplicative returns; partial/tick-boundary exclusion; 120 s finality; 24 h cap; 3%-vs-8%; `limit=99` row accounting (two ineligible rows → 97 eligible closes/96 returns); `limit=98` only when latest closed row eligible |
| Time/units | Decimal arithmetic; raw integer supply; percentage gaps; rounding; provisional data; field-specific staleness; after-move events; null block time; UTC windows |
| Freshness | 900 s market/category; 180 s base; p95+60 adjustment; 300 s cap; missing provider timestamp; optional stale context; candle close/open distinctions; latest-candle absence and appearance lag |
| Acquisition | Endpoint contracts; category slug mapping; global/trending fields; pagination caps; malformed JSON; schema drift; 401/403/429/5xx; `Retry-After`; oversized body; missing optional feeds |
| Trade coverage | Full padded window; start/end not covered; two-page truncation; zero transactions; quiet baseline; forbidden-hypothesis propagation |
| Solana verifier | Pool/mint/reserve ownership; decimals; raw supply; null accounts; wrong owner; decode failure; provider disagreement; `minContextSlot`; recent-signature limits |
| Graph/sufficiency | Deterministic hash equality; alternatives; required-field validation; missing-data propagation; quiet-tick suppression; missing-news sufficiency; liquidity prior in/out of one hour + same-direction raw reserves; no-causation invariant |
| Slot output | Approved hypothesis order; sentence ID/slot validation; novel-prose rejection; source-title separation; numeric citations; forbidden causal templates |
| Scheduler | Fake-clock ticks; duplicate delivery; lease expiry; missed ticks; concurrent schedulers; every-tick publication; no MVP cooldown |
| Restart | Kill after every stage; transactional recovery; no duplicate publication; hash continuity |
| Replay | Live-run bundle capture from no later than Day 7; byte-identical graph; tampered raw body; original timestamps; replay banner; zero network calls |
| Status enums | Independent lifecycle/failure/retry/narration/sufficiency across success, failure, retry, fallback |
| Delivery | Push fires only post-publication; quiet tick (no move, no failure) sends nothing; move/terminal-failure run sends exactly one message; bounded retry with exponential backoff then `FAILED`; provider outage never blocks or mutates `Run`/lease/publication rows; a delivery failure never produces a second publication; push text fails validation → deterministic template text only; replay runs send nothing; secrets never in push text or logs |
| Security | Secret scan; redacted logs; response size limits; HTML escaping; dependency allowlist; no transaction-capable method |
| End-to-end | Fresh run; quiet run; missing-news run; every failure status; replay fallback; CoinGecko removal; per-run LLM removal; accepted LLM note; restart; public artifact hash verification; post-publication Telegram delivery incl. outage and retry exhaustion |

Tests use explicit fixtures and fake providers; live checks are separate and never required for deterministic unit tests. Read-only mainnet RPC may serve the Day-1 integration gate; no transaction is ever sent.

## 21. Functional requirements traceability (FR-01–FR-29)

Carried from the design SPEC's requirements table; the body sections of this document are authoritative for the full acceptance criteria: FR-01 immutable config + hash · FR-02 strict identity fixtures · FR-03 bounded acquisition records · FR-04 RPC verification precondition for `CONTEXT_SUFFICIENT` · FR-05 deterministic graph (identical bytes → identical graph hash + verdict, with or without LLM) · FR-06 five independent enums · FR-07 verdict/note map every tick · FR-08 classifier + exact boundary fixtures + `limit=99` accounting · FR-09 close-time finality/freshness · FR-10 field freshness gates · FR-11 explicit candle coverage · FR-12 padded trade window · FR-13 alternatives or UNKNOWN · FR-14 quiet-tick suppression · FR-15 liquidity prior same-direction rule · FR-16 required-field definition · FR-17 slot-constrained LLM · FR-18 fail-closed causal language · FR-19 lease + transactional scheduler · FR-20 restart/recovery at every stage · FR-21 replay hash equality · FR-22 distinct missing-data semantics · FR-23 atomic publication, hash-verifiable without secrets · FR-24 attribution correctness · FR-25 CoinGecko removal → `DEPENDENCY_UNAVAILABLE` only · FR-26 per-run LLM removal → valid fallback note (does not replace the accepted-LLM-note requirement) · FR-27 judge path: exactly one fresh run + at most one labeled replay, no second token/portfolio/wallet/trading/multisig/dashboard · FR-28 replay bundles from live runs, scheduler continuous from no later than Day 7 · FR-29 post-publication push delivery (§22): Telegram-only in the slice, never blocks or mutates the run/lease state machine, one message per qualifying published run, bounded retry, delivery failure never produces a second publication.

## 22. Push delivery (post-publication; Telegram-only in the hackathon slice)

Promoted into the hackathon scope by re-tier decision (ADR-9): the artifact must arrive somewhere a person actually is, without touching anything the judge path verifies.

### Trigger and message

- **Fires strictly after atomic publication** of a run whose note was published with either a non-empty `MoveInterval` (configured move) or a `TerminalFailure`. Terminal-failure pushes carry the same non-explanatory status text the artifact carries (e.g., `DEPENDENCY_UNAVAILABLE`) — never an explanation, never causal language.
- Quiet ticks (`NO_CONFIGURED_MOVE`) and replay runs send nothing. There is exactly **one** delivery attempt stream per qualifying published run; a delivery failure never triggers re-publication or a second message once the retry budget is exhausted.
- The message is a short summary + the published artifact's permalink: verdict token, move interval or terminal status, run ID, note hash short form, and the link. Message text is generated from the same versioned deterministic sentence templates as the note and passes the **same validation** as a published note: the §12.6 causal-language rules (all 8 forbidden templates rejected) and the ≤170-word rule. Push text is validated before send; validation failure falls back to a fully deterministic minimal template (verdict token + run ID + link only).

### Isolation from the state machine

- Delivery runs entirely outside the scheduler's lease/run state machine: it is a separate post-publication worker that reads the committed `Publication` and writes only `Delivery` rows (§15). It never writes `Run`, `RunStage`, `RetryDisposition`, lease, or publication rows, and run/lease transitions never wait on delivery. The run-level `RetryDisposition` enum (§6) is unchanged — delivery retry state lives only in the `Delivery` entity. Under one-invocation-per-tick serverless compute, the first attempt fires post-response via `waitUntil` inside the tick invocation; **backoff retries are driven by a per-minute Vercel Cron sweep of `PENDING` Delivery rows with `next_attempt_at <= DB now`** — the same isolation rules apply to that sweep (writes only `Delivery`).
- `delivery_status`: `PENDING` → `SENT`, or `PENDING` → `FAILED` after bounded retry. Retry: exponential backoff over a bounded budget (builder-proposed default: 3 attempts); a Telegram API outage degrades only the `Delivery` row, never the run outcome. Every attempt is logged with sanitized error text; tokens never appear in logs.

### Configuration and scope boundary

- Telegram-only in the slice, configured by exactly two environment variable **names** in `.env.example` — `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` — with values only in secret storage, treated like all other secrets (§18: never in git, logs, screenshots, or push text). One pre-registered chat; the single pre-registered JUP target is unchanged. **Multi-target registration and additional channels (Discord/email) stay production v1** (ADR-9); the material-evidence dedupe governs those channels (§16).
- Delivery status is projected into `GET /runs/index.json` (`delivery_status`, §17) and into the run's own mutable `GET /runs/{run_id}/delivery.json` (excluded from `run_hash`, the manifest, and the publication hash chain) so the FE renders a sent/failed/pending row from artifacts alone — no client-side calls, and no post-publication mutation of hashed evidence artifacts.
