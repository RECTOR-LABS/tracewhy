# TraceWhy — Product Requirements Document

**Status:** design of record pending RECTOR approval; no implementation authorized by this document.
**Date:** 2026-12-04 · **Track:** Long Tail — AI Agents with CoinGecko Data on Solana · **Project:** TraceWhy
**Normative sources:** `long-tail-spec-tracewhy.md` (design SPEC), `.long-tail-review/findings-ai-agents.md` (review findings), track page read 2026-12-04.
**Companion documents:** `SPEC-BE.md` (backend contract), `SPEC-FE.md` (rendering contract), `SPEC-UIUX.md` (experience contract), `DESIGN-ADR.md` (decision records).

---

## 1. Track fit statement

The track FAQ draws the line directly: *"If the main thing you built is the agent, enter AI Agents. … If people mainly read what it produces, enter Analytics."* The main thing built here is the **autonomous fail-closed agent**: a durable scheduler with lease and idempotency semantics, a deterministic evidence-graph pipeline with sufficiency verdicts, slot-constrained LLM narration with deterministic validation, and labeled replay. The note a person reads is that agent's output artifact. TraceWhy is entered in the AI Agents track only, and all product framing — README, video, positioning — presents the agent as the product and the note as its output. Cross-track cleanliness is preserved: the Analytics entry (ClaimFlow) is a separate project.

## 2. Problem and job story

The track lens is: *"does it act reliably on its own, and are its answers grounded in data?"* Existing market-intelligence products optimize the second half with narrative fluency — and are precisely the products that turn temporal coincidence into confident causation. Grounding is over-served; **reliable autonomy with an admissibility boundary** is not.

The job this product serves is a real, recurring, **liability-bearing writing task**. A Solana protocol analyst, market analyst, or newsletter writer must, after a configured market movement, produce a short note that says what changed and what it can defensibly claim. Asserting a wrong cause is embarrassing or expensive: editorial standards, research-desk credibility, DAO governance communications. Doing it manually means reconciling CoinGecko prices, news, pool activity, and Solana account state under time pressure — and the easy failure mode is fluent, unfounded causation.

The completed job is:

> One scheduled autonomous run resolves one pre-registered Solana token, verifies its load-bearing market/pool evidence, and publishes one evidence-linked note that explicitly distinguishes observed facts, contemporaneous events, and unproven candidate explanations.

**Positioning against breadth players:** Nansen Agent, Blockworks Monitoring/Intel, and generic chat agents compete on breadth and fluency ("what happened across 700+ sources"). TraceWhy competes on **admissibility** — every number hash-linked, hypotheses explicitly UNPROVEN, "insufficient evidence / unknown" as a first-class output, fail-closed on stale or unverifiable data. One sentence: *TraceWhy is a fail-closed evidence agent for one Solana movement, not a faster research assistant.*

**The reader is the two-layer reader.** The front door (run permalink, runs index) is built for a non-expert — a judge, a crypto-native newsletter reader — who must answer in ten seconds: what is this run, is anything true or publishable, and if not, why not. Layer 1 leads with a plain summary and a human sentence per item; machine-coded material (enum codes, hashes, raw config and RPC fields) moves one interaction down into native disclosures. The researcher/auditor layer — full hashes, config, provenance, methodology — is fully preserved one click away, never removed. `SPEC-UIUX.md` §"Reader-first hierarchy" is the normative statement; the evidence math and fail-closed gates are unchanged.

**Product promise (the nine commitments):** runs on one pre-registered schedule; resolves one coin ID → one mint → one pre-registered pool; acquires bounded CoinGecko evidence; independently verifies chain state via read-only RPC; builds the deterministic evidence graph and sufficiency verdict **before** any model sees evidence; lets the LLM only select approved hypotheses, order, and template sentence IDs; rejects model output that changes numbers, sources, verdicts, or causal certainty; says "insufficient evidence / unknown" when evidence does not support a defensible statement; and publishes a run, graph, and status-appropriate note on **every** tick.

## 3. Target users and personas

### P1 — Solana newsletter author
- **Trigger event:** JUP (or, post-v1, a registered watchlist token) makes a 3%+ 15-minute move; the next issue needs a paragraph on it.
- **Job:** get a short, citable account of what changed, what coincided, and what cannot be claimed — without an hour of manual reconciliation.
- **Done means:** a note they can paste into a draft with citation permalinks intact, where every claim is either hash-linked to evidence or explicitly unknown. Export-to-newsletter must be clean (print/PDF stylesheet, `SPEC-FE.md` §Print).

