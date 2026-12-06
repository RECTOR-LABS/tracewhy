import { describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../config/target';
import type { FreshnessLimits } from '../config/target';
import {
  CANDLE_LAST_CLOSE_LIMIT_SECONDS,
  assessCandleFreshness,
  assessFreshness,
} from './freshness';

/** Tick instant at a production schedule boundary (:15 UTC). */
const TICK_MS = Date.parse('2026-12-06T00:15:00.000Z');

const makeLimits = (p95Seconds: number): FreshnessLimits => ({
  market_24h: 900,
  pool_trade: { floor: 180, cap: 300, p95_seconds: p95Seconds, mode: 'p95_plus_60' },
  candle_last_close: 1020,
  rpc: 120,
});

const isoSecondsBefore = (tickMs: number, seconds: number): string =>
  new Date(tickMs - seconds * 1000).toISOString();

describe('assessFreshness market_24h', () => {
  it('passes a provider timestamp exactly 900 s old at acquisition (boundary inclusive)', () => {
    const acquiredAt = new Date(TICK_MS);
    const assessment = assessFreshness(
      'market_24h',
      isoSecondsBefore(TICK_MS, 900),
      acquiredAt,
      makeLimits(0),
    );
    expect(assessment).toMatchObject({
      field_group: 'market_24h',
      provider_timestamp: isoSecondsBefore(TICK_MS, 900),
      acquisition_at: acquiredAt.toISOString(),
      measured_lag_seconds: 900,
      applicable_limit_seconds: 900,
      proxy_timestamp: false,
      passed: true,
    });
  });

  it('fails a provider timestamp 901 s old', () => {
    const assessment = assessFreshness(
      'market_24h',
      isoSecondsBefore(TICK_MS, 901),
      new Date(TICK_MS),
      makeLimits(0),
    );
    expect(assessment.passed).toBe(false);
    expect(assessment.measured_lag_seconds).toBe(901);
  });
});

describe('assessFreshness pool_trade', () => {
  it('derives the limit as p95 + 60 s: p95 200 → 260 (pass at 260, fail at 261)', () => {
    const acquiredAt = new Date(TICK_MS);
    const atLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 260),
      acquiredAt,
      makeLimits(200),
    );
    const pastLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 261),
      acquiredAt,
      makeLimits(200),
    );
    expect(atLimit.applicable_limit_seconds).toBe(260);
    expect(atLimit.passed).toBe(true);
    expect(pastLimit.passed).toBe(false);
  });

  it('caps the limit at 300 s: p95 500 → 300 (pass at 300, fail at 301)', () => {
    const acquiredAt = new Date(TICK_MS);
    const atLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 300),
      acquiredAt,
      makeLimits(500),
    );
    const pastLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 301),
      acquiredAt,
      makeLimits(500),
    );
    expect(atLimit.applicable_limit_seconds).toBe(300);
    expect(atLimit.passed).toBe(true);
    expect(pastLimit.passed).toBe(false);
  });

  it('floors the limit at 180 s: p95 0 → 180 (pass at 180, fail at 181)', () => {
    const acquiredAt = new Date(TICK_MS);
    const atLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 180),
      acquiredAt,
      makeLimits(0),
    );
    const pastLimit = assessFreshness(
      'pool_trade',
      isoSecondsBefore(TICK_MS, 181),
      acquiredAt,
      makeLimits(0),
    );
    expect(atLimit.applicable_limit_seconds).toBe(180);
    expect(atLimit.passed).toBe(true);
    expect(pastLimit.passed).toBe(false);
  });
});

describe('assessFreshness proxy timestamp', () => {
  it('flags a null provider timestamp and judges acquisition recency as a labeled proxy', () => {
    const acquiredAt = new Date(TICK_MS);
    const assessment = assessFreshness('pool_trade', null, acquiredAt, makeLimits(200));
    expect(assessment.proxy_timestamp).toBe(true);
    expect(assessment.provider_timestamp).toBeNull();
    expect(assessment.acquisition_at).toBe(acquiredAt.toISOString());
    expect(assessment.measured_lag_seconds).toBe(0);
    expect(assessment.passed).toBe(true);
  });

  it('fails closed on an unparseable provider timestamp (never proxies a schema error)', () => {
    const assessment = assessFreshness('market_24h', 'not-a-timestamp', new Date(TICK_MS), makeLimits(0));
    expect(assessment.proxy_timestamp).toBe(false);
    expect(assessment.measured_lag_seconds).toBeNull();
    expect(assessment.passed).toBe(false);
  });
});

