import { describe, expect, it } from 'vitest';

import { canonicalHash } from '../lib/canonical';
import {
  configHash,
  loadTargetConfig,
  TargetConfigSchema,
  type FreshnessLimits,
  type TargetConfig,
} from './target';

describe('loadTargetConfig', () => {
  it('pins the pre-registered production target (ADR-5)', () => {
    const cfg = loadTargetConfig('production');
    expect(cfg.config_id).toBe('tracewhy:v1:jup');
    expect(cfg.coin_id).toBe('jupiter-exchange-solana');
    expect(cfg.mint).toBe('JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN');
    expect(cfg.network).toBe('solana');
    expect(cfg.pool).toBe('C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg');
    expect(cfg.expected_owners.pool_program).toBe(
      'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo',
    );
    expect(cfg.expected_owners.mint_program).toBe(
      'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    );
    expect(cfg.dex_family).toBe('meteora_dlmm');
    expect(cfg.registered_at).toBe('2026-12-04T00:00:00Z');
  });

  it('carries move thresholds as exact decimal strings', () => {
    expect(loadTargetConfig('production').move_thresholds).toEqual({
      acute_pct: '3',
      large_pct: '8',
    });
  });

  it('freezes the G11 freshness budget into FreshnessLimits', () => {
    const limits: FreshnessLimits = loadTargetConfig('production').freshness_limits;
    expect(limits.market_24h).toBe(900);
    expect(limits.pool_trade).toEqual({
      floor: 180,
      cap: 300,
      p95_seconds: 0,
      mode: 'p95_plus_60',
    });
    expect(limits.candle_last_close).toBe(1020);
    expect(limits.rpc).toBe(120);
  });

  it('pins the bounded acquisition policies', () => {
    const cfg = loadTargetConfig('production');
    expect(cfg.finality_buffer_seconds).toBe(120);
    expect(cfg.candle_coverage_policy).toEqual({
      search_window_hours: 24,
      max_return_intervals: 96,
      required_eligible_closes: 97,
      request_limit: 99,
      aggregate_minutes: 15,
      include_empty_intervals: true,
    });
    expect(cfg.trade_window_policy).toEqual({
      pad_seconds: 300,
      include_anomalous: true,
      max_pages: 2,
      page_size: 300,
      quiet_baseline_minutes: 30,
    });
    expect(cfg.liquidity_prior_policy).toEqual({
      prior_window_seconds: 3600,
      material_change_pct: '5',
    });
    expect(cfg.schedule.cadence_minutes).toBe(15);
    expect(cfg.schedule.anchor).toBe(':00/:15/:30/:45 UTC');
    expect(cfg.schedule.profile).toBe('production');
  });

  it('differs from demo only in schedule fields', () => {
    const production = loadTargetConfig('production');
    const demo = loadTargetConfig('demo');
    expect(demo.schedule).toEqual({
      ...production.schedule,
      profile: 'demo',
      cadence_seconds: 60,
    });
    // The production schedule carries no cadence_seconds at all.
    expect(Object.hasOwn(production.schedule, 'cadence_seconds')).toBe(false);
    // Swapping demo's schedule (and its derived hash) for production's
    // restores the exact production config — nothing else differs.
    expect({ ...demo, schedule: production.schedule, config_hash: production.config_hash }).toEqual(
      production,
    );
    expect(production.config_hash).not.toBe(demo.config_hash);
  });

  it('loads once and returns a deeply frozen config', () => {
    expect(loadTargetConfig('production')).toBe(loadTargetConfig('production'));
    const cfg: TargetConfig = loadTargetConfig('production');
    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.schedule)).toBe(true);
    expect(Object.isFrozen(cfg.expected_owners)).toBe(true);
    expect(Object.isFrozen(cfg.freshness_limits)).toBe(true);
    expect(Object.isFrozen(cfg.freshness_limits.pool_trade)).toBe(true);
    expect(Object.isFrozen(cfg.candle_coverage_policy)).toBe(true);
    expect(Object.isFrozen(cfg.trade_window_policy)).toBe(true);
    expect(Object.isFrozen(cfg.liquidity_prior_policy)).toBe(true);
  });
});

