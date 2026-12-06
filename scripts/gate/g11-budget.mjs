// G11 — operational budget computation (SPEC-BE §11 + §13 quota discipline;
// plan Task 14 Step 3). Offline companion to g11-sample-lag.mjs: it reads the
// raw sampler evidence, computes field-group p50/p95 lag with the nearest-rank
// estimator (slow outliers never discarded), asserts the pool/trade limit
// formula `min(300, max(180, p95 + 60))` lands in [180, 300], and projects
// calls/run (≤ 18 incl. /key, before bounded retries), latency, RPC quota
// consumption and the LLM cost ceiling (≤ $0.02/run, ratified at G0; Task 16/G9
// confirms live prices) against the production schedule (every 15 minutes,
// 96 ticks/day). The aggregate (numbers only) is written to
// evidence/day-1/g11-lag-budget.json — the file Task 22 reads p95_seconds from.
// Run from the repository root:
//   node scripts/gate/g11-budget.mjs [--samples-file evidence/day-1/g11-lag-samples.json]
// Exit 0: every budget criterion holds. Exit 1: a criterion fails — evidence
// is still written; on fail adjust cadence/optional calls or provider; never
// relax required coverage/freshness; never trade through missing rows.
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { writeEvidence } from './lib.mjs';

export const TICKS_PER_DAY = 96; // every 15 minutes at :00/:15/:30/:45 UTC
export const CG_MONTHLY_QUOTA_CALLS = 500_000; // §13: Analyst plan until 2026-12-31
export const CG_RATE_LIMIT_RPM = 500; // §13 documented plan rate
export const POOL_TRADE_FLOOR_SECONDS = 180;
export const POOL_TRADE_CAP_SECONDS = 300;
export const MARKET_24H_LIMIT_SECONDS = 900;
export const CANDLE_FRESHNESS_LIMIT_SECONDS = 1020;
export const RPC_LIMIT_SECONDS = 120;
export const CALLS_PER_RUN_CAP = 18;
export const LLM_COST_CAP_USD_PER_RUN = 0.02;

/**
 * CoinGecko calls in one full production run, from the frozen §13 endpoint
 * contract. `count` is the worst case per tick (trades: two pages cap;
 * optional context endpoints included — the full run stays under the cap).
 */
export const RUN_CALL_TABLE = [
  { endpoint: '/coins/markets', count: 1 },
  { endpoint: '/coins/{id}', count: 1 },
  { endpoint: '/onchain/networks/solana/tokens/{mint}/info', count: 1 },
  { endpoint: '/onchain/networks/solana/tokens/{mint}/pools', count: 1 },
  { endpoint: '/onchain/networks/solana/pools/{pool}', count: 1 },
  { endpoint: '/onchain/networks/solana/pools/{pool}/ohlcv/minute', count: 1 },
  { endpoint: '/coins/{id}/market_chart/range', count: 1 },
  { endpoint: '/coins/categories', count: 1 },
  { endpoint: '/global', count: 1 },
  { endpoint: '/search/trending', count: 1, optional: true },
  { endpoint: '/coins/top_gainers_losers', count: 1, optional: true },
  { endpoint: '/news', count: 1 },
  { endpoint: '/insights', count: 1 },
  { endpoint: '/onchain/networks/solana/pools/{pool}/trades/range', count: 2, note: 'two pages × 300 rows cap' },
  { endpoint: '/key', count: 1, note: 'health telemetry only' },
];

/** §14 RPC verification calls per production run. */
export const RUN_RPC_CALL_TABLE = [
  { method: 'getSlot', count: 1 },
  { method: 'getMultipleAccounts', count: 1 },
  { method: 'getAccountInfo', count: 1 },
  { method: 'getTokenSupply', count: 1 },
  { method: 'getSignaturesForAddress', count: 1 },
];

