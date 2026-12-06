/**
 * Candle finality, coverage gating and row accounting (SPEC-BE §7; Task 29).
 *
 * `classifyMove` turns raw OHLCV rows into a `MoveClassification`, applying
 * the §7 gates in deterministic order (failure precedence: STALE_DATA before
 * COVERAGE_INSUFFICIENT):
 *
 * 1. Finality discard — a row is usable only when its close is non-null and
 *    `close_time + finality_buffer_seconds ≤ tick_time`. Discarded rows
 *    (at-tick closes, the current partial candle) and null closes are removed
 *    before contiguity and never counted as closes or returns; a null close
 *    is missing data, never zero and never bridged.
 * 2. 24-hour cap — the newest `required_eligible_closes` (97) usable closes
 *    are kept; older rows are trimmed. 97 contiguous closes are exactly the
 *    24-hour window (96 return intervals).
 * 3. Freshness — solely the last eligible close against tick_time via
 *    `assessCandleFreshness` (≤ 1,020 s). No usable close at all — including
 *    a latest candle that has not appeared yet — is STALE_DATA, never quiet.
 *    Open-time age and acquisition time never enter this rule.
 * 4. Contiguity — consecutive usable close times must sit exactly one
 *    aggregate interval apart; an interior gap (absent or null-close slot) is
 *    COVERAGE_INSUFFICIENT, never bridged.
 * 5. Full coverage — the search window must be explicitly covered (97 usable
 *    closes after the cap) before any conclusion. Incomplete coverage yields
 *    COVERAGE_INSUFFICIENT — even when a threshold would be reached on the
 *    truncated window (§7: "If coverage is incomplete → STALE_DATA or
 *    COVERAGE_INSUFFICIENT") — so missing coverage never concludes quiet.
 * 6. Selection — returns, newest→oldest selection and backward extension are
 *    delegated to Task 28's math module; the emitted `MoveInterval` records
 *    pre-extension and extended boundaries, both cumulative percent returns,
 *    candle count, the 24-hour cap, coverage status and source call IDs, and
 *    is validated against the §15 entity schema before it leaves this module.
 *
 * `sourceCallIds` carries the candle request's acquisition call IDs verbatim
 * onto the interval (default empty; the run cycle passes the recorded IDs).
 */

import type { TargetConfig } from '../../config/target';
import { MoveIntervalSchema } from '../entities';
import type { MoveInterval } from '../entities';
import { assessCandleFreshness } from '../freshness';
import { candleReturns, extendBackward, selectInterval } from './math';
import type { EligibleRow } from './math';

/** Classifier version recorded on every emitted interval. */
export const CLASSIFIER_VERSION = '1.0.0';

export type CandleRow = {
  openTimeMs: number;
  closeTimeMs: number;
  close: string | null;
  volume: string;
  isEmpty: boolean;
};

export type MoveStatus = 'MOVE' | 'NO_CONFIGURED_MOVE' | 'STALE_DATA' | 'COVERAGE_INSUFFICIENT';

export type MoveClassification = {
  status: MoveStatus;
  interval: MoveInterval | null;
  eligibleCloses: number;
  returnIntervals: number;
};

export function classifyMove(
  rows: CandleRow[],
  config: TargetConfig,
  tickTime: Date,
  sourceCallIds: readonly string[] = [],
): MoveClassification {
  const tickMs = tickTime.getTime();
  const policy = config.candle_coverage_policy;
  const bufferMs = config.finality_buffer_seconds * 1000;
  const stepMs = policy.aggregate_minutes * 60 * 1000;

  const usable = rows
    .filter((row) => row.close !== null && row.closeTimeMs + bufferMs <= tickMs)
    .sort((a, b) => a.closeTimeMs - b.closeTimeMs)
    .slice(-policy.required_eligible_closes);

  const eligibleCloses = usable.length;
  const returnIntervals = Math.max(0, eligibleCloses - 1);

  const lastCloseMs = eligibleCloses > 0 ? usable[eligibleCloses - 1]!.closeTimeMs : null;
  if (!assessCandleFreshness(lastCloseMs, tickTime).passed) {
    return { status: 'STALE_DATA', interval: null, eligibleCloses, returnIntervals };
  }

  for (let i = 1; i < eligibleCloses; i++) {
    if (usable[i]!.closeTimeMs - usable[i - 1]!.closeTimeMs !== stepMs) {
      return { status: 'COVERAGE_INSUFFICIENT', interval: null, eligibleCloses, returnIntervals };
    }
  }

  if (eligibleCloses < policy.required_eligible_closes) {
    return { status: 'COVERAGE_INSUFFICIENT', interval: null, eligibleCloses, returnIntervals };
  }

  const eligibleRows: EligibleRow[] = usable.map((row, index) => ({
    index,
    close: row.close!,
    isEmpty: row.isEmpty,
  }));
  const returns = candleReturns(eligibleRows);
  const selection = selectInterval(returns, {
    acute: config.move_thresholds.acute_pct,
    large: config.move_thresholds.large_pct,
  });
  if (selection === null) {
    return { status: 'NO_CONFIGURED_MOVE', interval: null, eligibleCloses, returnIntervals };
  }

  const extended = extendBackward(returns, selection);
  // Return index i pairs usable rows i and i+1: usable[extended.start] is the
  // prior close the first move candle is measured from — the interval's start
  // instant, not itself a candle of the move. The move's candles are
  // usable[extended.start + 1 .. selection.end + 1], one per return spanned.
  const startCandle = usable[extended.start]!;
  const preExtensionStartCandle = usable[selection.start]!;
  const endCandle = usable[selection.end + 1]!;
  const iso = (ms: number): string => new Date(ms).toISOString();

  const interval = MoveIntervalSchema.parse({
    classifier_version: CLASSIFIER_VERSION,
    threshold: selection.threshold,
    direction: selection.direction,
    move_start: iso(startCandle.closeTimeMs),
    move_end: iso(endCandle.closeTimeMs),
    pre_extension_start: iso(preExtensionStartCandle.closeTimeMs),
    pre_extension_end: iso(endCandle.closeTimeMs),
    cumulative_return_pre_extension: selection.cumulative,
    cumulative_return_extended: extended.cumulative,
    candle_count: selection.end - extended.start + 1,
    search_cap_intervals: policy.max_return_intervals,
    no_configured_move: false,
    candle_coverage_status: 'FULL',
    source_call_ids: [...sourceCallIds],
  });

  return { status: 'MOVE', interval, eligibleCloses, returnIntervals };
}