describe('assessFreshness rpc', () => {
  it('passes retrieval 119 s before the tick', () => {
    const assessment = assessFreshness(
      'rpc',
      null,
      new Date(TICK_MS - 119_000),
      makeLimits(0),
      new Date(TICK_MS),
    );
    expect(assessment.passed).toBe(true);
    expect(assessment.measured_lag_seconds).toBe(119);
    expect(assessment.applicable_limit_seconds).toBe(120);
  });

  it('passes retrieval exactly 120 s before the tick (inclusive)', () => {
    const assessment = assessFreshness(
      'rpc',
      null,
      new Date(TICK_MS - 120_000),
      makeLimits(0),
      new Date(TICK_MS),
    );
    expect(assessment.passed).toBe(true);
  });

  it('fails retrieval 121 s before the tick', () => {
    const assessment = assessFreshness(
      'rpc',
      null,
      new Date(TICK_MS - 121_000),
      makeLimits(0),
      new Date(TICK_MS),
    );
    expect(assessment.passed).toBe(false);
    expect(assessment.measured_lag_seconds).toBe(121);
  });

  it('requires tickTime for the rpc group', () => {
    expect(() =>
      assessFreshness('rpc', null, new Date(TICK_MS - 10_000), makeLimits(0)),
    ).toThrow(TypeError);
  });
});

describe('assessCandleFreshness', () => {
  it('passes a last eligible close 1,019 s old', () => {
    const assessment = assessCandleFreshness(TICK_MS - 1_019_000, new Date(TICK_MS));
    expect(assessment).toMatchObject({
      field_group: 'candles',
      provider_timestamp: new Date(TICK_MS - 1_019_000).toISOString(),
      measured_lag_seconds: 1019,
      applicable_limit_seconds: 1020,
      passed: true,
    });
  });

  it('passes a last eligible close exactly 1,020 s old (boundary inclusive)', () => {
    const assessment = assessCandleFreshness(TICK_MS - 1_020_000, new Date(TICK_MS));
    expect(assessment.passed).toBe(true);
  });

  it('fails a last eligible close 1,021 s old', () => {
    const assessment = assessCandleFreshness(TICK_MS - 1_021_000, new Date(TICK_MS));
    expect(assessment.passed).toBe(false);
    expect(assessment.measured_lag_seconds).toBe(1021);
  });

  it('fails when the last eligible close is missing (null close is missing data, never zero)', () => {
    const assessment = assessCandleFreshness(null, new Date(TICK_MS));
    expect(assessment.passed).toBe(false);
    expect(assessment.measured_lag_seconds).toBeNull();
    expect(assessment.provider_timestamp).toBeNull();
    expect(assessment.proxy_timestamp).toBe(false);
  });

  it('never consults open-time age: a fresh open cannot rescue a 2,000 s-old close', () => {
    // Candle open 60 s before the tick (fresh), last eligible close 2,000 s old.
    // Open-time age is structurally absent from the assessment inputs (SPEC-BE §11).
    const openMs = TICK_MS - 60_000;
    const assessment = assessCandleFreshness(TICK_MS - 2_000_000, new Date(TICK_MS));
    expect(openMs).toBeLessThan(TICK_MS);
    expect(assessment.passed).toBe(false);
    expect(assessment.measured_lag_seconds).toBe(2000);
  });

  it('pins the 1,020 s rule to the frozen config candle_last_close', () => {
    expect(CANDLE_LAST_CLOSE_LIMIT_SECONDS).toBe(
      loadTargetConfig('production').freshness_limits.candle_last_close,
    );
  });
});
