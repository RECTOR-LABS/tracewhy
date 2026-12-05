/**
 * Canonical JSON and hashing helpers (§15 Hashing).
 *
 * - `canonicalJson` — RFC 8785 canonical form (via the `canonicalize` package);
 *   throws on input without a canonical form rather than hashing anything else.
 * - `canonicalHash` — SHA-256 hex over the canonical form; identity of graph,
 *   manifest and other structured artifacts, independent of key insertion order.
 * - `rawHash` — SHA-256 hex over exact received bytes, pre-parse.
 *
 * Hash chaining detects modification only; it claims no notarization.
 */

import canonicalize from 'canonicalize';
import { createHash } from 'node:crypto';

export function canonicalJson(value: unknown): string {
  const canonical = canonicalize(value);
  if (canonical === undefined) {
    throw new TypeError('Value has no RFC 8785 canonical JSON form');
  }
  return canonical;
}

export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function rawHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
