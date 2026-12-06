# G0 — Design approval (RECTOR)

**Decision: APPROVED.** The TraceWhy design is ratified for implementation (DESIGN-ADR open decision 1 — "Approve as specified; Day-1 gates follow before code").

**Decision timestamp:** 2026-12-04T18:27:28Z (the controller's ask log stamps UTC; machine-local zone is Asia/Jakarta, UTC+7, and a `date`/`date -u` check confirms ledger values are UTC).

The controller relayed RECTOR's answer (ask reference dated 2026-12-05, itself an error in the relay text — see correction note): "G0 APPROVED (B.4, 2026-12-05): open decisions 2/4/7/9 as preselected in the plan; CSP font-src 'self' docs-of-record amendment RATIFIED — apply the SPEC-FE §3 amendment per Task 1's steps; LLM default Anthropic claude-haiku-4-5 ≤ $0.02/run pre-ratified pending Task 16/G9 live-price confirmation." [Correction: the relay text's "2026-12-05" self-date was erroneous; the authoritative answer instant is the ask-log UTC stamp above, 2026-12-04T18:27:28Z.]

No override was made: every open decision below stands at its recommended default as preselected in the plan.

## Ratified defaults

### Open decision 2 — JUP target, pool, cadence, demo profile, thresholds (ADR-5)

Ratified as preselected: the pre-registered target stands — coin `jupiter-exchange-solana` → mint `JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN` → Meteora DLMM pool `C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg` (network `solana`, dex_family `meteora_dlmm`); every 15 minutes at :00/:15/:30/:45 UTC (`0,15,30,45 * * * *`); 60-second labeled demo profile; move thresholds `acute_pct: 3`, `large_pct: 8`. The ADR default "Ratify as pre-registered; re-verify at G1–G6 before code" stands unchanged.

### Open decision 4 — Replay window selection (SPEC-BE §5, G8)

Ratified as preselected: one `CONTEXT_SUFFICIENT` movement + one quiet tick + available stale/truncated/failed windows, selected from **live runs only**.

### Open decision 7 — Raw licensed-data retention + public excerpt policy (SPEC-BE §15, §19)

Ratified as preselected: private raw bodies retained ≥ judging + 90 days; public surface = hashes/metadata/short excerpts/source links; `MAX_EXCERPT_CHARS = 200`.

### Open decision 9 — WebSocket supplement adoption (ADR-2, G12)

Ratified as preselected: default **reject** unless G12 shows a clear measured latency benefit.

### CSP `font-src 'self'` amendment (Spec conflicts ruled — docs of record)

**RATIFIED.** `font-src 'self'` is added to **both** registers of the SPEC-FE §3 CSP baseline matrix (the island register inherits it through "same policy except `style-src 'self' 'unsafe-inline'`"), applied to `docs/SPEC-FE.md` §3 and the §9.1 rule 4 / §9.7 rule 4 restatements in the same commit as this record. Rationale: the original §3 matrix omitted `font-src`; under `default-src 'none'` that omission blocked the self-hosted webfonts SPEC-FE §9.1 rule 4 requires — the sections contradicted each other, and this amendment is the only workable reading. Had RECTOR rejected it, the font stack would ship system-fallback only and Task 41 would drop the `font-src` token work; with ratification the self-hosted @fontsource stack ships under `font-src 'self'`.

### Rider (ADR-6 / open decision 3 — pre-ratification, not final)

Per the same G0 answer, the LLM default is **pre-ratified** pending Task 16's G9 live-price confirmation: Anthropic **claude-haiku-4-5**, structured output via forced tool, `NARRATOR_COST_CAP_USD = 0.02`. Decision 3 itself remains open until G9 evidence (feasibility + measured cost) confirms it; G9 failure ⇒ provider change or no-go (ADR-6).

## Provenance

- Ruling relay: RECTOR's G0 answer to the Stage B.4 ask, quoted verbatim in the header above (the ask thread is ledgered outside this repo; the quote above is the record).
- Plan of record: `docs/plans/2026-12-04-tracewhy-implementation-plan.md` — Task 1 (RECTOR-gated), Global Constraints CSP matrix ("verbatim, as amended"), Spec conflicts ruled table (the `font-src` amendment row).
- ADR defaults: `docs/DESIGN-ADR.md` — "Open RECTOR decisions" table (decisions 2, 4, 7, 9), ADR-5, ADR-6.
- Docs of record amended in this commit: `docs/SPEC-FE.md` §3 (CSP-locked bullet), §9.1 rule 4, §9.7 rule 4.
