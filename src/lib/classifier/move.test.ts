/**
 * Move-classifier finality, coverage and row-accounting fixtures
 * (SPEC-BE §7 required families; Task 29).
 *
 * Fixtures run against the production document of record: 120 s finality
 * buffer, 1,020 s last-close limit, 97 required eligible closes over the
 * 24-hour cap, 15-minute aggregation, 3%/8% thresholds. Chains are authored
 * on the 15-minute close grid ending `endLagSeconds` before the tick, so a
 * "hole" is a deliberately absent or null-close slot, never a renumbered grid.
 */

import { describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import type { TargetConfig } from '../../config/target';
import { classifyMove } from './move';
import type { CandleRow } from './move';

const TICK_MS = Date.parse('2026-12-06T00:15:00.000Z');
const TICK = new Date(TICK_MS);
const CONFIG: TargetConfig = loadTargetConfig('production');

type ChainOptions = {
  /** Close for the row ending `lagSeconds` before the tick; null = present row with missing close. */
  closeAt?: (lagSeconds: number) => string | null;
  /** Marks rows explicit-empty (previous close carried forward, zero volume). */
  emptyAt?: (lagSeconds: number) => boolean;
  /** Overrides the open lag (seconds before the tick) per row. */
  openLagSeconds?: (lagSeconds: number) => number;
};

/** Contiguous eligible chain of `count` closes on the 15-minute grid, ascending in time. */
function chain(count: number, endLagSeconds: number, options: ChainOptions = {}): CandleRow[] {
  const rows: CandleRow[] = [];
  for (let i = 0; i < count; i++) {
    const lagSeconds = endLagSeconds + (count - 1 - i) * 900;
    const empty = options.emptyAt?.(lagSeconds) ?? false;
    // A null close is deliberate missing data — `??` would silently replace it.
    const close = options.closeAt === undefined ? '100' : options.closeAt(lagSeconds);
    rows.push({
      openTimeMs: TICK_MS - (options.openLagSeconds?.(lagSeconds) ?? lagSeconds + 900) * 1000,
      closeTimeMs: TICK_MS - lagSeconds * 1000,
      close,
      volume: empty ? '0' : '1000',
      isEmpty: empty,
    });
  }
  return rows;
}

/** One ad-hoc candle row closing `lagSeconds` before the tick (negative = after). */
function candleRow(
  lagSeconds: number,
  close: string | null,
  options: { openLagSeconds?: number; isEmpty?: boolean } = {},
): CandleRow {
  return {
    openTimeMs: TICK_MS - (options.openLagSeconds ?? lagSeconds + 900) * 1000,
    closeTimeMs: TICK_MS - lagSeconds * 1000,
    close,
    volume: options.isEmpty ? '0' : '1000',
    isEmpty: options.isEmpty ?? false,
  };
}

describe('classifyMove', () => {
  it('candle closing exactly at tick or within 120 s is ineligible', () => {
    // Eligible chain ends at exactly 120 s (boundary inclusive); the 60 s and
    // at-tick closes carry a 100% spike that would read as a move if used.
    const rows = [...chain(97, 1_020), candleRow(60, '200'), candleRow(0, '200')];
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('NO_CONFIGURED_MOVE');
    expect(result.eligibleCloses).toBe(97);
    expect(result.returnIntervals).toBe(96);
  });

  it('last eligible close at 1,021 s → STALE_DATA', () => {
    const stale = classifyMove(chain(97, 1_021), CONFIG, TICK);
    expect(stale.status).toBe('STALE_DATA');
    expect(stale.interval).toBeNull();
    // Boundary: exactly 1,020 s is still fresh.
    expect(classifyMove(chain(97, 1_020), CONFIG, TICK).status).toBe('NO_CONFIGURED_MOVE');
  });

  it('latest candle absent → STALE_DATA (never quiet)', () => {
    // The newest due slot is missing; the remaining chain is contiguous but
    // ends 1,800 s before the tick.
    const missing = classifyMove(chain(97, 1_800), CONFIG, TICK);
    expect(missing.status).toBe('STALE_DATA');
    expect(missing.interval).toBeNull();
    // No rows at all is stale too, never a quiet tick.
    expect(classifyMove([], CONFIG, TICK)).toMatchObject({
      status: 'STALE_DATA',
      interval: null,
      eligibleCloses: 0,
      returnIntervals: 0,
    });
  });

  it('interior gap → COVERAGE_INSUFFICIENT', () => {
    // The 600-minute slot is absent; the closes on either side differ by 100%,
    // so bridging the gap would fabricate a move.
    const rows = chain(98, 900, { closeAt: (lag) => (lag > 36_000 ? '50' : '100') }).filter(
      (row) => row.closeTimeMs !== TICK_MS - 36_000 * 1000,
    );
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('COVERAGE_INSUFFICIENT');
    expect(result.interval).toBeNull();
    expect(result.eligibleCloses).toBe(97);
  });

  it('explicit empty candles preserve contiguity', () => {
    const rows = chain(97, 900, {
      emptyAt: (lag) => lag === 18_000 || lag === 27_000 || lag === 54_000,
    });
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('NO_CONFIGURED_MOVE');
    expect(result.eligibleCloses).toBe(97);
    expect(result.returnIntervals).toBe(96);
  });

  it('partial current candle excluded', () => {
    // Opens 10 minutes before the tick with a projected close 5 minutes after
    // it and a 100% spike — never eligible.
    const rows = [...chain(97, 900), candleRow(-300, '200', { openLagSeconds: 600 })];
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('NO_CONFIGURED_MOVE');
    expect(result.eligibleCloses).toBe(97);
  });

  it('limit=99 row accounting: two ineligible rows leave 97 eligible closes and 96 returns', () => {
    // Passed in scrambled order: the classifier sorts by close time itself.
    const rows = [
      candleRow(-900, '300', { openLagSeconds: 300 }),
      ...chain(97, 900).reverse(),
      candleRow(0, '300'),
    ];
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result).toMatchObject({
      status: 'NO_CONFIGURED_MOVE',
      interval: null,
      eligibleCloses: 97,
      returnIntervals: 96,
    });
  });

  it('limit=98 sufficient only when the latest closed row is eligible', () => {
    // One discarded row (the at-tick close) still leaves 97 eligible closes.
    const sufficient = classifyMove([...chain(97, 900), candleRow(0, '300')], CONFIG, TICK);
    expect(sufficient.status).toBe('NO_CONFIGURED_MOVE');
    expect(sufficient.eligibleCloses).toBe(97);
    // Two discarded rows leave 96 — the search window is no longer covered.
    const insufficient = classifyMove(
      [...chain(96, 900), candleRow(0, '300'), candleRow(-900, '300', { openLagSeconds: 300 })],
      CONFIG,
      TICK,
    );
    expect(insufficient).toMatchObject({
      status: 'COVERAGE_INSUFFICIENT',
      interval: null,
      eligibleCloses: 96,
      returnIntervals: 95,
    });
  });

  it('24-hour cap trims older rows', () => {
    // 100 eligible closes; the only move lives entirely in the three oldest
    // rows the cap drops (closes 1 → 2 → 4, then flat).
    const rows = chain(100, 900, {
      closeAt: (lag) => (lag === 90_000 ? '1' : lag === 89_100 ? '2' : '4'),
    });
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result).toMatchObject({
      status: 'NO_CONFIGURED_MOVE',
      interval: null,
      eligibleCloses: 97,
      returnIntervals: 96,
    });
  });

  it('open-time timestamps recorded, never treated as freshness', () => {
    // Every open sits 6 hours before its close; close times are fresh. If
    // open-time age leaked into the freshness rule this would read STALE_DATA.
    const rows = chain(97, 900, { openLagSeconds: (lag) => lag + 21_600 });
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('NO_CONFIGURED_MOVE');
    expect(result.eligibleCloses).toBe(97);
  });

  it('full explicit coverage without a threshold → NO_CONFIGURED_MOVE', () => {
    // Alternating 100/101 closes: paired returns cancel, unpaired residue is
    // ~1%, so neither threshold is reached on a fully covered window.
    const rows = chain(97, 900, {
      closeAt: (lag) => (Math.round(lag / 900) % 2 === 0 ? '100' : '101'),
    });
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result).toMatchObject({
      status: 'NO_CONFIGURED_MOVE',
      interval: null,
      eligibleCloses: 97,
      returnIntervals: 96,
    });
  });

  it('missing coverage never concludes quiet', () => {
    // 50 fresh contiguous closes — under the 24-hour requirement, so no quiet
    // conclusion may be emitted.
    const flat = classifyMove(chain(50, 900), CONFIG, TICK);
    expect(flat).toMatchObject({
      status: 'COVERAGE_INSUFFICIENT',
      interval: null,
      eligibleCloses: 50,
      returnIntervals: 49,
    });
    // A threshold-reaching run on the short window fails coverage all the same
    // (§7: incomplete coverage yields STALE_DATA or COVERAGE_INSUFFICIENT).
    const moved = classifyMove(
      chain(50, 900, {
        closeAt: (lag) =>
          lag === 4_500
            ? '102'
            : lag === 3_600
              ? '104.04'
              : lag === 2_700
                ? '106.1208'
                : lag === 1_800
                  ? '108.243216'
                  : lag === 900
                    ? '110.40808032'
                    : '100',
      }),
      CONFIG,
      TICK,
    );
    expect(moved.status).toBe('COVERAGE_INSUFFICIENT');
    expect(moved.interval).toBeNull();
  });

  it('a threshold-reaching move on full coverage emits the interval', () => {
    // Flat 100s, then five +2% closes: 8% is reached at the fourth +2% return
    // (preferred over acute 3%), extension pulls the start back one more +2%
    // step and stops at the zero return of the flat run.
    const closeAt = (lag: number): string | null => {
      if (lag === 900) return '110.40808032';
      if (lag === 1_800) return '108.243216';
      if (lag === 2_700) return '106.1208';
      if (lag === 3_600) return '104.04';
      if (lag === 4_500) return '102';
      return '100';
    };
    const result = classifyMove(chain(97, 900, { closeAt }), CONFIG, TICK, ['cg-ohlcv-test-1']);
    expect(result.status).toBe('MOVE');
    expect(result.eligibleCloses).toBe(97);
    expect(result.returnIntervals).toBe(96);
    const interval = result.interval!;
    expect(interval.classifier_version).toBe('1.0.0');
    expect(interval.threshold).toBe('8');
    expect(interval.direction).toBe('up');
    expect(interval.cumulative_return_pre_extension).toBe('8.24321600');
    expect(interval.cumulative_return_extended).toBe('10.40808032');
    // Five +2% candles; usable[extended.start]'s close is the prior close
    // anchoring move_start, not itself counted.
    expect(interval.candle_count).toBe(5);
    expect(interval.search_cap_intervals).toBe(96);
    expect(interval.candle_coverage_status).toBe('FULL');
    expect(interval.no_configured_move).toBe(false);
    expect(interval.source_call_ids).toEqual(['cg-ohlcv-test-1']);
    const iso = (lagSeconds: number): string => new Date(TICK_MS - lagSeconds * 1000).toISOString();
    expect(interval.move_start).toBe(iso(5_400));
    expect(interval.pre_extension_start).toBe(iso(4_500));
    expect(interval.pre_extension_end).toBe(iso(900));
    expect(interval.move_end).toBe(iso(900));
  });

  it('interior null close is missing data — never bridged or zeroed', () => {
    // The 600-minute slot is present but its close is null: treated as a
    // contiguity break (zeroing it would fabricate −100%, carrying the prior
    // close forward would fabricate a flat window).
    const rows = chain(98, 900, { closeAt: (lag) => (lag === 36_000 ? null : '100') });
    const result = classifyMove(rows, CONFIG, TICK);
    expect(result.status).toBe('COVERAGE_INSUFFICIENT');
    expect(result.interval).toBeNull();
    expect(result.eligibleCloses).toBe(97);
  });
});
