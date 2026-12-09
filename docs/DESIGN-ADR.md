# TraceWhy — Design Decision Records (DESIGN-ADR)

**Status key:** every ADR below is a **builder recommendation** whose design review is complete (final reviewer found no design blocker) but whose implementation remains gated on the design SPEC's approval gate: RECTOR approves the design before any implementation. "Ratification pending" marks the design SPEC's builder-proposed choices RECTOR must explicitly ratify; "open pending evidence" marks decisions that cannot finalize until Day-1 gate results exist.
**Sources:** `long-tail-spec-tracewhy.md`; `.long-tail-review/findings-ai-agents.md` (R1–R7, C.1–C.3, D.5); track page read 2026-12-04; `long-tail-spec-index.md`.

---

## ADR-1 — Deterministic evidence graph first, slot-constrained LLM second

**Decision.** The pipeline computes, hashes, and freezes a deterministic evidence graph — normalized observations, time-ordered events, candidate hypotheses with alternatives, missing-data records, sufficiency verdict — **before** any model is invoked. The LLM's entire output surface is `hypothesis_order`, `sentence_plan` (ordered `(sentence_id, fact_slot_ids)` pairs), and `unknown_sentence_id` over a versioned deterministic sentence library. One critical violation rejects the whole attempt; after two attempts the deterministic plan publishes with `NarrationStatus=FALLBACK`. The graph and verdict are unchanged in all cases.

**Rejected alternative.** LLM-first agent with citations: fast to demo, but the model chooses what is relevant and can turn temporal coincidence into causal prose. Also rejected as primary: pure deterministic rules with no LLM — most repeatable and cheapest, weakest at synthesis, and not the intended AI-agent submission (kept as the mandatory per-run fallback, never as the ship).

**Why the track lens decides it.** The lens is "does it act reliably on its own, and are its answers grounded in data?" Reliability is only demonstrable when the numbers and the sufficiency verdict are testable independently of model behavior (FR-05: identical bytes → identical graph hash and verdict, with or without an LLM), and grounding is only defensible when the model cannot add a fact.

**Status:** builder recommendation, ratification pending.
**Consequences.** Upfront schema/classification work; model swap or removal never changes evidence semantics; the accepted-LLM-note requirement stays a distinct submission gate (ADR-6); narration quality is bounded by the sentence library (v1 promotion: expanded library + tiered notes behind the same validator).

## ADR-2 — REST is the evidence plane; WebSocket at most a bounded, recorded supplement

**Decision.** All load-bearing acquisition uses CoinGecko REST (`https://pro-api.coingecko.com/api/v3`, key via header) on a fixed allowlist with caps, raw-body SHA-256, canonical-JSON SHA-256, and per-`Acquisition` schema versions.

**Page facts quoted.** The listing states Analyst access includes "plus WebSocket streaming," FAQ coverage says "covering the REST API and WebSocket," and developer resources list "REST API and WebSocket." REST-only is compliant — but it visibly under-uses the plan the sponsor promotes and leaves latency on the table.

**Justification for REST as the evidence plane.** Determinism requires hashable raw response bytes and documented freshness fields: FR-05 (graph hash equality over identical bytes) and FR-21 (replay hash equality) are defined over REST response bodies. A stream cannot supply the closed-candle contract the classifier depends on — explicit empty rows, `include_empty_intervals=true`, close-time finality (120 s buffer, 1,020 s last-close rule) are REST endpoint contracts. Load-bearing candle OHLCV therefore never comes from WS.

**G12 outcome (measured 2026-12-05; final run `evidence/day-1/g12-ws-probe.json`, corroborating first-window record `evidence/day-1/g12-ws-probe-window-1.json`).** The docs-advertised Analyst endpoint (`wss://stream.coingecko.com/v1`; key via query param or header) was confirmed at run time and connected, subscribed, and acked for the pre-registered pool. Two 5-minute windows: 2 trade frames in the first — delivery lag vs each frame's `last_updated_at` p50 24.2 s / p95 36.4 s, min 10.5 s — and 0 frames in the second, where REST's 20 overlapping rolling polls returned 119 row-instances (≈ 6 distinct trades across the ~10-minute union span, freshness lag p50 215 s) with none arriving as WS frames; REST trades-poll round trip p50 362–364 ms / p95 584–772 ms across both windows. WS never approached the adopt threshold (frames-confirmed ratio 66.8× slower, not 2× faster); provider indexing lag dominates either channel (REST freshness lag p50 126–215 s), so the supplement would add a sparser second path, not speed. Outcome: ☑ **reject** the bounded WS supplement — ratified default stands (no clear measured latency benefit). Evidence plane remains REST regardless.

