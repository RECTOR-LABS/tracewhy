# TraceWhy — Frontend Specification (SPEC-FE)

**Status:** design of record pending RECTOR approval. Implementation consumes `SPEC-BE.md` §17 (BE↔FE interface contract) exclusively; this document defines surfaces, hard rules, components, accessibility, and test strategy for that rendering layer.
**Companions:** `SPEC-BE.md` (artifact + publication contract), `SPEC-UIUX.md` (layout, visual language, flows, storyboard), `PRD.md` (product), `DESIGN-ADR.md` (decisions).

---

## 1. Rendering principles

1. **Artifacts only.** The frontend renders published run artifacts — `/runs/index.json`, `/runs/{run_id}/manifest.json`, `/runs/{run_id}/graph.json`, `/runs/{run_id}/note.json` (+ rendered HTML). It performs **zero client-side provider/API calls and zero client-side computation**. If a value is not in an artifact, it does not appear.
2. **No derived math in the browser.** Every `DERIVED_OBSERVATION` arrives pre-computed from the graph with its formula and input fact IDs; the FE prints it verbatim.
3. **Hash fidelity.** Every numeric in rendered markup carries `data-fact-id` resolving to a graph fact, so any rendered number can be traced to the graph hash in the manifest. Sparklines are publisher-generated SVG from recorded candles — no chart runtime, no display-time recomputation, displayed numbers keep hash fidelity.
4. **Status is structure, not styling alone.** Verdict, lifecycle, failure, narration, replay mode, and demo mode each drive distinct structural treatments (§4), so a judge reads status at a glance.
5. **Server-rendered, CSP-locked.** Astro runs in SSR mode (Vercel adapter), server-querying Turso and emitting the exact canonical artifact bytes — server-injected attribution and banner state; zero client JS beyond the banner components' needs.

## 2. Surface inventory

| Surface | Route | Consumes | Contents |
|---|---|---|---|
| Runs index | `/` or `/runs/` | `/runs/index.json` | Last N runs as a table: run ID, `scheduled_at`, mode badge (`LIVE`/`REPLAY`), lifecycle, sufficiency verdict, narration status, delivery status (§4.10), config hash, `TerminalFailure` failure badge when present, note/graph hash short forms linking to the run |
| Run evidence permalink | `/runs/{run_id}/` | manifest.json, graph.json, note.json, delivery.json | The full evidence receipt: verdict strip, evidence body, provenance footer, delivery status row (§4.10). `delivery.json` is mutable channel state — excluded from `run_hash` and the manifest hash chain (SPEC-BE §17, §22) — so it never breaks publication hash immutability |
| Replay view | `/runs/{replay_run_id}/` — a replay is its own published run bundle (artifacts carry `mode=REPLAY`, `replay_of_run_id` → original); no query-string routing | Same artifacts, `mode=REPLAY` | Identical structure plus the unmissable replay banner and replay timestamps (original evidence time vs replay time vs original run ID) |
| Target status board (v1) | `/targets/` | runs index projection | Per-target latest verdict, cadence, config hash — behind the same artifact-only rule |

The index and every permalink render **strictly from artifacts**: no live provider status, no polls, no client fetches. Operational states (`STALE_DATA`, `DEPENDENCY_UNAVAILABLE`, …) appear exactly as published.

## 3. Hard rules

