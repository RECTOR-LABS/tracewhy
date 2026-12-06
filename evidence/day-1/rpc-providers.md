# RPC providers — two independent read-only Solana endpoints (Day-1 record)

**Recorded:** 2026-12-05. **Status:** RECTOR-gated selection closed by RECTOR ruling, 2026-12-05 (no URLs, no keys recorded in this file by design).

## Selection (RECTOR ruling, 2026-12-05)

- **Primary — Helius:** read-only Solana JSON-RPC, free tier.
- **Fallback — QuickNode:** read-only Solana JSON-RPC, free tier.

Independent providers — separate operators, infrastructure, and rate-limit pools, so one provider degrading does not implicate the other. Both come from the plan's candidate list (Helius free, QuickNode free, dRPC free, Ankr public); dRPC and Ankr were not selected.

The Task 11 dispatch carried an auth-placement preference for header/query-param providers over path-embedded keys, because `redactUrl` did not mask path segments. RECTOR's ruling supersedes the preference (it guides, the ruling decides), and the gap it flagged is closed in-task — see "In-task ledger" below.

## Env names (read by the Task 27 verifier and gates G4/G5/G11)

- `SOLANA_RPC_PRIMARY_URL` — Helius endpoint.
- `SOLANA_RPC_FALLBACK_URL` — QuickNode endpoint.

Both names were verified present in the tracewhy secret env on 2026-12-05 by count only (`grep -c '^SOLANA_RPC_PRIMARY_URL='` → 1, same for the fallback name); values were never read, printed, or recorded. The controller syncs both names to Vercel as sensitive variables at the next boundary. Both endpoint URLs are credential-bearing (documented placements: Helius a credential query parameter; QuickNode a path-embedded access token) and are handled like API keys everywhere — secrets only in backend env/secret storage, redacted in every recorded or logged string (SPEC-BE §Security).

## Method coverage claim

Both providers claim the plan's required read-only methods, each called at the `finalized` commitment level (Global Constraints: all RPC reads at `finalized`):

- `getSlot`
- `getMultipleAccounts`
- `getAccountInfo`
- `getTokenSupply`
- `getSignaturesForAddress`

This is a documentation-based coverage claim, not a live probe: every Task 11 step ran offline. Gates G4/G5/G11 and the Task 27 verifier prove the claim against the configured endpoints at their own run time. Free tiers apply; a proven method, commitment, or rate-limit gap stops the lane and goes to RECTOR — never an automatic upgrade. Runtime-forbidden constraints bind both endpoints: no airdrop, transaction, simulation, or signing calls; `getTokenLargestAccounts` never used.

## Terms basis (inherited from Task 8)

`evidence/day-1/g10-licensing.json` (checked 2026-12-05T01:33:03Z) records candidate RPC terms verified HTTP 200 with content probes for Helius, QuickNode, and Ankr; dRPC's terms page was unreachable from this environment (recorded as informational, with a note that picking it would need a different network path). The selected pair inherits a fully verified terms basis.

## In-task ledger: path-credential redaction

The Task 2 review flagged that `redactUrl` masked userinfo and query credentials but not path segments, and the Task 11 dispatch carried the rule: if a path-keyed provider is chosen, extend `redactUrl` in-task and ledger it. QuickNode — the chosen fallback — is path-keyed, so `scripts/gate/lib.mjs` `redactUrl` now masks a token-shaped final path segment (16+ URL-safe characters, no dot; version segments like `/v1` and file names like `graph.json` are never masked), covered by tests in `scripts/gate/lib.test.mjs` (commit `26fa0ef`, "fix: mask path-embedded credentials in redactUrl").

This fix covers the gate library only: `scripts/gate/lib.mjs` is runtime-import-forbidden, so the runtime RPC client carries its own URL redaction, and the plan's Task 2 wording it would mirror says "userinfo/query" only. Requirement for that runtime redactor: mask the path-embedded credential segment too, or the QuickNode fallback's access token leaks into runtime logs.
