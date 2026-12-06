/**
 * Field-group lag sampling (§11, §19 — the daily telemetry refresh).
 *
 * Samples the two freshness field groups against the live CoinGecko facade:
 * `market_24h` from `/coins/markets` (`last_updated` provider timestamp) and
 * `pool_trade` from the pool detail call (no freshness timestamp on the
 * frozen wire schema — the §11 labelled acquisition-time proxy applies). The
 * reference instant for field-group lag is the provider timestamp measured
 * at acquisition (Task 26 ruling); `tick_time` never enters it. The frozen
 * `TargetConfig.freshness_limits` limits are applied read-only — a limit
 * change is a new registered config, never a telemetry rewrite.
 *
 * Each sample persists as a `freshness_samples` row attached to the latest
 * run (the §19 refresh runs after Day 1 — with no runs there is nothing to
 * sample against). A failed call persists an honest failed sample
 * (`measured_lag_seconds` NULL, `passed` 0) instead of a proxy pass.
 */

import type { CgCallBody, CgClient } from '../coingecko/client';
import { fetchAcquisition } from '../coingecko/endpoints';
import type { TargetConfig, FreshnessLimits } from '../../config/target';
import type { DbClient } from '../db/client';
import { assessFreshness, type FieldFreshnessAssessment } from '../freshness';

export interface FieldSampleOutcome {
  field_group: 'market_24h' | 'pool_trade';
  lag_seconds: number | null;
  passed: boolean;
  proxy_timestamp: boolean;
  call_failed: boolean;
}

interface SampleRecord {
  assessment: FieldFreshnessAssessment;
  callFailed: boolean;
}

function marketProviderTimestamp(body: CgCallBody | null): string | null {
  if (body === null || !Array.isArray(body.parsed)) return null;
  const first = body.parsed[0] as { last_updated?: unknown } | undefined;
  const value = first?.['last_updated'];
  return typeof value === 'string' ? value : null;
}

function failedSample(
  group: 'market_24h' | 'pool_trade',
  acquisitionAt: string,
  limits: FreshnessLimits,
): SampleRecord {
  const applicable =
    group === 'market_24h'
      ? limits.market_24h
      : Math.min(limits.pool_trade.cap, Math.max(limits.pool_trade.floor, limits.pool_trade.p95_seconds + 60));
  return {
    assessment: {
      field_group: group,
      provider_timestamp: null,
      acquisition_at: acquisitionAt,
      measured_lag_seconds: null,
      applicable_limit_seconds: applicable,
      p50_seconds: null,
      p95_seconds: null,
      proxy_timestamp: false,
      passed: false,
    },
    callFailed: true,
  };
}

/**
 * One sampled call: `call` returns the acquisition completion instant and the
 * provider timestamp to judge (null proxies the acquisition time per §11),
 * or null when the provider returned no body. Any thrown transport/schema
 * error becomes a failed sample, never a fabricated lag.
 */
async function sampleGroup(
  group: 'market_24h' | 'pool_trade',
  limits: FreshnessLimits,
  call: () => Promise<{ completedAt: Date; providerTimestamp: string | null } | null>,
): Promise<SampleRecord> {
  const startedAt = new Date().toISOString();
  try {
    const outcome = await call();
    if (outcome === null) return failedSample(group, startedAt, limits);
    const assessment = assessFreshness(group, outcome.providerTimestamp, outcome.completedAt, limits);
    return { assessment, callFailed: false };
  } catch {
    return failedSample(group, startedAt, limits);
  }
}

async function persistSample(
  db: DbClient,
  runId: string,
  sample: SampleRecord,
  createdAt: string,
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO freshness_samples (
            run_id, field_group, provider_timestamp, acquisition_at, measured_lag_seconds,
            applicable_limit_seconds, p50_seconds, p95_seconds, proxy_timestamp, passed,
            created_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
    args: [
      runId,
      sample.assessment.field_group,
      sample.assessment.provider_timestamp,
      sample.assessment.acquisition_at,
      sample.assessment.measured_lag_seconds,
      sample.assessment.applicable_limit_seconds,
      sample.assessment.proxy_timestamp ? 1 : 0,
      sample.assessment.passed ? 1 : 0,
      createdAt,
    ],
  });
}

/**
 * Samples both field groups, persists one `freshness_samples` row per group
 * and returns the outcomes for the response body.
 */
export async function sampleFieldLag(
  db: DbClient,
  cg: CgClient,
  config: TargetConfig,
  runId: string,
): Promise<FieldSampleOutcome[]> {
  const limits = config.freshness_limits;

  const markets = await sampleGroup('market_24h', limits, async () => {
    const fetched = await fetchAcquisition(cg, 'markets');
    const completedAt = new Date(fetched.acquisition.request_completed_at ?? new Date().toISOString());
    if (fetched.body === null) return null;
    return { completedAt, providerTimestamp: marketProviderTimestamp(fetched.body) };
  });

  const pool = await sampleGroup('pool_trade', limits, async () => {
    const fetched = await fetchAcquisition(cg, 'poolDetail', { pool: config.pool });
    const completedAt = new Date(fetched.acquisition.request_completed_at ?? new Date().toISOString());
    // No provider freshness timestamp on the frozen pool wire (G11): the
    // labelled acquisition-time proxy is the §11 rule — telemetry, not
    // enforcement.
    return { completedAt, providerTimestamp: null };
  });

  const createdAt = new Date().toISOString();
  await persistSample(db, runId, markets, createdAt);
  await persistSample(db, runId, pool, createdAt);

  return [
    {
      field_group: 'market_24h',
      lag_seconds: markets.assessment.measured_lag_seconds,
      passed: markets.assessment.passed,
      proxy_timestamp: markets.assessment.proxy_timestamp,
      call_failed: markets.callFailed,
    },
    {
      field_group: 'pool_trade',
      lag_seconds: pool.assessment.measured_lag_seconds,
      passed: pool.assessment.passed,
      proxy_timestamp: pool.assessment.proxy_timestamp,
      call_failed: pool.callFailed,
    },
  ];
}
