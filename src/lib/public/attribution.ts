/**
 * Attribution data layer (Task 52; SPEC-FE §3/§4.8, FR-24). The manifest's
 * `attributions` object is the server-injected single source of truth: this
 * helper reads it and never authors attribution copy. The `solana_rpc` form
 * is the one source that carries meta — the RPC provider name and the read
 * context slot — appended here (the data layer), not in any template.
 * Em-dash ruling: copy composes in this layer; templates render expressions.
 */

import type { Manifest } from '../entities';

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