- **SSR from durable storage:** Astro SSR mode (Vercel adapter) serving CSP-locked HTML — artifact routes query Turso server-side and emit the exact canonical artifact bytes (SPEC-BE §17); caching per §17's three classes: content-addressed `manifest`/`graph`/`note.json` get long-lived `immutable` headers, `/runs/index.json` and rendered HTML get a short TTL or `no-cache` + ETag, `delivery.json` alone is `no-store`.
- **Zero client-side data fetching or computation.** Any temptation to "compute the delta client-side" is a spec violation — it must be a `DERIVED_OBSERVATION` or it must not exist.
- **CSP-locked:** no inline scripts; no third-party scripts; no remote fonts required for correctness; images limited to official unmodified CoinGecko/GeckoTerminal brand assets served same-origin. Suggested policy baseline: `default-src 'none'; img-src 'self'; style-src 'self'; script-src 'self'; connect-src 'none'; frame-ancestors 'none'`.
- **Attribution is server-injected** from the manifest — single source of truth (FR-24). The FE never authors attribution strings.
- **Banner injection is data-driven:** `REPLAY — recorded evidence, not live` renders whenever `mode=REPLAY`; the `DEMO SCHEDULE` badge renders whenever the run's config profile is `demo`. Neither can be dismissed, collapsed, or styled below unmissable thresholds.
- **Escaped by construction:** note and event text render as text nodes (no HTML interpretation); source titles carry the labeled SOURCE TEXT treatment, never agent-prose styling.

## 4. Component inventory

### 4.1 Verdict strip (top of every run view)
Verdict (`CONTEXT_SUFFICIENT` / `INSUFFICIENT_EVIDENCE` / `NOT_EVALUATED`), cause status (`CAUSE_UNKNOWN` or `NO_CONFIGURED_MOVE` context), `as_of` timestamp, config hash short form. Visual state per §4.6 matrix. On hard failure, the strip names the `TerminalFailure` and the strip color shifts to the operational (non-explanatory) state.

### 4.2 Fact table
Every `Observation` as a row: class badge (`MARKET_OBSERVATION`, `POOL_OBSERVATION`, `TRADE_OBSERVATION`, `DERIVED_OBSERVATION`, `CATEGORY_OBSERVATION`, `GLOBAL_OBSERVATION`, `CHAIN_OBSERVATION`, `PROVIDER_STATUS`), subject, value with unit, window, `as_of`. Each numeric is wrapped with `data-fact-id`; hovering/focusing the citation chip reveals endpoint + raw-hash tooltip (from graph source call IDs). `DERIVED_OBSERVATION` rows display the formula and input fact IDs as shipped by the graph. Provisional/stale/truncated flags render as explicit chips from the missing-data taxonomy — never silently omitted.

### 4.3 Events timeline
Chronological list of `Event`s with `TIME_RELATION` badges: `BEFORE_MOVE`, `DURING_MOVE`, `AFTER_MOVE`, `TIME_UNKNOWN`, `QUIET_BASELINE`. Badge color communicates causal eligibility: BEFORE/DURING eligible-as-context; AFTER and TIME_UNKNOWN visibly marked "cannot explain the initial move." Titles render inside the labeled source-text block (§4.7).

### 4.4 Hypothesis cards
One card per emitted hypothesis: type, `UNPROVEN` status chip, supporting fact/event links, contradictory links, alternative links. `UNKNOWN` renders as its own quiet card ("available evidence does not support a candidate explanation") — it is a verdict status, never a fabricated explanation. Cards for hypotheses forbidden by coverage simply do not exist; coverage state renders in the run's coverage panel.

### 4.5 Missing-data chips
Render strictly from the SPEC-BE §15 taxonomy: `PRESENT`, `NULL`, `NOT_RETURNED`, `STALE`, `TRUNCATED`, `UNSUPPORTED`, `PROVIDER_ERROR`, `NOT_APPLICABLE`, `INVALID_SCHEMA`. Optional-context absence (news/insights missing) shows a disclosure chip ("no contemporaneous source found in acquired feeds"), never an empty-events claim.

### 4.6 Status/operational-state panel
For any run with a hard `TerminalFailure`, the panel states the failure, its meaning, and that **no evidence-based explanatory note exists for this run** — the note body shows the non-explanatory status note only. Distinct visual states are mandatory for: `CONTEXT_SUFFICIENT + CAUSE_UNKNOWN`; `INSUFFICIENT_EVIDENCE`; each `TerminalFailure`; quiet tick (`NO_CONFIGURED_MOVE`); replay accent; demo badge. (Layout semantics: `SPEC-UIUX.md` §5.)