### P2 — Protocol / DAO analyst
- **Trigger event:** governance forum asks "why did the treasury token move?" during a proposal window.
- **Job:** produce an evidence receipt that separates pool-level facts from narrative; wrong causal claims in governance comms are a credibility liability.
- **Done means:** the note distinguishes observed facts, contemporaneous events, and UNPROVEN candidates; missing data is disclosed, not papered over; the artifact can be linked in the forum.

### P3 — Small research desk
- **Trigger event:** a client or internal channel asks for same-day color on a Solana token's move.
- **Job:** a defensible starting point that names its own uncertainty, not a confident story to unwind later.
- **Done means:** the desk treats the note as admissible input — hash-verifiable, status-labeled, with the false-causal-assertion rate demonstrably zero.

**Explicitly not a user:** anyone wanting trade signals, price targets, portfolio tracking, whale labels, or an open-ended "ask anything" terminal. These are non-goals (§5) and the saturated competitive field TraceWhy refuses to enter.

## 4. Competition

| Nearest competitor | Verified strength | TraceWhy must not copy | Defensible wedge |
|---|---|---|---|
| **Nansen Agent / Nansen AI** | Fast streamed research across onchain data, including "the onchain story behind a recent price move"; broad labeled-wallet and execution surface | Open-ended research chat, wallet intelligence breadth, execution, portfolio coverage | One scheduled event; deterministic fact/event/hypothesis separation; independent Solana verification; a hard unknown verdict |
| **CoinGraph Agents** | Whole-job agents returning verdict, structured result, sourced reasons, `as_of`, hash, verification URL | Generic verdict/proof framing; multi-job catalog | The proof is specifically a **causal-language boundary**; CoinGecko dependency removal is an explicit negative test |
| **Blockworks Monitoring / Intel** | Always-on multi-source agentic detection, source-linked events, analyst verification, "why" synthesis | Broad source ingestion and institutional event surveillance | Narrow Solana evidence receipt — the artifact answers "what can we defend?", not "what happened across 700+ sources?" |
| **Early public field** | Cited news-to-wallet briefs, DD memos, risk scores, scout feeds, grounded Q&A already public | Another sourced dashboard, safety score, whale screener, "AI explains the chart" | Fixed evidence taxonomy + adversarial evaluation for false-causal-assertion rate = 0 |

### The clone field (2026-12-04 observation)

The listing itself surfaces idea #2 — a ""Why did it move?" agent" — and links a Long Tail Builder Kit "24/7 market agent" recipe as the track's working example. The listing showed **76 submissions** on 2026-12-04 (vs. 3 recorded on 2026-12-02; identity stays private until deadline). Expect dozens of near-identical entries. The mitigation is to make the differentiators *visible in the demo*, not merely stated: the false-causal-assertion-rate = 0 metric, the negative dependency test, and the "How this differs from the sample idea" paragraph in the README (README §How this differs; keep video scenes 2:30–3:00 — the negative proof and AI-agent proof — under any time pressure).

## 5. Goals, non-goals, anti-goals

### Goals (hackathon slice)

- One scheduled, autonomous, restart-safe run for one JUP mint and one DLMM pool.
- One evidence graph and one status-appropriate note under 170 words on every tick.
- Every number traceable to a raw response hash and a deterministic derivation.
- Meaningful read-only Solana verification of mint, pool state, reserve accounts, and recent pool activity.
- Deterministic move intervals, sufficiency, and causal-language validation before optional narration.
- Accepted LLM-assisted notes via slot-constrained output, plus deterministic fallback and invalid-output tests.
- Fresh scheduler proof and a separately labeled replay for any non-`CONTEXT_SUFFICIENT` outcome.
- Reproducible negative tests: no CoinGecko → no evidence-based note; no LLM → still a deterministic note.
- Post-publication push delivery: every configured-move run (or terminal failure) delivers a validated summary + permalink of its published artifact to a pre-registered Telegram chat — never blocking or mutating the run (SPEC-BE §22; ADR-9).
- **A world-class evidence-reading surface.** The served artifact is judged by eyes as well as by hashes: the UI ships on the pinned shadcn/ui (new-york-v4) + Tailwind CSS v4 + Radix stack with a semantic OKLCH token system, a designed state matrix for every verdict/failure/replay state, and the run-timeline Tracker strip as the signature moment (SPEC-UIUX §14; ADR-10). Calm, citation-grade typography and deliberate micro-interaction polish are part of the moat — a fail-closed agent deserves a surface that visibly costs effort, because polish here reads as rigor.

