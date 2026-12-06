/**
 * The repo-wide decimal discipline (plan Decimal decisions; Tasks 28–32).
 *
 * - `DECIMAL` is the single configured clone: 40 significant digits, plain
 *   fixed-point serialization in the ordinary ranges (`toExpNeg: -9`,
 *   `toExpPos: 20`). All price/return math constructs values through it;
 *   stored and serialized values are decimal strings, never floats.
 * - `fmt(d, places)` renders one plain fixed-point string: exactly `places`
 *   fraction digits (declared per observation by the caller), `ROUND_HALF_UP`,
 *   exponent-free, unsigned at zero. decimal.js 10.6.0's `toFixed(dp, rm)`
 *   returns normal notation for every finite value (verified against its
 *   `finiteToString`: the exponential branch is reachable only from
 *   `toString`/`toExponential`), so no exponent can survive serialization;
 *   the large- and tiny-magnitude tests pin that guarantee.
 */

import Decimal from 'decimal.js';

export const DECIMAL = Decimal.clone({ precision: 40, toExpNeg: -9, toExpPos: 20 });

/** Renders `d` as a plain fixed-point string with `places` fraction digits. */
export function fmt(d: Decimal, places: number): string {
  const s = d.toFixed(places, DECIMAL.ROUND_HALF_UP);
  // decimal.js mimics Number.prototype.toFixed and keeps the sign on a value
  // that rounds to zero ('-0.00000000'); serialize one canonical unsigned zero.
  if (s.startsWith('-') && d.toDecimalPlaces(places, DECIMAL.ROUND_HALF_UP).isZero()) {
    return s.slice(1);
  }
  return s;
}