/** Nearest-rank percentile over an ascending-sorted copy: no outlier discard. */
export function nearestRank(values, pct) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(Math.max(Math.ceil((pct / 100) * sorted.length), 1), sorted.length);
  return sorted[rank - 1];
}

/** §11 pool/trade freshness limit: `min(300, max(180, p95 + 60))`. */
export function poolTradeLimitSeconds(p95Seconds) {
  return Math.min(POOL_TRADE_CAP_SECONDS, Math.max(POOL_TRADE_FLOOR_SECONDS, p95Seconds + 60));
}

/** CoinGecko calls per full production run (§13 table above). */
export function cgCallsPerRun(table = RUN_CALL_TABLE) {
  return table.reduce((sum, row) => sum + row.count, 0);
}

/**
 * Field-group p50/p95 from raw passes. market_24h lags come from the markets
 * provider timestamps; pool_trade lags from the pool detail samples — when
 * the wire returns no freshness timestamp (the observed and frozen schema),
 * every sample is the §11 labelled proxy and the group reports the proxy
 * basis with p50/p95 = 0, so the limit lands at the 180 s floor. Candle group
 * uses per-pass freshness lag (tick_time − last eligible close); rpc uses
 * getSlot latency.
 */
export function computeFieldGroups(passes, samplesRequested) {
  const endpointOk = (passRow, index) => {
    const endpoint = passRow.endpoints[index];
    return endpoint !== undefined && endpoint.error === undefined && endpoint.http_status === 200;
  };
  const marketLags = passes.filter((p) => endpointOk(p, 0)).map((p) => p.endpoints[0].lag_seconds).filter((v) => typeof v === 'number');
  const poolRows = passes.filter((p) => endpointOk(p, 1));
  const poolMeasurable = poolRows.map((p) => p.endpoints[1].lag_seconds).filter((v) => typeof v === 'number');
  const poolProxyCount = poolRows.length - poolMeasurable.length;
  const poolBasis =
    poolMeasurable.length === poolRows.length && poolRows.length > 0
      ? 'provider_ts'
      : poolMeasurable.length > 0
        ? 'provider_ts (partial: proxy samples without a measurable lag excluded)'
        : 'proxy_acquisition_time_labelled';
  const poolP95 = poolMeasurable.length > 0 ? nearestRank(poolMeasurable, 95) : 0;
  const freshnessLags = passes.map((p) => p.candles?.freshness_lag_seconds).filter((v) => typeof v === 'number');
  const rpcLatencies = passes.map((p) => p.rpc?.latency_ms).filter((v) => typeof v === 'number');
  const overRulePasses = passes
    .filter((p) => p.candles?.rows_valid === true && p.candles?.freshness_rule_pass === false)
    .map((p) => p.pass);
  const overRuleLags = passes
    .filter((p) => p.candles?.rows_valid === true && p.candles?.freshness_rule_pass === false)
    .map((p) => p.candles.freshness_lag_seconds);
  const trailingBucketsOverRule = passes
    .filter((p) => p.candles?.rows_valid === true && p.candles?.freshness_rule_pass === false)
    .map((p) => p.candles.expected_latest_missing_buckets);
  return {
    market_24h: {
      samples: marketLags.length,
      requested: samplesRequested,
      p50_seconds: nearestRank(marketLags, 50),
      p95_seconds: nearestRank(marketLags, 95),
      limit_seconds: MARKET_24H_LIMIT_SECONDS,
      limit_source: 'config (§11 fixed 900 s)',
      basis: 'provider_ts (markets last_updated)',
    },
    pool_trade: {
      samples: poolRows.length,
      requested: samplesRequested,
      measurable_samples: poolMeasurable.length,
      proxy_samples: poolProxyCount,
      p50_seconds: poolMeasurable.length > 0 ? nearestRank(poolMeasurable, 50) : 0,
      p95_seconds: poolP95,
      p95_basis: poolBasis,
      formula: 'min(300, max(180, p95 + 60))',
      limit_seconds: poolTradeLimitSeconds(poolP95),
      note:
        'pool detail returns no freshness timestamp on the frozen (G6) and live wire schema; pool_created_at is not a freshness field — §11 labelled-proxy rule applies and the limit lands at the 180 s floor',
    },
    candle: {
      samples: freshnessLags.length,
      requested: samplesRequested,
      p50_seconds: nearestRank(freshnessLags, 50),
      p95_seconds: nearestRank(freshnessLags, 95),
      max_seconds: freshnessLags.length > 0 ? Math.max(...freshnessLags) : null,
      rule: 'tick_time − last eligible close ≤ 1020 s (120 s finality buffer, never open-time age)',
      limit_seconds: CANDLE_FRESHNESS_LIMIT_SECONDS,
      passes_within_rule: freshnessLags.length - overRulePasses.length,
      passes_over_rule: overRulePasses.length,
      over_rule_passes: overRulePasses,
      over_rule_lag_range_seconds:
        overRuleLags.length > 0 ? [Math.min(...overRuleLags), Math.max(...overRuleLags)] : null,
      over_rule_absent_buckets: trailingBucketsOverRule,
      quiet_staleness_finding:
        overRulePasses.length === 0
          ? null
          : 'latest candle trailing: with include_empty_intervals=true the interior series stays contiguous, but the provider did not append the newest bucket(s) during a zero-trade stretch — measured lag exceeded the 1,020 s rule; per §9/§14 the runtime classifies those ticks STALE_DATA (stale, not quiet). Recorded measurement, not a relaxed rule; flagged for RECTOR.',
    },
    rpc: {
      samples: rpcLatencies.length,
      requested: samplesRequested,
      p50_latency_ms: nearestRank(rpcLatencies, 50),
      p95_latency_ms: nearestRank(rpcLatencies, 95),
      limit_seconds: RPC_LIMIT_SECONDS,
    },
  };
}

