# TraceWhy — Frontend Specification (SPEC-FE)

**Status:** design of record pending RECTOR approval. Implementation consumes `SPEC-BE.md` §17 (BE↔FE interface contract) exclusively; this document defines surfaces, hard rules, components, accessibility, and test strategy for that rendering layer.
**Companions:** `SPEC-BE.md` (artifact + publication contract), `SPEC-UIUX.md` (layout, visual language, flows, storyboard), `PRD.md` (product), `DESIGN-ADR.md` (decisions).

---

## 1. Rendering principles

1. **Artifacts only.** The frontend renders published run artifacts — `/runs/index.json`, `/runs/{run_id}/manifest.json`, `/runs/{run_id}/graph.json`, `/runs/{run_id}/note.json` (+ rendered HTML). It performs **zero client-side provider/API calls and zero client-side computation**. If a value is not in an artifact, it does not appear.
2. **No derived math in the browser.** Every `DERIVED_OBSERVATION` arrives pre-computed from the graph with its formula and input fact IDs; the FE prints it verbatim.
3. **Hash fidelity.** Every numeric in rendered markup carries `data-fact-id` resolving to a graph fact, so any rendered number can be traced to the graph hash in the manifest. Sparklines are publisher-generated SVG from recorded candles — no chart runtime, no display-time recomputation, displayed numbers keep hash fidelity.
4. **Status is structure, not styling alone.** Verdict, lifecycle, failure, narration, replay mode, and demo mode each drive distinct structural treatments (§4), so a judge reads status at a glance.
5. **Server-rendered, CSP-locked, island-bounded.** Astro runs in SSR mode (Vercel adapter), server-querying Turso and emitting the exact canonical artifact bytes — server-injected attribution and banner state. Client JS is bounded by a two-register contract (§9.1): evidence permalinks (`/runs/{id}`) ship **zero** client JS and render as pure SSR HTML styled with Tailwind classes; the runs-index/workspace explorer may hydrate shadcn/ui islands fed exclusively by SSR-injected serialized props. `connect-src 'none'` holds everywhere — no island ever fetches.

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
- **CSP-locked:** no inline scripts; no third-party scripts; no remote fonts required for correctness; images limited to TraceWhy first-party brand assets (SPEC-UIUX §17) and official unmodified CoinGecko/GeckoTerminal attribution marks, all served same-origin. Two-policy baseline matrix: **permalink register** (`/runs/{id}` + JSON artifacts): `default-src 'none'; img-src 'self'; font-src 'self'; style-src 'self'; script-src 'self'; connect-src 'none'; frame-ancestors 'none'` — zero scripts, external CSS only, no Radix, no `style=` attributes. **Island register** (runs-index/workspace explorer): same policy except `style-src 'self' 'unsafe-inline'` — Radix popper positioning (`--radix-*`) and RemoveScroll body locking write inline `style=` attributes on island routes, and style-attribute injection is not script execution; `script-src 'self'` unchanged — Astro island application bundles are external first-party files; the only inline script permitted on island routes is Astro's own island-runtime bootstrap, which must be hash-pinned via Astro `security.csp` (experimental in 5.9, stable `security.csp` in astro@6.0.0 — pin the version that provides it; if used, the meta tag carries the script hashes and the island response header must omit `script-src` so the two policies don't intersect to block the bootstrap). Zero application-authored inline scripts (no `is:inline`, no React function-form actions — the latter inject an unhashed inline script, withastro/astro#18905). `connect-src 'none'` everywhere (islands are SSR-fed, §9.1 rule 1). `build.inlineStylesheets: 'never'` is pinned so all CSS ships as external files and `style-src 'self'` holds on permalinks (Astro inlines component stylesheets into `<style>` by default). Delivery: per-route headers via Astro middleware (or path-scoped `vercel.json` headers); the mechanism must be named in the deployment config. **Amendment (RECTOR-ratified at G0, 2026-12-04):** `font-src 'self'` added to both registers — the original matrix omitted `font-src`, which under `default-src 'none'` blocked the §9.1/§9.7 self-hosted webfonts (Spec conflicts ruled; record in `evidence/day-1/g0-design-approval.md`).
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

- Evidence permalinks ship zero runtime JS — no hydration data paths, no third-party code, minimal attack surface. Island routes (runs index, target board) ship bounded first-party JS under §9.1's contract: SSR-serialized props in, no network I/O out.
- All rendering occurs server-side from the published artifacts in Turso; no secrets, signed URLs, or raw licensed bodies ever reach the FE (SPEC-BE §18). Islands receive only projected, already-public artifact data.
- Cache headers per SPEC-BE §17's three classes: content-addressed artifacts `immutable`; `/runs/index.json` and server-rendered HTML short-TTL/`no-cache` + ETag (fresh every tick); `delivery.json` alone `no-store`. CSP baseline per §3.

## 9. Stack

### 9.1 Interactive/island boundary contract (normative)

The serving invariant is zero-client-JS **evidence permalinks**, not zero-client-JS *everywhere*. The split is by surface, and it is a hard boundary:

| Surface | Register | Client JS |
|---|---|---|
| Run evidence permalink `/runs/{run_id}/` (incl. replay views) | **Zero-JS SSR** — immutable evidence receipt; pure server-rendered HTML | None. No React, no hydration, no scripts. Styling is Tailwind classes compiled from the token layer; tooltips/banners render as static, focus-reachable markup |
| Print view `/runs/{run_id}/print` | **Zero-JS SSR** | None by definition |
| Runs index `/runs/` | **Island register** — interactive workspace explorer | React islands (Astro `client:visible`/`client:load`) hydrated from SSR-injected serialized props |
| Target status board `/targets/` (v1) | Island register | Same contract as the index |
| Attribution reference `/docs/attribution` | Zero-JS SSR | None (static document) |

**Island rules (all binding):**

1. **Hydration data is serialized server data only.** Islands receive their entire dataset as props injected by the SSR pass from served artifacts (`/runs/index.json`, `manifest.json`/`graph.json`/`note.json` projections, `delivery.json` — SPEC-BE §17; no other source exists). No island performs `fetch`, `XHR`, `WebSocket`, or `EventSource` — `connect-src 'none'` is preserved *structurally*, not just by policy. A CI check asserts no `fetch(` reaches client bundles.
2. **The permalink register never imports island components.** A shared component used on both registers must render identically with `client:ignored` — the run view is generated from server templates that emit static markup only. Evidence receipts are immutable by hash; hydrating them would be a spec violation even if CSP allowed it.
3. **Interactivity on the index is bounded to navigation and triage**: command menu (jump between runs/steps), Sheet detail panels (run previews without leaving the index), filter-select/multi-value-input status triage with URL-serialized state, Tabs for step/evidence-source views. Nothing on the index mutates state or re-derives evidence values — the artifact-only and no-derived-math rules (§1) apply to island code verbatim.
4. **Scripts allowed:** first-party bundled JS only (`script-src 'self'`), no application-authored inline scripts (Astro's own island-runtime bootstrap is the sole exception on island routes and must be hash-pinned via Astro `security.csp`, §3), no third-party origins, no remote fonts fetched at runtime (fonts self-hosted, `font-src 'self'` — §3 matrix as amended at G0, `font-display: swap`).

### 9.2 UI stack (pinned)

| Concern | Choice | Version pin |
|---|---|---|
| Framework | Astro SSR mode, Vercel adapter; React islands only where §9.1 permits | Astro 5.x, React 19 |
| Component system | **shadcn/ui**, `new-york-v4` registry (Radix-flavor — the canonical one); copy-in source, MIT | Registry `new-york-v4` |
| Primitives | **Radix UI** under every shadcn interactive component (Dialog, Sheet, Accordion, Tabs, Tooltip, HoverCard, Popover, Command/cmdk, VisuallyHidden) | Current Radix 1.x/2.x |
| Styling | **Tailwind CSS v4**, CSS-first config: `@import "tailwindcss"` + one token file; `@theme inline` maps semantic CSS vars to utilities; class dark mode via `@custom-variant dark (&:is(.dark *))` | Tailwind 4.x |
| Tokens | Semantic OKLCH CSS vars (`:root` / `.dark` pairs), exposed through `@theme inline`; `tw-animate-css` for Radix state animations. **Dark-mode delivery is per register:** the zero-script permalink/print register cannot toggle a class client-side — the server sets `.dark` from a `prefers-color-scheme` hint (server-read `Sec-CH-Prefers-Color-Scheme` where available) or renders a `prefers-color-scheme` media-query token block, so the receipt stays script-free; the island register may additionally expose a client-side class toggle | — |
| Variants/merging | `cn()` = `twMerge(clsx(...))`; CVA for component variants | cva ^0.7 |
| Icons | Lucide React — **never emoji icons** | lucide-react |
| Toasts | sonner (bottom-center; `toast.promise` on any island mutation affordance) | sonner 2.x |
| Templates | Typed from the SPEC-BE entity schemas — the FE type definitions mirror graph.json/note.json exactly | — |
| Charts | None at runtime. Sparklines remain publisher-generated SVG assets (§1.3); the Tracker run strip is hand-rolled Tailwind DOM (Tremor Raw recipe, Apache-2.0, headers retained) | — |

Design-language provenance and licensing: token *schema* and motion vocabulary are adopted as values/patterns from three verified reference analyses (detailed in `SPEC-UIUX.md` §16): **dub** (reading-heavy patterns — Sheet detail panels, Radix-height accordion, progressive blur, cmdk command menu, fade-in-blur transitions; **AGPL-3.0** — patterns and token *values* only, **zero copied source**: no TSX, no verbatim `themes.css`; our `@theme` block re-expresses the values in our own OKLCH naming), **Tremor Raw** (Tracker/Badge/delta-badge recipes; **Apache-2.0** — copy-in allowed with `// Tremor X [v1.0.0]` attribution headers retained), **shadcn/ui** (token architecture, `chart-1..5` palette concept, component conventions; **MIT**), and Cal.com (Dialog confirmation pattern, semantic-tier vocabulary, WCAG-auto brand-text concept; current tree MIT, patterns re-implemented, no Cal branding/fonts).

### 9.3 Token layer (`@theme inline`)

One token file is the single styling source of truth; no component contains a raw palette color or a `dark:` override for a semantic token.

- **Semantic surface/text tiers** (dub schema, re-expressed in OKLCH): `bg-{default,muted,subtle,emphasis,inverted}`, `border-{muted,subtle,default,emphasis}`, `content-{emphasis,default,subtle,muted,inverted}` — each a light/dark CSS-var pair; the "inverted" register flips with theme and is the primary button's fill/text.
- **Status hues** (5 × bg/content pair per hue, dark backgrounds at 800–950-weight tints, dark content at 300-weight tints): `info` (blue — replay/unknown framing), `success` (green — sufficient, quiet tick), `warning`/`attention` (amber/orange — insufficient evidence, degraded), `error` (red — terminal failures).
- **Replay accent:** violet is reserved exclusively for REPLAY framing (banner + accent border) so a screenshot alone betrays replay (SPEC-UIUX §7).
- **Chart/series tokens:** `--chart-1..5` OKLCH series palette declared per shadcn convention for any future v1 chart surface; publisher SVG sparklines consume the same vars server-side so assets never hardcode hex.
- **Brand:** black/white inversion (dub model) — the primary action is `bg-inverted`/`content-inverted`; no invented brand hue, no purple-blue gradients anywhere.
- **Radii/shadows:** buttons/inputs `rounded-lg` (10px) at `h-10`; cards/panels `rounded-2xl`; one soft hover ring (`hover:ring-4 ring-border-subtle`) and `focus-visible:border-border-emphasis`; shadows minimal (`shadow-xs` cards, `shadow-xl` overlays).
- **Typography:** Inter (UI) + one open display face for headings (no Cal Sans); Geist Mono-class monospace for hashes, IDs, timestamps, enum tokens; `2xs` (0.625rem) dense-label size; `tabular-nums` on every numeric; prose column ≤72ch, line-height ≥1.6.

### 9.4 Component inventory per surface

**Run permalink (zero-JS SSR register)** — every component renders as static, focus-reachable markup:

- Verdict strip: status treatments from the §5 matrix via Badge-style chips (`success`/`warning`/`error`/`neutral` recipes, Tremor semantics) + icon + text label (never color alone).
- Fact table: Badge class-chips, `data-fact-id` citation chips rendered as focusable `<button>`-free markup — details/summary or title-attribute tooltips that also appear on focus.
- Events timeline: semantic list with `TIME_RELATION` badges.
- Hypothesis cards: card pattern with UNPROVEN chips and supporting/contradictory/alternative links.
- SOURCE TEXT blocks: labeled, distinct background/border/typography (§4.7).
- Banners: REPLAY/DEMO — static `role="note"` landmarks, violet/`attention` treatments per §4.8.
- Reasoning-step collapse on permalinks, where desired, uses native `<details>`/`<summary>` (zero JS) rather than Radix Accordion.

**Runs index (island register)** — shadcn/ui, hydrated from SSR props:

- `Command` (cmdk) command menu: jump between runs, steps, targets; keyboard-first, mounted via Dialog.
- `Sheet` (Radix Dialog side panel): run/evidence detail previews without leaving the index — dub's reading-heavy detail-panel pattern; fade-in-blur panel transition, `prefers-reduced-motion` fallback to plain fade.
- Radix Accordion with `--radix-accordion-content-height` animation for reasoning-step collapse inside Sheet panels.
- `Tabs` for step detail vs evidence-source legend; filter-select + multi-value-input for status triage, filter state serialized to search params (shareable URLs).
- Tracker-style run timeline strip as the index's signature row (SPEC-UIUX §14): **baseline strip = one block per published run-level state** (mode, lifecycle, sufficiency verdict, narration status, delivery status — all in served artifacts); per-stage blocks with durations render **only if** the §17 `stage_timeline` projection amendment lands (publisher-computed; never derived client-side). Inverted-chrome HoverCard tooltips (state name + published token), `hoverEffect` on.
- Delta badges only where a published pair exists (delivery transitions, replay-vs-original timestamps) — there are no per-step scores in the evidence model, so no per-step score deltas (SPEC-UIUX §14).
- EmptyState pattern for zero-run and filtered-to-nothing states; Skeleton placeholders shaped like the real rows.

### 9.5 Motion conventions

One easing, transform/opacity only: `cubic-bezier(0.16, 1, 0.3, 1)` (ease-out-expo). Named set via `tw-animate-css` + keyframes: `scale-in 0.2s` (dialogs), `fade-in 0.2s`, `fade-in-blur 0.5s` (panel/page entrances), `slide-*-fade 0.4s` with 2px offsets (tooltips/popovers — micro-motion, never 8px+), sheet slide in/out 0.2s, accordion 300ms on the Radix height var, `spinner`/`blink` loading. **Never `transition: all`.** Every animation carries a `@media (prefers-reduced-motion: reduce)` fallback to opacity-only or none; motion is never required for comprehension (§6).

### 9.6 Anti-slop floor (binding, all surfaces)

Token-only colors and fonts; one primary button style (the inversion pair); capped content container; no card-in-card; no gradients as decoration; no tracked-caps labels; no invented metrics; designed loading/empty/error states for every list and panel; `:focus-visible` indicators everywhere (≥3:1); WCAG AA contrast in light **and** dark; `prefers-reduced-motion` respected; Lucide icons only.

### 9.7 CSP preservation rules

1. Evidence permalinks compile to zero `<script>` tags; a build check fails on any script emitted for `/runs/{id}` routes.
2. Island routes emit only bundled first-party scripts from `script-src 'self'`; the sole inline script permitted is Astro's own island-runtime bootstrap, hash-pinned via Astro `security.csp` (§3 — if the meta carries the hashes, the island response header omits `script-src`); no application-authored inline scripts (`is:inline` forbidden, no React function-form actions), no inline handlers, no third-party origins.
3. No island performs network I/O (§9.1 rule 1) — `connect-src 'none'` is asserted by CI scanning client bundles for `fetch`/`XMLHttpRequest`/`WebSocket`/`EventSource` and by policy header.
4. Fonts self-hosted same-origin under `font-src 'self'` (§3 matrix, amended at G0, 2026-12-04); images limited to official unmodified brand assets, same-origin (`img-src 'self'`).
5. Styles ship as external files (`build.inlineStylesheets: 'never'` — Astro's default of inlining component stylesheets into `<style>` elements would break `style-src 'self'` on permalinks). Runtime injection is split by register: on island routes, runtime inline `style=` **attributes** are allowed and expected (Radix popper `--radix-*` positioning, RemoveScroll body padding) and the route serves `style-src 'self' 'unsafe-inline'`; runtime `<style>` **element** injection is forbidden on every route (shadcn `ChartStyle`-style scoped injection is not used — no runtime charts), so `ChartStyle` stays excluded. Permalink routes allow neither form and serve `style-src 'self'`.

## 10. Test strategy

- **Artifact-driven snapshots:** render every fixture run bundle from the SPEC-BE §20 matrix (fresh, quiet, missing-news, every failure status, replay, demo profile) and assert the status-appropriate matrix of §5 — especially: failure states render **no** explanatory note; quiet ticks render **zero** hypothesis cards; replay views always render the banner.
- **Hash fidelity:** for every rendered number, `data-fact-id` resolves in the graph and the rendered string equals the graph's decimal string, byte-for-byte (catches accidental client formatting).
- **Banner invariants:** `mode=REPLAY` ⇒ banner present with original + replay timestamps; demo profile ⇒ badge present; production run ⇒ neither. Assert absence as well as presence.
- **Delivery row invariants:** quiet-tick and replay fixtures render `NOT_SENT` and never `SENT`; a `FAILED` delivery never changes the rendered verdict, lifecycle, or note body; the row contains no causal language (same forbidden-template scan as note text); regenerating `delivery.json` after delivery transitions never invalidates the manifest hash chain.
- **Attribution injection:** attribution strings originate from the manifest; tampering the manifest attribution changes the render (proves single source of truth); FE templates contain no attribution literals.
- **CSP enforcement:** build output contains no application-authored inline scripts/handlers (the only inline script permitted anywhere is Astro's island-runtime bootstrap on island routes, hash-pinned per §3); automated check that `connect-src` targets are unreachable (no client fetches compiled in). Route-level render assertions: `/runs/{id}` and print routes emit **zero** `<script>` tags, **zero** `<style>` elements, and **zero** `style=` attributes; island routes (runs-index/workspace) may contain `style=` attributes (Radix popper/remove-scroll) and emit only Astro's island-runtime bootstrap inline — CI asserts every inline script on an island page is that bootstrap and its hash matches the Astro `security.csp` meta hash list — with **zero** application-authored inline `<script>` tags and **zero** `<style>` elements; island routes contain only first-party bundles; client bundles are scanned for `fetch(`/`XMLHttpRequest`/`WebSocket`/`EventSource` and fail on any hit; shared components render byte-identical markup with and without hydration (`client:ignored` check, §9.1 rule 2).
- **Accessibility:** automated axe run per fixture view (zero serious/critical); manual keyboard pass; contrast assertions on the status color matrix; banner/screen-reader text assertions.
- **Print:** smoke-render the PDF path for the judged note shape; verify citation permalinks and banner text lines survive.