**v1 path.** If G12 adopts: a bounded, recorded, hash-chained WS trade-stream supplement for live-status latency and sponsor optics; WS frames enter the same raw-hash store so replay semantics survive; the REST evidence plane is unchanged.

**Status:** builder recommendation, ratification pending; supplement adoption closed by G12 evidence (reject, 2026-12-05).
**Consequences.** 15-minute polling cadence; replay and negative tests stay byte-deterministic; a G12 rejection costs nothing (REST unaffected); build-tooling note: CoinGecko Docs MCP + Agent Skill used during the build, runtime stays plain REST.

> **2026-12-09 amendment (RECTOR directive):** production tick cadence 15 min → 8 h (OpenRouter cost control during the hackathon window); scheduler boundary model updated to match; hard stop planned after hackathon judging finishes.

## ADR-3 — Read-only agency boundary (and the FalseFill parking lineage)

**Decision.** TraceWhy never trades, signs, holds keys, moves funds, or takes policy action. No trade execution, signing, funded swaps, Squads, multisig, signing Blinks, or policy action — in MVP, v1, or any later phase. Autonomy is made *visible* instead: unattended scheduled runs with stage progression, restart recovery, and outbound push delivery (Telegram-only in the hackathon slice — see ADR-9; multi-channel from v1), so the artifact arrives somewhere a person actually is.

**Parking lineage (carried in substance verbatim).** FalseFill — the predecessor concept in this portfolio, now **parked** — was rejected for MVP after buildability review because its risk surface was unbuildable in scope: funded swaps, Squads multisig custody, signed intents, market-breach exposure, and provider-indexing liabilities. TraceWhy inherits **none** of that surface by construction, and this ADR exists to keep it that way: an agent that also trades cannot be a neutral evidence source, and neutrality is the moat. The two promotions that would re-import FalseFill risk are therefore refused permanently:
- **Execution/signing** — destroys the neutrality moat and imports the parked FalseFill risk surface (custody, key management, market conduct).
- **Open-ended NL research chat** — destroys the determinism claim the entire demo rests on, and is Nansen's product anyway.

**Compliance basis.** Track FAQ: *"Does my agent have to trade? No. Research, monitoring and reporting agents are just as welcome."* and *"Can my agent move funds by itself? Yes. How much your agent does on its own is your call."* Read-only is explicitly sanctioned; "how much it does on its own" is answered with maximal autonomy in scheduling/verification and zero autonomy in fund movement. The runtime contains no keypair, no `requestAirdrop`, no `sendTransaction`, no signing API (SPEC-BE §18).

**Production shape.** Production adds **distribution** (hosted archive, push channels, digests) — never **fund movement**.

**Status:** builder recommendation; KEEP-OUT items are permanent, not phase-gated.
**Consequences.** Weakest of the page's enumerated Solana options on optics ("Solana onchain data"), mitigated by making autonomy legible (findings R2) and by the read-only RPC verification depth (SPEC-BE §14); zero custody/keys/regulatory-adjacent risk; cross-portfolio separation from LPVerdict (the execution-lane project) is preserved.

## ADR-4 — Fail-closed sufficiency semantics; unknown as a first-class output

**Decision.** `CONTEXT_SUFFICIENT` means exactly: every required identity, market, pool, candle-coverage, and RPC field is valid, with no hard `TerminalFailure`. It **never** means "cause established." Every note carries `CAUSE_UNKNOWN`. Quiet ticks (full explicit candle coverage, no configured move) and fresh facts with missing optional news both produce `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN` — success-shaped honesty, not failures. `INSUFFICIENT_EVIDENCE` is reserved for missing required fields or inconsistent structured evidence, never for missing news or quiet. Hard failures map to their own terminal codes (`STALE_DATA`, `COVERAGE_INSUFFICIENT`, `THIN_LIQUIDITY`, `RPC_UNVERIFIED`, `IDENTITY_MISMATCH`, `POOL_UNSUPPORTED`, `DEPENDENCY_UNAVAILABLE`, `INTERNAL_ERROR`) and produce operational state only — never an evidence-based explanatory note.