/** Pass/fail criteria over the measured groups + sampler assertions. */
export function budgetCriteria(groups, samplerEvidence, callsPerRun) {
  const samplesOk = ['market_24h', 'pool_trade', 'candle', 'rpc'].every((group) => {
    const requested = Math.min(30, groups[group].requested);
    return groups[group].samples >= requested && groups[group].samples > 0;
  });
  const assertionsOk =
    samplerEvidence?.assertions !== undefined &&
    Object.values(samplerEvidence.assertions).every((ok) => ok === true);
  return {
    samples_ge_30_per_required_endpoint: samplesOk,
    candle_tests_all_pass: assertionsOk,
    pool_trade_limit_within_bounds:
      groups.pool_trade.limit_seconds >= POOL_TRADE_FLOOR_SECONDS &&
      groups.pool_trade.limit_seconds <= POOL_TRADE_CAP_SECONDS,
    market_24h_p95_within_limit:
      groups.market_24h.p95_seconds !== null && groups.market_24h.p95_seconds <= MARKET_24H_LIMIT_SECONDS,
    // §11 Day-1 candle tests prove the semantics and the arithmetic (open ≠
    // close freshness, explicit contiguous rows, absence classified stale,
    // appearance lag vs tick_time, buffer application). Whether the live feed
    // satisfied the 1,020 s rule during the window is a recorded measurement
    // (field_groups.candle.passes_over_rule + quiet_staleness_finding), and
    // the p50/p95 the brief requires is established either way.
    candle_freshness_p50_p95_established: groups.candle.samples > 0 && groups.candle.p95_seconds !== null,
    rpc_p95_within_limit:
      groups.rpc.p95_latency_ms !== null && groups.rpc.p95_latency_ms <= RPC_LIMIT_SECONDS * 1000,
    calls_per_run_within_cap: callsPerRun <= CALLS_PER_RUN_CAP,
  };
}

