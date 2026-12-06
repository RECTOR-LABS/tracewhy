/**
 * Deterministic move-interval math (SPEC-BE §7 Returns and selection; Task 28).
 *
 * All arithmetic runs on the repo `DECIMAL` clone at precision 40; percentages
 * are never summed — the cumulative signed return is `R = Π(1 + r_i) − 1`,
 * computed in decimal and serialized once through `fmt`.
 *
 * - `candleReturns` derives `r_i = close_i / close_(i−1) − 1` per adjacent
 *   eligible pair; an explicit empty row contributes the neutral zero return
 *   (never a same-signed step for extension). Closes are the eligible row
 *   closes Task 29 passes in — null closes never reach this module.
 * - `selectInterval` fixes `end` at the last return, evaluates candidate
 *   starts newest → oldest, and applies the §7 severity preference: for each
 *   threshold the latest-starting interval whose |R| reaches it wins, an 8%
 *   interval is preferred whenever one exists, else the 3% interval, else
 *   null. `threshold` echoes the caller's exact decimal string.
 * - `extendBackward` walks the selected start backward over adjacent returns
 *   sharing the interval's sign, stopping at a direction change, a neutral
 *   zero-return row, or index 0 (the 24-hour cap is the caller's window
 *   size); the cumulative is recomputed over the extended span.
 *
 * Serialized places are declared here so Tasks 29–31 reuse one convention.
 */

import type Decimal from 'decimal.js';

import { DECIMAL, fmt } from '../decimal';

/** Decimal places for stored per-candle returns (decimal units, not percent). */
export const RETURN_PLACES = 8;
/** Decimal places for stored cumulative-return percent strings. */
export const CUMULATIVE_PERCENT_PLACES = 8;

export type EligibleRow = { index: number; close: string; isEmpty: boolean };
export type MoveDirection = 'up' | 'down';
export type MoveThresholds = { acute: string; large: string };
export type MoveSelection = {
  start: number;
  end: number;
  threshold: string;
  direction: MoveDirection;
  cumulative: string;
};

/** `r_i = close_i / close_(i−1) − 1` per adjacent pair; empty row → neutral zero. */
export function candleReturns(rows: EligibleRow[]): string[] {
  const returns: string[] = [];
  for (let i = 1; i < rows.length; i++) {
    const current = rows[i]!;
    const previous = rows[i - 1]!;
    const r = current.isEmpty
      ? DECIMAL(0)
      : DECIMAL(current.close).div(DECIMAL(previous.close)).minus(1);
    returns.push(fmt(r, RETURN_PLACES));
  }
  return returns;
}

/** Signed cumulative return over `[start..end]` as a percent Decimal. */
function cumulativePct(returns: string[], start: number, end: number): Decimal {
  let product = DECIMAL(1);
  for (let i = start; i <= end; i++) {
    product = product.times(DECIMAL(1).plus(DECIMAL(returns[i]!)));
  }
  return product.minus(1).times(100);
}

export function selectInterval(returns: string[], thresholds: MoveThresholds): MoveSelection | null {
  const end = returns.length - 1;
  if (end < 0) return null;

  // Newest → oldest: the first start whose |R| reaches a threshold is that
  // threshold's latest-starting interval. Severity prefers `large` whenever
  // one exists, so the acute scan only runs as a fallback.
  const latestStartReaching = (threshold: Decimal): number => {
    for (let start = end; start >= 0; start--) {
      if (cumulativePct(returns, start, end).abs().gte(threshold)) return start;
    }
    return -1;
  };

  const largeStart = latestStartReaching(DECIMAL(thresholds.large));
  const start = largeStart >= 0 ? largeStart : latestStartReaching(DECIMAL(thresholds.acute));
  if (start < 0) return null;

  const pct = cumulativePct(returns, start, end);
  return {
    start,
    end,
    threshold: largeStart >= 0 ? thresholds.large : thresholds.acute,
    direction: pct.isPositive() ? 'up' : 'down',
    cumulative: fmt(pct, CUMULATIVE_PERCENT_PLACES),
  };
}

export function extendBackward(
  returns: string[],
  selected: MoveSelection,
): { start: number; cumulative: string } {
  const up = selected.direction === 'up';
  let start = selected.start;
  while (start > 0) {
    const r = DECIMAL(returns[start - 1]!);
    if (r.isZero() || r.isPositive() !== up) break;
    start -= 1;
  }
  return {
    start,
    cumulative: fmt(cumulativePct(returns, start, selected.end), CUMULATIVE_PERCENT_PLACES),
  };
}