**Alternative rejected.** Treating sufficiency as a quality score or "confidence level" — it would fabricate an aggregate the evidence cannot support and blur the verdict/note map (FR-07).

**Status:** builder recommendation, ratification pending.
**Consequences.** The product sometimes says nothing interesting on purpose; the honesty ceiling is accepted positioning (PRD §6); every failure path needs a designed non-explanatory presentation (SPEC-UIUX §5–6); the CoinGecko-removal negative test follows directly (`DEPENDENCY_UNAVAILABLE` is the only legal output).

## ADR-5 — Single pre-registered target in the judged slice; config-hash discipline as the v1 bridge

**Decision.** The hackathon slice runs exactly one pre-registered target — `jupiter-exchange-solana` → mint `JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN` → Meteora DLMM pool `C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg` — with one scheduled trigger (8-hourly UTC cadence — 00:00/08:00/16:00 UTC since the 2026-12-09 RECTOR directive, was 15-minute; labeled 60-second demo profile). Adding a second token to rescue a weak demo is an anti-goal.

**Why.** Pre-registration buys judge determinism: one supported account layout (G4 discipline), one frozen config hash displayed before running (FR-01), zero mid-demo substitution, and replay bundles that reference a single stable pipeline. Runtime strict identity (FR-02) is the same mechanism v1 needs.

**v1 path.** Self-serve multi-target registration **reuses FR-02 as a registration-time verification flow**: a user submits coin ID + mint + pool; the system proves exact identity before accepting the target; per-target cadence/thresholds join `TargetConfig` under the same config-hash discipline; runtime per-target identity checks stay unchanged. The judge demo keeps the single JUP target as the default config (judge-path preservation rule, PRD §7).

**Status:** builder recommendation, ratification pending (target, pool, cadence, thresholds).
**Consequences.** Slice addresses a few hundred people on earth (accepted, PRD §6); pool rank is never assumed — the pool endpoint must prove continued existence or the run fails closed; decoder registry only when a second family is added (per-family G4 discipline).

## ADR-6 — LLM provider decision record (G9)

**Decision.** Narration uses one primary provider under a structured-output contract with a hard per-run cost cap. The mechanism is provider-independent and immutable (ADR-1): slot-constrained selection only, two-attempt cap, deterministic fallback, deterministic validation as the security boundary.

**Ratified choice (RECTOR, 2026-12-05 — supersedes the B.4 Anthropic-class preselection).** Provider: **OpenRouter** — OpenAI-compatible chat completions at `https://openrouter.ai/api/v1`, structured output via a forced tool (`tool_choice` forced to `submit_selection`) with per-call enum-constrained JSON-schema input; the key (`TRACEWHY_LLM_API_KEY`) travels in the Authorization request header only — query-string keys never used. Model: **`z-ai/glm-5.3-flash`** (GLM-5.3-flash; canonical `z-ai/glm-5.3-flash-20260826`) — the slug taken verbatim from the live OpenRouter models API at Task 16 Step 1 (472 entries scanned; never guessed). **Hard per-run cost cap ≤ $0.02** (`NARRATOR_COST_CAP_USD = '0.02'`), confirmed live on the actual prompt shapes: one full attempt pair (attempt 1 + the production-shape retry) measured **$0.0014063–$0.0015198** (G9 usage-based cost at the confirmed per-token prices — prompt $0.00000015, completion $0.0000005, cache-read $0.00000003 USD/token — hand-verified in review), giving an aggregate projection **≤ $0.02 × 96 runs/day ≈ ≤ $1.92/day ≈ ≤ ~$15 through 2026-12-15** — well inside the cap. Failover list for v1, in order: haiku-class via the same OpenRouter key (**`anthropic/claude-haiku-4.5`**, resolved live at G9), then the deterministic fallback sentence plan. Requirements carried unchanged: reliable JSON enum emission for `hypothesis_order` / `sentence_plan` / `unknown_sentence_id`; evaluation bar ≥95% valid first-pass output (G9 measured 20/20, 1.0000, on the fixture set; 0 altered selections accepted), else provider change or RECTOR stops the AI submission — never silent deterministic-only shipping.