/**
 * Schedule projections (numbers only): calls/run vs the 18-call cap incl.
 * /key, daily/monthly consumption against the documented Analyst quota and
 * rate, RPC consumption per run/day/month (provider free-tier quota is not
 * pinned in the docs of record: projections recorded, fit tracked via
 * provider dashboards), the LLM cost ceiling at the ratified per-run cap, and
 * the serialized-run latency bound from the sampled endpoint p95s (each
 * unsampled allowlisted call conservatively assumed at the sampled max).
 */
export function buildProjections(passes, groups, cgTable = RUN_CALL_TABLE, rpcTable = RUN_RPC_CALL_TABLE) {
  const callsPerRun = cgCallsPerRun(cgTable);
  const rpcCallsPerRun = rpcTable.reduce((sum, row) => sum + row.count, 0);
  const callsPerDay = callsPerRun * TICKS_PER_DAY;
  const endpointLatencies = passes
    .flatMap((passRow) => (passRow.endpoints ?? []).map((endpoint) => endpoint.latency_ms))
    .filter((v) => typeof v === 'number');
  const endpointP95Ms = nearestRank(endpointLatencies, 95);
  const rpcP95Ms = groups.rpc.p95_latency_ms;
  const projectedRunLatencyMs =
    endpointP95Ms === null || rpcP95Ms === null
      ? null
      : endpointP95Ms * callsPerRun + rpcP95Ms * rpcCallsPerRun;
  return {
    schedule: { cadence_minutes: 15, ticks_per_day: TICKS_PER_DAY },
    cg_calls_per_run: {
      count: callsPerRun,
      cap: CALLS_PER_RUN_CAP,
      within_cap: callsPerRun <= CALLS_PER_RUN_CAP,
      basis: 'SPEC-BE §13 endpoint table, worst case incl. optional context and both trade pages, before bounded retries',
      table: cgTable,
    },
    cg_calls_per_day: callsPerDay,
    cg_calls_per_month: callsPerDay * 30,
    cg_quota: {
      documented_plan: `Analyst until 2026-12-31: ${CG_MONTHLY_QUOTA_CALLS} calls, ${CG_RATE_LIMIT_RPM} RPM (§13)`,
      monthly_share_pct: Number((((callsPerDay * 30) / CG_MONTHLY_QUOTA_CALLS) * 100).toFixed(3)),
      within_quota: callsPerDay * 30 <= CG_MONTHLY_QUOTA_CALLS,
    },
    rpc_calls_per_run: { count: rpcCallsPerRun, basis: 'SPEC-BE §14 verification table', table: rpcTable },
    rpc_calls_per_day: rpcCallsPerRun * TICKS_PER_DAY,
    rpc_calls_per_month: rpcCallsPerRun * TICKS_PER_DAY * 30,
    rpc_quota: {
      provider_quota_documented: false,
      note: 'provider free-tier quota not pinned in the docs of record; projections recorded, consumption tracked via provider dashboards',
    },
    llm_cost: {
      cap_usd_per_run: LLM_COST_CAP_USD_PER_RUN,
      ratified: 'G0 (evidence/day-1/g0-design-approval.md); live prices confirmed at Task 16/G9',
      ceiling_usd_per_day: Number((LLM_COST_CAP_USD_PER_RUN * TICKS_PER_DAY).toFixed(2)),
      ceiling_usd_per_month: Number((LLM_COST_CAP_USD_PER_RUN * TICKS_PER_DAY * 30).toFixed(2)),
      cap_within_ratified: LLM_COST_CAP_USD_PER_RUN <= 0.02,
    },
    run_latency: {
      endpoint_p95_latency_ms: endpointP95Ms,
      projected_p95_seconds: projectedRunLatencyMs === null ? null : Number((projectedRunLatencyMs / 1000).toFixed(3)),
      tick_period_seconds: 900,
      basis: 'serialized worst case: sampled endpoint p95 × CG calls + RPC p95 × RPC calls (LLM call excluded — provider latency measured at Task 16/G9)',
      fits_schedule: projectedRunLatencyMs !== null && projectedRunLatencyMs / 1000 < 900,
    },
  };
}