### 4.7 Source-text block
Quoted news/insight titles render in a visibly distinct block labeled **"SOURCE TEXT — not an agent assertion."** Distinct background/border/typography; never the agent sentence styling.

### 4.8 Banners and badges
- **`REPLAY — recorded evidence, not live`** — persistent, top-of-page, unmissable (FR-21). Includes original evidence timestamp, replay timestamp, original run ID. Rendered on every replay view; never on live runs.
- **`DEMO SCHEDULE`** — persistent badge whenever the run used the 60-second demo profile; never on production-cadence runs.
- **Attribution strip** — exact FR-24 strings, server-injected: "Data powered by CoinGecko API" beside CoinGecko-derived data; "On-chain data provided by GeckoTerminal" beside onchain pool/token data; separate independent-Solana-RPC label with provider and context slot; official unmodified brand assets; no endorsement implication.

### 4.9 Provenance footer
Raw/canonical/graph/note hashes, sentence-plan hash, model + prompt versions (or `FALLBACK`), validation report link, config hash, publication timestamp + hash chain (`previous_publication_hash`, `supersedes`), attribution. This is the citation target for external permalinks.

### 4.10 Delivery status row
Runs carried push delivery in the slice (SPEC-BE §22). The row renders strictly from artifacts: `delivery_status` from `/runs/index.json` in the index table, and from the run's own `delivery.json` on the run detail view. `delivery.json` is mutable channel state — excluded from `run_hash` and the manifest hash chain — so rendering it never breaks publication hash immutability. Values render as `SENT` / `PENDING` / `FAILED` with a short human label (`TELEGRAM — sent`, `TELEGRAM — retrying`, `TELEGRAM — failed`); `NOT_SENT` renders as "no push trigger (quiet tick / replay)" when the run had no delivery trigger. The row is provenance-side information, never prose: it never paraphrases the note and carries no causal language. A `FAILED` delivery is displayed as an operational fact about the channel; it does not change the run's verdict, lifecycle, or note.

## 5. Status-appropriate rendering matrix

| Run state | Note body renders | Forbidden |
|---|---|---|
| `CONTEXT_SUFFICIENT` + move interval | Evidence note: facts → events → hypotheses (UNPROVEN), `CAUSE_UNKNOWN` present | Any causal assertion; single-cause framing |
| `CONTEXT_SUFFICIENT` + `NO_CONFIGURED_MOVE` (quiet) | No-configured-move status + valid observed facts incl. `QUIET_BASELINE` facts | Any move-explanation hypothesis card, incl. liquidity/attention |
| `CONTEXT_SUFFICIENT` + missing news/insights | Evidence note + missing-context disclosure chips | Empty-events language ("nothing happened") |
| `INSUFFICIENT_EVIDENCE` | Non-explanatory status note naming missing required fields | Any explanatory narrative |
| `FAILED` + any `TerminalFailure` | Operational state panel + status note (e.g., `DEPENDENCY_UNAVAILABLE`) | Any evidence-based explanatory note, candidate hypotheses, or `CONTEXT_SUFFICIENT` framing |
| `mode=REPLAY` | Full receipt + replay banner + original-vs-replay timestamps | Any presentation as live/current-market evidence |

## 6. Accessibility (WCAG 2.1 AA)

- **Contrast:** all text ≥ 4.5:1 (≥ 3:1 for ≥ 24px/19px-bold); status colors chosen for contrast *and* non-color redundancy (§4.6).
- **Structure:** one `h1` per view (run ID + verdict); sectioned `h2`s matching the three-zone layout; tables use `scope`d headers; timeline is a semantic list.
- **Non-color status encoding:** every verdict/failure/time-relation state pairs color with an icon + text label — color is never the sole carrier.
- **Banners:** replay and demo banners are the first content after the header, with `role="note"` and `aria-label` ("recorded evidence, not live" / "demo schedule, accelerated clock"); they are not `aria-hidden` and cannot be dismissed.
- **Citation chips:** focusable, with accessible names describing the resolution ("fact F-012, pool reserve, raw hash 3f9a…"); tooltips also appear on focus.
- **Hashes:** full hash available in copyable monospace `code`; short forms have `title`/aria descriptions; never truncated below 8 chars without expansion affordance.
- **Keyboard:** full navigation; no hover-only information; visible focus indicators (≥ 3:1 against adjacent colors).
- **Language:** `lang="en"`; status enums rendered with human labels alongside enum tokens.
- **Motion:** no animation required for comprehension; any motion respects `prefers-reduced-motion`.