**Record.** The G9 evidence lives at `evidence/day-1/g9-llm-feasibility.json` (checked 2026-12-05); the ratified values are carried as constants in `src/lib/narration/config.ts` (`NARRATOR_PROVIDER`, `NARRATOR_MODEL`, `NARRATOR_COST_CAP_USD`, `PROMPT_VERSION = '1.0.0'`), which the Task 35 narration adapter reads and nothing else may hard-code.

**Status:** RESOLVED by RECTOR (2026-12-05) — provider OpenRouter, model `z-ai/glm-5.3-flash`, cap ≤ $0.02/run, failover haiku-class via the same key then deterministic fallback.
**Consequences.** Model outage degrades one run to `FALLBACK` without touching evidence semantics; cost is bounded per run regardless of cadence; accepted-LLM-note requirement stays independent of fallback availability (FR-26).

## ADR-7 — Publication surface evolution: local/static + Telegram push in the slice → hosted archive + multi-channel, under the material-evidence dedupe

**Decision.** The slice publishes every tick, no cooldown, as atomic per-run bundles (graph, note, manifest, validation report): canonical bytes are written under the run ID into durable state (Turso/libSQL — SPEC-BE §5, §17) and served from the same deployment by the Astro SSR app (Vercel adapter), which emits the exact canonical artifact bytes — **plus post-publication Telegram push delivery (SPEC-BE §22, re-tiered into the hackathon scope per ADR-9)**: one pre-registered chat, fired strictly after publication on configured-move or terminal-failure runs. The judge artifact is untouched: push is additive, never part of the judge path. v1 promotes the remaining surface: **hosted evidence archive** (per-run permalinks, hash-verification view, runs index) as the primary demo link, plus **multi-target registration and multi-channel push** (Discord/email). Any push channel is outbound scheduler HTTP; CoinGecko webhooks are not part of hackathon access and are not used.

**Notification governance.** The slice's single-target Telegram push does **not** apply the dedupe (every qualifying publication — configured move or terminal failure — delivers; SPEC-BE §16, §22). From v1, external notifications across registered targets and additional channels are governed by the material-evidence dedupe (SPEC-BE §16): a notification may be suppressed only when neither a new `event_id` appears nor a configured material derived-pool-metric change occurs vs the prior accepted run (e.g., buy/sell USD ratio shift ≥ 0.20, anomalous sampled count change ≥ 5). Routine drift is never material. The judge artifact is untouched: every-tick publication has no dedupe and no cooldown, in every phase.

**Alternative rejected.** Making the hosted/push surface the judged artifact — it would widen the note taxonomy and add a step to the judge path (forbidden by the preservation rule) and couple judging to hosting reachability.

**Status:** hosting RESOLVED by RECTOR (2026-12-04): **Vercel Pro (LABS-1)** — the evidence archive deploys from the private GitHub repo with push-to-deploy; each tick is one stateless serverless function invocation triggered by Vercel Cron on the 8-hourly cadence (00:00/08:00/16:00 UTC since 2026-12-09, was 15-minute); publication writes canonical artifact bytes to Turso/libSQL (same SQL semantics, serverless-safe; no filesystem writes — serverless functions cannot write into a static build); serving is the Astro SSR app (Vercel adapter) rendering artifacts from Turso, byte-identical to the original contract. The labeled 60-second demo profile invokes ticks explicitly via an authenticated manual tick-trigger route. Production domain: **tracewhy.rectorspace.com** (DNS via Cloudflare on rectorspace.com at deployment). Repo-as-demo fallback retained. The brand-asset set (SVG logo, favicon set, og-image — SPEC-UIUX §Brand assets) is a **demo-blocking deliverable**: built at the implementation phase, before demo recording.
**Consequences.** Repo-as-demo remains the sanctioned fallback if hosting is unreachable; replay/audit-log retention becomes a product feature (evidence archive); material-evidence thresholds are builder-proposed and require RECTOR approval before any external channel goes live.

## ADR-8 — Track fit: the agent is the product; the note is its output

**Decision.** TraceWhy is entered in **AI Agents only**. All product framing — README, video, PRD, demo — presents the autonomous fail-closed agent (scheduler, lease, deterministic graph, verdicts, validation, replay) as the product and the evidence note as its output artifact.

**Discriminator quoted.** Track FAQ: *"If the main thing you built is the agent, enter AI Agents. … If people mainly read what it produces, enter Analytics."* The output being a readable note creates Analytics adjacency (findings R3); the mitigation is framing, enforced everywhere, not a design change.