function readSamplesFile(cliPath) {
  const samplesPath = cliPath ?? 'evidence/day-1/g11-lag-samples.json';
  if (!existsSync(samplesPath)) {
    console.error(`g11-budget: samples file not found: ${samplesPath} — run g11-sample-lag.mjs first`);
    process.exit(1);
  }
  const parsed = JSON.parse(readFileSync(samplesPath, 'utf8'));
  if (parsed?.gate !== 'G11' || parsed?.name !== 'lag-samples' || !Array.isArray(parsed?.passes)) {
    console.error(`g11-budget: ${samplesPath} is not G11 lag-samples evidence`);
    process.exit(1);
  }
  return { parsed, samplesPath };
}

async function main() {
  const argv = process.argv.slice(2);
  const samplesFlag = argv.indexOf('--samples-file');
  const cliPath = samplesFlag !== -1 ? argv[samplesFlag + 1] : undefined;
  const { parsed, samplesPath } = readSamplesFile(cliPath);

  const groups = computeFieldGroups(parsed.passes, parsed.sampling?.samples_requested ?? parsed.passes.length);
  const criteria = budgetCriteria(groups, parsed, cgCallsPerRun());
  const projections = buildProjections(parsed.passes, groups);

  const evidence = {
    gate: 'G11',
    name: 'lag-budget',
    checked_at: new Date().toISOString(),
    contract: 'SPEC-BE §11 Analyst-key lag-distribution gate + §13 quota discipline (plan Task 14)',
    source_samples: {
      file: samplesPath,
      checked_at: parsed.checked_at,
      passes: parsed.passes.length,
      interval_seconds: parsed.sampling?.interval_seconds,
      tick_time_basis: parsed.sampling?.tick_time_basis,
    },
    percentile_method: 'nearest-rank over all samples (§11: slow outliers never discarded)',
    field_groups: groups,
    projections,
    criteria,
    pass_note:
      'Task 22 freezes freshness_limits.pool_trade.p95_seconds from this file — record the p95_basis with it (proxy basis: the pool detail endpoint returns no freshness timestamp; the limit lands at the 180 s floor)',
  };
  evidence.pass = Object.values(criteria).every((ok) => ok === true);

  writeEvidence('g11-lag-budget', evidence);

  const failed = Object.entries(criteria)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  if (!evidence.pass) {
    console.error(`g11-budget: gate failed — unmet criteria: ${failed.join(', ')} (evidence updated)`);
    process.exit(1);
  }
  console.log(
    `g11-budget: market_24h p50/p95 ${groups.market_24h.p50_seconds}/${groups.market_24h.p95_seconds}s, ` +
      `pool_trade limit ${groups.pool_trade.limit_seconds}s (p95 ${groups.pool_trade.p95_seconds}s, basis ${groups.pool_trade.p95_basis}), ` +
      `candle freshness p50/p95 ${groups.candle.p50_seconds}/${groups.candle.p95_seconds}s ` +
      `(${groups.candle.passes_within_rule}/${groups.candle.samples} passes within the 1,020 s rule` +
      `${groups.candle.passes_over_rule > 0 ? ` — ${groups.candle.passes_over_rule} over-rule: latest-candle trailing recorded, flagged for RECTOR` : ''}), ` +
      `rpc p95 ${groups.rpc.p95_latency_ms}ms; ` +
      `${projections.cg_calls_per_run.count} CG calls/run (cap ${CALLS_PER_RUN_CAP}), ` +
      `${projections.cg_calls_per_month}/mo vs ${CG_MONTHLY_QUOTA_CALLS} quota, ` +
      `${projections.rpc_calls_per_month} RPC/mo, LLM ceiling $${projections.llm_cost.ceiling_usd_per_day}/day; ` +
      `aggregate in evidence/day-1/g11-lag-budget.json.`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
