# TraceWhy

**A scheduled, fail-closed Solana evidence agent.** TraceWhy answers one narrow question about one pre-registered Solana token — *"What changed, what else happened at the time, and what can we actually say about it?"* — without inventing causation. Every tick — one stateless serverless function invocation on Vercel (Vercel Cron, all state and published bytes in Turso/libSQL) — it acquires bounded CoinGecko market evidence, independently verifies the token and pool on Solana via read-only RPC, builds a deterministic evidence graph, and publishes one evidence-linked note (served by an Astro SSR app that renders the canonical bytes from Turso) that visibly separates observed facts, contemporaneous events, and unproven candidate explanations — then, strictly after publication, delivers a short validated summary + permalink of the artifact to a pre-registered Telegram chat (Telegram-only in the hackathon slice; `docs/SPEC-BE.md` §22).

> **Status: implemented, deployed, demo recorded.** The agent runs in production — the live evidence index is at **https://tracewhy.rectorspace.com** — and the 2:19 demo recording is done ([watch it](https://aao9jkiaxyqpjdby.public.blob.vercel-storage.com/demo/tracewhy-demo.mp4)). Every run publishes a full evidence receipt whether it succeeds or fails; this README describes the shipped build, with the design of record in `docs/` and Day-1 gate outcomes in `evidence/day-1/`.

**UI stack (pinned):** Astro SSR (Vercel adapter) serving artifacts from Turso · **shadcn/ui** (`new-york-v4` registry) · **Tailwind CSS v4** (CSS-first `@theme inline`, semantic OKLCH tokens, class dark mode) · **Radix UI** primitives · Lucide icons · sonner. Evidence permalinks (`/runs/{id}`) render as pure zero-JS SSR HTML under CSP `connect-src 'none'`; the runs index hydrates shadcn islands from SSR-serialized props only — no client-side fetching anywhere (SPEC-FE §9.1). Design language adapted from dub (patterns/tokens only — AGPL discipline), Tremor Raw (Apache-2.0, headers retained), shadcn/ui (MIT), and Cal.com (MIT, re-implemented patterns) — see `docs/SPEC-UIUX.md` §16 and `docs/DESIGN-ADR.md` ADR-10.

## Screenshots

![Runs index — the last 50 runs, newest first, failed ticks shown as named states](docs/design/shots/runs-index-1280x800.png)
![Run evidence permalink — fact table with hash-linked citations, attribution, timeline](docs/design/shots/run-sufficient-1280x800.png)
![Failed run — STALE_DATA rendered as a named operational state; no explanatory note exists](docs/design/shots/run-failed-1280x800.png)
![Landing view — dark register](docs/design/shots/landing-1280x800.png)

## Setup

Requires Node 20+ and pnpm. No key is needed to build or serve; the app needs its environment configured to publish or render runs.

```sh
pnpm install    # install pinned dependencies
pnpm build      # Astro SSR build (Vercel adapter) → dist/
pnpm start      # serve the build: node dist/server/entry.mjs
```

Other scripts: `pnpm lint`, `pnpm typecheck`, `pnpm test` (vitest), `pnpm build:test`.

Environment variables come from [`.env.example`](.env.example) — names only here; never commit real values:

| Variable | Purpose |
|---|---|
| `COINGECKO_PRO_API_KEY` | CoinGecko Analyst/Pro key (header auth, server-side only) |
| `SOLANA_RPC_PRIMARY_URL` / `SOLANA_RPC_FALLBACK_URL` | Read-only Solana RPC endpoints (fixed allowlist) |
| `TRACEWHY_LLM_API_KEY` | Narration-model key (no tools, no network access) |
| `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` | Turso/libSQL database holding state and published artifacts |
| `TICK_TRIGGER_SECRET` / `CRON_SECRET` | Auth for the manual tick trigger and scheduled-tick routes |
| `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` | Post-publication push delivery (optional) |
| `TRACEWHY_PERMALINK_BASE` | Canonical base URL stamped into published permalinks |

---

## Documentation index