**Consequences.** Cross-track cleanliness preserved — the portfolio's Analytics entry (ClaimFlow) is a separate project; "one project, one track" and "win once per track" are respected; the judge-path framing ("fresh autonomous run, not a manual analysis") doubles as the track-lens proof of autonomy (findings R2).

**Status:** builder recommendation; entering one track is a page constraint rather than an open decision — what RECTOR ratifies is the framing enforcement (README, video, and PRD all present the agent as the product and the note as its output).

## ADR-9 — Push delivery in the hackathon slice

**Decision.** Push delivery is re-tiered from production v1 into the hackathon scope: after atomic publication of a run with a configured move (non-empty `MoveInterval`) or a terminal failure, the system sends one short summary + permalink of the published artifact to a single pre-registered Telegram chat (SPEC-BE §22). **Telegram is the chosen channel** — the simplest reliable delivery channel (bot API, one pre-registered chat, two secret values), with no posting-API risk: unlike X/other social posting, a Telegram bot cannot post publicly to an audience, so a misfire cannot become a public causal assertion. **X posting is deferred to production** (and reviewed separately): it carries API-key and posting-cadence risk — a public post of a `CAUSE_UNKNOWN` note invites exactly the causal misreading the product exists to refuse. Multi-target registration and additional channels (Discord/email) stay production v1 (ADR-5, ADR-7); the single pre-registered JUP target is unchanged.

**Hard constraints.** Delivery lives entirely outside the run/lease state machine: a post-publication worker writing only `Delivery` rows; it never blocks, retries into, or mutates run/lease/publication state, and the run-level `RetryDisposition` enum is unchanged (delivery retry state lives in the `Delivery` entity). Bounded retry with exponential backoff (default 3 attempts); a delivery failure never produces a second publication or a second message. Push text passes the same deterministic causal-language validation (8 forbidden templates, §12.6) and ≤170-word rule as notes (SPEC-UIUX §13). Quiet ticks and replays send nothing. Delivery status is projected into `/runs/index.json` so the FE renders a sent/failed/pending row from artifacts alone.

**Judge-path preservation.** The judge path (config hash → `DEMO SCHEDULE` → fresh tick → graph → verdict → status-appropriate note → replay → hashes + accepted LLM note + removal test) is verbatim-intact: push fires strictly after the publication step the path already demonstrates and adds no step to it.

**Status:** builder recommendation, ratification pending (included in the same RECTOR design-gate decision as the rest of the slice).
**Consequences.** The "nothing arrives" usage objection (PRD §6) is answered inside the slice; a Telegram outage degrades only the `Delivery` row; two more secret values (`TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`) join `.env.example` as names only; multi-channel/multi-target notification governance (material-evidence dedupe) becomes a v1 concern rather than a slice one.

---

## ADR-10 — UI stack and design-language adoption (shadcn/ui + Tailwind v4 + Radix), with the island boundary

**Decision.** The UI ships on a pinned stack — **shadcn/ui** (`new-york-v4` registry, MIT, copy-in), **Tailwind CSS v4** (CSS-first `@theme inline`, semantic OKLCH CSS vars, class dark mode via `@custom-variant dark`), **Radix UI** primitives underneath, `cn()`/CVA conventions, Lucide icons, sonner toasts — with a design language adopted from verified reference analyses (dub, Tremor Raw, shadcn, Cal.com; provenance and licensing in SPEC-UIUX §16). The bar is world-class production polish on an evidence-document register, per the PRD's explicit rejection of minimal framing. The design system never touches evidence semantics: it styles verdicts, banners, and honesty states; it does not add data, metrics, or causal framing (the "one owner per component name" rule and SPEC-FE §1 artifact-only/no-derived-math rules bind all UI code).

**Island-boundary rationale (against the zero-JS evidence invariant).** The serving contract (ADR-7; commit 2eec35c) pins zero-client-JS evidence permalinks with CSP `connect-src 'none'`. That invariant is preserved verbatim — but it is scoped precisely rather than stretched to the whole app:

