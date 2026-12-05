// Covers the G11 gate contracts (scripts/gate/g11-sample-lag.mjs and
// scripts/gate/g11-budget.mjs): nearest-rank percentiles without outlier
// discard, the pool/trade limit formula min(300, max(180, p95+60)), the
// candle assertions (open/close distinctness, explicit contiguous rows via
// include_empty_intervals, latest-candle absence classified STALE_DATA,
// 120 s buffer / 1,020 s freshness arithmetic against live-shaped rows), the
// sampler's serialized shared-key discipline and its labelled-proxy rule for
// the pool detail endpoint (no freshness timestamp on the wire), and the
// budget criteria over the raw samples. Everything runs against local canned
// CoinGecko/JSON-RPC servers with a throwaway working directory — no live
// provider is contacted and the real evidence under evidence/day-1/ is never
// touched.
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analyzeCandles,
  candleAssertions,
  extractProviderTs,
  parseArgs,
} from './g11-sample-lag.mjs';
import {
  budgetCriteria,
  buildProjections,
  cgCallsPerRun,
  computeFieldGroups,
  nearestRank,
  poolTradeLimitSeconds,
  RUN_CALL_TABLE,
} from './g11-budget.mjs';

const samplerPath = fileURLToPath(new URL('./g11-sample-lag.mjs', import.meta.url));
const budgetPath = fileURLToPath(new URL('./g11-budget.mjs', import.meta.url));
const POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const AGG = 900;

/** Runs a gate script in `cwd` with env/args; resolves exit code + stdout/stderr. */
function runGate(scriptPath, cwd, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], {
      cwd,
      env: {
        ...process.env,
        COINGECKO_PRO_API_KEY: 'test-key-0123456789abcdef',
        SOLANA_RPC_PRIMARY_URL: env.rpcUrl ?? 'http://127.0.0.1:1',
        ...env,
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/**
 * Builds a live-shaped ohlcv_list: `count` contiguous newest-first 15-minute
 * buckets ending at the forming bucket that contains `tickSec` (epoch
 * seconds), with explicit zero-volume rows every third bucket. Wire rows are
 * [open, o, h, l, close, volume]; values are dummies — the gate never records
 * them.
 */
function buildOhlcvList(tickSec, count, { gapAt = null } = {}) {
  const formingOpen = Math.floor(tickSec / AGG) * AGG;
  const opens = [];
  for (let i = 0; i < count; i += 1) {
    const open = formingOpen - i * AGG;
    if (gapAt !== null && i === gapAt) continue;
    opens.push(open);
  }
  return opens.map((open, index) => [open, 1, 2, 0.5, 1.5, index % 3 === 0 ? 0 : 42]);
}

/** Local canned CoinGecko server: one response per sampled path. */
function startCgServer({ ohlcvList, marketLagSeconds = 45 }) {
  const hits = [];
  const server = createServer((request, response) => {
    // Consume the request stream (flowing mode) so the end event fires.
    request.resume();
    request.on("end", () => {
      hits.push({ path: new URL(request.url, 'http://x').pathname, at: Date.now() });
      const lastUpdated = new Date(Date.now() - marketLagSeconds * 1000).toISOString();
      if (request.url.startsWith('/coins/markets')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify([
            {
              id: 'jupiter-exchange-solana',
              current_price: 0.5,
              last_updated: lastUpdated,
            },
          ]),
        );
        return;
      }
      if (request.url.includes(`/pools/${POOL}?`)) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            data: {
              id: POOL,
              type: 'pool',
              attributes: {
                address: POOL,
                pool_created_at: '2024-01-01T00:00:00Z',
                reserve_in_usd: '123456.78',
              },
            },
            included: [],
          }),
        );
        return;
      }
      if (request.url.includes('/ohlcv/minute')) {
        const tickSec = Math.floor(Date.now() / 1000);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ data: { attributes: { ohlcv_list: ohlcvList(tickSec) } } }),
        );
        return;
      }
      response.writeHead(404);
      response.end('{}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, hits, port: server.address().port }));
  });
}