### Non-goals (hackathon slice)

- No second token, token screener, portfolio, wallet, or broad dashboard.
- No trade execution, signing, funded swaps, Squads, multisig, signing Blinks, or policy action.
- No claim to identify the one true cause of a movement.
- No open-ended web crawling, social scoring, whale attribution, or "smart money" labels.
- No arbitrary user-supplied URL, ticker, mint, or natural-language research prompt.
- No raw licensed response republication by default.
- No external notification cooldown; all published artifacts publish every tick.
- **No "minimal UI" or "styling later" framing — explicitly rejected as a non-goal.** "Docs-only design" does not mean "unstyled HTML is acceptable." Shipping an unstyled or default-styled artifact page would misread the product: the permalink *is* the deliverable a judge and a newsletter author read. The bar is deliberate, designed polish on the pinned stack (ADR-10) — what is refused is decorative breadth (dashboards, metric tiles, gradients-as-depth), not craft.

### Anti-goals — failure even if the demo looks good

- Presenting a replay as live, or a post-move report as an explanation for the earlier move.
- Turning an empty news feed into "no event occurred," or missing data into zero.
- Calling category co-movement, anomalous trades, or reserve changes proof of causation.
- Letting the LLM alter values, add facts, select sources, or change the sufficiency verdict.
- Allowing the model to write novel agent sentences rather than selecting validated templates.
- Adding a second token to rescue a weak fresh demo.
- Publishing an evidence-based explanatory note when required facts are stale, identity/RPC fails, or CoinGecko is unavailable.
- Shipping deterministic-only work as the AI-agent submission.

## 6. Viability verdict

**Verdict: MODERATE.** A real, specific job with a defensible wedge — but the hackathon slice as shipped would not be used next week by anyone, and even production v1 serves a niche that must be reached deliberately, not discovered virally. This is stated plainly because the honest ceiling is part of the plan.

### The real job

The §3 personas carry a genuine, recurring, liability-bearing task (§2). The wedge — hash-linked numbers, UNPROVEN hypotheses, unknown as first-class output, fail-closed on stale/unverifiable data — differentiates against products optimized for narrative fluency, and it is exactly the axis the track lens rewards.

### Why the hackathon slice fails the "next week" test

Two structural reasons remain; a third historical objection — "nothing arrives" — was answered by the push re-tier (ADR-9): the slice's post-publication Telegram push delivers the artifact's summary + permalink to a pre-registered chat on every configured move or terminal failure, so the product no longer depends on anyone polling a page (hosted permalinks and multi-channel/multi-target reach remain v1 work).

1. **One hard-coded target.** JUP on one Meteora DLMM pool serves maybe a few hundred people on earth (Jupiter DAO contributors, JUP-heavy treasuries, Solana blue-chip newsletter authors). Everyone else needs their own watchlist; pre-registration is the judge-path design, not a product.
2. **Unserved artifact, no identity, no retention story.** Publication stuck on a local filesystem with no URL a colleague can open.

### Why production v1 passes — for a niche

With the slice's Telegram push already delivering notes to a pre-registered chat (ADR-9), production v1 adds self-serve multi-target registration, hosted permalinks, and multi-channel push (all cheap extensions of mechanisms already designed — `TargetConfig`, the material-evidence notification dedupe, FR-02 identity gates repositioned to registration time), so a Solana-focused analyst plausibly registers 3–10 targets and opens pushed notes weekly. The **weekly digest** (one email; every configured move that week; each claim a citation-permalink) is the most plausible repeated-use surface: it slots into an existing newsletter workflow rather than demanding a new habit. A real but modest business — niche B2B/prosumer, not consumer scale.

### Adoption barriers, ranked, with fixes

