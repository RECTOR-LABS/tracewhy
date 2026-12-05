/**
 * Move-classifier math fixtures (SPEC-BE §7 Returns and selection; Task 28).
 *
 * Every fixture is authored decimal-exact, so each expected percent string is
 * the full-precision decimal.js value at the declared places — never a float
 * approximation, never a summed percentage.
 */

import { describe, expect, it } from 'vitest';

import { DECIMAL, fmt } from '../decimal';
import {
  CUMULATIVE_PERCENT_PLACES,
  RETURN_PLACES,
  candleReturns,
  extendBackward,
  selectInterval,
} from './math';
import type { EligibleRow } from './math';

function row(index: number, close: string, isEmpty = false): EligibleRow {
  return { index, close, isEmpty };
}

/** A base close followed by consecutive candle closes, e.g. +1% steps from 100. */
function contiguousRows(baseClose: string, closes: string[]): EligibleRow[] {
  return [row(0, baseClose), ...closes.map((close, i) => row(i + 1, close))];
}

const THRESHOLDS = { acute: '3', large: '8' };

/** Canonical §7 fixture: base 100 plus five candles each returning exactly +1%. */
const FIVE_UP_ROWS = contiguousRows('100', [
  '101',
  '102.01',
  '103.0301',
  '104.060401',
  '105.10100501',
]);

describe('fmt', () => {
  it('pads to the declared places', () => {
    expect(fmt(DECIMAL('3.0301'), 8)).toBe('3.03010000');
    expect(fmt(DECIMAL('-2.9701'), 8)).toBe('-2.97010000');
    expect(fmt(DECIMAL('0'), 8)).toBe('0.00000000');
  });

  it('rounds half away from zero (ROUND_HALF_UP)', () => {
    expect(fmt(DECIMAL('0.000000015'), 8)).toBe('0.00000002');
    expect(fmt(DECIMAL('-0.000000015'), 8)).toBe('-0.00000002');
    expect(fmt(DECIMAL('0.000000004'), 8)).toBe('0.00000000');
  });

  it('suppresses exponent notation for large and tiny magnitudes', () => {
    expect(fmt(DECIMAL('1e21'), 8)).toBe('1000000000000000000000.00000000');
    expect(fmt(DECIMAL('-1.5e25'), 2)).toBe('-15000000000000000000000000.00');
    expect(fmt(DECIMAL('1e-10'), 12)).toBe('0.000000000100');
    expect(fmt(DECIMAL('1e-30'), 8)).toBe('0.00000000');
  });

  it('normalizes a value rounding to zero to the unsigned zero string', () => {
    expect(fmt(DECIMAL('-0.000000001'), 8)).toBe('0.00000000');
    expect(fmt(DECIMAL('-0.4'), 0)).toBe('0');
    expect(fmt(DECIMAL('0'), 0)).toBe('0');
  });
});

describe('candleReturns', () => {
  it('computes one decimal return per adjacent pair', () => {
    expect(candleReturns(contiguousRows('100', ['101', '202']))).toEqual([
      '0.01000000',
      '1.00000000',
    ]);
  });

  it('matches direct decimal division for non-terminating ratios', () => {
    const returns = candleReturns(contiguousRows('100', ['101', '50']));
    const expected = fmt(DECIMAL('50').div(DECIMAL('101')).minus(1), RETURN_PLACES);
    expect(returns).toEqual(['0.01000000', expected]);
  });

  it('emits the neutral zero return for an explicit empty row', () => {
    const rows = [row(0, '100'), row(1, '100', true), row(2, '105')];
    expect(candleReturns(rows)).toEqual(['0.00000000', '0.05000000']);
  });

  it('serializes a sub-place drift as the unsigned zero return', () => {
    expect(candleReturns(contiguousRows('100', ['99.999999999']))).toEqual(['0.00000000']);
  });

  it('returns no intervals for fewer than two rows', () => {
    expect(candleReturns([])).toEqual([]);
    expect(candleReturns([row(0, '100')])).toEqual([]);
  });
});