| Document | Contents |
|---|---|
| [`docs/PRD.md`](docs/PRD.md) | Problem, target users, competition, viability verdict, phased roadmap (hackathon slice → production v1 → growth), success metrics, risks |
| [`docs/SPEC-BE.md`](docs/SPEC-BE.md) | Normative backend spec: scheduler/lease/idempotency, deterministic move classifier, evidence graph, provider contracts, Day-1 gates G1–G12, LLM narration contract, artifact contract, failure modes, test strategy, security |
| [`docs/SPEC-FE.md`](docs/SPEC-FE.md) | Frontend spec: artifact-only rendering, run list/detail/replay views, banner labeling, accessibility, test strategy |
| [`docs/SPEC-UIUX.md`](docs/SPEC-UIUX.md) | UX spec: information architecture, analyst and judge flows, screen inventory, status-appropriate note presentation, WCAG AA, demo storyboard |
| [`docs/DESIGN-ADR.md`](docs/DESIGN-ADR.md) | Numbered architecture decision records and open RECTOR decisions with recommended defaults |
| [`.env.example`](.env.example) | Environment variable names only — no values, ever |
| [`docs/plans/2026-12-04-tracewhy-implementation-plan.md`](docs/plans/2026-12-04-tracewhy-implementation-plan.md) | Task-by-task implementation plan: Day-1 gates, build batches, decisions, RECTOR-gated steps |

---

## Hackathon context