| # | Barrier | Fix | Phase |
|---|---|---|---|
| 1 | No push delivery | **Answered in the slice (re-tier):** Telegram push post-publication, single pre-registered chat (SPEC-BE §22; ADR-9). Additional channels with the material-evidence dedupe (`SPEC-BE.md` §16) | slice (Telegram) · v1 (Discord/email) |
| 2 | Single target | Self-serve registration reusing FR-02 as a registration-time verification flow | v1 |
| 3 | Value density — ≤170-word fixed-library notes are high-integrity, low-texture | Tiered notes: flash (≤170 words, judged shape) + deep-dive (≤600 words, tables/sparklines), same validator | v1 |
| 4 | Sparse catalyst coverage — `/news` + `/insights` miss X/Telegram-native Solana catalysts | Set expectations in-product ("sources: CoinGecko news/insights only"); licensed social/news aggregation later | v1 copy · growth data |
| 5 | Honesty ceiling — some users want a confident narrative and bounce off `CAUSE_UNKNOWN` | **Do not fix.** It is the product. Target the liability-averse niche ("the note you can defend") | positioning |

**What would make it STRONG:** multi-target + hosted permalinks + the weekly digest shipping together on top of the slice's Telegram push (ADR-9), plus genuinely shareable evidence permalinks (hash-verified pages a newsletter can cite). Absent those, MODERATE is the honest ceiling.

## 7. Phased roadmap

### Phase 0 — hackathon slice (now → 2026-12-15)

Exactly the SPEC as written, plus the one re-tiered promotion: **post-publication Telegram push delivery** (SPEC-BE §22; ADR-9) — additive after the publication step, never part of the judge path. Every other row marked PROMOTE in the production-hardening classification table below stays out of this slice. Only zero-runtime-risk documentation items are added beyond that (README eligibility line, calendar discipline, build-tooling note, demo labeling, immediate access-form filing).

**The mandatory judge path — the Phase-0 definition of done, preserved verbatim in intent:**

1. Show the pre-registered JUP coin/mint/pool and the schedule — the **configuration summary** (coin ID, exact mint, pool, cadence) is visible on the run surface before anything runs; the full configuration and its `config_hash` sit one click away inside a native `<details>` disclosure (SPEC-UIUX "Reader-first hierarchy").
2. Start the scheduler in the labeled **`DEMO SCHEDULE`** 60-second profile (ticks invoked explicitly via the authenticated manual tick-trigger route).
3. Observe one **fresh tick** acquire a DB lease and create exactly one run.
4. Show resolution, base acquisition, deterministic move classification, any trade-window acquisition, read-only RPC slot/account checks, the **evidence graph**, the **sufficiency verdict**, and one **status-appropriate note**.
5. Show the durable run record and the restart/idempotency check without a second publication for that tick.
6. If the fresh run is anything other than `CONTEXT_SUFFICIENT`, show its specified operational state and its non-explanatory status note — no evidence-based explanatory note for that run — then show **one separately recorded JUP replay** with a persistent **`REPLAY — recorded evidence, not live`** banner.
7. If the fresh run is `CONTEXT_SUFFICIENT`, show its evidence note. A quiet tick and fresh facts with missing news/insights both produce `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN`; they are not failures.
8. End on **raw hashes** — the judge path **opens the provenance disclosure** on camera (one click) to show them — plus at least one **accepted LLM-assisted note** from the evaluation set, **fallback/invalid-output evidence**, and the **CoinGecko-removal result**. The hashes themselves stay fully shown at the end of the path; they simply live inside the disclosure that the judge opens in this step.

The replay is a separate demonstration of recorded evidence — never the fresh run, never evidence of current market state.

**Never descope, in any phase:** one target/trigger, strict identity, read-only Solana verification, sufficiency/unknown behavior, the move classifier, trade coverage, scheduler durability, restart/idempotency, replay labels, negative dependency tests, raw hashes, causal validation, attribution, the fresh judge run, and slot-constrained LLM narration with the accepted-LLM-note requirement.

### Phase 1 — production v1 (post-approval; realistically Jan 2027, after prize-plan application by 15 Jan)

Goal set, in priority order:

