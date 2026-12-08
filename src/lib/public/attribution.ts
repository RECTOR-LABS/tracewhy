/**
 * Attribution data layer (Task 52; SPEC-FE §3/§4.8, FR-24). The manifest's
 * `attributions` object is the server-injected single source of truth: this
 * helper reads it and never authors attribution copy. The `solana_rpc` form
 * is the one source that carries meta — the RPC provider name and the read
 * context slot — appended here (the data layer), not in any template.
 * Em-dash ruling: copy composes in this layer; templates render expressions.
 */

import type { Manifest, Observation } from '../entities';

/** The manifest attribution keys, which are also the evidence source kinds. */
export type AttributionSource = 'coingecko_market' | 'geckoterminal' | 'solana_rpc';

/** Optional per-read meta carried only by the Solana RPC source. */
export interface AttributionMeta {
  /** RPC provider name (e.g. the configured endpoint operator). */
  provider?: string;
  /** Slot the account/instruction read was served at. */
  contextSlot?: number;
}

/**
 * Returns the attribution string for `source` read out of the manifest.
 * `coingecko_market` and `geckoterminal` return the manifest string verbatim;
 * `solana_rpc` appends the provider and/or context slot when present in
 * `meta`, in a stable order, as provenance-side facts (never prose).
 */
export function attributionFor(
  manifest: Manifest,
  source: AttributionSource,
  meta?: AttributionMeta,
): string {
  const base = manifest.attributions[source];
  if (source !== 'solana_rpc' || (!meta?.provider && meta?.contextSlot === undefined)) {
    return base;
  }
  const parts: string[] = [];
  if (meta.provider) parts.push(`provider ${meta.provider}`);
  if (meta.contextSlot !== undefined) parts.push(`context_slot ${meta.contextSlot}`);
  return `${base} — ${parts.join(', ')}`;
}

// ---------------------------------------------------------------------------
// Per-row attribution (FR-24 block rule) — the seam the run page wires into
// FactTable's `attributionByFactId` prop. Templates never resolve blocks.
// ---------------------------------------------------------------------------

/** Strongest provenance first (chain > pool > market). */
const BLOCK_PRIORITY = ['solana_rpc', 'geckoterminal', 'coingecko_market'] as const;

type AttributionBlock = (typeof BLOCK_PRIORITY)[number];

const blockOf = (o: Observation): AttributionBlock => {
  if (o.class === 'CHAIN_OBSERVATION') return 'solana_rpc';
  if (o.class === 'POOL_OBSERVATION' || o.class === 'TRADE_OBSERVATION') return 'geckoterminal';
  return 'coingecko_market';
};

/**
 * The attribution string rendered beside one observation row. Derived rows
 * resolve TRANSITIVELY through derivation_input_fact_ids (seen-set cycle
 * guard): inputs citing chain facts — the `chain_*` evidence records the
 * ChainFacts block renders, named in `chainFactIds` — resolve to the RPC
 * block; otherwise strongest provenance wins (chain > pool > market).
 */
export function rowAttribution(
  manifest: Manifest,
  observations: readonly Observation[],
  observation: Observation,
  chainFactIds: ReadonlySet<string>,
): string {
  if (observation.class !== 'DERIVED_OBSERVATION') return attributionFor(manifest, blockOf(observation));
  const byId = new Map(observations.map((o) => [o.fact_id, o]));
  const resolved = new Set<AttributionBlock>();
  const collect = (o: Observation, seen: Set<string>): void => {
    for (const id of o.derivation_input_fact_ids ?? []) {
      if (seen.has(id)) continue;
      seen.add(id);
      const input = byId.get(id);
      if (input) {
        if (input.class === 'DERIVED_OBSERVATION') collect(input, seen);
        else resolved.add(blockOf(input));
      } else if (chainFactIds.has(id)) {
        resolved.add('solana_rpc');
      }
    }
  };
  collect(observation, new Set());
  const block = BLOCK_PRIORITY.find((b) => resolved.has(b)) ?? 'coingecko_market';
  return attributionFor(manifest, block);
}
