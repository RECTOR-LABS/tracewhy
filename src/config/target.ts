/**
 * TargetConfig — the pre-registered, immutable run target (§2, FR-01).
 *
 * The JSON documents of record pin the ADR-5 target identity, thresholds,
 * schedule and freshness budget. `loadTargetConfig` parses one of them once,
 * validates it against `TargetConfigSchema`, computes `config_hash` as the
 * canonical hash over the config minus `config_hash`, and freezes the result.
 * Any change to the target, pool, threshold, schedule, finality buffer or
 * freshness policy yields a new `config_hash` — hash chaining detects
 * modification, it claims no notarization.
 *
 * `p95_seconds` is frozen from the G11 lag budget (plan Task 14 evidence,
 * `evidence/day-1/g11-lag-budget.json`, pool_trade group): the pool wire
 * format carries no freshness timestamp, so the measured p95 is 0 under the
 * labelled acquisition-time proxy and the effective pool/trade limit lands
 * at the 180 s floor via `min(300, max(180, p95 + 60))` (Task 26 applies it).
 *
 * The 60-second demo profile is a labelled wall-clock acceleration only; it
 * changes no market-data behavior and never ships in production config (§2).
 */

import { canonicalHash } from '../lib/canonical';
import { Sha256Hex } from '../lib/entities';
import { z } from 'zod';
import demoTarget from './target.demo.json';
import productionTarget from './target.production.json';

const Base58Address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, 'base58 address');

/** Exact decimal value — never a float (§15 decimal convention). */
const DecimalString = z.string().regex(/^\d+(\.\d+)?$/, 'exact decimal string');

const Rfc3339Utc = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, 'UTC RFC 3339 instant');

const ScheduleSchema = z
  .strictObject({
    cadence_minutes: z.number().int().positive(),
    anchor: z.literal(':00/:15/:30/:45 UTC'),
    profile: z.enum(['production', 'demo']),
    cadence_seconds: z.number().int().positive().optional(),
  })
  .refine(
    (schedule) =>
      schedule.profile === 'production'
        ? schedule.cadence_seconds === undefined
        : schedule.cadence_seconds === 60,
    'production schedules carry no cadence_seconds; the demo profile pins cadence_seconds to 60',
  );

export const FreshnessLimitsSchema = z.strictObject({
  market_24h: z.number().int().positive(),
  pool_trade: z
    .strictObject({
      floor: z.number().int().positive(),
      cap: z.number().int().positive(),
      p95_seconds: z.number().nonnegative(),
      mode: z.literal('p95_plus_60'),
    })
    .refine(
      (poolTrade) => poolTrade.floor <= poolTrade.cap,
      'pool_trade floor must not exceed cap',
    ),
  candle_last_close: z.number().int().positive(),
  rpc: z.number().int().positive(),
});

/** §2 candle-coverage policy: 24 h search cap, 96 returns / 97 closes, limit=99. */
const CandleCoveragePolicySchema = z.strictObject({
  search_window_hours: z.number().int().positive(),
  max_return_intervals: z.number().int().positive(),
  required_eligible_closes: z.number().int().positive(),
  request_limit: z.number().int().positive(),
  aggregate_minutes: z.number().int().positive(),
  include_empty_intervals: z.literal(true),
});

/** §2 trade-window policy: padded move window, two-page cap, quiet baseline. */
const TradeWindowPolicySchema = z.strictObject({
  pad_seconds: z.number().int().positive(),
  include_anomalous: z.literal(true),
  max_pages: z.number().int().positive(),
  page_size: z.number().int().positive(),
  quiet_baseline_minutes: z.number().int().positive(),
});

/** §12.4 liquidity-prior policy: one-hour prior window, 5% material threshold. */
const LiquidityPriorPolicySchema = z.strictObject({
  prior_window_seconds: z.number().int().positive(),
  material_change_pct: DecimalString,
});

export const TargetConfigSchema = z.strictObject({
  config_id: z.literal('tracewhy:v1:jup'),
  coin_id: z.literal('jupiter-exchange-solana'),
  mint: Base58Address,
  network: z.literal('solana'),
  pool: Base58Address,
  expected_owners: z.strictObject({
    pool_program: Base58Address,
    mint_program: Base58Address,
  }),
  dex_family: z.literal('meteora_dlmm'),
  schedule: ScheduleSchema,
  move_thresholds: z.strictObject({ acute_pct: DecimalString, large_pct: DecimalString }),
  finality_buffer_seconds: z.number().int().positive(),
  freshness_limits: FreshnessLimitsSchema,
  candle_coverage_policy: CandleCoveragePolicySchema,
  trade_window_policy: TradeWindowPolicySchema,
  liquidity_prior_policy: LiquidityPriorPolicySchema,
  registered_at: Rfc3339Utc,
  config_hash: Sha256Hex,
});

export type FreshnessLimits = z.infer<typeof FreshnessLimitsSchema>;
export type TargetConfig = z.infer<typeof TargetConfigSchema>;
export type TargetProfile = 'production' | 'demo';

const CONFIG_BY_PROFILE: Record<TargetProfile, unknown> = {
  production: productionTarget,
  demo: demoTarget,
};

const loadedConfigs: Partial<Record<TargetProfile, TargetConfig>> = {};

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

/** FR-01: the canonical hash over the config minus `config_hash` itself. */
export function configHash(config: TargetConfig): string {
  const withoutHash: Record<string, unknown> = { ...config };
  delete withoutHash.config_hash;
  return canonicalHash(withoutHash);
}

/** Loads a profile's document of record once, hashed and deeply frozen (§2). */
export function loadTargetConfig(profile: TargetProfile): TargetConfig {
  const cached = loadedConfigs[profile];
  if (cached !== undefined) {
    return cached;
  }
  const input = TargetConfigSchema.omit({ config_hash: true }).parse(CONFIG_BY_PROFILE[profile]);
  const config: TargetConfig = deepFreeze({ ...input, config_hash: canonicalHash(input) });
  loadedConfigs[profile] = config;
  return config;
}