1. **Hosted evidence archive:** per-run permalinks, hash-verification view, runs index — the served artifact becomes a public product surface.
2. **Multi-channel outbound push expansion** (Discord/email alongside the slice's Telegram delivery) governed by the already-designed material-evidence dedupe, with per-channel quiet hours. Judge-grade every-tick published artifacts unchanged underneath.
3. **Self-serve multi-target registration** with registration-time identity proof (FR-02 repositioned); per-target thresholds/cadence under FR-01 config hashing.
4. **Tiered notes** (flash + deep-dive) behind the same validator; expanded sentence library.
5. **WS trade-stream supplement** (recorded, hash-chained) if gate G12 proves it out; REST evidence plane unchanged.
6. **Decoder registry + second program family** (e.g., Raydium CLMM or Meteora DAMM v2), per-target family pinned at registration.
7. **LLM provider failover + hard per-run cost cap**; **dead-man monitoring** of the scheduler itself (external uptime ping on the publication heartbeat).
8. **Minimal accounts:** auth, 1 free target, paid multi-target plan. Pricing hypothesis to validate, not a commitment.

**Judge-path preservation rule:** every Phase-1 feature ships behind configuration; the judge demo is the default config (one pre-registered target, fresh scheduled tick, fail-closed negatives, labeled replay). No Phase-1 feature may add a step to the judge path or widen the note taxonomy used in it.

**The two refused promotions — fatal if accepted:**
- **Execution/signing** (permanent): destroys the neutrality moat (an agent that also trades cannot be a neutral evidence source) and imports the parked FalseFill risk surface (ADR-3).
- **Open-ended NL chat** (permanent): destroys the determinism claim the whole demo rests on, and is Nansen's product anyway.

### Production-hardening classification (applied to every MVP-ism)

| SPEC item | Class | Production replacement / justification |
|---|---|---|
| One pre-registered hard-coded target (JUP coin/mint/pool) | HACKATHON-ONLY | v1 PROMOTE: multi-target registration; FR-02 becomes registration-time verification; judge demo keeps the single JUP target |
| No trade execution, signing, funded swaps, Squads, multisig, signing Blinks | KEEP-OUT (permanent) | Track FAQ sanctions research agents; execution is LPVerdict's lane; FalseFill's custody risk stays parked; neutrality is the moat. Never promote |
| No screener/portfolio/wallet/dashboard | KEEP-OUT (permanent) | Saturated landscape; dilutes the evidence-boundary identity |
| Publication with no external serving or notification | RE-TIERED (slice) | Slice now includes Telegram-only post-publication push (SPEC-BE §22; ADR-9). v1 PROMOTE: hosted archive + multi-channel push under the material-evidence dedupe; judge artifact unchanged |
| Fixed 8-hour cadence (00:00/08:00/16:00 UTC; 2026-12-09 RECTOR directive, was 15-minute), single trigger type | HACKATHON-ONLY | v1 PROMOTE: per-target cadence/thresholds in `TargetConfig` + `on_demand` trigger; classifier untouched; `DEMO SCHEDULE` never ships to production config |
| Plain REST polling only | HACKATHON-ONLY (slice) | REST stays the evidence plane (hashable raw bytes); v1 PROMOTE a bounded, recorded, hash-chained WS trade supplement per G12; load-bearing candles stay REST |
| Sentence library sized for one token | HACKATHON-ONLY | v1 PROMOTE: expanded library + constrained multi-section notes; the selection-only mechanism is KEEP-OUT-of-change |
| Note under 170 words | HACKATHON-ONLY | v1 PROMOTE tiered notes (flash + deep-dive ≤600 words), same validator and causal rules |
| Single DEX/program family (Meteora DLMM) | HACKATHON-ONLY | v1 PROMOTE decoder registry + second family; G4 layout-verification discipline per family |
| No open-ended web crawling / social scoring | KEEP-OUT for MVP; growth PROMOTE via licensed aggregators with existing untrusted-source handling | Unlicensed crawling is a licensing/SSRF/prompt-injection sink |
| No whale attribution / "smart money" labels | KEEP-OUT (permanent) | The saturated pattern the SPEC exists to refuse |
| No NL research prompt | NL chat KEEP-OUT (permanent); structured target registration PROMOTE (v1) | Open-ended chat destroys determinism claims |
| No raw licensed response republication | KEEP-OUT (v1) | Hashes/excerpts/metadata public, raw bodies private; v1 adds a public "verify this note" page re-deriving hashes from the judge's own key |
| Fixed global thresholds (3%/8%, caps, freshness) | HACKATHON-ONLY as global constants | v1 PROMOTE per-target configuration with the same config-hash discipline; defaults stay JUP-tuned |
| Single-target scheduler on shared serverless compute | KEEP-OUT for v1; growth replaces with Postgres + job queue for multi-tenant | Publication invariants (unique `published_run_id`, lease+heartbeat, on Turso) port forward; no re-architecture before tenancy demands it |
| No holder data, megafilter, top traders, wallet PnL | Megafilter/top-traders/wallet-PnL KEEP-OUT (different products); holder/security data growth PROMOTE | CoinGecko Analyst advertises holder/security data — legitimate future observation classes, each needing its own causal rules before appearing in a note |
| Single LLM provider, two attempts | HACKATHON-ONLY | v1 PROMOTE provider failover list + hard per-run cost cap; fallback note stays the outage floor; ADR-6 |
| No auth/users/billing/multi-tenancy | HACKATHON-ONLY | v1 PROMOTE minimal auth + plans (goal 8 above) |
| No self-monitoring ("who watches the watcher") | GAP — v1 PROMOTE dead-man alert | A reliability product that dies silently is worse than no product |
| Replay from live-run bundles | PROMOTE (already core) | In production this is the audit log / evidence archive; retention is a feature; REPLAY banner discipline forever |
| 60s `DEMO SCHEDULE` profile | HACKATHON-ONLY | Production uses real cadence + `on_demand`; the demo profile never ships to production config |

**Explicitly still an MVP (phase-0 honest list):** hard-coded single target and pool family; publication served from a single hosted deployment (Turso-backed SSR) with Telegram-only push to one pre-registered chat; fixed global cadence and thresholds; sentence library tuned to JUP fixtures; REST-only acquisition; single LLM provider with no failover; no users/auth/tenancy/billing; no retention policy beyond the run bundle; no self-monitoring of the monitor; no hosted permalink a third party can open and hash-verify.

### Phase 2 — growth

- **Weekly moves digest** (email/newsletter export; every claim a citation-permalink) — the most plausible repeated-use surface.
- **Evidence API** serving graphs/notes to *other agents* — the meta-moat: TraceWhy as a grounding layer, squarely on-trend for the AI-agents thesis.
- Holder/security observation classes with their own causal-language rules.
- Licensed social/news aggregation expansion; additional program families; team seats; Postgres/job-queue multi-tenancy when tenancy demands it.

## 8. Success metrics

### Product metrics (beyond operational)

| Metric | Definition | Phase-0 stance |
|---|---|---|
| Activation | Targets registered (self-serve, post-v1) | n/a in slice; instrument from v1 day one |
| Notification→note-open latency | Push delivery timestamp → first note open | slice (Telegram push live); instrumented from first build |
| Weekly note-open rate | Distinct opens per registered target per week | v1 |
| Digest export count | Newsletter-export/print-PDF events per week | v1 |
| Permalink share rate | External referrers on per-run permalinks | v1 (archive) |

### Operational metrics (reliability measurements — never a fabricated aggregate quality score)

`runs_total`, `runs_succeeded`, `runs_failed`, `notes_published`, `quiet_tick_count`, `stale_data_count`, `identity_mismatch_count`, `rpc_unverified_count`, `dependency_unavailable_count`, `unknown_cause_rate`, `llm_fallback_rate`, `accepted_llm_note_count`, `duplicate_publication_count`, `restart_recovery_count`, `fresh_data_ratio`, `provider_lag_p50/p95`, `trade_coverage_limited_count`, `liquidity_prior_unavailable_count`, `coin_gecko_calls_per_run`, `run_duration_seconds`, `note_word_count`, `delivery_sent_count`, `delivery_failed_count`, `delivery_retry_count`, `delivery_latency_seconds`.

### Evaluation thresholds (contractual — see SPEC-BE §Test strategy)

≥48 deterministic adversarial fixtures; ≥30 normal + ≥30 adversarial model-narration attempts; 100% of numeric claims in accepted sentences resolve to approved fact IDs; **0 accepted false-causal assertions**; 100% of verdict/number/source-altering model attempts rejected; 100% of no-evidence cases emit insufficient/unknown; 0 duplicate publications; 100% replay hash equality; ≥95% valid first-pass model output (else provider change or RECTOR stops the AI submission — never silent deterministic-only shipping).

## 9. Submission calendar and operational constraints

| Date (UTC) | Event | Action owner |
|---|---|---|
| 2026-12-12, 23:59 | Access form closes | **Filed immediately** — the form is free and non-committal; filing gates the Analyst key that G1/G6/G7/G11 require. Missing it forces degraded Day-1 verification (risk R5) |
| 2026-12-15, 23:59 | Submissions close | Full slice + video + README + screenshots |
| 2026-12-22 | Winners announced | — |
| 2026-12-31 | Hackathon Analyst key access ends | Stop relying on hackathon quota; plan application follows |
| 2027-01-15 | Prize plan application deadline | Post-v1 planning assumes plan tier in hand |

Scheduler must run continuously no later than **Day 7** (≈2026-12-08) through recording, so live product runs supply replay bundles with original graph hashes (G8).

## 10. Hosting and publication decision framing

Both routes are sanctioned by the page: *"A link to your live app or demo. If there's no UI (an agent or bot), link the repo."*

- **Route A (recommended):** host the evidence-page archive publicly at **https://tracewhy.rectorspace.com**, served by Astro SSR from durable state; present it as the "live app/demo" link. Shows the actual artifact with banners and attribution; the archive is the v1 product surface arriving early.
- **Route B (sanctioned fallback):** repo-as-demo. Zero hosting risk; weaker optics for a judge who wants to see the artifact.

Recommendation: **host the artifact archive; the repo stays the canonical fallback.** Hosting RESOLVED (RECTOR, 2026-12-04): Vercel Pro (LABS-1) — the Astro SSR app serves the archive (server-rendering artifact bytes from durable state), ticks run as stateless serverless function invocations triggered by Vercel Cron on the 8-hourly cadence (00:00/08:00/16:00 UTC; 2026-12-09 RECTOR directive, was 15-minute), and all durable state and canonical publication bytes live on Turso/libSQL (Cron never writes static files — serverless functions have read-only filesystems; no build-at-publish). The labeled 60-second demo profile invokes ticks via an authenticated manual tick-trigger route. Hosted archive URL: **https://tracewhy.rectorspace.com**. Decision record: ADR-7. Any future external push channel is an outbound scheduler HTTP call; CoinGecko webhooks are not part of hackathon access and are not used.

## 11. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | REST-only under-uses the advertised Analyst WebSocket; latency left on table | ADR-2 justifies REST as the evidence plane (hashable bytes, deterministic replay); new Day-1 gate G12 probes whether Analyst WS streams trades for this pool; v1 bounded WS supplement path exists |
| R2 | Read-only agency reads as "just a cron job" under the track lens | Make autonomy visible: unattended scheduled runs with stage progression, restart recovery; in-slice Telegram push delivery (ADR-9) delivers the artifact to a person. Never add signing (ADR-3) |
| R3 | Track-fit adjacency (output is a readable note → Analytics-adjacent) | §1 track fit statement everywhere; the agent is the product, the note is output; ClaimFlow is the separate Analytics entry |
| R4 | Official-idea gravity well: page idea #2 + Builder Kit recipe + 76 submissions | README "How this differs" paragraph; negative-dependency test and false-causal-assertion-rate = 0 kept prominent in video scenes 2:30–3:00 |
| R5 | Access-form deadline (12 Dec) starves G1/G6/G7/G11 | File the form immediately, before design approval if needed |
| R6 | Accelerated demo cadence could read as "fabricated results" | Persistent on-screen `DEMO SCHEDULE` label + one spoken line in the video ("accelerates wall-clock only; market data is live"); profile fabricates nothing |
| R7 | Publication surface unreachable at judging | Host the archive by Day 12 (Route A); repo-as-demo is the sanctioned fallback (Route B) |
| R8 | Any Day-1 gate fails (identity, DLMM layout, RPC methods, schemas, events, LLM feasibility, licensing, budget) | Re-target before coding, provider change, or no-go — RECTOR decides; no deterministic-only AI submission; no bypass |
| R9 | LLM first-pass validity below 95% | Change provider/model or stop the AI submission; never silently ship deterministic-only as the AI entry |

## 12. Eligibility

Participation is subject to Superteam Earn's terms and CoinGecko's regional eligibility requirements; both are confirmed for this entry. No CoinGecko partnership, recommendation, or endorsement is implied anywhere; attribution follows the official guide with unmodified brand assets.

## 13. Open decisions

All RECTOR-level decisions, each with a recommended default, live in `DESIGN-ADR.md` §Open decisions: design approval; target/pool/cadence/threshold ratification; LLM provider/model/cost cap (ADR-6); replay window selection; publication surface and hosting (ADR-7); RPC providers; raw-data retention/publication policy; portfolio capacity across the four-project slate.
