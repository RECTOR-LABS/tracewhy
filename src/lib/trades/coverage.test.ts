import { describe, expect, it } from 'vitest';

import { TradeCoverageSchema, type TradeCoverage } from '../entities';
import { assessTradeCoverage, partitionAnomalous } from './coverage';

import type { TradePage, TradeRow } from './coverage';

const MOVE_START_MS = Date.parse('2026-12-05T00:00:00Z');
const MOVE_END_MS = Date.parse('2026-12-05T00:05:00Z');
const WINDOW = { startMs: MOVE_START_MS, endMs: MOVE_END_MS };

function row(txHash: string, blockTimestampMs: number | null, isAnomalous = false): TradeRow {
  return { txHash, blockTimestampMs, kind: 'buy', volumeInUsd: '1250.50', isAnomalous };
}

function page(rows: TradeRow[], nextCursor: string | null = null): TradePage {
  return { rows, nextCursor };
}

describe('assessTradeCoverage', () => {
  it('full window → FULL and both hypotheses allowed', () => {
    const pages = [
      page([
        row('tx-0', MOVE_START_MS - 120_000),
        row('tx-1', MOVE_START_MS),
        row('tx-2', MOVE_START_MS + 60_000),
        row('tx-3', MOVE_END_MS),
      ]),
    ];

    const coverage = assessTradeCoverage(pages, WINDOW, 'MOVE');

    expect(coverage.coverage_state).toBe('FULL');
    expect(coverage.allowed_hypotheses).toEqual(['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT']);
    expect(coverage.truncated).toBe(false);
    expect(coverage.next_cursor).toBeNull();
    expect(coverage.returned_rows).toBe(4);
    expect(coverage.first_trade_time).toBe(new Date(MOVE_START_MS - 120_000).toISOString());
    expect(coverage.last_trade_time).toBe(new Date(MOVE_END_MS).toISOString());
    expect(coverage.requested_start).toBe(new Date(MOVE_START_MS).toISOString());
    expect(coverage.requested_end).toBe(new Date(MOVE_END_MS).toISOString());
    expect(coverage.padded_start).toBe(new Date(MOVE_START_MS - 300_000).toISOString());
    expect(coverage.padded_end).toBe(new Date(MOVE_END_MS + 300_000).toISOString());
    expect(TradeCoverageSchema.safeParse(coverage).success).toBe(true);
  });

  it('first trade after moveStart → START_NOT_COVERED, allowed = []', () => {
    const pages = [page([row('tx-0', MOVE_START_MS + 30_000), row('tx-1', MOVE_END_MS + 60_000)])];

    const coverage = assessTradeCoverage(pages, WINDOW, 'MOVE');

    expect(coverage.coverage_state).toBe('START_NOT_COVERED');
    expect(coverage.allowed_hypotheses).toEqual([]);
    expect(coverage.first_trade_time).toBe(new Date(MOVE_START_MS + 30_000).toISOString());
    expect(coverage.last_trade_time).toBe(new Date(MOVE_END_MS + 60_000).toISOString());
  });

  it('last trade before moveEnd → END_NOT_COVERED', () => {
    const pages = [page([row('tx-0', MOVE_START_MS - 60_000), row('tx-1', MOVE_END_MS - 30_000)])];

    const coverage = assessTradeCoverage(pages, WINDOW, 'MOVE');

    expect(coverage.coverage_state).toBe('END_NOT_COVERED');
    expect(coverage.allowed_hypotheses).toEqual([]);
  });

  it('TRUNCATED forbids POOL_ACTIVITY_CONTEXT and ANOMALOUS_TRADE_CONTEXT', () => {
    const pages = [
      page([row('tx-0', MOVE_START_MS), row('tx-1', MOVE_END_MS)]),
      page([row('tx-2', MOVE_START_MS - 30_000), row('tx-3', MOVE_END_MS + 30_000)], 'cursor-2'),
    ];

    const coverage = assessTradeCoverage(pages, WINDOW, 'MOVE');

    expect(coverage.coverage_state).toBe('TRUNCATED');
    expect(coverage.truncated).toBe(true);
    expect(coverage.next_cursor).toBe('cursor-2');
    expect(coverage.allowed_hypotheses).not.toContain('POOL_ACTIVITY_CONTEXT');
    expect(coverage.allowed_hypotheses).not.toContain('ANOMALOUS_TRADE_CONTEXT');
    expect(coverage.allowed_hypotheses).toEqual([]);
  });

  it('empty pages → NO_TRADES_OBSERVED (never zero activity)', () => {
    const emptyPage = assessTradeCoverage([page([])], WINDOW, 'MOVE');
    const noPages = assessTradeCoverage([], WINDOW, 'MOVE');

    for (const coverage of [emptyPage, noPages]) {
      expect(coverage.coverage_state).toBe('NO_TRADES_OBSERVED');
      expect(coverage.allowed_hypotheses).toEqual([]);
      expect(coverage.returned_rows).toBe(0);
      expect(coverage.first_trade_time).toBeNull();
      expect(coverage.last_trade_time).toBeNull();
    }
  });

  it('QUIET mode → QUIET_BASELINE', () => {
    const pages = [page([row('tx-0', MOVE_START_MS), row('tx-1', MOVE_END_MS)])];

    const coverage = assessTradeCoverage(pages, WINDOW, 'QUIET');

    expect(coverage.coverage_state).toBe('QUIET_BASELINE');
    expect(coverage.allowed_hypotheses).toEqual([]);
    expect(coverage.returned_rows).toBe(2);
    expect(coverage.first_trade_time).toBe(new Date(MOVE_START_MS).toISOString());
    expect(coverage.last_trade_time).toBe(new Date(MOVE_END_MS).toISOString());
  });

  it('both ends uncovered → START_NOT_COVERED', () => {
    const pages = [page([row('tx-0', MOVE_START_MS + 60_000), row('tx-1', MOVE_END_MS - 60_000)])];

    const coverage = assessTradeCoverage(pages, WINDOW, 'MOVE');

    expect(coverage.coverage_state).toBe('START_NOT_COVERED');
    expect(coverage.allowed_hypotheses).toEqual([]);
  });

  it('any coverage state short of FULL forbids all hypotheses (data-layer rule)', () => {
    const states: TradeCoverage[] = [
      // START_NOT_COVERED
      assessTradeCoverage([page([row('tx-0', MOVE_START_MS + 30_000), row('tx-1', MOVE_END_MS + 60_000)])], WINDOW, 'MOVE'),
      // END_NOT_COVERED
      assessTradeCoverage([page([row('tx-0', MOVE_START_MS - 60_000), row('tx-1', MOVE_END_MS - 30_000)])], WINDOW, 'MOVE'),
      // TRUNCATED (window span otherwise covered)
      assessTradeCoverage(
        [page([row('tx-0', MOVE_START_MS), row('tx-1', MOVE_END_MS)]), page([], 'cursor-2')],
        WINDOW,
        'MOVE',
      ),
      // NO_TRADES_OBSERVED
      assessTradeCoverage([page([])], WINDOW, 'MOVE'),
      // QUIET_BASELINE
      assessTradeCoverage([page([row('tx-0', MOVE_START_MS), row('tx-1', MOVE_END_MS)])], WINDOW, 'QUIET'),
    ];
    for (const coverage of states) {
      expect(coverage.coverage_state).not.toBe('FULL');
      expect(coverage.allowed_hypotheses).toEqual([]);
    }
  });

  it('rows with null timestamps carry no span evidence', () => {
    const spanning = assessTradeCoverage(
      [page([row('tx-unknown', null), row('tx-0', MOVE_START_MS), row('tx-1', MOVE_END_MS)])],
      WINDOW,
      'MOVE',
    );
    expect(spanning.coverage_state).toBe('FULL');
    expect(spanning.first_trade_time).toBe(new Date(MOVE_START_MS).toISOString());
    expect(spanning.last_trade_time).toBe(new Date(MOVE_END_MS).toISOString());

    const allUnknown = assessTradeCoverage([page([row('tx-a', null), row('tx-b', null)])], WINDOW, 'MOVE');
    expect(allUnknown.coverage_state).toBe('START_NOT_COVERED');
    expect(allUnknown.allowed_hypotheses).toEqual([]);
    expect(allUnknown.first_trade_time).toBeNull();
    expect(allUnknown.last_trade_time).toBeNull();
    expect(allUnknown.returned_rows).toBe(2);
  });
});

describe('partitionAnomalous', () => {
  it('records the anomalous partition counts of the sampled set', () => {
    const rows = [
      row('tx-0', MOVE_START_MS, true),
      row('tx-1', MOVE_START_MS + 1_000),
      row('tx-2', MOVE_END_MS, true),
      row('tx-3', MOVE_END_MS + 1_000),
      row('tx-4', null),
    ];

    expect(partitionAnomalous(rows)).toEqual({ anomalous: 2, normal: 3 });
  });
});