describe('configHash', () => {
  it('is stable across calls and a lowercase 64-hex digest', () => {
    const cfg = loadTargetConfig('production');
    expect(configHash(cfg)).toBe(configHash(cfg));
    expect(configHash(cfg)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is the canonical hash over the config minus config_hash (FR-01)', () => {
    const cfg = loadTargetConfig('production');
    const rebuilt = JSON.parse(JSON.stringify(cfg)) as Record<string, unknown>;
    delete rebuilt.config_hash;
    expect(cfg.config_hash).toBe(canonicalHash(rebuilt));
    expect(cfg.config_hash).toBe(configHash(cfg));
  });

  it('ignores the config_hash field itself', () => {
    const cfg = loadTargetConfig('production');
    expect(configHash({ ...cfg, config_hash: '0'.repeat(64) })).toBe(configHash(cfg));
  });

  it('changes when any target, threshold, schedule or freshness field changes', () => {
    const cfg = loadTargetConfig('production');
    const digest = configHash(cfg);
    // Simulated drift: overrides deliberately exceed the pinned literals.
    const overrides: Array<Record<string, unknown>> = [
      { coin_id: 'other-coin' },
      { mint: 'So11111111111111111111111111111111111111112' },
      { pool: 'C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz' },
      {
        expected_owners: {
          ...cfg.expected_owners,
          pool_program: 'C1MgLojNLWBKADvu9BHdtgzz1oZX4dZ5zGdGcgvvW8Wz',
        },
      },
      { move_thresholds: { acute_pct: '3', large_pct: '9' } },
      { finality_buffer_seconds: 121 },
      { freshness_limits: { ...cfg.freshness_limits, market_24h: 901 } },
      {
        freshness_limits: {
          ...cfg.freshness_limits,
          pool_trade: { ...cfg.freshness_limits.pool_trade, p95_seconds: 37 },
        },
      },
      { schedule: { ...cfg.schedule, cadence_minutes: 5 } },
      {
        candle_coverage_policy: { ...cfg.candle_coverage_policy, request_limit: 98 },
      },
      { trade_window_policy: { ...cfg.trade_window_policy, max_pages: 3 } },
      {
        liquidity_prior_policy: { ...cfg.liquidity_prior_policy, material_change_pct: '6' },
      },
    ];
    for (const override of overrides) {
      expect(configHash({ ...cfg, ...override } as TargetConfig)).not.toBe(digest);
    }
  });

  it('hashes the demo profile differently through its schedule', () => {
    expect(configHash(loadTargetConfig('demo'))).not.toBe(
      configHash(loadTargetConfig('production')),
    );
  });
});

describe('TargetConfigSchema', () => {
  it('accepts both loaded profiles', () => {
    expect(TargetConfigSchema.safeParse(loadTargetConfig('production')).success).toBe(true);
    expect(TargetConfigSchema.safeParse(loadTargetConfig('demo')).success).toBe(true);
  });

  it('rejects cadence_seconds on a production schedule', () => {
    const cfg = loadTargetConfig('demo');
    const schedule: TargetConfig['schedule'] = {
      cadence_minutes: 15,
      anchor: ':00/:15/:30/:45 UTC',
      profile: 'production',
      cadence_seconds: 60,
    };
    expect(TargetConfigSchema.safeParse({ ...cfg, schedule }).success).toBe(false);
  });

  it('rejects a demo schedule without cadence_seconds', () => {
    const cfg = loadTargetConfig('production');
    const schedule: TargetConfig['schedule'] = {
      cadence_minutes: 15,
      anchor: ':00/:15/:30/:45 UTC',
      profile: 'demo',
    };
    expect(TargetConfigSchema.safeParse({ ...cfg, schedule }).success).toBe(false);
  });

  it('rejects unknown keys so document drift cannot slip past the hash (FR-01)', () => {
    const cfg = loadTargetConfig('production');
    expect(TargetConfigSchema.safeParse({ ...cfg, stray_field: true }).success).toBe(false);
    expect(
      TargetConfigSchema.safeParse({
        ...cfg,
        freshness_limits: { ...cfg.freshness_limits, stray: 1 },
      }).success,
    ).toBe(false);
    expect(
      TargetConfigSchema.safeParse({ ...cfg, schedule: { ...cfg.schedule, stray: 1 } }).success,
    ).toBe(false);
  });
});
