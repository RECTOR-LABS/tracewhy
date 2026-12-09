# TraceWhy reader-first implementation plan (two-layer reader)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rebuild TraceWhy's reading order per the APPROVED two-layer reader — the run permalink front door leads with a plain outcome and human sentences; hashes, enum codes, raw config and the acquisition log move one native-`<details>` click down; `/runs` shows plain one-liners; the print artifact renders disclosures open; the demo video is re-cut after the redesign.

**Architecture:** One pure vocabulary module (`src/components/evidence/status.ts`) derives every layer-1 sentence and label from the typed states the code already renders — no new state, no new data reads. A generic native `Disclosure.astro` gives the layer-2 pattern one anatomy. The run permalink's three-zone DOM keeps its zone order (only what leads changes); the print route server-renders the same DOM with disclosures `open`. The runs island composes its one-liners in the existing data layer (`data.ts`).

**Tech Stack:** Astro 6.4.8 SSR `.astro` server templates (zero-JS permalink register) · React 19 island (`/runs/` only) · Tailwind v4 token classes as shipped · Vitest 5 (unit/island/http projects) · Playwright 1.65.2 (axe suite) — all already pinned in `package.json`; **no new dependency**.

**Spec:** `docs/SPEC-UIUX.md` §1a "Reader-first hierarchy" (normative, of record) + §12 phrase-first microcopy + §3.2 judge path; `docs/PRD.md` §2 (two-layer reader) and §7 judge-path steps 1 and 8; `.long-tail-review/2026-12-09-two-layer-reader-design.md` (APPROVED authority — per-lane application, supersession list, acceptance); visual register: `git show docs/design-register-plan:design.md` (read-only reference for anatomy vocabulary — §6.14 native disclosure). This plan supersedes the reader-order lines of `docs/plans/2026-12-04-tracewhy-implementation-plan.md` (Tasks 49/53 component copy, §12 enum-first phrase pairs); its phases, batch boundaries, gate ledger, verification matrix (Task 55) and harness conventions still apply by reference.

## Of-record decisions this plan carries

| Decision | Value |
|---|---|
| Visual register | **Out of scope.** The linear register (`docs/design-register-plan` branch, @dc4d37b) is not merged; components keep the shipped token classes. Nothing here depends on it landing. The T57/T58 black/white mark set is **superseded-of-record if linear proceeds — do not build it** |
| Dark-theme axe ruling | **Include a dark-theme axe scan (Task 7, P1 hardening).** Dark is the shipped default (`:root` tokens; light only under the media query), the anti-slop floor requires AA in both modes, and Playwright's default `colorScheme: 'light'` means today's 14 axe tests exercise only the light pair. Cost is one `test.use({ colorScheme: 'dark' })` describe over the existing views list |
| Parked (RECTOR-gated, do **not** block) | og origin `tracewhy.rectorspace.com` vs `tracewhy.vercel.app` — unchanged by this plan; stays with RECTOR |
| Judge path | Step 1: config **summary line visible**, full config + `config_hash` inside the disclosure the judge opens on camera. Step 8 still **ends on raw hashes**: the path *opens* the provenance disclosure, one click, on camera. Both beats are native `<details>` — camera-executable |
| The §5 "legend" | No separate legend component exists in `src/` (verified 2026-12-09): the labeled pills/chips rendered by `status.ts` **are** the legend, and they stay at layer 1 relabeled — nothing to move or build |
| Deadline | Hackathon freeze 2026-12-12. P0+P1 are one day of execution; P2 recording is controller-scheduled after the redesign deploys |

## Global Constraints

Copied verbatim from the docs of record; every task implicitly includes them.