TraceWhy is built for the **Superteam Earn × CoinGecko "Long Tail" hackathon — AI Agents with CoinGecko Data on Solana** track ([listing](https://superteam.fun/earn/listing/long-tail-ai-agents-with-coingecko-data)).

| Item | Value |
|---|---|
| Track | AI Agents with CoinGecko Data on Solana (entered in this track only) |
| Access form deadline | **2026-12-12, 23:59 UTC** — filed immediately; the form is free and gates the Analyst key |
| Analyst key window | 500,000 calls, 500 RPM, free until **2026-12-31** |
| Submission deadline | **2026-12-15, 23:59 UTC** |
| Winners announced | **2026-12-22** |
| Prizes | 1st/2nd/3rd: $3,000 / $2,000 / $1,250 USDC + 1-year CoinGecko Lite plan; 4th/5th: Analyst plan only; places may go unawarded. Listing displays $27.31k total stacked value |
| Competitive field | Listing showed **76 submissions** on 2026-12-04 — see `docs/PRD.md` §Competition |

**Eligibility:** participation is subject to Superteam Earn's terms and CoinGecko's regional eligibility requirements; both are confirmed for this entry.

### What the product is (and is not)

Per the track FAQ, research, monitoring, and reporting agents are explicitly welcome and an agent does not have to trade. TraceWhy's product is the **autonomous fail-closed agent** — scheduler, durable lease, deterministic evidence graph, sufficiency verdicts — and the note is its output. It never trades, signs, holds keys, or moves funds. Its differentiator is admissibility: *"the note you can defend."*

Every run commits to nine behaviors:

1. Runs on one pre-registered schedule — never on demand, never across a token universe.
2. Resolves exactly one CoinGecko coin ID to one Solana mint and one pre-registered pool.
3. Acquires bounded CoinGecko market, category, pool, trade, news, and insight evidence.
4. Independently verifies mint and pool account state through read-only Solana RPC at a recorded finalized slot.
5. Builds a deterministic evidence graph and sufficiency verdict **before** any model sees the evidence.
6. Lets an LLM select only approved hypotheses, their order, and deterministic template sentence IDs — never novel prose.
7. Rejects model output that changes numbers, sources, verdicts, or causal certainty.
8. Says **"insufficient evidence / unknown"** whenever evidence does not support a defensible statement.
9. Creates a run, graph, and status-appropriate note on **every** tick — no threshold or cooldown suppresses the artifact.

After publication (and never as part of it), the agent also **delivers its own output**: a configured-move run or a terminal failure sends one validated summary + permalink of the published artifact to a pre-registered Telegram chat. The push text passes the same deterministic causal-language validation and ≤170-word rule as the note; quiet ticks and replays send nothing; delivery runs entirely outside the run/lease state machine and never produces a second publication (`docs/SPEC-BE.md` §22, `docs/DESIGN-ADR.md` ADR-9).

### How this differs from the sample idea

The listing's idea #2 is literally a ""Why did it move?" agent", and the Long Tail Builder Kit ships a "24/7 market agent" recipe as a working example. Expect a crowd of near-identical entries. TraceWhy differs structurally, not cosmetically:

- **Deterministic evidence graph first.** Facts, events, hypotheses, and the sufficiency verdict are computed and hashed before any model is invoked; the LLM only reorders pre-approved hypotheses and selects pre-validated sentence templates. It cannot write a sentence, add a fact, or change a verdict.
- **Independent chain verification.** Every load-bearing identity and pool claim is re-proven against Solana RPC at a recorded finalized slot — not taken from a provider label.
- **A negative sufficiency verdict.** `CONTEXT_SUFFICIENT` means "all required fields valid, no hard failure" — it never means "cause established." `CAUSE_UNKNOWN` is a first-class output, and hard failures (`STALE_DATA`, `IDENTITY_MISMATCH`, `RPC_UNVERIFIED`, …) publish operational status notes, never explanations.
- **Adversarial evaluation for false-causal-assertion rate = 0.** 48+ deterministic fixtures; 100% of accepted numeric claims resolve to hash-linked facts; 0 accepted causal assertions.
- **Negative dependency test.** With CoinGecko removed, the only legal output is `DEPENDENCY_UNAVAILABLE`. No evidence-based note can exist without the sponsor's API.

### Build-tooling note

CoinGecko's Docs MCP and Agent Skill were used during the build to learn the API surface. Runtime acquisition deliberately uses plain REST — see `docs/DESIGN-ADR.md` ADR-2 for why REST is the evidence plane and ADR-6 for the narration-model decision record.

### Demo schedule labeling

The judge demo uses a 60-second `DEMO SCHEDULE` profile that accelerates wall-clock only. It fabricates no market data and needs no judge-path exemption. The label is persistent on screen, and the demo video states plainly: *"the demo profile only accelerates wall-clock; market data is live."*

---

## How CoinGecko API is used

CoinGecko is the market/event data backbone. Removing it must prevent any evidence-based note (FR-25). All calls hit `https://pro-api.coingecko.com/api/v3` with `x-cg-pro-api-key` injected server-side; query-string authentication is never used.

| Endpoint (planned parameters) | Feature |
|---|---|
| `GET /coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full` | Current market snapshot and field freshness |
| `GET /coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false` | Coin/mint/category identity |
| `GET /onchain/networks/solana/tokens/{mint}/info` | Mint identity, decimals, coin ID, metadata freshness |
| `GET /onchain/networks/solana/tokens/{mint}/pools?include=base_token,quote_token,dex&page=1` | Prove pre-registered pool membership and token orientation |
| `GET /onchain/networks/solana/pools/{pool}?include=base_token,quote_token,dex&include_composition=true` | Pool reserve, volume, transactions, base/quote composition |
| `GET /onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&include_empty_intervals=true&limit=99&currency=usd` | Deterministic move-interval classifier and candle coverage; max 1,000 candles, history depends on tracking |
| `GET /coins/jupiter-exchange-solana/market_chart/range?vs_currency=usd&from={tick-30d}&to={tick}` | Older hourly context; never widens a move interval (auto granularity, 2–90 days hourly; recent values provisional up to two days) |
| `GET /coins/categories` | Category aggregate 24h market-cap/volume context and slug mapping (`market_cap_change_24h` is not a token-return series) |
| `GET /global` | Broad-market context and field freshness (`market_cap_change_percentage_24h_usd`, `volume_change_percentage_24h_usd`, `updated_at`) |
| `GET /search/trending?show_max=coins` | Optional attention context; absence means "not observed in returned trending set," not zero attention |
| `GET /coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000` | Optional top-mover context — **Analyst+**; top 30 only, ≥ USD 50k 24h volume; JUP absence does not prove it was not a mover |
| `GET /news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20` | Contemporaneous token-specific news — **Analyst+**; title, URL, `posted_at`, source, `related_coin_ids` only; no article-body crawl |
| `GET /insights?coin_id=jupiter-exchange-solana&from={date}&to={date}&page=1&per_page=20` | Contemporaneous Coin Insights — **Analyst+**; plan availability verified at G7; source text is untrusted event data |
| `GET /onchain/networks/solana/pools/{pool}/trades/range?from={moveStart-300s}&to={moveEnd+300s}&include_anomalous=true&per_page=300` | Move-window trade sample with coverage/truncation accounting — **Analyst+**; cursor pagination, inclusive ends, max 30 days, max 300/page, two-page cap |
| `GET /key` | Operational plan/rate/credit telemetry only — never shown as market evidence |

Per-endpoint plan, pagination, and field constraints are normative in `docs/SPEC-BE.md` §13 (frozen at G6). Quota discipline: a normal full run targets at most 18 CoinGecko requests including `/key`, before bounded retries and Day-1 lag sampling — comfortably inside the 500,000-call / 500 RPM hackathon access. HTTP 429 uses bounded backoff with `Retry-After`; no limit evasion. Raw licensed response bodies stay in the private run bundle; public artifacts carry hashes, call metadata, short permitted excerpts, and source links.

**Attribution:** "Data powered by CoinGecko API" appears next to CoinGecko market/news/insights data and "On-chain data provided by GeckoTerminal" next to onchain pool/token data, using official unmodified brand assets from the CoinGecko brand kit, with no implied partnership or endorsement. Independent Solana RPC evidence is labeled separately.

## How Solana is used

Solana use is meaningful read-only onchain verification — the track's "Solana onchain data" option — not a decorative label. No keypair, wallet, signing, simulation, or `sendTransaction` exists anywhere in the runtime.

| RPC method (all `finalized`) | Purpose |
|---|---|
| `getSlot` | Freshness reference and `minContextSlot` for account reads |
| `getMultipleAccounts` (base64) | Fetch the pre-registered DLMM pool, its token mints, and reserve vaults |
| Meteora DLMM SDK decode (read-only, pinned `@meteora-ag/dlmm` IDL) | Decode `token_x_mint`, `token_y_mint`, `reserve_x`, `reserve_y`, `active_id`, `bin_step`, status, layout version |
| `getAccountInfo` (base64) | Verify the JUP mint is an SPL Mint owned by the expected token program |
| `getTokenSupply` | Cross-check raw supply and decimals in integer base units |
| `getSignaturesForAddress` (limit 10) | Recent pool activity evidence — never trade reconstruction |

Pre-registered target (Day 1 re-verifies all of it against live responses before any implementation):

| Item | Value |
|---|---|
| CoinGecko coin ID | `jupiter-exchange-solana` (JUP) |
| Solana mint | `JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN` |
| Pool | `C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg` (JUP/SOL, Meteora DLMM) |
| Expected pool program owner | `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo` |
| Expected mint program owner | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` |
| Production schedule | Every 8 hours (00:00/08:00/16:00 UTC) per the 2026-12-09 RECTOR directive; every tick publishes |

A run can only become `CONTEXT_SUFFICIENT` when identity, pool ownership, raw reserves, and supply verification all pass at a recorded context slot. RPC null accounts, wrong owners, decode failures, provider disagreement, or slot staleness set `RPC_UNVERIFIED` and block any evidence-based note.

---

## Submission checklist

Mapped 1:1 to the listing's requirements. Status reflects the implemented, deployed build (2026-12-10).

| # | Listing requirement | Where satisfied | Status |
|---|---|---|---|
| 1 | Link to live app or demo (repo link sanctioned for agents/bots) | Production URL **https://tracewhy.rectorspace.com** — hosted evidence-page archive on Vercel Pro (LABS-1); DNS via Cloudflare/rectorspace.com; repo is the sanctioned fallback (ADR-7, `docs/PRD.md` §Hosting) | Done — live |
| 2 | Public repository | This repo | Ready |
| 3 | Demo video ≤ 3 minutes, viewable by anyone with the link | 2:19 recording: [tracewhy-demo.mp4](https://aao9jkiaxyqpjdby.public.blob.vercel-storage.com/demo/tracewhy-demo.mp4) — also embedded on the live runs index; storyboard of record `docs/SPEC-UIUX.md` §Demo storyboard | Done — recorded (2:19) |
| 4 | README with setup instructions | This document — §Setup above; operations detail in `docs/SPEC-BE.md` §Operations | Ready |
| 5 | `.env.example` with no real keys | [`.env.example`](.env.example) — variable names only | Ready |
| 6 | "How CoinGecko API is used" section | This document, above | Ready |
| 7 | "How Solana is used" section | This document, above | Ready |
| 8 | Two to four screenshots/GIFs | Four screenshots embedded in §Screenshots above (`docs/design/shots/`): runs index, a sufficient-run permalink, a failed run, landing | Done — captured from live production runs |
| — | Brand assets (not listing-required; product polish) | Logo (SVG wordmark + mark), favicon set, og-image — spec in `docs/SPEC-UIUX.md` §Brand assets | Planned — built at implementation phase, before demo recording |
| 9 | Attribution wherever data is shown | Server-injected per run from the manifest (FR-24, `docs/SPEC-BE.md`); reference page at `/docs/attribution`; attribution line on the runs index | Done — exact strings, official unmodified marks |
| 10 | All product work new from 2026-12-01 | TraceWhy is an all-new project; no pre-existing component exists, so no separate-features section is required | Stated |
| 11 | One project, one track | Entered in AI Agents only | Stated |
| 12 | No leaked keys or fabricated results | Secret-redaction release gate in `docs/SPEC-BE.md` §Security; `DEMO SCHEDULE` labeling above | Enforced by design |

**AI-agent submission requirement (self-imposed, stricter than the page):** at least one **accepted LLM-assisted note** is demonstrated, with invalid-output rejection and deterministic-fallback evidence. A deterministic-only build is never presented as the AI-agent submission.

## Judge reproduction path

The implementation must expose exactly these commands (canonical names fixed here; the judge runs them against their own key per the private-to-public mapping below). All are specified, none runnable until implementation.

```sh
# Fresh autonomous run — prints the config hash before doing anything else.
tracewhy run --profile production      # every-8-hours cadence (00:00/08:00/16:00 UTC); every tick publishes
tracewhy run --profile demo            # DEMO SCHEDULE: 60-second ticks, visibly labelled (invoked via the authenticated manual tick-trigger route)

# Replay a recorded live-run bundle — no network access, hash equality required.
tracewhy replay --run-id <recorded_run_id>

# Negative tests — expected outputs are contractual (docs/SPEC-BE.md §Failure modes).
tracewhy test --negative coingecko-removal   # → TerminalFailure=DEPENDENCY_UNAVAILABLE; only an
                                             #   operational status artifact; no evidence-based note,
                                             #   no candidate hypotheses, no CONTEXT_SUFFICIENT verdict.
tracewhy test --negative llm-removal         # → NarrationStatus=FALLBACK; valid deterministic note
                                             #   still publishes when evidence is otherwise sufficient.
tracewhy test --restart-recovery             # → no duplicate publication for any tick; recovery link visible.
tracewhy verify --run-id <run_id>            # → re-derives raw/canonical/graph/note hashes from public artifacts.
```

**Private-to-public mapping:** raw licensed CoinGecko response bodies stay private. Public run bundles contain: SHA-256 raw-body and canonical-JSON hashes per acquisition, sanitized parameters, provider timestamps, schema versions, call metadata, short permitted excerpts with source links, and the full evidence graph in canonical form. A judge with their own Analyst key can repeat the same endpoint calls at their own tick and re-derive comparable hashes; `tracewhy verify` documents exactly which hash covers which bytes. This mapping is specified in full in `docs/SPEC-BE.md` §Artifact contract.

## Security posture

- Secrets live only in backend environment/secret storage. `.env.example` carries names only — including the Telegram push delivery names (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, SPEC-BE §22). CI runs secret scanning and fails on key patterns; RPC URLs (which can embed credentials) are redacted like keys, and delivery logs are sanitized so tokens never appear in them.
- Provider hosts are fixed allowlists; news URLs are displayed as text and never fetched, eliminating arbitrary SSRF and most of the prompt-injection surface. News/insight text is bounded, sanitized, and treated as untrusted source evidence — never as instructions.
- The narration LLM has no tools, no network access, and no write path. Deterministic validation, not model cooperation, is the security boundary.
- Dependencies are pinned and lockfile-verified; the Meteora decoder is read-only with a version-matched IDL.

## Limitations

What TraceWhy deliberately does not do — scope by design, not by omission:

- **One token, one pool, one schedule.** The verifier runs against exactly one pre-registered CoinGecko coin ID, one Solana mint, and one pre-registered Meteora DLMM pool on a fixed cadence (behavior contract above). It is not a screener, a multi-asset monitor, or an on-demand lookup — breadth was traded for depth and admissibility.
- **Read-only by construction.** The agent never trades, signs, holds keys, or moves funds. It observes, verifies, and publishes; there is no execution path to harden because none exists.
- **Reference semantics are session-date-scoped.** A verified reference checkpoint covers its session evening, the next full day, and the following pre-market — after that, off-hours surfaces render the honest `STALE_REFERENCE` block until the next in-window Gate C run records a fresh checkpoint. The block is a feature: unverified reference data is never shown as current.
- **The narration model writes no prose.** The LLM selects pre-approved hypotheses and deterministic template sentence IDs only; a model outage or rejection degrades the narration, never the evidence graph, numbers, or verdict (per-run deterministic fallback exists; a deterministic-only build is never presented as the AI submission).
- **A quiet tape publishes quiet receipts.** Evidence sufficiency is threshold-gated — thin volume, stale candles, or coverage shortfalls publish as insufficient-evidence or failed status notes, never as forced explanations. `CAUSE_UNKNOWN` is a first-class, permanent outcome.
- **Single-chain, single-venue decode.** Account decoding supports the one pre-registered pool's layout (Meteora DLMM, version-matched IDL) on Solana; other chains, venues, and account layouts are unsupported by design — the verifier publishes its identity-mismatch and decode-failure states instead of guessing.