describe('selectInterval', () => {
  it('selects the latest 3% start in the canonical five-candle case', () => {
    const returns = candleReturns(FIVE_UP_ROWS);
    expect(returns).toEqual([
      '0.01000000',
      '0.01000000',
      '0.01000000',
      '0.01000000',
      '0.01000000',
    ]);
    expect(selectInterval(returns, THRESHOLDS)).toEqual({
      start: 2,
      end: 4,
      threshold: '3',
      direction: 'up',
      cumulative: '3.03010000',
    });
  });

  it('mirrors selection on a monotonic down run', () => {
    const returns = candleReturns(
      contiguousRows('100', ['99', '98.01', '97.0299', '96.059601', '95.09900499']),
    );
    // 0.99^4 − 1 is the first cumulative to reach −3% scanning newest → oldest.
    expect(selectInterval(returns, THRESHOLDS)).toEqual({
      start: 1,
      end: 4,
      threshold: '3',
      direction: 'down',
      cumulative: '-3.94039900',
    });
  });

  it('treats the exact threshold as inclusive for both severities', () => {
    expect(selectInterval(['0.03000000'], THRESHOLDS)).toEqual({
      start: 0,
      end: 0,
      threshold: '3',
      direction: 'up',
      cumulative: '3.00000000',
    });
    expect(selectInterval(['0.08000000'], THRESHOLDS)).toEqual({
      start: 0,
      end: 0,
      threshold: '8',
      direction: 'up',
      cumulative: '8.00000000',
    });
  });

  it('selects across a gap-through-threshold jump', () => {
    // The cumulative leaps 1.5% → 3.53% between candidate starts, never landing near 3%.
    expect(selectInterval(['0.00500000', '0.02000000', '0.01500000'], THRESHOLDS)).toEqual({
      start: 1,
      end: 2,
      threshold: '3',
      direction: 'up',
      cumulative: '3.53000000',
    });
  });

  it('returns null when no start reaches either threshold', () => {
    expect(selectInterval(['0.01000000', '0.01000000'], THRESHOLDS)).toBeNull();
    expect(selectInterval([], THRESHOLDS)).toBeNull();
  });

  it('prefers the 8% interval when both severities are reachable (up)', () => {
    // The latest-starting 3% interval starts at 1 (3.02%); the 8% interval starts at 0 (9.2012%).
    expect(selectInterval(['0.06000000', '0.01000000', '0.02000000'], THRESHOLDS)).toEqual({
      start: 0,
      end: 2,
      threshold: '8',
      direction: 'up',
      cumulative: '9.20120000',
    });
  });

  it('prefers the 8% interval when both severities are reachable (down)', () => {
    // The latest-starting 3% interval starts at 1 (−3.47%); the 8% interval starts at 0 (−9.2618%).
    expect(selectInterval(['-0.06000000', '-0.02000000', '-0.01500000'], THRESHOLDS)).toEqual({
      start: 0,
      end: 2,
      threshold: '8',
      direction: 'down',
      cumulative: '-9.26180000',
    });
  });

  it('echoes the configured threshold strings verbatim', () => {
    expect(selectInterval(['0.01000000', '0.02000000'], { acute: '2', large: '9' })).toEqual({
      start: 1,
      end: 1,
      threshold: '2',
      direction: 'up',
      cumulative: '2.00000000',
    });
  });
});

describe('extendBackward', () => {
  it('pulls the canonical interval back over all five candles and recomputes', () => {
    const returns = candleReturns(FIVE_UP_ROWS);
    const selected = selectInterval(returns, THRESHOLDS);
    const expected = fmt(DECIMAL('1.01').pow(5).minus(1).times(100), CUMULATIVE_PERCENT_PLACES);
    expect(expected).toBe('5.10100501');
    expect(selected).not.toBeNull();
    expect(extendBackward(returns, selected!)).toEqual({ start: 0, cumulative: expected });
  });

  it('extends over a same-signed run and recomputes the cumulative', () => {
    const returns = ['0.02000000', '0.01000000', '0.01000000', '0.02000000', '0.01000000'];
    const selected = selectInterval(returns, THRESHOLDS);
    expect(selected).toEqual({
      start: 3,
      end: 4,
      threshold: '3',
      direction: 'up',
      cumulative: '3.02000000',
    });
    expect(extendBackward(returns, selected!)).toEqual({ start: 0, cumulative: '7.19251604' });
  });

  it('stops extension at a direction change even with earlier same-signed candles', () => {
    const returns = ['0.02000000', '-0.01000000', '0.05000000', '0.01000000'];
    const selected = selectInterval(returns, THRESHOLDS);
    expect(selected).toEqual({
      start: 2,
      end: 3,
      threshold: '3',
      direction: 'up',
      cumulative: '6.05000000',
    });
    expect(extendBackward(returns, selected!)).toEqual({ start: 2, cumulative: '6.05000000' });
  });

  it('stops extension at a neutral zero-return (empty) row', () => {
    const returns = ['0.01000000', '0.00000000', '0.03000000'];
    const selected = selectInterval(returns, THRESHOLDS);
    expect(selected).toEqual({
      start: 2,
      end: 2,
      threshold: '3',
      direction: 'up',
      cumulative: '3.00000000',
    });
    expect(extendBackward(returns, selected!)).toEqual({ start: 2, cumulative: '3.00000000' });
  });

  it('recomputes the cumulative over an extended down interval', () => {
    const returns = ['-0.01000000', '-0.01000000', '-0.01000000', '-0.02000000'];
    const selected = selectInterval(returns, THRESHOLDS);
    expect(selected).toEqual({
      start: 1,
      end: 3,
      threshold: '3',
      direction: 'down',
      cumulative: '-3.95020000',
    });
    expect(extendBackward(returns, selected!)).toEqual({ start: 0, cumulative: '-4.91069800' });
  });
});