- **Evidence permalinks (`/runs/{id}`, replay, print) remain pure SSR HTML.** They are immutable evidence receipts identified by content hashes; hydration would be semantically wrong even if CSP permitted it (a hydrated page is no longer byte-identical markup of the receipt). They are styled with Tailwind classes compiled from the token layer — full design quality with zero scripts — and interactive affordances degrade to native markup (`<details>`, focus-reachable tooltips, print stylesheet).
- **The runs index / workspace explorer uses React islands** (shadcn/ui: cmdk command menu, Sheet detail panels, Radix accordion, Tabs, filter-select/multi-value-input) hydrated exclusively from SSR-injected serialized props. `connect-src 'none'` still holds because no island fetches: hydration data is server data, full stop. The boundary is structural (CI scans client bundles for network APIs), not merely a header.
- The split keeps the strongest property of the evidence invariant (immutability + minimal attack surface on the cited artifact) while giving the analyst-facing index real navigation ergonomics — the reading-heavy triage surface where interactivity earns its bytes.

**Alternatives rejected.** (a) *Zero-JS everywhere*: a static index renders triage (filter, jump, preview) as page reloads or not at all — poor for the analyst flow, and CSP already forbids client fetches, so the only use of islands is exactly the safe one. (b) *Full-client SPA*: violates the evidence invariant and the CSP contract; rejected. (c) *Copying dub source* (AGPL) or Cal branding: licensing-disciplined adoption instead — token values and patterns only for AGPL sources; Tremor Raw Apache-2.0 files may be copied with headers retained; shadcn is MIT by design.

**Status:** builder recommendation, ratification pending (included in the design-gate decision with the rest of the slice).
**Consequences.** One token file is the single styling source of truth (`@theme inline`; no raw palette colors, no per-component dark overrides); binding anti-slop floor (SPEC-FE §9.6); motion conventions (SPEC-FE §9.5) with `prefers-reduced-motion` fallbacks; signature moment is the run-timeline Tracker strip (SPEC-UIUX §14); CSP/zero-JS tests extended to the island boundary (SPEC-FE §10); judge-path and artifact contracts untouched.

---

## Open RECTOR decisions (each with recommended default)

| # | Decision | Recommended default | Where it lands |
|---|---|---|---|
| 1 | Approve/reject the TraceWhy design (design gate before any implementation) | Approve as specified; Day-1 gates follow before code | PRD §7 Phase 0 |
| 2 | Ratify JUP target, pool, 15-minute cadence, 60-second labeled demo profile, thresholds | Ratify as pre-registered; re-verify at G1–G6 before code | ADR-5 |
| 3 | LLM provider/model/cost cap (G9) | **RESOLVED 2026-12-05: OpenRouter**, model `z-ai/glm-5.3-flash`, cap ≤ $0.02/run (measured $0.0014063–$0.0015198 per attempt pair), failover haiku-class via the same key then deterministic fallback | ADR-6 |
| 4 | Replay window selection after Day-1 candidates | One `CONTEXT_SUFFICIENT` movement + one quiet tick + available stale/truncated/failed, from live runs only | SPEC-BE §5, G8 |
| 5 | Publication surface + hosting for the demo link | **RESOLVED 2026-12-04: Vercel Pro (LABS-1)** hosts the evidence archive (primary link: https://tracewhy.rectorspace.com) served by Astro SSR from Turso + Vercel Cron invoking stateless serverless tick functions; repo-as-demo fallback; brand-asset set (SPEC-UIUX §17) is a demo-blocking deliverable | ADR-7 |
| 6 | RPC providers (primary/fallback, read-only) | Two independent read-only providers; verify G5 method coverage and rates on both | SPEC-BE §14, G5 |
| 7 | Raw licensed-data retention + public excerpt policy | Private raw bodies ≥ judging + 90 days; public = hashes/metadata/short excerpts/source links per G10 | SPEC-BE §15, §19 |
| 8 | External channel timing (push) | In the slice, Telegram-only, post-publication (ADR-9); multi-target + additional channels at v1, with material-evidence thresholds ratified before any new channel goes live | ADR-9 |
| 9 | WS supplement adoption (G12) | **RESOLVED 2026-12-05: reject** (G12 measured evidence — `evidence/day-1/g12-ws-probe.json`; no clear latency benefit over REST) | ADR-2 |
| 10 | Portfolio capacity across the four-project slate (ClaimFlow/StockSense/TraceWhy/LPVerdict) | Portfolio option, not commitment; confirm solo/team capacity before choosing how many to build | Index §3.A |
