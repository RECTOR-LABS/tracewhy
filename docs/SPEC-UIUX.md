# TraceWhy — UI/UX Specification (SPEC-UIUX)

**Status:** design of record pending RECTOR approval. This document defines information architecture, flows, screen inventory, visual language, status presentation, attribution placement, accessibility, and the demo storyboard. Rendering mechanics live in `SPEC-FE.md`; the artifact contract in `SPEC-BE.md` §17.

---

## 1. Design principle

**Evidence receipt, not dashboard.** The artifact should read like a document a professional can cite — one column, calm typography, nothing that invites exploration-for-its-own-sake. No charts that imply analytic depth the evidence does not support; no metric tiles; no dark-pattern urgency. The design's job is to make the reasoning boundary **visible**: facts vs events vs unproven candidates vs unknowns.

**Reader-first hierarchy (binding, supersedes machine-first reading order).** Every run view and the runs index serve the two-layer reader first: a non-expert reads a plain outcome and human sentences at layer 1; a researcher reaches hashes, codes, and raw fields one interaction down. See §"Reader-first hierarchy" below.

### Three-zone layout (every run view)

1. **Outcome sentence + verdict strip** — a one-sentence plain outcome derived from the typed state (e.g. *"This run could not verify its RPC evidence, so no note was published."*), above the verdict strip: plain-label verdict + cause status + `as_of` (the config hash lives in the run-configuration disclosure and the provenance footer, not in the strip). Answers "what can I conclude?" in one glance.
2. **Evidence body** — facts / events / hypotheses in the `SPEC-BE.md` §12 taxonomy order (observations → events → candidates). Answers "what is it based on?"
3. **Provenance footer** — a native `<details>` disclosure containing the raw/canonical/graph/note hashes, model+prompt versions (or `FALLBACK`), attribution, config hash, publication chain; its closed state reads a short label ("Provenance — hashes and publication chain"). Answers "can I verify it?", one click down.

Banners (`REPLAY`, `DEMO SCHEDULE`) sit above zone 1 when applicable and are never dismissible.

## 1a. Reader-first hierarchy

TraceWhy's reading surface serves the **two-layer reader**: layer 1 is for the non-expert (a judge, a crypto-native newsletter reader), layer 2 for the researcher and auditor.

