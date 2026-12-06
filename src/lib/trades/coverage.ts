/**
 * Trade coverage assessment (SPEC-BE §8; Task 30).
 *
 * `assessTradeCoverage` turns the sampled trade pages into the §15
 * `TradeCoverage` record and gates the trade hypotheses on it. The `window`
 * argument is the move interval in epoch ms; the §8 request bounds padded by
 * ±300 s are derived here and recorded as `padded_start`/`padded_end`, with
 * the move bounds themselves as `requested_start`/`requested_end`.
 *
 * Coverage state, evaluated in this deterministic order (§8):
 *
 * 1. `QUIET` mode → `QUIET_BASELINE`: a quiet tick's last-30-minutes sample
 *    is described as the sampled set, never as move evidence.
 * 2. A non-null cursor on the last fetched page → `TRUNCATED`: post-cap
 *    non-null cursors are always truncation, even when the sampled
 *    timestamps already span the window (§8 "post-cap non-null cursor is
 *    always `TRUNCATED`"). This precedes the empty check — a dangling cursor
 *    means the sample is incomplete, so "no trades observed" would overstate.
 * 3. No sampled rows → `NO_TRADES_OBSERVED`: an empty response is recorded
 *    as such and is never described as zero activity.
 * 4. Coverage against the move bounds: `FULL` requires the earliest known
 *    trade at or before `moveStart` and the latest known trade at or after
 *    `moveEnd` (both inclusive). Otherwise `START_NOT_COVERED` when the
 *    start is uncovered, `END_NOT_COVERED` when only the end is; both ends
 *    uncovered → `START_NOT_COVERED` (start precedes end). A row with a null
 *    `blockTimestampMs` is missing data (§15 NULL): it counts in
 *    `returned_rows` but carries no span evidence; when no row carries a
 *    known timestamp the span is unprovable → `START_NOT_COVERED`.
 *
 * Only `FULL` permits `POOL_ACTIVITY_CONTEXT` / `ANOMALOUS_TRADE_CONTEXT`;
 * every other state allows none. The output is validated against the §15
 * entity schema before it leaves this module.
 *
 * `partitionAnomalous` records the anomalous/normal partition counts of the
 * sampled set (`include_anomalous=true` — anomalous trades are part of the
 * sample and of `returned_rows`); the run cycle persists these counts on the
 * trade observation.
 */

import { TradeCoverageSchema, type TradeCoverage } from '../entities';

export interface TradeRow {
  txHash: string;
  blockTimestampMs: number | null;
  kind: string;
  volumeInUsd: string;
  isAnomalous: boolean;
}

export interface TradePage {
  rows: TradeRow[];
  nextCursor: string | null;
}

export type TradeCoverageMode = 'MOVE' | 'QUIET';

export interface TradePartition {
  anomalous: number;
  normal: number;
}

/** §8 request padding around the move bounds, in ms. */
const MOVE_WINDOW_PAD_MS = 300_000;

/** Hypothesis names the §15 schema allows on a coverage record. */
type AllowedHypothesis = TradeCoverage['allowed_hypotheses'][number];

const MOVE_ALLOWED_HYPOTHESES: AllowedHypothesis[] = ['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT'];

const iso = (ms: number): string => new Date(ms).toISOString();

/** Anomalous vs normal partition counts of the sampled rows. */
export function partitionAnomalous(rows: TradeRow[]): TradePartition {
  let anomalous = 0;
  for (const trade of rows) {
    if (trade.isAnomalous) anomalous += 1;
  }
  return { anomalous, normal: rows.length - anomalous };
}

export function assessTradeCoverage(
  pages: TradePage[],
  window: { startMs: number; endMs: number },
  mode: TradeCoverageMode,
): TradeCoverage {
  const rows = pages.flatMap((page) => page.rows);
  const nextCursor = pages.at(-1)?.nextCursor ?? null;
  const truncated = nextCursor !== null;

  const knownTimes = rows.flatMap((trade) => (trade.blockTimestampMs === null ? [] : [trade.blockTimestampMs]));
  const knownSpan =
    knownTimes.length > 0 ? { first: Math.min(...knownTimes), last: Math.max(...knownTimes) } : null;

  let coverageState: TradeCoverage['coverage_state'];
  if (mode === 'QUIET') {
    coverageState = 'QUIET_BASELINE';
  } else if (truncated) {
    coverageState = 'TRUNCATED';
  } else if (rows.length === 0) {
    coverageState = 'NO_TRADES_OBSERVED';
  } else {
    if (knownSpan === null || knownSpan.first > window.startMs) {
      coverageState = 'START_NOT_COVERED';
    } else if (knownSpan.last < window.endMs) {
      coverageState = 'END_NOT_COVERED';
    } else {
      coverageState = 'FULL';
    }
  }

  return TradeCoverageSchema.parse({
    requested_start: iso(window.startMs),
    requested_end: iso(window.endMs),
    padded_start: iso(window.startMs - MOVE_WINDOW_PAD_MS),
    padded_end: iso(window.endMs + MOVE_WINDOW_PAD_MS),
    returned_rows: rows.length,
    first_trade_time: knownSpan !== null ? iso(knownSpan.first) : null,
    last_trade_time: knownSpan !== null ? iso(knownSpan.last) : null,
    next_cursor: nextCursor,
    truncated,
    coverage_state: coverageState,
    allowed_hypotheses: coverageState === 'FULL' ? MOVE_ALLOWED_HYPOTHESES : [],
  });
}