/** Local canned JSON-RPC server answering getSlot. */
function startRpcServer(slot = 352123456) {
  const server = createServer((request, response) => {
    // Consume the request stream (flowing mode) so the end event fires.
    request.resume();
    request.on("end", () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: slot }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

describe('g11 budget math', () => {
  it('computes nearest-rank percentiles without discarding slow outliers', () => {
    // n = 30: p50 -> rank 15, p95 -> rank 29; the max (rank 30) is retained
    // by construction, and a 10_000 s outlier lands inside the p95 rank when
    // it is the 29th value.
    const values = Array.from({ length: 30 }, (_, i) => i + 1);
    expect(nearestRank(values, 50)).toBe(15);
    expect(nearestRank(values, 95)).toBe(29);
    const withOutlier = [...values.slice(0, 28), 10_000, 20_000];
    expect(nearestRank(withOutlier, 95)).toBe(10_000);
    expect(nearestRank([], 95)).toBeNull();
  });

  it('derives the pool/trade limit as min(300, max(180, p95+60))', () => {
    expect(poolTradeLimitSeconds(0)).toBe(180);
    expect(poolTradeLimitSeconds(200)).toBe(260);
    expect(poolTradeLimitSeconds(500)).toBe(300);
    expect(poolTradeLimitSeconds(-500)).toBe(180);
  });

  it('counts the documented §13 call table under the 18-call cap', () => {
    expect(RUN_CALL_TABLE).toHaveLength(15);
    expect(cgCallsPerRun()).toBe(16);
    expect(cgCallsPerRun()).toBeLessThanOrEqual(18);
  });
});

describe('g11 provider timestamp extraction', () => {
  it('reads markets last_updated', () => {
    const expectedMs = Date.parse('2026-12-05T07:33:45.000Z');
    const { field, presence, ms } = extractProviderTs('markets', [
      { id: 'jupiter-exchange-solana', last_updated: '2026-12-05T07:33:45.000Z' },
    ]);
    expect(field).toBe('last_updated');
    expect(presence).toBe('PRESENT');
    expect(ms).toBe(expectedMs);
  });

  it('marks the pool detail freshness field NOT_RETURNED (never pool_created_at)', () => {
    const result = extractProviderTs('poolDetail', {
      data: { attributes: { pool_created_at: '2024-01-01T00:00:00Z' } },
    });
    expect(result.presence).toBe('NOT_RETURNED');
    expect(result.ms).toBeNull();
    expect(result.field).not.toBe('pool_created_at');
  });
});

describe('g11 candle analysis', () => {
  const tickMs = Date.parse('2026-12-05T07:46:50.000Z'); // 110 s into the 07:45 bucket
  const tickSec = Math.floor(tickMs / 1000);

  it('passes all candle assertions on live-shaped contiguous rows', () => {
    const candles = analyzeCandles(buildOhlcvList(tickSec, 99), tickMs);
    // The expected latest closed bucket (close = floor(tick/900)*900 = 07:45)
    // is present; appearance lag is measured against tick_time.
    expect(candles.latest_expected_close_present).toBe(true);
    expect(candles.expected_latest_closed_close_time).toBe(Math.floor(tickSec / AGG) * AGG);
    expect(candles.appearance_lag_seconds).toBe(110);
    // The row closed 110 s before tick is buffer-ineligible; everything older
    // is eligible; freshness lag stays within 1,020 s.
    expect(candles.eligible_rows).toBe(97);
    expect(candles.ineligible_rows).toBe(2);
    expect(candles.last_eligible_close_time).toBe(Math.floor(tickSec / AGG) * AGG - AGG);
    expect(candles.freshness_lag_seconds).toBe(1010);
    expect(candles.freshness_rule_pass).toBe(true);
    expect(candles.explicit_empty_rows).toBe(33);
    expect(candles.expected_latest_missing_buckets).toBe(0);
    expect(Object.values(candleAssertions(candles)).every((ok) => ok === true)).toBe(true);
  });

  it('classifies latest-candle absence as STALE_DATA, never quiet', () => {
    // Drop the newest closed bucket: expected-latest absent -> classified.
    const candles = analyzeCandles(buildOhlcvList(tickSec, 99, { gapAt: 1 }), tickMs);
    expect(candles.latest_expected_close_present).toBe(false);
    expect(candles.latest_candle_absence_classification).toBe('STALE_DATA');
    expect(candles.expected_latest_missing_buckets).toBe(1);
    expect(
      candleAssertions(candles).ohlcv_latest_absence_classified_or_present,
    ).toBe(true);
  });

  it('records a trailing feed as measurement, not a failed assertion', () => {
    // A quiet-period feed: the newest closed bucket is missing (1 absent) and
    // the last eligible close is beyond 1,020 s — the §9 stale-not-quiet
    // state. The semantic assertions still hold; the rule outcome is data.
    const staleTickMs = Date.parse('2026-12-05T08:57:45.000Z');
    const staleTickSec = Math.floor(staleTickMs / 1000);
    // Rows end two buckets before the expected latest closed bucket.
    const rows = buildOhlcvList(staleTickSec, 97).slice(2);
    const candles = analyzeCandles(rows, staleTickMs);
    expect(candles.rows_contiguous).toBe(true);
    expect(candles.latest_expected_close_present).toBe(false);
    // One closed bucket (open 08:30, close 08:45) is missing from the top of
    // the series; the 08:45 bucket is forming, not closed.
    expect(candles.expected_latest_missing_buckets).toBe(1);
    expect(candles.freshness_lag_seconds).toBe(1665);
    expect(candles.freshness_rule_pass).toBe(false);
    expect(Object.values(candleAssertions(candles)).every((ok) => ok === true)).toBe(true);
    expect(candles.trailing_zero_volume_rows).toBeGreaterThanOrEqual(0);
  });

  it('fails contiguity on an interior gap (missing explicit row)', () => {
    const candles = analyzeCandles(buildOhlcvList(tickSec, 99, { gapAt: 40 }), tickMs);
    expect(candles.rows_contiguous).toBe(false);
    expect(candleAssertions(candles).ohlcv_rows_contiguous_explicit_rows).toBe(false);
  });

  it('fails distinctness on a duplicated open time', () => {
    const rows = buildOhlcvList(tickSec, 99);
    rows[10] = [...rows[11]];
    const candles = analyzeCandles(rows, tickMs);
    expect(candles.open_times_distinct).toBe(false);
  });

  it('rejects rows that do not match the wire shape', () => {
    expect(analyzeCandles([[1, 2]], tickMs).rows_valid).toBe(false);
    expect(analyzeCandles(null, tickMs).rows_valid).toBe(false);
  });

  it('keeps open times distinct from close times and anchored on close', () => {
    const candles = analyzeCandles(buildOhlcvList(tickSec, 99), tickMs);
    expect(candles.open_distinct_from_close).toBe(true);
    // Freshness anchor is the derived close (open + 900), never open age:
    // the newest row here is the forming bucket, its open age is small, yet
    // the freshness lag is computed from the last eligible close.
    expect(candles.forming_row_present).toBe(true);
    expect(candles.newest_close_time).toBe(candles.newest_open_time + AGG);
  });
});

describe('g11 field groups and criteria', () => {
  it('reports the pool_trade group on the labelled proxy basis and floor limit', () => {
    const passes = Array.from({ length: 30 }, (_, i) => ({
      tick_time: '',
      endpoints: [
        { http_status: 200, lag_seconds: 40 + (i % 7), latency_ms: 200, provider_ts_present: 'PRESENT', proxy: false },
        { http_status: 200, lag_seconds: null, latency_ms: 300, provider_ts_present: 'NOT_RETURNED', proxy: true },
        { http_status: 200, latency_ms: 400 },
      ],
      candles: { freshness_lag_seconds: 500 + (i % 50), rows_valid: true, freshness_rule_pass: true },
      rpc: { http_status: 200, latency_ms: 90 },
    }));
    const groups = computeFieldGroups(passes, 30);
    expect(groups.market_24h.p95_seconds).toBeLessThanOrEqual(900);
    expect(groups.pool_trade.measurable_samples).toBe(0);
    expect(groups.pool_trade.proxy_samples).toBe(30);
    expect(groups.pool_trade.p95_basis).toBe('proxy_acquisition_time_labelled');
    expect(groups.pool_trade.limit_seconds).toBe(180);
    expect(groups.candle.p95_seconds).toBeLessThanOrEqual(1020);
    expect(groups.candle.passes_over_rule).toBe(0);
    expect(groups.candle.quiet_staleness_finding).toBeNull();
    const criteria = budgetCriteria(groups, { assertions: { ohlcv_freshness_rule_pass: true, x: true } }, cgCallsPerRun());
    expect(Object.values(criteria).every((ok) => ok === true)).toBe(true);
    const projections = buildProjections(passes, groups);
    expect(projections.cg_calls_per_run.count).toBe(16);
    expect(projections.cg_calls_per_month).toBe(46_080);
    expect(projections.rpc_calls_per_month).toBe(14_400);
    expect(projections.llm_cost.ceiling_usd_per_day).toBe(1.92);
    expect(projections.run_latency.fits_schedule).toBe(true);
  });

  it('records a quiet-period candle trail as a finding, not a criterion failure', () => {
    const passes = Array.from({ length: 30 }, (_, i) => ({
      pass: i + 1,
      tick_time: '',
      endpoints: [
        { http_status: 200, lag_seconds: 40, latency_ms: 200, provider_ts_present: 'PRESENT', proxy: false },
        { http_status: 200, lag_seconds: null, latency_ms: 300, provider_ts_present: 'NOT_RETURNED', proxy: true },
        { http_status: 200, latency_ms: 400 },
      ],
      // Passes 20+ hit a zero-trade stretch: the feed trails, lag > 1,020 s.
      candles: {
        freshness_lag_seconds: i < 20 ? 500 : 1_400 + (i - 20) * 60,
        rows_valid: true,
        freshness_rule_pass: i < 20,
        expected_latest_missing_buckets: i < 20 ? 0 : 1,
      },
      rpc: { http_status: 200, latency_ms: 90 },
    }));
    const groups = computeFieldGroups(passes, 30);
    expect(groups.candle.passes_within_rule).toBe(20);
    expect(groups.candle.passes_over_rule).toBe(10);
    expect(groups.candle.over_rule_passes).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29, 30]);
    expect(groups.candle.over_rule_lag_range_seconds).toEqual([1_400, 1_940]);
    expect(groups.candle.quiet_staleness_finding).toMatch(/STALE_DATA/);
    // The gate still passes: semantics/arithmetic held; the trail is data.
    const criteria = budgetCriteria(groups, { assertions: { x: true } }, cgCallsPerRun());
    expect(Object.values(criteria).every((ok) => ok === true)).toBe(true);
  });

  it('fails the market_24h criterion when measured p95 exceeds 900 s', () => {
    const passes = Array.from({ length: 30 }, () => ({
      tick_time: '',
      endpoints: [
        { http_status: 200, lag_seconds: 950, latency_ms: 200, provider_ts_present: 'PRESENT', proxy: false },
        { http_status: 200, lag_seconds: null, latency_ms: 300, provider_ts_present: 'NOT_RETURNED', proxy: true },
        { http_status: 200, latency_ms: 400 },
      ],
      candles: { freshness_lag_seconds: 500, rows_valid: true },
      rpc: { http_status: 200, latency_ms: 90 },
    }));
    const groups = computeFieldGroups(passes, 30);
    const criteria = budgetCriteria(groups, { assertions: { ohlcv_freshness_rule_pass: true, x: true } }, cgCallsPerRun());
    expect(criteria.market_24h_p95_within_limit).toBe(false);
    expect(criteria.samples_ge_30_per_required_endpoint).toBe(true);
  });
});

describe('g11 sampler against canned servers', () => {
  it('records samples, honours serialization/proxy rules and exits 0', async () => {
    const cg = await startCgServer({ ohlcvList: (tickSec) => buildOhlcvList(tickSec, 99) });
    const rpc = await startRpcServer();
    const cwd = mkdtempSync(path.join(tmpdir(), 'g11-sampler-test-'));
    try {
      const { code, stderr } = await runGate(
        samplerPath,
        cwd,
        ['--samples', '1', '--interval-seconds', '0', '--cg-base-url', `http://127.0.0.1:${cg.port}`],
        {
          rpcUrl: `http://127.0.0.1:${rpc.port}`,
        },
      );
      expect(stderr).toBe('');
      expect(code).toBe(0);
      const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g11-lag-samples.json');
      expect(existsSync(evidencePath)).toBe(true);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      expect(evidence.gate).toBe('G11');
      expect(evidence.name).toBe('lag-samples');
      expect(evidence.pass).toBe(true);
      expect(evidence.passes).toHaveLength(1);
      expect(evidence.counts).toEqual({ markets_ok: 1, pool_detail_ok: 1, pool_ohlcv_ok: 1, rpc_ok: 1 });
      // All candle assertions hold on the live-shaped canned rows.
      expect(Object.values(evidence.assertions).every((ok) => ok === true)).toBe(true);
      const [markets, poolDetail, poolOhlcv] = evidence.passes[0].endpoints;
      // markets: real provider timestamp, measured lag ≈ the canned 45 s.
      expect(markets.provider_ts_present).toBe('PRESENT');
      expect(markets.proxy).toBe(false);
      expect(markets.lag_seconds).toBeGreaterThan(40);
      expect(markets.lag_seconds).toBeLessThan(60);
      // pool detail: no freshness timestamp on the wire -> labelled proxy,
      // provider timestamp null, lag null (never zero).
      expect(poolDetail.provider_ts_present).toBe('NOT_RETURNED');
      expect(poolDetail.provider_ts).toBeNull();
      expect(poolDetail.lag_seconds).toBeNull();
      expect(poolDetail.proxy).toBe(true);
      expect(poolDetail.proxy_basis).toMatch(/labelled proxy/);
      expect(poolOhlcv.http_status).toBe(200);
      expect(evidence.passes[0].candles.rows_valid).toBe(true);
      expect(evidence.passes[0].rpc.slot).toBe(352123456);
      // No market values anywhere in the evidence: the canned bodies carry
      // current_price / reserve_in_usd / volume dummies that must not leak.
      const raw = readFileSync(evidencePath, 'utf8');
      expect(raw).not.toMatch(/current_price|reserve_in_usd|volume_usd|ohlcv_raw|pool_created_at":\s*"2024/);
      expect(raw).not.toContain('test-key-0123456789abcdef');
      // Serialized shared-key discipline: markets -> pool detail -> OHLCV in
      // order, >= 2 s between CoinGecko calls, RPC after the OHLCV call.
      const [cgServer, hits] = [cg.server, cg.hits];
      const paths = hits.map((hit) => hit.path);
      expect(paths).toEqual([
        '/coins/markets',
        `/onchain/networks/solana/pools/${POOL}`,
        `/onchain/networks/solana/pools/${POOL}/ohlcv/minute`,
      ]);
      expect(hits[1].at - hits[0].at).toBeGreaterThanOrEqual(1_900);
      expect(hits[2].at - hits[1].at).toBeGreaterThanOrEqual(1_900);
      const rpcSample = evidence.passes[0].rpc;
      expect(new Date(rpcSample.request_started_at).getTime()).toBeGreaterThanOrEqual(hits[2].at);
      void cgServer;
    } finally {
      cg.server.close();
      rpc.server.close();
    }
  }, 30_000);

  it('writes evidence and exits 1 when an interior candle gap breaks contiguity', async () => {
    const cg = await startCgServer({ ohlcvList: (tickSec) => buildOhlcvList(tickSec, 99, { gapAt: 40 }) });
    const rpc = await startRpcServer();
    const cwd = mkdtempSync(path.join(tmpdir(), 'g11-sampler-gap-test-'));
    try {
      const { code, stderr } = await runGate(
        samplerPath,
        cwd,
        ['--samples', '1', '--interval-seconds', '0', '--cg-base-url', `http://127.0.0.1:${cg.port}`],
        {
          rpcUrl: `http://127.0.0.1:${rpc.port}`,
        },
      );
      expect(code).toBe(1);
      expect(stderr).toMatch(/ohlcv_rows_contiguous_explicit_rows/);
      const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g11-lag-samples.json');
      expect(existsSync(evidencePath)).toBe(true);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      expect(evidence.pass).toBe(false);
      expect(evidence.assertions.ohlcv_rows_contiguous_explicit_rows).toBe(false);
    } finally {
      cg.server.close();
      rpc.server.close();
    }
  }, 30_000);

  it('rejects out-of-range CLI arguments', () => {
    expect(parseArgs(['--samples', '30', '--interval-seconds', '60'])).toEqual({
      samples: 30,
      intervalSeconds: 60,
    });
    expect(() => parseArgs(['--samples', '0'])).toThrow(/--samples/);
    expect(() => parseArgs(['--samples', '5000'])).toThrow(/--samples/);
    expect(() => parseArgs(['--interval-seconds', '-1'])).toThrow(/--interval-seconds/);
  });
});

describe('g11 budget script against raw samples', () => {
  /** Writes a synthetic 30-pass samples evidence into `cwd`. */
  function writeSamples(cwd, marketLagSeconds) {
    const passes = Array.from({ length: 30 }, (_, i) => ({
      pass: i + 1,
      tick_time: new Date(Date.parse('2026-12-05T07:00:00.000Z') + i * 60_000).toISOString(),
      endpoints: [
        {
          key: 'markets',
          http_status: 200,
          lag_seconds: marketLagSeconds + (i % 7),
          latency_ms: 200,
          provider_ts_present: 'PRESENT',
          provider_ts: '2026-12-05T06:59:20.000Z',
          proxy: false,
        },
        {
          key: 'poolDetail',
          http_status: 200,
          lag_seconds: null,
          latency_ms: 300,
          provider_ts_present: 'NOT_RETURNED',
          provider_ts: null,
          proxy: true,
        },
        { key: 'poolOhlcv', http_status: 200, latency_ms: 400 },
      ],
      candles: { freshness_lag_seconds: 500 + (i % 50), rows_valid: true },
      rpc: { method: 'getSlot', http_status: 200, latency_ms: 90 + (i % 30) },
    }));
    const dir = path.join(cwd, 'evidence', 'day-1');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      path.join(dir, 'g11-lag-samples.json'),
      JSON.stringify(
        {
          gate: 'G11',
          name: 'lag-samples',
          checked_at: new Date().toISOString(),
          sampling: { samples_requested: 30, interval_seconds: 60 },
          assertions: { ohlcv_freshness_rule_pass: true, everything: true },
          passes,
        },
        null,
        2,
      ),
    );
  }

  it('writes the aggregate and exits 0 when every criterion holds', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'g11-budget-test-'));
    writeSamples(cwd, 40);
    const { code, stdout } = await runGate(budgetPath, cwd, []);
    expect(code).toBe(0);
    expect(stdout).toMatch(/g11-budget:/);
    const budgetPath_ = path.join(cwd, 'evidence', 'day-1', 'g11-lag-budget.json');
    expect(existsSync(budgetPath_)).toBe(true);
    const evidence = JSON.parse(readFileSync(budgetPath_, 'utf8'));
    expect(evidence.gate).toBe('G11');
    expect(evidence.pass).toBe(true);
    expect(evidence.field_groups.pool_trade.limit_seconds).toBe(180);
    expect(evidence.field_groups.pool_trade.p95_basis).toBe('proxy_acquisition_time_labelled');
    expect(evidence.field_groups.market_24h.p95_seconds).toBeLessThanOrEqual(900);
    expect(evidence.projections.cg_calls_per_run.count).toBe(16);
    expect(evidence.criteria.calls_per_run_within_cap).toBe(true);
    expect(evidence.criteria.samples_ge_30_per_required_endpoint).toBe(true);
    // Numbers only: no market values in the aggregate either.
    const raw = readFileSync(budgetPath_, 'utf8');
    expect(raw).not.toMatch(/current_price|reserve_in_usd|volume_usd/);
  }, 15_000);

  it('writes evidence and exits 1 when measured market lag exceeds the 900 s limit', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'g11-budget-fail-test-'));
    writeSamples(cwd, 950);
    const { code, stderr } = await runGate(budgetPath, cwd, []);
    expect(code).toBe(1);
    expect(stderr).toMatch(/market_24h_p95_within_limit/);
    const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g11-lag-budget.json');
    expect(existsSync(evidencePath)).toBe(true);
    const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
    expect(evidence.pass).toBe(false);
    expect(evidence.criteria.market_24h_p95_within_limit).toBe(false);
  }, 15_000);

  it('fails fast on a missing samples file', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'g11-budget-missing-test-'));
    const { code, stderr } = await runGate(budgetPath, cwd, []);
    expect(code).toBe(1);
    expect(stderr).toMatch(/samples file not found/);
    expect(existsSync(path.join(cwd, 'evidence'))).toBe(false);
  }, 15_000);
});
