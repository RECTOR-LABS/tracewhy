/**
 * Field-group and candle freshness assessment (SPEC-BE §11; §7/§11 candle rule).
 *
 * - `assessFreshness` judges a field group's provider timestamp against its
 *   group limit: `market_24h` ≤ 900 s; `pool_trade` = `min(cap, max(floor, p95 + 60))`
 *   with `p95_seconds` frozen in `TargetConfig.freshness_limits`; `rpc` judges
 *   retrieval time within 120 s of the tick (retrieval lag, not provider lag).
 *   The reference instant for `market_24h`/`pool_trade` lag is the provider
 *   timestamp measured at acquisition — `tick_time` never enters a field-group
 *   lag (it anchors run-level freshness and the rpc retrieval rule only).
 * - A null provider timestamp substitutes acquisition time as a labeled proxy
 *   (`proxy_timestamp`), never silently; an unparseable provider timestamp fails
 *   closed without proxying (NULL and INVALID_SCHEMA stay distinct, §15).
 * - `assessCandleFreshness` applies solely the last-eligible-close rule:
 *   `tick_time − candle_close_time ≤ 1,020 s` (= 15 min cadence + 120 s finality).
 *   Open-time age and acquisition time are never consulted; a null close is
 *   missing data and fails, never zero.
 * - A failed assessment records `passed: false`; the caller raises `STALE_DATA`.
 *
 * Assessments carry the field names of the manifest's `FreshnessAssessmentSchema`
 * (Task 22). Candle rows leave `acquisition_at` null here — the run record
 * completes it with the candle request's acquisition time before publication.
 */

import type { FreshnessLimits } from '../config/target';

export type FieldGroup = 'market_24h' | 'pool_trade' | 'rpc';

export type FreshnessAssessment = {
  field_group: FieldGroup | 'candles';
  provider_timestamp: string | null;
  acquisition_at: string | null;
  measured_lag_seconds: number | null;
  applicable_limit_seconds: number;
  p50_seconds: number | null;
  p95_seconds: number | null;
  proxy_timestamp: boolean;
  passed: boolean;
};

/**
 * Last-eligible-close staleness limit in seconds: 15-minute cadence + 120 s
 * finality buffer. Mirrors `TargetConfig.freshness_limits.candle_last_close`
 * (frozen at 1020 in both profiles); the config test pins the equality.
 */
export const CANDLE_LAST_CLOSE_LIMIT_SECONDS = 1020;

function poolTradeLimitSeconds(limits: FreshnessLimits): number {
  const { floor, cap, p95_seconds } = limits.pool_trade;
  return Math.min(cap, Math.max(floor, p95_seconds + 60));
}

/** A field-group assessment: the provider timestamp reference guarantees a string acquisition instant. */
export type FieldFreshnessAssessment = FreshnessAssessment & { acquisition_at: string };

export function assessFreshness(
  group: FieldGroup,
  providerTs: string | null,
  acquiredAt: Date,
  limits: FreshnessLimits,
  tickTime?: Date,
): FieldFreshnessAssessment {
  if (group === 'rpc') {
    if (tickTime === undefined) {
      throw new TypeError('rpc freshness requires tickTime (retrieval within 120 s of the tick)');
    }
    const lagSeconds = (tickTime.getTime() - acquiredAt.getTime()) / 1000;
    return {
      field_group: 'rpc',
      provider_timestamp: providerTs,
      acquisition_at: acquiredAt.toISOString(),
      measured_lag_seconds: lagSeconds,
      applicable_limit_seconds: limits.rpc,
      p50_seconds: null,
      p95_seconds: null,
      proxy_timestamp: providerTs === null,
      passed: lagSeconds <= limits.rpc,
    };
  }

  const proxy = providerTs === null;
  const referenceMs = proxy ? acquiredAt.getTime() : Date.parse(providerTs);
  const lagMs = acquiredAt.getTime() - referenceMs;
  const measurable = proxy || !Number.isNaN(lagMs);
  const limitSeconds = group === 'market_24h' ? limits.market_24h : poolTradeLimitSeconds(limits);
  return {
    field_group: group,
    provider_timestamp: providerTs,
    acquisition_at: acquiredAt.toISOString(),
    measured_lag_seconds: measurable ? lagMs / 1000 : null,
    applicable_limit_seconds: limitSeconds,
    p50_seconds: null,
    p95_seconds: null,
    proxy_timestamp: proxy,
    passed: measurable && lagMs / 1000 <= limitSeconds,
  };
}

export function assessCandleFreshness(
  lastEligibleCloseMs: number | null,
  tickTime: Date,
): FreshnessAssessment {
  if (lastEligibleCloseMs === null) {
    return {
      field_group: 'candles',
      provider_timestamp: null,
      acquisition_at: null,
      measured_lag_seconds: null,
      applicable_limit_seconds: CANDLE_LAST_CLOSE_LIMIT_SECONDS,
      p50_seconds: null,
      p95_seconds: null,
      proxy_timestamp: false,
      passed: false,
    };
  }
  const lagSeconds = (tickTime.getTime() - lastEligibleCloseMs) / 1000;
  return {
    field_group: 'candles',
    provider_timestamp: new Date(lastEligibleCloseMs).toISOString(),
    acquisition_at: null,
    measured_lag_seconds: lagSeconds,
    applicable_limit_seconds: CANDLE_LAST_CLOSE_LIMIT_SECONDS,
    p50_seconds: null,
    p95_seconds: null,
    proxy_timestamp: false,
    passed: lagSeconds <= CANDLE_LAST_CLOSE_LIMIT_SECONDS,
  };
}