## 7. Print / PDF stylesheet

Analysts paste notes into newsletters — the note must export cleanly with citation permalinks intact.

- Print targets the note zone: verdict strip + evidence body + provenance footer; index navigation, banners (interactive affordances) collapse to labeled text lines ("REPLAY — recorded evidence, not live (original run {id})").
- Citation chips print as footnote-style references with the full hash + endpoint; `data-fact-id`s survive as stable anchors.
- Sparklines print as inline SVG with axis labels; colors convert to patterns/labels where contrast degrades on paper.
- Page breaks never split a hypothesis card from its supporting links; attribution strip is forced onto the final page with the provenance footer.

## 8. Performance and security

- Zero runtime JS beyond banner components' needs → no hydration data paths, no third-party code, minimal attack surface.
- All rendering occurs server-side from the published artifacts in Turso; no secrets, signed URLs, or raw licensed bodies ever reach the FE (SPEC-BE §18).
- Cache headers per SPEC-BE §17's three classes: content-addressed artifacts `immutable`; `/runs/index.json` and server-rendered HTML short-TTL/`no-cache` + ETag (fresh every tick); `delivery.json` alone `no-store`. CSP baseline per §3.

## 9. Stack

| Concern | Choice |
|---|---|
| Build | Astro SSR mode with the Vercel adapter, emitting CSP-locked HTML from canonical artifact bytes served from Turso (SPEC-BE §17) |
| Client JS | None, except the minimal banner/copy affordances; no framework runtime shipped |
| Styling | Server-composed CSS; no CSS-in-JS; design tokens from `SPEC-UIUX.md` §4 |
| Sparklines | Server-side SVG generation from recorded candles in the publisher (not the FE), shipped as immutable assets keyed by content hash |
| Templates | Typed from the SPEC-BE entity schemas — the FE type definitions mirror graph.json/note.json exactly |

## 10. Test strategy

- **Artifact-driven snapshots:** render every fixture run bundle from the SPEC-BE §20 matrix (fresh, quiet, missing-news, every failure status, replay, demo profile) and assert the status-appropriate matrix of §5 — especially: failure states render **no** explanatory note; quiet ticks render **zero** hypothesis cards; replay views always render the banner.
- **Hash fidelity:** for every rendered number, `data-fact-id` resolves in the graph and the rendered string equals the graph's decimal string, byte-for-byte (catches accidental client formatting).
- **Banner invariants:** `mode=REPLAY` ⇒ banner present with original + replay timestamps; demo profile ⇒ badge present; production run ⇒ neither. Assert absence as well as presence.
- **Delivery row invariants:** quiet-tick and replay fixtures render `NOT_SENT` and never `SENT`; a `FAILED` delivery never changes the rendered verdict, lifecycle, or note body; the row contains no causal language (same forbidden-template scan as note text); regenerating `delivery.json` after delivery transitions never invalidates the manifest hash chain.
- **Attribution injection:** attribution strings originate from the manifest; tampering the manifest attribution changes the render (proves single source of truth); FE templates contain no attribution literals.
- **CSP enforcement:** build output contains no inline scripts/handlers; automated check that `connect-src` targets are unreachable (no client fetches compiled in).
- **Accessibility:** automated axe run per fixture view (zero serious/critical); manual keyboard pass; contrast assertions on the status color matrix; banner/screen-reader text assertions.
- **Print:** smoke-render the PDF path for the judged note shape; verify citation permalinks and banner text lines survive.