- **Zero-JS register:** evidence permalinks and print ship zero client JavaScript — native `<details>` only, no `<script>`, no `<style>`, no `style=` attributes; the CSP matrix is unchanged (SPEC-FE §3 as amended; media-src for the demo blob host already merged).
- **No new data reads to feed layer 1.** Every layer-1 string derives from inputs the components already receive (`run`, `manifest`, `graph`, `note`, `delivery`, index projection). The strip/timeline discipline holds: rendered values exist in served artifacts; **no render-time derivation** — therefore no relative "… ago" times; the freshness line renders the exact `as_of`/`published_at` value under a plain "Checked" label.
- **Typed states are the source.** `SPEC-BE.md` untouched. Enum unions are imported from `src/lib/entities.ts` (`TerminalFailure`, `SufficiencyVerdict`, `NarrationStatus`, `MissingDataCode`, `TimeRelation`, `CoverageState`, `HypothesisType`, `ObservationClass`) and `TERMINAL_FAILURES` from `status.ts` — vocabulary tables must be exhaustive over exactly these unions (pinned by test).
- **Honesty doctrine:** no softened failure, no fabricated number; synthetic labels and `REPLAY` / `DEMO SCHEDULE` banners stay visible at layer 1 and are never dismissible; attribution stays wherever data shows; allowed-language table (SPEC-BE §12.6) and `STATUS_PHRASES` wording are verbatim; the causal-language rules apply to any new sentence.
- **Status is never color-only:** every state keeps icon + plain label + color.
- **Layer-1 exclusion scope (for the enum-scan tests):** the layer-1 containers' rendered **visible text**, excluding `<title>`, `title`/`aria-label` attributes, tooltip elements, and the honesty banners (`REPLAY`, `DEMO SCHEDULE`). Enum code strings render only inside disclosures or `title` text, verbatim.
- **`data-testid` contract:** existing test ids persist unless the element is removed by this plan (`strip-token`, `strip-config-hash` are removed); new ids are named in the tasks.
- **Anti-slop floor** (SPEC-FE §9.6) and the Task 55 verification matrix still apply; every UI task ends with `node /Users/rector/.agents/skills/hallmark/scripts/sloplint.mjs <changed src paths> --scope app --genre modern-minimal` → zero `FAIL`.
- **Test commands (exact):** `pnpm test` (Vitest: unit + island + http projects per `vitest.config.ts`) · `pnpm exec playwright test` (axe suite, boots the Task 55 harness on :4323) · `pnpm lint` · `pnpm typecheck` · `pnpm build`.
- **Commits:** Conventional Commits, one per task, English, no AI attribution of any kind. Execute on a worktree branch `feat/tracewhy-reader-first` off `main` @4ae5e53; never push `main` (its docs commits ride the lane's later merge). PR/boundary mechanics per old-plan Task 56.
- **Walk-window note:** the Long Tail lpverdict `prime-walk` does not constrain tracewhy builds, but keep heavy verification in the lane worktree as a matter of course.

## Review Focus

The five failure modes most likely to bite a person using TraceWhy, each pinned to its owning test (names quoted verbatim from the owning task):

1. **A judge on camera cannot open the provenance disclosure** (a styled `<summary>` that lost keyboard/focus behavior would break PRD §7 step 8's closing beat). Pinned by `tests/a11y/axe.test.ts > "the config, provenance and acquisition disclosures are keyboard-reachable"` (Task 4).
2. **An enum code leaks into layer-1 visible text** on a state the copy tables missed. Pinned by `tests/http/pages.test.ts > "no enum code string renders in the run permalink's layer-1 visible text"` (Task 4) and `src/components/index/index.test.tsx > "no enum code string renders in the runs-index rows' layer-1 visible text"` (Task 5).
3. **The printed citation loses its hashes** (a closed `<details>` cannot be opened by a print stylesheet). Pinned by `tests/http/pages.test.ts > "the print route renders every disclosure open with hashes intact"` (Task 6).
4. **A summary line claims more than the typed state allows** (e.g. a `REPLAY` + `NOT_SENT` entry misread as a quiet tick — the §22 delivery heuristic only holds for `LIVE`). Pinned by the exhaustive `outcomeSentence` table test (Task 1) and `runOneLiner` typed-state test (Task 5).
5. **A disclosure swallows honesty content** (attribution or a banner demoted behind a click). Pinned by `src/components/evidence/Provenance.test.ts > "the attribution strip renders outside the provenance disclosure"` (Task 4); banner assertions in `pages.test.ts` are untouched and must keep passing.

## The cut line

| Priority | Ships | Definition of done |
|---|---|---|
| **P0** | Run permalink front door: outcome sentence, plain pills, layer-2 disclosures (config, provenance, acquisition log, citation chips), telemetry (lag/p95) inside the disclosure, plain relabels across the evidence body | Tasks 1–4 + P0 gate; `pnpm test` + axe + `pnpm lint` + `pnpm typecheck` + `pnpm build` green |
| **P1** | `/runs` listing plain rows + config-hash reachability; print route disclosures open; embed verified; dark-theme axe scan | Tasks 5–7 + P1 gate; same commands green |
| **P2** | Demo video re-recorded on the redesigned UI, re-embedded | Task 8 (controller-run) |

A priority ships only complete: a half-edited surface never ships.

---

### Task 1: Reader vocabulary — labels, source labels, outcome sentences (`status.ts`)

**Files:**
- Modify: `src/components/evidence/status.ts` (append below `STATUS_PHRASES`, line 83)
- Test: `src/components/evidence/status.test.ts` (append a new describe; existing suites untouched in this task)

**Interfaces:**
- Produces: `READER_LABELS: Record<string, string>` — plain layer-1 label per enum code, exhaustive over `ObservationClass.options`, `MissingDataCode.options`, `TimeRelation.options`, `CoverageState.options`, `HypothesisType.options` and `'FULL'` (the only value `MoveInterval.candle_coverage_status` takes today, `src/lib/classifier/move.ts:136`).
- Produces: `readerLabel(code: string): string` — `READER_LABELS[code] ?? code` (documented fallback: an unknown free-string value renders verbatim rather than hidden).
- Produces: `SOURCE_LABELS` + `sourceLabel(endpoint?: string, subject?: string): string` — closed citation-chip label; first substring hit wins: `/market_chart` → `CoinGecko price series`; `/news` → `CoinGecko news`; `/insights` → `CoinGecko insights`; `pools` → `GeckoTerminal pool`; `trades` → `GeckoTerminal trades`; fallback `subject ?? 'source detail'`.
- Produces: `STAGE_LABELS: Record<string, string>` — plain stage name per `RunStage.options` (`TRIGGERED` → `scheduled tick fired`; `RESOLVED` → `target resolved`; `ACQUIRED_BASE` → `market data acquired`; `MOVE_CLASSIFIED` → `move classified`; `ACQUIRED_WINDOW` → `trade window acquired`; `VERIFIED` → `on-chain state verified`; `CLASSIFIED` → `sufficiency classified`; `NARRATED` → `note composed`; `PUBLISHED` → `published`; `COMPLETED` → `completed`; `RECOVERING` → `recovering`), consumed by `RunTimelineStrip` tooltips/aria-labels in Task 2.
- Produces: `outcomeSentence(input: OutcomeInput): string` where `OutcomeInput = { lifecycle: 'RUNNING'|'SUCCEEDED'|'FAILED'; verdict: string | null; terminalFailure?: string; causeUnknown?: boolean; quiet: boolean; sourcesMissing?: boolean }` — the run front door's one-sentence outcome, exactly one sentence per typed state.

The exact copy (of record once this plan merges):

| Typed state | `outcomeSentence` |
|---|---|
| `FAILED` + `IDENTITY_MISMATCH` | `The run resolved a market that disagreed with the pre-registered target, so it stopped and published no explanatory note.` |
| `FAILED` + `POOL_UNSUPPORTED` | `The provider did not offer the pre-registered pool, so the run stopped and published no explanatory note.` |
| `FAILED` + `DEPENDENCY_UNAVAILABLE` | `The market data provider was unreachable, so this run published only a status record.` |
| `FAILED` + `STALE_DATA` | `The run's data was too stale to trust, so no explanatory note was published.` |
| `FAILED` + `COVERAGE_INSUFFICIENT` | `Candle coverage for the window was incomplete, so no explanatory note was published.` |
| `FAILED` + `THIN_LIQUIDITY` | `Pool liquidity sat below the configured floor, so no explanatory note was published.` |
| `FAILED` + `RPC_UNVERIFIED` | `This run could not verify its RPC evidence, so no note was published.` (the approved design doc's example, verbatim) |
| `FAILED` + `INTERNAL_ERROR` | `The run hit an internal error and published no explanatory note.` |
| `NOT_EVALUATED`, no failure | `This run ended without reaching a verdict, so no explanatory note was published.` |
| `INSUFFICIENT_EVIDENCE` | `This run could not gather enough required evidence, so it published a status note instead of an explanation.` |
| `CONTEXT_SUFFICIENT` + `quiet` | `No configured move was found in closed 15-minute candles — the run published a quiet baseline status.` (§12 allowed sentence + honest tail) |
| `CONTEXT_SUFFICIENT` + move | `A configured move was found — the note below states what changed, and leaves the cause explicitly unknown.` |
| `CONTEXT_SUFFICIENT` + move + `sourcesMissing` | the move sentence above + ` News and social sources were unavailable, and the note discloses it.` |
| `lifecycle: 'RUNNING'` | `Run in progress — nothing is published yet.` |

Wording ruling: failure sentences deny the **explanatory** note (a non-explanatory status note does publish on failures — PRD §7 step 6); the `RPC_UNVERIFIED` row keeps the approved example verbatim.

- [ ] **Step 1: Write the failing tests** in `status.test.ts`:
  - `READER_LABELS is exhaustive over the entity unions` — for each of the five `z.enum` unions plus `'FULL'`: every option has a non-empty label, and `Object.keys(READER_LABELS)` contains no key outside the unions. Same exhaustive assertion for `STAGE_LABELS` over `RunStage.options`.
  - `sourceLabel maps endpoints and falls back to subject` — the five substring rows plus fallback.
  - `outcomeSentence — one sentence per typed state` — loop all 8 `TERMINAL_FAILURES` (asserting the exact table strings), plus the `NOT_EVALUATED`, `INSUFFICIENT_EVIDENCE`, quiet, move, move+sourcesMissing and RUNNING rows; assert no sentence contains any enum token from `TERMINAL_FAILURES`/`SufficiencyVerdict.options`.
- [ ] **Step 2: Run** `pnpm vitest run src/components/evidence/status.test.ts` → FAIL (`READER_LABELS` not exported).
- [ ] **Step 3: Implement** the three exports in `status.ts` with the exact table values. No icon/chip changes in this task.
- [ ] **Step 4: Run** → PASS. Sloplint `src/components/evidence/status.ts` → zero FAIL.
- [ ] **Step 5: Commit** — `feat: reader vocabulary with outcome sentences and source labels`

### Task 2: Run-detail zone 1 — outcome sentence, plain pills, config disclosure

**Files:**
- Create: `src/components/evidence/Disclosure.astro`
- Modify: `src/components/evidence/VerdictStrip.astro:21-112` (derivation + markup), `src/components/evidence/ConfigPanel.astro` (whole body), `src/components/evidence/StatusPanel.astro:28-34` (headline line), `src/components/evidence/RunTimelineStrip.astro:21-26,44-62` (plain stage names), `src/components/evidence/RunEvidence.astro:158-179` (zone-status assembly)
- Test: `src/components/evidence/status.test.ts` (rewrite the retired VerdictStrip/StatusPanel assertions), `tests/http/pages.test.ts` (route-level additions)

**Interfaces:**
- Produces: `Disclosure.astro` props `{ label: string; testId: string; open?: boolean }` + default slot — one native `<details data-testid={testId} {...open && 'open'}>` whose `<summary>` renders `label` (compact density, token classes as shipped; §6.14 anatomy vocabulary).
- Produces: `VerdictStrip.astro` props **drop `configHashShort`** (breaking interface change — Task 4's RunEvidence call site is the only consumer; both change in this task): pills carry plain labels; enum tokens survive only in `title` attributes; `asOf` renders as `Checked {asOf}`.
- Produces: `ConfigPanel.astro` keeps its `config` prop; renders the summary sentence + the full `<dl>` (config_hash included) inside `<Disclosure label="Run configuration — full fields and config_hash" testId="config-disclosure">`.
- Produces: `RunEvidence.astro` renders `<p data-testid="outcome-sentence">{outcomeSentence(...)}</p>` as the first child of `zone-status`, inputs derived at lines 158-178 from `run`/`manifest`/`note`/`graph` only (`quiet = graph.moveInterval === null`, `causeUnknown = note.cause_unknown === 'CAUSE_UNKNOWN'`, `sourcesMissing = graph.sufficiency.missing_optional.length > 0`).
- Config summary line (visible, composed in `RunEvidence.astro` frontmatter where `schedule` already exists, lines 47-50): `Watching {coinId} on {dexFamily} ({network}); checked {schedule}.` — passed to `ConfigPanel` as new prop `summary: string`.

Strip markup of record: pill 1 = `statusClass(kind)` icon + plain label (`strip-label` persists); phrase line `strip-phrase` becomes the primary `STATUS_PHRASES` sentence (font/size classes of the old `strip-token`); enum token moves to the pill's `title` as `{token} — {phrase}`; the `CAUSE_UNKNOWN` chip renders `Cause unknown` with `title="CAUSE_UNKNOWN — the evidence does not support a defensible single cause"`; `strip-config-hash` is deleted (the hash lives in the config disclosure and the provenance footer — SPEC-UIUX §1).

Run-timeline strip (stays at layer 1, relabeled — SPEC-UIUX §14 "the first thing a judge sees"): `RunTimelineStrip` renders `STAGE_LABELS[state.dim] ?? state.dim` in the tooltip text and `aria-label` (`data-dim`/`data-token` attributes unchanged); `TOKEN_LABEL` state labels stay as shipped.

- [ ] **Step 1 (RED):** rewrite the retired assertions **once**, here:
  - `all 8 TerminalFailure strips render the plain label + phrase with the enum only in the title` — for each `TERMINAL_FAILURES` token: `data-testid="strip-label"` present, `STATUS_PHRASES[token]` present, token absent from stripped visible text, present in a `title="…{token}…"` attribute.
  - quiet / `INSUFFICIENT_EVIDENCE` / `CAUSE_UNKNOWN` cases — same shape (enum in `title` only; cause chip reads `Cause unknown`).
  - `the strip no longer carries the config hash` — `9f2ac1d4` absent from `VerdictStrip` render; `strip-config-hash` absent.
  - `renders the freshness line as Checked {as_of}` — `Checked 2026-12-08T12:00:00Z` present.
  - `timeline strip tooltips and aria-labels read plain stage names` — with a `TRIGGERED` fixture state: `aria-label="scheduled tick fired: succeeded"` present and the raw `TRIGGERED` absent from tooltip/aria text (`data-dim="TRIGGERED"` unchanged).
  - `StatusPanel leads with the plain phrase and carries the enum in a title` — for each `TERMINAL_FAILURES`: `STATUS_PHRASES[token]` renders in the headline position (`panel-phrase` test id gone, plain phrase first), token absent from visible text; the no-note sentence, expected/observed and causal-language assertions are **kept as-is**.
  - `pages.test.ts > the outcome sentence renders above the verdict strip on every fixture view` — for the move/quiet/failure/replay/demo fixtures: `data-testid="outcome-sentence"` precedes `data-testid="verdict-strip"` in DOM order, and its text equals `outcomeSentence(...)` for that fixture's typed state.
  - `pages.test.ts > the config summary is visible with the full config and config_hash inside the disclosure` — `Watching jupiter-exchange-solana` (or the fixture coin id) visible; `config_hash` absent from `zone-status` visible text and present inside `data-testid="config-disclosure"` (the provenance footer's hash copy is untouched here — Task 4 moves it into the provenance disclosure; SPEC-UIUX §1 keeps it there permanently); the `<details>` is closed by default (no `open` attribute) on the permalink route.
- [ ] **Step 2: Run** `pnpm vitest run src/components/evidence/status.test.ts tests/http/pages.test.ts` → FAIL on the new/rewritten assertions (component still renders enum-first).
- [ ] **Step 3 (GREEN):** implement `Disclosure.astro`, then rework `VerdictStrip`/`ConfigPanel`/`StatusPanel`/`RunEvidence` per the markup of record. Keep the §5 tone mapping and all chip classes as shipped.
- [ ] **Step 4: Run** the two files → PASS. Sloplint the changed paths → zero FAIL.
- [ ] **Step 5: Commit** — `feat: run-detail zone 1 leads with the plain outcome; config and failure enums demote to layer 2`

### Task 3: Evidence-body relabels + acquisition-log disclosure + citation-chip closed label

**Files:**
- Modify: `src/components/evidence/FactTable.astro:46-49` (class badge), `src/components/evidence/CitationChip.astro:19-24` (summary), `src/components/evidence/MissingDataChips.astro:33-42` (chip label), `src/components/evidence/EventsTimeline.astro:23-34,56-63` (badge label), `src/components/evidence/CoveragePanel.astro:80-82,100-102,112-116` (status + hypothesis chips), `src/components/evidence/HypothesisCards.astro` (type label), `src/components/evidence/AcquisitionLog.astro:28-29` (wrap in disclosure), `src/components/evidence/RunEvidence.astro` (AcquisitionLog call site)
- Test: `src/components/evidence/FactTable.test.ts` (rewrite CitationChip + AcquisitionLog sections once), `src/components/evidence/Events.test.ts` (badge-label assertions)

**Interfaces:**
- Consumes: `readerLabel`, `sourceLabel` (Task 1).
- Produces: `CitationChip.astro` props **unchanged**; closed summary reads `{sourceLabel(endpoint, subject)}` (mono → sans classes), full hash + endpoint stay inside the disclosure, `aria-label` keeps today's full name (accessibility unaffected, and excluded from the enum-scan scope).
- Produces: AcquisitionLog renders inside `<Disclosure label="Acquisition log — calls, freshness and retries" testId="acquisition-disclosure">`; its table/lag chips are unchanged inside.
- Every chip/badge listed above renders `readerLabel(code)` visibly with the raw code moved to `title`; `UNPROVEN` and the honesty sentences stay verbatim.

- [ ] **Step 1 (RED):** rewrite once in `FactTable.test.ts`:
  - `the closed citation chip reads a short source label, not a raw hash` — summary text contains `CoinGecko price series` (endpoint fixture) and does **not** contain `raw hash`; the full hash renders inside the `<details>`; `aria-label` assertion kept verbatim.
  - `the acquisition log renders inside its disclosure` — content rows present, wrapped by `data-testid="acquisition-disclosure"`, closed by default; existing lag/row assertions kept.
  - `fact-class badges and missing-data chips render reader labels with the code in title` — `MARKET_OBSERVATION`/`NOT_RETURNED` fixtures show their plain labels, codes only in `title`.
  - In `Events.test.ts`: `time-relation badges render plain labels with the code in title` (`BEFORE_MOVE` → `before the move`); the cannot-explain marker assertion kept.
- [ ] **Step 2: Run** `pnpm vitest run src/components/evidence/FactTable.test.ts src/components/evidence/Events.test.ts` → FAIL.
- [ ] **Step 3 (GREEN):** implement the relabels + the two disclosure wraps.
- [ ] **Step 4: Run** → PASS. Sloplint changed paths → zero FAIL.
- [ ] **Step 5: Commit** — `feat: evidence body reads plain labels; acquisition log and raw hashes demote to disclosures`

### Task 4: Provenance disclosure + per-front-door enum scan + disclosure keyboard reachability

**Files:**
- Modify: `src/components/evidence/ProvenanceFooter.astro:65-172` (hash dl + chain/versions → disclosure; attribution strip stays outside), `src/components/evidence/RunEvidence.astro` (pass `disclosuresOpen`)
- Create: `tests/reader/layer1.ts`
- Test: `src/components/evidence/Provenance.test.ts` (rewrite once), `tests/http/pages.test.ts` (enum scan), `tests/a11y/axe.test.ts` (keyboard reachability)

**Interfaces:**
- Produces: `ProvenanceFooter.astro` props unchanged; inside `zone-provenance` it renders `<Disclosure label="Provenance — hashes and publication chain" testId="provenance-disclosure" open={disclosuresOpen}>` wrapping the hash dl, model/prompt versions, publication timestamp, chain fields and validation-report link; the attribution strip (`pf-attribution-strip`) renders **outside** the disclosure, always visible.
- Produces: `RunEvidence.astro` new prop `disclosuresOpen?: boolean` (default `false`) — forwarded to ConfigPanel/ProvenanceFooter/AcquisitionLog disclosures; the permalink route passes nothing, the print route (Task 6) passes `true`.
- Produces: `tests/reader/layer1.ts` — `layer1VisibleText(html: string): string`: removes `<title>…</title>`, every `<details>…</details>` subtree, elements with `role="tooltip"`, elements whose `data-testid` starts with `banner-`, then strips all tags and attributes → visible text. Plus `ENUM_TOKENS: string[]` — the union of all entity enums from `src/lib/entities.ts` + `TERMINAL_FAILURES`.
- Judge-path beat: PRD §7 step 8 ends on raw hashes **by opening** `provenance-disclosure` — one click, on camera (verified in Task 8's storyboard step).

- [ ] **Step 1 (RED):**
  - Rewrite once in `Provenance.test.ts`: `hashes render inside the provenance disclosure, closed by default with the recorded label` (assert the four short forms + full hashes + config hash inside the disclosure; closed label text verbatim; `pf-*` test ids unchanged); `the attribution strip renders outside the provenance disclosure` (attribution text present in `layer1VisibleText` of the footer render); the tampering/attribution-source/chain/versions assertion bodies stay, re-scoped inside the disclosure.
  - Add to `pages.test.ts`: `no enum code string renders in the run permalink's layer-1 visible text` — loop the move/quiet/failure/replay/demo fixtures: `layer1VisibleText(pageHtml)` contains no token from `ENUM_TOKENS`.
  - Add to `axe.test.ts`: `the config, provenance and acquisition disclosures are keyboard-reachable` — on the move fixture: focus each `summary`, `Enter` toggles `open` (same pattern as the existing citation-chip test).
- [ ] **Step 2: Run** `pnpm vitest run src/components/evidence/Provenance.test.ts tests/http/pages.test.ts` → FAIL (hashes still visible at layer 1).
- [ ] **Step 3 (GREEN):** implement the disclosure wrap + `disclosuresOpen` threading + the scan helper.
- [ ] **Step 4: Run** → PASS, then `pnpm exec playwright test` → PASS (axe matrix unchanged, plus the new reachability test).
- [ ] **Step 5: Commit** — `feat: provenance demotes to a native disclosure; layer-1 enum scan pins the front door`

**P0 gate (end of Task 4):** `pnpm test`, `pnpm exec playwright test`, `pnpm lint`, `pnpm typecheck`, `pnpm build` — all green. The run permalink is the redesigned front door; `/runs` and print still render today's layout. Shipping here is a complete priority.

### Task 5: `/runs` listing — plain one-liners, plain labels, config-hash reachability

**Files:**
- Modify: `src/components/index/data.ts` (append `runOneLiner`), `src/components/index/RunsIndexIsland.tsx:169-260` (row badge/verdict line; sheet description + sources tab — the island already imports `data.ts`, so it calls `runOneLiner(run)` directly; no props change)
- Test: `src/components/index/index.test.tsx` (rewrite the row assertions once; append the island enum scan + one-liner tests)

**Interfaces:**
- Consumes: `STATUS_PHRASES`-equivalent phrasing via a **local** plain-phrase table (the island project must not import `.astro`-coupled modules; `data.ts` gains `PLAIN_PHRASES` for the codes the index can show, exhaustive over `TerminalFailure.options`).
- Produces: `runOneLiner(entry: RunsIndexEntry): string` — one plain line per run from the entry's existing fields only:
  - `RUNNING` → `Run in progress.`
  - `FAILED` + `terminal_failure` → `Failed — {PLAIN_PHRASES[code]}.`
  - `FAILED` without code → `Failed — stopped before publishing a note.`
  - `SUCCEEDED` + `NOT_EVALUATED` → `Stopped before a verdict — no explanatory note.`
  - `SUCCEEDED` + `INSUFFICIENT_EVIDENCE` → `Insufficient evidence — status note only.`
  - `SUCCEEDED` + `CONTEXT_SUFFICIENT` + mode `LIVE` + delivery `NOT_SENT` → `Quiet tick — no configured move; baseline published.` (sound by the §22 delivery rule: pushes fire only on move/failure runs, so a LIVE sufficient run that never qualified for a push is quiet)
  - `SUCCEEDED` + `CONTEXT_SUFFICIENT` otherwise → `Configured move found — evidence note published; the cause is left open.`
  - `mode: 'REPLAY'` prefixes `Replay — recorded evidence, not live. ` before every non-RUNNING line (a replay never reads as quiet).
- Row markup of record: lifecycle `Badge` renders plain (`succeeded`/`failed`/`running` with code in `title`); the `verdict: {enum}` line is replaced by the one-liner; the sheet's `SheetDescription` drops `config {hash}` (hash short forms live in the sheet's `Evidence sources` tab, which gains a `config:` line beside graph/note) — the sheet preview is the disclosure/link for the config-hash column (SPEC-UIUX §9).

- [ ] **Step 1 (RED):** rewrite once + append in `index.test.tsx`:
  - `runOneLiner — one plain line per typed state` (all rows above, including the REPLAY+NOT_SENT case asserting it does **not** read quiet).
  - rewritten row test: `rows lead with the plain one-liner; lifecycle and verdict enums survive only in title` (RTL visible text of a rendered row contains the one-liner and no `CONTEXT_SUFFICIENT`/`SUCCEEDED` token).
  - appended: `no enum code string renders in the runs-index rows' layer-1 visible text` — render the full fixture set, run `layer1VisibleText` over the island container, assert no `ENUM_TOKENS` hit (sheet closed).
- [ ] **Step 2: Run** `pnpm vitest run src/components/index/index.test.tsx` (island project) → FAIL.
- [ ] **Step 3 (GREEN):** implement `runOneLiner` + row/sheet changes.
- [ ] **Step 4: Run** → PASS. Sloplint `src/components/index` → zero FAIL.
- [ ] **Step 5: Commit** — `feat: runs index reads plain one-liners with enums in the detail`

### Task 6: Print route renders disclosures open; embed verified

**Files:**
- Modify: `src/pages/runs/[runId]/print.astro:75-85` (`<RunEvidence … disclosuresOpen />`)
- Test: `tests/http/pages.test.ts`

**Interfaces:**
- Consumes: `RunEvidence.astro` `disclosuresOpen` (Task 4).
- Produces: the print route server-renders config, provenance, acquisition-log and citation-chip disclosures with the `open` attribute — SPEC-FE §7's "citation permalinks leave with hashes intact" survives without client JS.

- [ ] **Step 1 (RED):** add `the print route renders every disclosure open with hashes intact` — on the move-fixture `/print` route: `config-disclosure`, `provenance-disclosure`, `acquisition-disclosure` each carry `open`; the full run/graph/note/config hashes present in the HTML; the full raw hash of a citation chip present; zero `<script>`/`<style>`/`style=` (existing assertions kept).
- [ ] **Step 2: Run** `pnpm vitest run tests/http/pages.test.ts` → FAIL (print renders disclosures closed).
- [ ] **Step 3 (GREEN):** pass `disclosuresOpen` on the print route.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Verify the embed (no code change):** `pnpm build:test && pnpm start` → `curl -s localhost:4323/runs/ | grep -c "demo/tracewhy-demo.mp4"` → 1; the `<video>` and its media-src CSP host are untouched (Task 8 only swaps the URL). Commit — `feat: print route renders the reading surface with disclosures open`

### Task 7: Dark-theme axe scan (the recorded ruling)

**Files:**
- Modify: `tests/a11y/axe.test.ts` (append a describe; existing 14 tests untouched)

**Interfaces:**
- Consumes: the existing `scan()` helper and views list.

- [ ] **Step 1 (RED):** append `test.describe('dark theme scan — the default register', () => { test.use({ colorScheme: 'dark' }); … })` repeating the zero serious/critical scan over the same 10 views. Run `pnpm exec playwright test` → the new tests FAIL if any dark-only contrast/structure violation exists (fix forward if the product has one; the plan expects zero — both token blocks already pin AA).
- [ ] **Step 2 (GREEN):** suite green: 14 existing + 10 dark tests.
- [ ] **Step 3: Commit** — `test: axe scans the dark default theme as well as light`

**P1 gate:** all five commands green. P0+P1 shipped = the full reading-surface redesign.

### Task 8 (controller-run): re-record the demo video on the redesigned UI

**Files:**
- Modify: `src/pages/runs/index.astro:23-31` (video `src` + duration caption)

**Interfaces:**
- Consumes: the deployed P0+P1 build; the amended storyboard (SPEC-UIUX §11) with the re-anchored judge path.

- [ ] **Step 1: Record per the amended storyboard:** judge-path step 1 shows the visible config summary and opens the config disclosure on camera; step 8 ends on raw hashes **by opening the provenance disclosure** (the beat stays executable — that is why the disclosures are native `<details>`); every other scene anchors on the plain layer. Target ≈ 139 s cut (today's runtime), scenes 2:30–3:00's negative/AI-agent proof kept intact.
- [ ] **Step 2: Upload** to the same public blob store (`demo/` path), then update the `src` URL and the caption (`Demo recording · {new duration}`).
- [ ] **Step 3: Verify:** `pnpm build:test && pnpm start` → the video URL fetches with 206/200 under the served CSP (media-src host unchanged); axe suite still green.
- [ ] **Step 4: Commit** — `feat: re-record the demo on the reader-first surface and re-embed it`

---

## Retired-line test rewrites (owned by this plan, each exactly once)

| Test of record | Retired spec line it pinned | Rewritten in |
|---|---|---|
| `status.test.ts` VerdictStrip cases (`expect(html).toContain(token)`) | §12 enum-first label pairs | Task 2 |
| `status.test.ts > renders the as_of timestamp and config hash short form` | §1 config hash in the verdict strip | Task 2 |
| `status.test.ts` StatusPanel token-first assertions | §5/§12 enum-first panel | Task 2 |
| `FactTable.test.ts > CitationChip — names "…raw hash 3f9a…"` | closed chip reading a raw hash | Task 3 |
| `FactTable.test.ts` AcquisitionLog section (visible log) | acquisition log at layer 1 | Task 3 |
| `Provenance.test.ts` hash-ids suites (visible hashes) | provenance hashes visible at layer 1 | Task 4 |
| `index.test.tsx` row assertions (enum verdict line / lifecycle badge) | §9 runs-index enum rendering | Task 5 |

No other document or test rewrites these lines.
