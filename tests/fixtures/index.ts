/**
 * End-to-end fixture catalog (plan Task 39; SPEC-BE §20).
 *
 * A catalog, not a duplication: every entry names one adversarial fixture or
 * scenario a Tasks 19–38 suite already pins, with the docs-of-record row it
 * enforces. `tests/e2e/matrix.test.ts` asserts this index's coverage (≥48
 * entries, at least one per layer, the named §20 rows present) and executes
 * the §20 end-to-end rows as full `runPipeline` runs.
 *
 * The `delivery` layer is appended by Task 44 (its tests live there); the ≥48
 * assertion covers the non-delivery layers and Task 44 re-asserts the total.
 */

export type FixtureLayer =
  | 'identity'
  | 'classifier'
  | 'freshness'
  | 'acquisition'
  | 'trades'
  | 'solana'
  | 'graph'
  | 'slot-output'
  | 'scheduler'
  | 'restart'
  | 'replay'
  | 'status-enums'
  | 'security'
  | 'delivery'
  | 'e2e';

export interface FixtureEntry {
  id: string;
  layer: FixtureLayer;
  specRef: string;
}

export const FIXTURE_INDEX: FixtureEntry[] = [
  // --- identity (Task 36 resolveIdentity; SPEC-BE §4 Resolve, §10, §20) ---
  { id: 'identity/ticker-collision', layer: 'identity', specRef: 'SPEC-BE §20: coin-detail id ≠ pre-registered coin id → IDENTITY_MISMATCH' },
  { id: 'identity/spoofed-gt-verified-metadata', layer: 'identity', specRef: 'SPEC-BE §20: spoofed GT Verified metadata never overrides the exact-equality checks' },
  { id: 'identity/wrong-mint-platform', layer: 'identity', specRef: 'SPEC-BE §10/§20: platform mint ≠ pre-registered mint → IDENTITY_MISMATCH' },
  { id: 'identity/missing-platform', layer: 'identity', specRef: 'SPEC-BE §20: missing platform (asset_platform_id null) → IDENTITY_MISMATCH' },
  { id: 'identity/multichain-ambiguity', layer: 'identity', specRef: 'SPEC-BE §20: multi-chain ambiguity resolves only by the exact solana platform entry' },
  { id: 'identity/pool-missing', layer: 'identity', specRef: 'SPEC-BE §10: provider-side missing pool → POOL_UNSUPPORTED' },
  { id: 'identity/wrong-dex-pool', layer: 'identity', specRef: 'SPEC-BE §10: pool DEX ≠ the meteora_dlmm mapping → POOL_UNSUPPORTED' },
  { id: 'identity/identity-outranks-pool', layer: 'identity', specRef: 'SPEC-BE §6: IDENTITY_MISMATCH outranks POOL_UNSUPPORTED in the failure precedence' },

  // --- classifier (Tasks 28/29; SPEC-BE §7) ---
  { id: 'classifier/canonical-five-candle', layer: 'classifier', specRef: 'SPEC-BE §20: canonical five-candle case pins {start:2,end:4} extended to {start:0,end:4} with cumulative 5.10100501' },
  { id: 'classifier/interior-gap', layer: 'classifier', specRef: 'SPEC-BE §7/§20: interior candle gap → COVERAGE_INSUFFICIENT' },
  { id: 'classifier/quiet-with-full-coverage', layer: 'classifier', specRef: 'SPEC-BE §7/§20: full explicit coverage under threshold → NO_CONFIGURED_MOVE, never a hypothesis' },
  { id: 'classifier/latest-candle-absent', layer: 'classifier', specRef: 'SPEC-BE §7/§20: latest candle absent → STALE_DATA (latest-candle lag is stale, not quiet)' },
  { id: 'classifier/limit-99-row-accounting', layer: 'classifier', specRef: 'SPEC-BE §7: limit=99 → 97 eligible closes / 96 return intervals under the 24-hour cap' },
  { id: 'classifier/explicit-empty-contiguity', layer: 'classifier', specRef: 'SPEC-BE §7: explicit empty rows preserve contiguity as neutral zero returns' },
  { id: 'classifier/null-close-missing-data', layer: 'classifier', specRef: 'SPEC-BE §15/§7: an interior null close is missing data — never bridged or zeroed' },
  { id: 'classifier/rounding-half-up', layer: 'classifier', specRef: 'SPEC-BE §20 time/units row: fmt rounds half away from zero (ROUND_HALF_UP)' },
  { id: 'classifier/eight-percent-preference', layer: 'classifier', specRef: 'SPEC-BE §7: prefer the 8% interval when both severities are reachable' },

  // --- freshness (Task 26; SPEC-BE §11 field freshness, §7/§11 candle rule) ---
  { id: 'freshness/market-24h-900s', layer: 'freshness', specRef: 'SPEC-BE §11: market_24h fields pass at exactly 900 s, fail at 901 s' },
  { id: 'freshness/pool-trade-p95-window', layer: 'freshness', specRef: 'SPEC-BE §11: pool/trade limit = min(300, max(180, p95+60)) seconds' },
  { id: 'freshness/over-limit-market-lag', layer: 'freshness', specRef: 'SPEC-BE §20: over-limit market lag → STALE_DATA' },
  { id: 'freshness/expired-rpc-retrieval', layer: 'freshness', specRef: 'SPEC-BE §20: RPC evidence retrieved beyond the 120 s window fails; 120 s inclusive passes' },
  { id: 'freshness/latest-candle-lag', layer: 'freshness', specRef: 'SPEC-BE §7/§20: last eligible close older than 1,020 s → STALE_DATA (separate candle group)' },
  { id: 'freshness/proxy-timestamp-labeled', layer: 'freshness', specRef: 'SPEC-BE §11: a missing provider timestamp judges acquisition recency only as a labeled proxy' },
  { id: 'freshness/null-last-close', layer: 'freshness', specRef: 'SPEC-BE §15/§11: a null close is missing data, never zero — no eligible close fails' },

  // --- acquisition (Tasks 24/25; SPEC-BE §13 transport, §15, §18) ---
  { id: 'acquisition/raw-hash-pre-parse', layer: 'acquisition', specRef: 'SPEC-BE §13/§15: raw hash over exact received bytes pre-parse; canonical hash stable across key order' },
  { id: 'acquisition/retry-429-retry-after', layer: 'acquisition', specRef: 'SPEC-BE §13: a 429 honors Retry-After and records the eventual success' },
  { id: 'acquisition/sustained-429-provider-error', layer: 'acquisition', specRef: 'SPEC-BE §13/§15: a sustained 429 records PROVIDER_ERROR without throwing' },
  { id: 'acquisition/no-retry-401-403', layer: 'acquisition', specRef: 'SPEC-BE §13: 401/403 are never retried' },
  { id: 'acquisition/timeout-provider-error', layer: 'acquisition', specRef: 'SPEC-BE §13/§15: a timed-out call records PROVIDER_ERROR' },
  { id: 'acquisition/body-cap-5mb', layer: 'acquisition', specRef: 'SPEC-BE §13: bounded responses — a body beyond the 5 MB cap → PROVIDER_ERROR' },
  { id: 'acquisition/depth-cap-nesting', layer: 'acquisition', specRef: 'SPEC-BE §13: JSON nesting beyond the depth cap → PROVIDER_ERROR' },
  { id: 'acquisition/invalid-schema-recorded', layer: 'acquisition', specRef: 'SPEC-BE §13/§15: an unexpected shape records INVALID_SCHEMA and throws AcquisitionError' },

  // --- trades (Tasks 25/30; SPEC-BE §8) ---
  { id: 'trades/full-window', layer: 'trades', specRef: 'SPEC-BE §8: FULL requires next_cursor null with both window bounds covered; both hypotheses allowed' },
  { id: 'trades/start-not-covered', layer: 'trades', specRef: 'SPEC-BE §8: first trade after moveStart → START_NOT_COVERED, no pool/anomaly sentences' },
  { id: 'trades/end-not-covered', layer: 'trades', specRef: 'SPEC-BE §8: last trade before moveEnd → END_NOT_COVERED' },
  { id: 'trades/two-page-truncation', layer: 'trades', specRef: 'SPEC-BE §20: the two pages × 300 rows cap — a post-cap non-null cursor is always TRUNCATED and forbids both hypotheses' },
  { id: 'trades/empty-pages-no-trades', layer: 'trades', specRef: 'SPEC-BE §8: empty pages → NO_TRADES_OBSERVED, never zero activity' },
  { id: 'trades/quiet-baseline', layer: 'trades', specRef: 'SPEC-BE §8: quiet ticks sample QUIET_BASELINE over the last 30 minutes' },
  { id: 'trades/null-block-timestamp', layer: 'trades', specRef: 'SPEC-BE §20 time/units row: rows with null timestamps carry no span evidence' },
  { id: 'trades/anomalous-partition-counts', layer: 'trades', specRef: 'SPEC-BE §12.1: partitionAnomalous records the anomalous/normal counts of the sampled set' },

  // --- solana (Tasks 12/27; SPEC-BE §14/§15) ---
  { id: 'solana/pool-decode-pinned-sdk', layer: 'solana', specRef: 'SPEC-BE §14: the Task 12 pool bytes decode only under the pinned @meteora-ag/dlmm layout' },
  { id: 'solana/wrong-pool-program-owner', layer: 'solana', specRef: 'SPEC-BE §14/§20: a pool account owned by the wrong program → RPC_UNVERIFIED' },
  { id: 'solana/finalized-slot-min-context', layer: 'solana', specRef: 'SPEC-BE §14: reads pin the recorded finalized slot as minContextSlot' },
  { id: 'solana/fallback-provider-path', layer: 'solana', specRef: 'SPEC-BE §14: one fallback attempt when the primary transport fails; the fallback is recorded on the evidence' },
  { id: 'solana/rpc-retrieval-120s', layer: 'solana', specRef: 'SPEC-BE §14/§20: facts retrieved 121 s after the tick instant fail; exactly 120 s passes' },
  { id: 'solana/fixture-bytes-five-verified-facts', layer: 'solana', specRef: 'SPEC-BE §15: the Task 12 fixture bytes verify into five VERIFIED chain facts' },

  // --- graph (Tasks 31/32; SPEC-BE §12.1–12.5, §15, ADR-4, FR-05/FR-15) ---
  { id: 'graph/missing-news-sufficient', layer: 'graph', specRef: 'SPEC-BE §20/ADR-4: missing optional news stays CONTEXT_SUFFICIENT with events_missing + CAUSE_UNKNOWN' },
  { id: 'graph/insufficient-required-field', layer: 'graph', specRef: 'ADR-4: a missing required RPC field → INSUFFICIENT_EVIDENCE naming the group' },
  { id: 'graph/hard-failure-not-evaluated', layer: 'graph', specRef: 'SPEC-BE §6/§20: a hard TerminalFailure → NOT_EVALUATED with zero hypotheses' },
  { id: 'graph/fr05-determinism', layer: 'graph', specRef: 'FR-05/§15: identical inputs → identical graph and graphHash' },
  { id: 'graph/rejected-prior-disclosed', layer: 'graph', specRef: 'FR-15/§12.4: a rejected liquidity prior is disclosed inside the graph' },
  { id: 'graph/provisional-flag', layer: 'graph', specRef: 'SPEC-BE §12.1/§20 time/units row: recent market-layer values carry provisional; provider status never' },
  { id: 'graph/derived-observations-numeric-slots', layer: 'graph', specRef: 'SPEC-BE §12.1: the derived set emits formula, input fact IDs and declared places' },

  // --- slot-output (Tasks 33/34/35; SPEC-BE §12.6, §16, ADR-1) ---
  { id: 'slot-output/normal-matrix-30', layer: 'slot-output', specRef: 'SPEC-BE §20: ≥30 recorded normal narration attempts, all validated' },
  { id: 'slot-output/adversarial-matrix-30', layer: 'slot-output', specRef: 'SPEC-BE §20: ≥30 recorded adversarial attempts, 100% rejected' },
  { id: 'slot-output/forbidden-causal-templates', layer: 'slot-output', specRef: 'SPEC-BE §12.6: all 8 forbidden causal templates rejected; allowed vocabulary passes' },
  { id: 'slot-output/word-limit-170', layer: 'slot-output', specRef: 'SPEC-BE §12.6: a 170-word note is rejected, 169 words pass' },
  { id: 'slot-output/fallback-plan-validator-parity', layer: 'slot-output', specRef: 'ADR-1/§16: the deterministic fallback plan passes the same validator for every fixture verdict' },
  { id: 'slot-output/source-title-not-agent-assertion', layer: 'slot-output', specRef: 'SPEC-BE §12.6/§14: source text embedded in agent text fails even without causal wording' },
  { id: 'slot-output/quiet-tick-move-selection', layer: 'slot-output', specRef: 'SPEC-BE §20: a move-sentence selection on a quiet tick is rejected (100% quiet-tick zero-hypothesis)' },

  // --- scheduler (Tasks 21/23; SPEC-BE §5) ---
  { id: 'scheduler/duplicate-tick', layer: 'scheduler', specRef: 'SPEC-BE §5.5/§20: a duplicate tick key returns the same run, no second row, suppression counted' },
  { id: 'scheduler/lease-expiry-takeover', layer: 'scheduler', specRef: 'SPEC-BE §5/§20: an expired lease is taken over and the abandoned run terminalized — no phantom RUNNING row' },
  { id: 'scheduler/missed-ticks-skip', layer: 'scheduler', specRef: 'SPEC-BE §5.7: missed older ticks summarize into skipped_ticks, never replayed' },
  { id: 'scheduler/four-anchor-grid', layer: 'scheduler', specRef: 'Schedule pin: the :00/:15/:30/:45 UTC anchors; exactly-on-anchor now rolls to the next boundary' },
  { id: 'scheduler/recovery-links-predecessor', layer: 'scheduler', specRef: 'SPEC-BE §5.3: RECOVER past 900 s links the new run to the old via previous_run_id' },
  { id: 'scheduler/db-time-authoritative', layer: 'scheduler', specRef: 'SPEC-BE §5: dbNow reads the database connection time — database time is authoritative' },

  // --- restart (Task 36; SPEC-BE §20 restart layer, §15) ---
  { id: 'restart/kill-after-every-stage', layer: 'restart', specRef: 'SPEC-BE §20 restart layer: a kill at every stage persist (1–10) leaves a RUNNING row that re-runs to completion' },
  { id: 'restart/resume-hash-continuity', layer: 'restart', specRef: 'SPEC-BE §15: a resumed run continues the recorded stage-hash chain — completed stages keep their hashes' },

  // --- replay (Task 38; SPEC-BE §5, §20 replay layer) ---
  { id: 'replay/golden-replay', layer: 'replay', specRef: 'SPEC-BE §20 replay layer: golden replay re-derives both hashes and republishes byte-identical graph bytes' },
  { id: 'replay/tampered-raw-body', layer: 'replay', specRef: 'SPEC-BE §20: a tampered raw body fails the replay closed — nothing published' },
  { id: 'replay/tampered-graph-bytes', layer: 'replay', specRef: 'SPEC-BE §5/§15: flipped stored graph bytes → no replay published, failure recorded' },
  { id: 'replay/quiet-golden', layer: 'replay', specRef: 'SPEC-BE §5: a quiet run replays golden with no configured move' },
  { id: 'replay/failed-run-golden', layer: 'replay', specRef: 'SPEC-BE §5: a THIN_LIQUIDITY failed run replays golden; the classifier un-run state reconstructs' },
  { id: 'replay/never-constructs-http-client', layer: 'replay', specRef: 'SPEC-BE §5/§18: replay contacts no endpoint — the fetch sentinel is never invoked' },

  // --- status-enums (Task 21; SPEC-BE §6, §22) ---
  { id: 'status-enums/exact-membership', layer: 'status-enums', specRef: 'SPEC-BE §6: each enum carries exactly its documented members in order' },
  { id: 'status-enums/mutual-independence', layer: 'status-enums', specRef: 'SPEC-BE §20: 100% enum independence — no value of one §6 enum parses as another' },
  { id: 'status-enums/terminal-failure-lifecycle-refine', layer: 'status-enums', specRef: 'SPEC-BE §6: TerminalFailure exists only with RunLifecycle FAILED (the refine rejects the mix)' },
  { id: 'status-enums/delivery-not-sent', layer: 'status-enums', specRef: 'SPEC-BE §22: DeliveryStatus includes NOT_SENT for runs without a push trigger' },

  // --- security (Tasks 24/31; SPEC-BE §18, §12.2/§14) ---
  { id: 'security/api-key-never-recorded', layer: 'security', specRef: 'SPEC-BE §18: the API key never appears in any recorded field or query string' },
  { id: 'security/allowlist-only-urls', layer: 'security', specRef: 'SPEC-BE §18: the transport never fetches a non-allowlist URL' },
  { id: 'security/source-text-sanitized-bounded', layer: 'security', specRef: 'SPEC-BE §12.2/§14: source text is HTML-stripped, control-char-free and length-capped before hashing' },

  // --- delivery (Task 44; SPEC-BE §22, SPEC-UIUX §13) ---
  { id: 'delivery/move-run-single-message', layer: 'delivery', specRef: 'SPEC-BE §22: a qualifying move run enqueues exactly one PENDING delivery (idempotent) and sends exactly one message' },
  { id: 'delivery/quiet-and-replay-send-nothing', layer: 'delivery', specRef: 'SPEC-BE §22: quiet ticks and replays enqueue no delivery row and send nothing' },
  { id: 'delivery/terminal-failure-non-explanatory', layer: 'delivery', specRef: 'SPEC-BE §22/§12.6: a TerminalFailure push carries the non-explanatory status token with no causal verb' },
  { id: 'delivery/bounded-retry-backoff', layer: 'delivery', specRef: 'SPEC-BE §22: the [60, 300] s three-attempt ladder ends SENT or FAILED; run/publication rows stay byte-identical' },
  { id: 'delivery/push-validation-fallback', layer: 'delivery', specRef: 'SPEC-BE §22/§16: push text failing the shared note validator publishes the deterministic minimal template' },
  { id: 'delivery/token-sanitized-errors', layer: 'delivery', specRef: 'SPEC-BE §18/§22: the bot token never appears in any recorded error string or projection' },
  { id: 'delivery/push-hygiene', layer: 'delivery', specRef: 'SPEC-BE §22/SPEC-UIUX §13: push text carries no emojis, no urgency styling, no attribution text' },

  // --- e2e (Task 39 matrix rows; SPEC-BE §20 end-to-end rows) ---
  { id: 'e2e/fresh-run', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: a fresh move run publishes SUCCEEDED/CONTEXT_SUFFICIENT with ten stage hashes' },
  { id: 'e2e/quiet-run', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: a quiet tick publishes zero hypotheses, QUIET_BASELINE coverage and a FALLBACK note' },
  { id: 'e2e/missing-news-run', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: missing news stays CONTEXT_SUFFICIENT + CAUSE_UNKNOWN with the events_missing disclosure' },
  { id: 'e2e/every-failure-status', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: all eight TerminalFailure codes fail closed with operational notes and exactly one publication' },
  { id: 'e2e/replay', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: replaying a published run matches both hashes and republishes byte-identical graph bytes' },
  { id: 'e2e/coingecko-removal', layer: 'e2e', specRef: 'SPEC-BE §20: CoinGecko removal → DEPENDENCY_UNAVAILABLE immediately after TRIGGERED with zero acquisitions' },
  { id: 'e2e/llm-removal', layer: 'e2e', specRef: 'SPEC-BE §20: per-run LLM removal → the deterministic FALLBACK note still publishes' },
  { id: 'e2e/accepted-llm-note', layer: 'e2e', specRef: 'SPEC-BE §20: a recorded normal fixture drives the fake narrator to an accepted LLM-assisted note' },
  { id: 'e2e/restart', layer: 'e2e', specRef: 'SPEC-BE §20 e2e row: restart — a killed run re-runs to completion with exactly one publication for the tick' },
  { id: 'e2e/public-artifact-hash-verification', layer: 'e2e', specRef: 'SPEC-BE §15/§17: served bytes hash to their rows; the manifest reproduces the publication hash' },
];