- **Summary first.** Every run view opens with a one-sentence plain outcome derived from the same typed state the code already renders (e.g. *"This run could not verify its RPC evidence, so no note was published."*); the runs index gives each run a plain one-liner. It never claims more than the typed state allows, and it never reads "all good" unless everything is.
- **A human sentence per item.** Each verdict pill, failure panel, and index row leads with what happened in plain words, then a freshness line ("Checked … ago") where a timestamp exists.
- **What moves to layer 2 — the dividing line.** Machine-coded material moves: enum code strings, hashes, `config_hash`, raw config and RPC fields, machine identifiers. Human-readable evidence stays at layer 1: note prose, plain facts with sources, labeled numbers, the counterargument, attribution, honesty banners (`REPLAY`, `DEMO SCHEDULE`). A fact never hides; the hash beside it does.
- **Codes live only in layer 2.** An enum code string (e.g. `INSUFFICIENT_EVIDENCE`, `RPC_UNVERIFIED`) renders only inside a disclosure or `title`, verbatim, with its consequence and next action in the current wording (SPEC-BE §12.6 table). Layer 1 carries the plain label with icon + color.
- **Reader vocabulary.** Internal terms get reader-facing equivalents at layer 1 and keep their exact names at layer 2 (e.g. an acquisition-log entry's stage name reads plainly; its machine identifier stays in the log).
- **Status is never color-only.** Icon + plain label + color.
- **Telemetry leaves the reading surfaces.** Call budgets and counts stay public on the provenance/methodology surface — off run views and the runs index.
- **Honesty is not softened.** A blocked run says "blocked" in plain words; `REPLAY` and `DEMO SCHEDULE` banners stay visible at layer 1; attribution stays wherever data shows.
- **Native disclosures only, no client JS.** The script-free rule (§9.2) holds: `<details>` only.

**Run detail (layer 1 / layer 2 split):** stays at layer 1, relabeled per the rules above and never removed — the run-timeline strip (plain stage names; §14: the first thing a judge sees), the note prose, the fact table (plain facts + short source labels on citation chips), the failure panels (plain headline over today's honest copy), the legend. Moves into native `<details>` disclosures — run configuration (a config summary line stays visible; the full config and `config_hash` sit inside), the provenance hash footer (closed state reads "Provenance — hashes and publication chain"), the acquisition log, and raw hashes on citation chips (a closed chip reads a short source label, not "raw hash 3fa9…").

**`/runs` listing:** a plain one-liner per run above/instead of raw identifiers; the config-hash column becomes a disclosure or link; verdict chips show plain labels with the enum only in the detail.

**Print artifact (`/runs/{run_id}/print`).** A closed `<details>` cannot be opened by a print stylesheet without client JS, so the print route server-renders every disclosure with the `open` attribute: the provenance footer and full hashes on citation chips survive in the printed citable artifact (SPEC-FE §7; citation permalinks leave with hashes intact).

**Judge path:** "end on raw hashes" still holds — the judge path **opens** the provenance disclosure, one click, on camera (PRD §7 step 8).

**Precedence.** Where an earlier line of this spec requires machine-coded material in the first view (§1 verdict strip's config hash, §3.2 judge step 1, §12 enum-first label pairs), this section supersedes it and moves that material to layer 2. The same supersession reaches `SPEC-FE.md` component lines where they conflict: §4 verdict-strip content (config hash short form in the strip; enum as the primary label) and §2/§9 runs-index config-hash column render per this section (plain labels at layer 1; hash/code in the disclosure or link); the provenance footer stays a citation target but renders as a disclosure on screen per the run-detail split above. Where an earlier line requires human-readable evidence or preserved hash output (SPEC-FE §7 print hashes), it stands — with the print route rendering disclosures open, per above. `SPEC-BE.md` lines are never superseded by this section.

## 2. Information architecture

```
/                          Runs index (table of last N runs)
/runs/{run_id}/            Evidence permalink (the product artifact)
/runs/{run_id}/print       Print/PDF view (same DOM, print stylesheet)
/targets/                  Target status board (v1)
/docs/attribution          Attribution guide reference (brand assets, placement)
```

- Permalink URLs are stable forever and are the citation format for newsletters/forums; they embed **no query state at all**. A replay is its own published run bundle under its own run ID — its artifacts carry `mode=REPLAY` and `replay_of_run_id` → the original run — so the banner is driven by artifact mode, never by the URL.
- Navigation is linear: index → run → (optional replay). No menus, no search, no settings in the hackathon slice.
- Every view's `<title>` carries run ID + verdict, so browser history reads like an evidence log.

## 3. Flows

### 3.1 Analyst flow (P1/P2/P3 from PRD §3)

1. **Receive** — in the slice, a Telegram push (SPEC-BE §22) links the permalink for a new configured move or a terminal failure, moments after publication; quiet ticks push nothing. Multi-channel push (Discord/email) and multi-target registration arrive at v1; the analyst may still open the index or a bookmarked permalink.
2. **Read the verdict strip** — 5 seconds: sufficient or not, cause unknown or configured move, when, which config.
3. **Scan the evidence body** — facts first (numbers with citation chips), then the events timeline (with time-relation badges), then hypothesis cards (each UNPROVEN, with alternatives).
4. **Check honesty markers** — missing-data chips, SOURCE TEXT blocks, `CAUSE_UNKNOWN`. If a claim isn't here, the note doesn't make it.
5. **Verify or export** — either click through hashes (provenance footer), or print/export: the note leaves with citation permalinks intact (SPEC-FE §7).
6. **Cite** — the permalink URL is the citation.

**Failure-state variant:** if the strip shows `INSUFFICIENT_EVIDENCE` or a `TerminalFailure`, the flow *ends* at the operational panel — the analyst gets status, not a story, and the UI must not lure scrolling into an explanation that does not exist.

### 3.2 Judge flow (the mandatory path, mapped to screens)

| Judge-path step | Screen | What proves it |
|---|---|---|
| 1. Pre-registered config summary | Run detail header / config disclosure | JUP coin/mint/pool and schedule visible before anything runs as a plain config summary; the full configuration and `config_hash` sit inside a native `<details>` the judge opens on camera |
| 2. `DEMO SCHEDULE` profile starts (ticks invoked via the authenticated manual tick-trigger route) | Terminal + run view badge | Persistent `DEMO SCHEDULE` badge; profile visibly labeled |
| 3. Fresh tick acquires lease, exactly one run | Run view appears with new `run_id`, `scheduled_at` | Stage progression visible; no manual prompt |
| 4. Resolve → acquire → classify → verify → graph → verdict → note | Run view zones filling in stage order | Endpoint log with lag checks, candle finality, trade coverage, RPC slot + decoded accounts, graph, sufficiency verdict, one status-appropriate note |
| 5. Restart/idempotency, no second publication | Terminal + index | Restart log; index still shows one publication for the tick; `RECOVERING`/`RESUME` disposition visible if shown |
| 6. Non-sufficient fresh run → operational state + labeled replay | Failure panel, then replay view | Operational state named; **no** explanatory note for that run; `REPLAY — recorded evidence, not live` banner; original vs replay timestamps |
| 7. `CONTEXT_SUFFICIENT` fresh run → evidence note | Run view | Quiet tick and missing-news cases show `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN` as success-shaped honesty, not errors |
| 8. Hashes + accepted LLM note + fallback/invalid evidence + CoinGecko removal | Provenance disclosure (opened on camera), evaluation evidence, negative-test terminal | Judge clicks the disclosure open; raw hashes shown inside; `NarrationStatus=LLM_ACCEPTED` note; `LLM_REJECTED`→fallback pair; `DEPENDENCY_UNAVAILABLE` only |

## 4. Visual language

Design language of record: **shadcn/ui (new-york-v4) + Tailwind CSS v4 + Radix UI**, tokens and motion pinned in `SPEC-FE.md` §9.2–9.5. This section defines how that system reads on TraceWhy's evidence-document register; the UI bar is **world-class production polish — "not design AI slop"** — explicitly *not* a minimal/"just works" framing (PRD §5).

| Token | Value | Use |
|---|---|---|
| Type scale | Inter for UI chrome; one open display face for headings (no Cal Sans); Geist Mono-class monospace for hashes, IDs, timestamps, enum tokens | Prose reads as a document; evidence reads as machine-verifiable |
| Density | Generous line height (≥1.6); single column, max ~72ch for prose; `2xs` (0.625rem) dense labels; `tabular-nums` on every numeric | Newsletter-paste friendly |
| Surface tiers | dub semantic schema re-expressed in OKLCH: `bg-{default,muted,subtle,emphasis,inverted}`, `border-{muted,subtle,default,emphasis}`, `content-{emphasis,default,subtle,muted,inverted}` — light/dark var pairs, class dark mode | No raw palette colors anywhere; dark mode is a token swap, not per-component overrides |
| Color semantics | Sufficiency: calm positive (`success`); `CAUSE_UNKNOWN`: neutral blue-gray "unknown is a normal answer" (`info`); `INSUFFICIENT_EVIDENCE`: amber (`warning`); `TerminalFailure`: red (`error`); quiet tick: gray-blue "nothing configured moved"; **violet reserved exclusively for REPLAY framing** | Color never sole carrier (§10) |
| Brand | Black/white inversion (dub model): the primary action is `bg-inverted`/`content-inverted` — one primary button style, no invented brand hue | Verdict, evidence and provenance stay the visual protagonists; chrome recedes |
| Hash styling | Monospace, 8-char short form + copyable full hash | Verifiability without noise |
| Brand assets | TraceWhy first-party set per §17 (logo, favicon, og-image — black/white register, no invented hue); official unmodified CoinGecko / GeckoTerminal marks only, at prescribed sizes, for attribution | FR-24; §17 |
| Motion | One easing, `cubic-bezier(0.16, 1, 0.3, 1)` (ease-out-expo); transform/opacity only; micro-offsets (2px) for tooltips; `fade-in-blur` panel entrances; Radix-height accordion; full `prefers-reduced-motion` fallbacks | Calm, spring-like, never decorative; pinned in SPEC-FE §9.5 |
| Detail patterns (dub, pattern-only under AGPL) | Sheet detail panels; Radix-height accordion for reasoning-step collapse; timestamp tooltips for step timings; progressive blur over long transcripts; cmdk command menu; multi-value-input + filter-select triage with URL-serialized state | Island register only (SPEC-FE §9.1) |
| Status/data recipes (Tremor Raw, Apache-2.0, copy-in with headers) | Tracker run strip (inverted-chrome HoverCard tooltips), Badge status variants (`success/warning/error/neutral`), delta badges between steps, hand-rolled Tailwind micro-viz (no chart runtime) | The signature moment (§14) and the §5 matrix |
| Confirmation pattern (Cal.com, MIT-tree, re-implemented) | Evidence Dialog `type="confirmation"` shape — header icon + subtitle, `preventCloseOnOutsideClick` while an evidence fetch/preview is in flight | Detail previews on the island register |

**Binding anti-slop floor** (full normative list SPEC-FE §9.6): token-only colors/fonts, one primary button, capped container, no card-in-card, no purple-blue gradients, no tracked-caps labels, no invented metrics, designed loading/empty/error states everywhere, `:focus-visible` everywhere, WCAG AA both modes, Lucide icons only — never emoji icons.

### 4.1 Cross-track register differentiation

TraceWhy's register is the **dark-default evidence document**: the black/white inversion brand (§4, no invented brand hue), Geist Mono-forward accents for hashes, timestamps, and `config_hash`, evidence-permalink typography tuned to survive both print and screen capture, and a dark default delivered server-side (`prefers-color-scheme` media-query token block or a server-set `.dark` class — never client JS on permalinks, §9.2 dark-mode delivery).

Contrast with the rest of the slate: **ClaimFlow** is a light-default editorial research journal with serif display type; **StockSense** is a light-default consumer-finance product with emerald/teal accents and friendly radii; **LPVerdict** is a dark-default pure-black trading terminal with minimal radii. The token **schema** is shared across the slate; the token **values** are per-repo and deliberately divergent — no two repos ship identical theme files.

## 5. Verdict taxonomy visualization (judge must read status at a glance)

| State | Strip treatment | Body treatment |
|---|---|---|
| `CONTEXT_SUFFICIENT` + move + `CAUSE_UNKNOWN` | Green-positive strip + explicit "cause unknown" chip | Full evidence note; every hypothesis card carries UNPROVEN |
| Quiet tick (`NO_CONFIGURED_MOVE`) | Gray-blue "no configured move" strip + "quiet tick" label | Status + `QUIET_BASELINE` observed facts only; zero hypothesis cards; quiet is a **valid output**, styled as success-shaped honesty — never an error state |
| `CONTEXT_SUFFICIENT` + missing news/insights | Green-positive strip + "sources missing (disclosed)" chip | Evidence note + missing-context chips + "no contemporaneous source found in acquired feeds" line — never "no event occurred" |
| `INSUFFICIENT_EVIDENCE` | Amber strip, names missing required groups | Non-explanatory status note only; evidence body may show what exists, clearly marked incomplete |
| `FAILED` + `IDENTITY_MISMATCH` / `POOL_UNSUPPORTED` | Red strip, expected-vs-observed values shown | Operational panel only; no candidates, no note |
| `FAILED` + `STALE_DATA` / `COVERAGE_INSUFFICIENT` / `THIN_LIQUIDITY` | Red strip naming the data-quality failure | Operational panel; disclosed optional omissions |
| `FAILED` + `RPC_UNVERIFIED` | Red strip; slot/owner expectations vs observations | Operational panel; "independent verification unavailable" |
| `FAILED` + `DEPENDENCY_UNAVAILABLE` | Red strip; provider status only | Operational artifact only — this is the CoinGecko-removal proof surface |
| `REPLAY` | Purple/violet top banner + accent border on the whole view | Same receipt + original evidence time vs replay time + original run ID |
| `DEMO SCHEDULE` profile | Persistent high-contrast badge beside the timestamp | One spoken line in the video: "accelerates wall-clock only; market data is live" |

## 6. Status-appropriate note presentation

- The note is the **only** prose surface. Under 170 words, deterministic sentence templates, agent-assertion-validated.
- `CAUSE_UNKNOWN` is presented as a **feature**: a dedicated, always-present line — "Cause: unknown — the evidence does not support a defensible single cause." It is never apologetic styling, never an error icon.
- Single-cause framing is impossible to render: hypothesis cards always list alternatives; the template language bans causal assertions (SPEC-BE §12.6); the UI never collapses hypotheses into a "reason:" field.
- Quiet ticks and missing-news sufficient runs are presented with the same dignity as explanatory-capable runs — same layout, honest status. The UI must make boredom look like integrity, because it is.
- Failure states show **no note-shaped prose at all** beyond the status sentence — the layout must not suggest that reading further reveals an explanation.

## 7. Live vs replay distinction

- Persistent banner: `REPLAY — recorded evidence, not live` — top of view, unmissable, plus a different accent treatment (border/badge color) so a screenshot alone betrays replay.
- Never the same visual state without the marker (FR-21; storyboard scene 2:10–2:30): replay views always differ from live views even in grayscale.
- Replay shows three times explicitly: original evidence window, original run timestamp, replay timestamp. It never refreshes the original evidence time and never counts as current-market evidence.
- A replay never satisfies the fresh-scheduler demonstration; the judge flow treats it as a separate, labeled demonstration.

## 8. Attribution placement (FR-24)

- "Data powered by CoinGecko API" directly beside CoinGecko-derived data (market snapshot block, news/insight items); "On-chain data provided by GeckoTerminal" beside onchain pool/token data blocks; independent Solana RPC evidence labeled separately with provider + `context_slot`.
- Official unmodified brand assets from the CoinGecko brand kit, same-origin served; no size/color modification; never imply partnership, recommendation, or endorsement; never attribute RPC-derived facts to CoinGecko.
- Attribution appears per-block (next to the data) **and** in the provenance footer; server-injected from the manifest only (SPEC-FE §3).

## 9. Screen inventory

| Screen | Zone contents | Key components (SPEC-FE §4) |
|---|---|---|
| Runs index | Verdict-per-run table | Mode badges, lifecycle, plain one-liner per run, verdict chips with plain labels, narration status, hash short links; config-hash column becomes a disclosure or link (no bare hash in the visible row) |
| Run permalink | Three zones + banners | Verdict strip · fact table with `data-fact-id` citation chips · events timeline with `TIME_RELATION` badges · hypothesis cards (supporting/contradictory/alternative links, UNPROVEN) · missing-data chips · operational panel (failure states) · SOURCE TEXT blocks · attribution strip · delivery status row (SPEC-FE §4.10) · provenance footer |
| Replay view | Run permalink + replay apparatus | Banner, accent treatment, original-vs-replay timestamps, original run ID |
| Print view | Note zone only + footer | Footnoted citations, hash anchors, banner text lines |
| Target status board (v1) | Per-target latest state | Latest verdict, cadence, config hash, last successful publication |

## 10. Accessibility (WCAG 2.1 AA)

Full normative checklist in `SPEC-FE.md` §6. Design-level commitments: contrast-safe status palette with icon + text redundancy; single `h1` and three-zone heading structure; semantic tables/lists; keyboard-complete; focus-visible; banners as non-dismissible `role="note"` landmarks announced before content; hashes copyable with accessible names; `prefers-reduced-motion` respected; color never the sole status carrier (§5 pairs every color with label + icon).

## 11. Demo storyboard (3:00 — mirrors the design SPEC's storyboard 1:1)

| Time | Scene | Evidence shown |
|---|---|---|
| 0:00–0:15 | Problem: "AI can turn coincidence into a confident cause." | One sentence + the evidence boundary; no feature tour |
| 0:15–0:35 | Pre-registration | JUP coin ID, exact mint, DLMM pool, 8-hourly production schedule (00:00/08:00/16:00 UTC, live since 2026-12-09), config hash, visibly labeled 60-second demo cadence |
| 0:35–1:00 | Fresh scheduler tick | DB lease, one run ID, scheduled timestamp, stage progression, no manual analysis prompt. (In production Vercel Cron invokes the tick; in the 60-second demo profile the tick is invoked explicitly via the authenticated manual tick-trigger route — same tick semantics either way) |
| 1:00–1:30 | Acquire, classify move, verify | Endpoint log + lag checks, candle finality/coverage, extended move interval **or** quiet tick with no move hypotheses, trade coverage if applicable, raw hashes, RPC slot + decoded accounts |
| 1:30–1:50 | Evidence graph and sufficiency | Facts vs events vs candidates; at least one alternative; one explicit unknown |
| 1:50–2:10 | Slot-constrained note + validation | Hypothesis/sentence IDs, deterministic sentences, <170-word note, citations, model/fallback mode, zero numeric/causal violations |
| 2:10–2:30 | Status handling + replay + push arrival | Restart does not duplicate; any non-`CONTEXT_SUFFICIENT` fresh outcome shown with operational state and **no** explanatory note; labeled replay reproduces the graph hash and says "not live"; a phone on camera receives the Telegram push moments after publication — summary + permalink only (SPEC-BE §22 copy rules), a terminal-failure push shown showing its non-explanatory status text |
| 2:30–2:45 | Negative proof | CoinGecko removal → no evidence-based explanatory note; per-run LLM removal → deterministic fallback note still publishes |
| 2:45–3:00 | AI-agent proof + close | ≥1 accepted LLM-assisted note + invalid-output rejection evidence, attribution, repo/run manifest |

**Non-negotiable under time pressure:** scenes 2:30–3:00 (negative proof + AI-agent proof) are kept intact — they are the visible moat against the clone field (PRD §4). The video contains one spoken labeling line for the demo profile: "the demo profile only accelerates wall-clock; market data is live." No secrets, no replay presented as live. If the fresh run is quiet, the narration follows §6 quiet presentation exactly.

## 12. Microcopy standards

- Agent sentences come only from the versioned template library (SPEC-BE §16); UI chrome never paraphrases evidence.
- Empty/unknown states use the exact allowed-language table (SPEC-BE §12.6): "No contemporaneous source was found in the acquired feeds" — never "Nothing happened"; "No configured move was found in closed 15-minute candles" — never "Nothing moved."
- Status labels are phrase-first: the human phrase is the visible label (e.g. `independent onchain verification unavailable`), and the enum token becomes the detail — rendered inside the item's disclosure or its `title` text, verbatim (`RPC_UNVERIFIED`), never as the layer-1 label (see "Reader-first hierarchy").
- The word "why" appears only in the product name/question, never in a causal-answer declaration.

## 13. Push notification copy rules (SPEC-BE §22)

The Telegram push is an outbound delivery of the published artifact's summary + permalink — it is never a second prose surface and never widens the note taxonomy.

- **Same validator, no exceptions.** Push text is generated from the same versioned deterministic sentence templates and passes the same deterministic validation as a published note: the §12.6 causal-language rules (all 8 forbidden causal templates rejected) and the ≤170-word rule. No template exists for causal, manipulative, or advice-shaped wording ("whales", "dump", "pump", "crash") — none can be emitted.
- **Trigger discipline.** A configured-move run pushes a summary of its published note; a terminal failure pushes the run's non-explanatory status text only (`STALE_DATA — no evidence-based note for this run` style, exact table wording per §12). Quiet ticks and replays push nothing. There is exactly one message per qualifying run.
- **Structure.** Verdict/status token in monospace style, one template sentence, run ID + note-hash short form, permalink. No emojis, no exclamation fabrication, no urgency styling, no attribution text inside the push itself (attribution lives on the artifact page).
- **Honesty carried over.** The push never claims a cause, never promises an explanation, and for `CAUSE_UNKNOWN` notes the summary keeps the explicit unknown line. The UI microcopy standards above apply to the push verbatim — the push is chrome to the artifact, not a paraphrase of it.

## 14. Signature moment — the run timeline strip

One evidence run rendered as a **Tracker timeline** — hand-rolled Tailwind DOM, Tremor Raw recipe (Apache-2.0, headers retained) — where every block is an inspected, *published* state of the run, ticking from `config_hash` to accepted note. **Data source discipline (binding):** the strip renders only values that exist in served artifacts (SPEC-FE §1.1); it never derives, joins, or computes anything at render time.

- **Baseline strip (buildable on the §17 contract today):** one block per published run-level state dimension — mode (`LIVE`/`REPLAY`), `RunLifecycle`, `SufficiencyVerdict`, `NarrationStatus`, `delivery_status` — all present in `/runs/index.json` + `manifest.json` + `delivery.json`. Status colors from the §5 palette: `success` sufficient/published/sent, `warning` degraded (`PENDING` delivery, `FALLBACK` narration), `error` terminal failure, `neutral` quiet/no-trigger. Inverted-chrome tooltips name the state and its exact published token; on permalinks they render as static, focus-reachable markup.
- **Per-stage enrichment (gated, not assumed):** the pipeline-stage strip (TRIGGERED → RESOLVED → … → PUBLISHED, with per-stage durations) requires per-stage data that today exists only in the internal `Run` entity (SPEC-BE §15) and is **not served**. Rendering it therefore requires a §17 amendment: a publisher-computed `stage_timeline` projection (ordered stages with pre-computed durations — derived at publish time server-side, never in the browser). Until that amendment lands, per-stage blocks and any per-step delta badges do not render. There are no "scores" in the evidence model — **"delta badges between steps" is withdrawn**; delta badges appear only where a published pair exists (e.g., `delivery_status` transition, replay-vs-original timestamps).
- A failed state terminates the strip at its failure, matching fail-closed semantics; the quiet tick renders a full-length strip of passing gray-blue blocks — **boredom styled with the same dignity as a finding** (§6).

The strip is the first thing a judge sees on the runs index and repeats (static, zero-JS) atop each permalink, so the demo's stage-progression scene (§11, 0:35–1:00) is literally this component filling in. Discipline rules: blocks never imply analytic depth the evidence lacks (no chart runtime, no derived math — SPEC-FE §1).

## 15. Designed states (first-class moments, not afterthoughts)

- **REPLAY banner:** violet, persistent, `role="note"`, with original evidence timestamp, replay timestamp, and original run ID; violet accent border on the whole view so a grayscale screenshot still betrays replay (§7). Designed as a deliberate visual register — not a warning pasted onto a live page.
- **`CAUSE_UNKNOWN` note:** the dedicated unknown line (§6) renders as a calm `info` chip + sentence — "unknown is a normal answer" — never an error icon, never apologetic styling.
- **Non-explanatory failure notes:** the operational panel is a designed layout — failure token, human phrase, expected-vs-observed values where applicable — that *ends* the scroll: no note-shaped prose below it, no layout suggesting more reading reveals an explanation (§6).
- **Quiet tick / missing-news sufficient runs:** same three-zone layout, same typography, `QUIET_BASELINE` facts and disclosure chips fully styled — integrity looks intentional.
- **Empty/loading states (island register):** EmptyState dashed-card pattern for zero-run and filtered-to-nothing; Skeleton placeholders shaped like the real rows (no layout shift); every async affordance has a designed pending and error state.

## 16. Design-language references and licensing

Adopted from four verified reference analyses (extracted 2026-12-04, `.long-tail-review/design-reference-{dub,data,cal}.md`):

| Source | License | What is adopted | Discipline |
|---|---|---|---|
| dubinc/dub | **AGPL-3.0-or-later** | Token *schema* (bg/border/content × muted/subtle/default/emphasis/inverted), status-hue structure, motion vocabulary (ease-out-expo, fade-in-blur, micro-offset slides), UX patterns (Sheet panels, Radix-height accordion, progressive blur, cmdk menu, URL-serialized filters, kbd-chip buttons) | **Patterns and token values only — zero copied source.** No TSX, no verbatim `themes.css`; our `@theme` block re-expresses the values in our own OKLCH naming |
| Tremorlabs/tremor (Tremor Raw) | **Apache-2.0** | Tracker, Badge variants, delta-badge semantics, hand-rolled micro-viz recipes | Copy-in allowed with `// Tremor X [v1.0.0]` attribution headers retained |
| shadcn/ui (`new-york-v4`) | **MIT** | Token architecture (`@theme inline`, OKLCH pairs, `chart-1..5` concept, class dark variant), component conventions (`cn()`, CVA, `data-slot`) | Copy-in per shadcn's own model |
| Cal.com (current tree) | **MIT** | Dialog `type="confirmation"` pattern with `preventCloseOnOutsideClick`, semantic-tier vocabulary, WCAG-auto brand-text concept | Patterns re-implemented; no Cal branding, fonts, or product copy |

The state matrix (§5), note presentation (§6), banner discipline (§7), attribution placement (§8), and microcopy standards (§12) are TraceWhy's own and take precedence over any borrowed pattern: **the honesty semantics are the product; the design system is the vehicle.**

## 17. Brand assets

Production domain: **https://tracewhy.rectorspace.com** (Vercel Pro, LABS-1 — ADR-7; DNS via Cloudflare/rectorspace.com at deployment). All brand-asset URLs and og metadata reference this origin.

**Logo direction.** Aligned to the evidence-document register (§4): a lowercase, mono-forward **"tracewhy" wordmark** set in the Geist Mono-class brand mono, plus a standalone **trace/timeline mark** — a single thread (the evidence thread) passing through a series of timeline blocks, echoing the Tracker run strip (§14). The mark must read as the same idea at favicon size. No glyph, no mascot, no invented hue.

**Deliverables.**

| Asset | Requirement |
|---|---|
| Primary logo (SVG) | Mark + wordmark as separate symbols plus a combined lockup; legible at 16px render height for the mark |
| Monogram favicon | The mark alone, simplified for 16px |
| Favicon set | SVG icon, `favicon.ico` (16/32), apple-touch-icon 180px, maskable PWA icons 192px and 512px |
| Og-image | 1200×630, evidence-timeline motif (thread-through-blocks) with the banner treatment of the published note surface; wordmark present, no body copy |
| README badge variant | Single-line shield-style badge on the repo's black/white register for the README header |

**Usage rules.**

- Black/white inversion brand: no invented hue anywhere in the assets; colors come only from the OKLCH token schema (§4). Ship light and dark variants of every asset; dark default mirrors the server-set `.dark` delivery.
- One easing family and no gradients; the mark is geometric, monochrome, and legible at 16px.
- Third-party marks (CoinGecko / GeckoTerminal) remain governed by §4 Brand assets and FR-24 — the tracewhy brand set never replaces or restyles them.

**Timing.** The set is built at the implementation phase, before demo recording: the favicon set and og-image ship with the app, and the og-image appears in the recorded demo and on the published archive permalinks.
