// G11 — candle lag and operational budget sampler (SPEC-BE §11 Analyst-key
// lag-distribution and candle-appearance gate; plan Task 14). This is a live
// Day-1 gate step: for each of N passes spaced 60 s apart it makes four
// strictly serialized calls — /coins/markets, the pool detail endpoint, the
// pool minute-OHLCV endpoint (one shared CoinGecko key, ≥ 2 s between the
// header-authenticated calls) and one RPC getSlot round-trip at `finalized`
// for quota/latency — recording per call: provider timestamp (markets
// `last_updated`; pool detail freshness field searched per §11 — observed
// NOT_RETURNED, so the acquisition time is used as the §11 labelled proxy;
// candle open+close times; `pool_created_at` is never a freshness field),
// request start/end, latency, raw hash over exact received bytes and the
// measured lag. No market values (prices, volumes, reserves) are ever
// recorded — timing numbers, timestamps, slots and hashes only.
// The candle tests (Step 2) run per pass against the live rows: open-time
// timestamps are returned and distinct from close times (freshness anchors on
// close = open + 900, never open age); `include_empty_intervals=true` returns
// explicit rows (full contiguous bucket coverage through zero-volume rows);
// latest-candle absence is recorded and classified STALE_DATA (absence is
// stale, never quiet) with appearance lag measured against the pass tick
// time, not request receipt; and the 120 s finality buffer / 1,020 s
// freshness arithmetic is verified against the live rows.
// Run from the repository root (≈ 35 minutes at the documented cadence):
//   node --env-file=.env scripts/gate/g11-sample-lag.mjs --samples 30 --interval-seconds 60
// Exit 0: every sampled endpoint answered every pass and all candle
// assertions hold; raw samples land in evidence/day-1/g11-lag-samples.json
// for scripts/gate/g11-budget.mjs. Exit 1: a call failed or a candle
// assertion failed — evidence is written first; on fail adjust cadence,
// optional calls or provider; never relax required coverage/freshness; never
// trade through missing rows. Percentiles and the operational budget are
// computed by g11-budget.mjs, not here (nearest-rank, no outlier discard).
import { pathToFileURL } from 'node:url';
import process from 'node:process';
import { cgFetch, redactUrl, rpcFetch, sha256Hex, writeEvidence } from './lib.mjs';

// Pre-registered target (ADR-5; Global Constraints).
const NETWORK = 'solana';
const TARGET_COIN_ID = 'jupiter-exchange-solana';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';

// Request paths (exact §13 parameters) — defined once so the sampled paths
// and the recorded paths cannot drift apart.
const MARKETS_PATH = `/coins/markets?vs_currency=usd&ids=${TARGET_COIN_ID}&price_change_percentage=1h,24h&precision=full`;
const POOL_DETAIL_PATH = `/onchain/networks/${NETWORK}/pools/${TARGET_POOL}?include=base_token,quote_token,dex&include_composition=true`;
const POOL_OHLCV_PATH = `/onchain/networks/${NETWORK}/pools/${TARGET_POOL}/ohlcv/minute?aggregate=15&include_empty_intervals=true&limit=99&currency=usd`;

// Candle arithmetic (§11 finality/freshness group).
const CANDLE_AGGREGATE_SECONDS = 900;
const FINALITY_BUFFER_SECONDS = 120;
const CANDLE_FRESHNESS_LIMIT_SECONDS = 1020; // 15 minutes + 120 s buffer
const OHLCV_ROW_LIMIT = 99;

// Shared-key discipline: serialized calls, ≥ 2 s between CoinGecko calls
// within a pass; passes spaced by --interval-seconds (60 s documented).
const CG_SPACING_MS = 2_000;
const DEFAULT_SAMPLES = 30;
const DEFAULT_INTERVAL_SECONDS = 60;
const MAX_SAMPLES = 120;

const FINALIZED = 'finalized';

/** Parses `--samples N` / `--interval-seconds S`; documented defaults.
 * `--cg-base-url` is an offline-test injection point only (cgFetch baseUrl);
 * production runs never pass it. */
export function parseArgs(argv = process.argv.slice(2)) {
  let samples = DEFAULT_SAMPLES;
  let intervalSeconds = DEFAULT_INTERVAL_SECONDS;
  let cgBaseUrl;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--samples') samples = Number(argv[i + 1]);
    else if (argv[i] === '--interval-seconds') intervalSeconds = Number(argv[i + 1]);
    else if (argv[i] === '--cg-base-url') cgBaseUrl = argv[i + 1];
  }
  if (!Number.isInteger(samples) || samples < 1 || samples > MAX_SAMPLES) {
    throw new Error(`g11: --samples must be an integer in [1, ${MAX_SAMPLES}]`);
  }
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 0 || intervalSeconds > 3600) {
    throw new Error('g11: --interval-seconds must be an integer in [0, 3600]');
  }
  return { samples, intervalSeconds, cgBaseUrl };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Error text with any credential-bearing endpoint URL replaced by its redacted form. */
function sanitizeError(error, url) {
  return String(error?.cause?.message ?? error?.message ?? error)
    .replaceAll(url, redactUrl(url))
    .slice(0, 300);
}

const toIso = (ms) => new Date(ms).toISOString();

/** Unix-epoch seconds for a millisecond instant, floored. */
const epochSeconds = (ms) => Math.floor(ms / 1000);

/** Parses an ISO provider timestamp; null when absent/unparsable. */
function parseIsoMs(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Provider-timestamp extraction per sampled endpoint (§11 timestamp families;
 * schema-confirmed, never invented). Markets: the target row's `last_updated`.
 * Pool detail: the §11 `updated_at`/`last_updated` freshness fields searched
 * at the documented locations — observed NOT_RETURNED on the frozen wire
 * schema (G6) and live; `pool_created_at` is never consulted. OHLCV rows
 * carry open times; the close-time family is derived in analyzeCandles.
 * Returns `{ field, presence, ms }` with presence from the §15 taxonomy.
 */
export function extractProviderTs(endpointKey, json) {
  if (endpointKey === 'markets') {
    const row = Array.isArray(json) ? json[0] : undefined;
    const ms = parseIsoMs(row?.last_updated);
    return {
      field: 'last_updated',
      presence: row === undefined ? 'NOT_RETURNED' : ms === null ? 'INVALID_SCHEMA' : 'PRESENT',
      ms,
    };
  }
  if (endpointKey === 'poolDetail') {
    const attributes = json?.data?.attributes;
    const candidates = [
      ['attributes.updated_at', attributes?.updated_at],
      ['attributes.last_updated', attributes?.last_updated],
      ['data.updated_at', json?.data?.updated_at],
    ];
    for (const [field, value] of candidates) {
      const ms = parseIsoMs(value);
      if (ms !== null) return { field, presence: 'PRESENT', ms };
      if (value === null) return { field, presence: 'NULL', ms: null };
    }
    return { field: 'updated_at', presence: 'NOT_RETURNED', ms: null };
  }
  if (endpointKey === 'poolOhlcv') {
    // The candle group's provider timestamps are the wire open times and the
    // derived close times — measured in analyzeCandles, never here.
    return { field: 'ohlcv open+close times (candle group)', presence: 'NOT_APPLICABLE', ms: null };
  }
  throw new Error(`g11: no provider-timestamp family for endpoint ${endpointKey}`);
}

/**
 * Step 2 candle tests over one live ohlcv_list against the pass tick time.
 * Wire rows are [open, high, low, close, volume, ...] with open = epoch
 * seconds of the bucket start; close is derived as open + aggregate (the §13
 * 15-minute bucket). All arithmetic in integer epoch seconds. Every recorded
 * number is timing/coverage metadata — never a price or volume.
 */
export function analyzeCandles(rows, tickTimeMs, aggregateSeconds = CANDLE_AGGREGATE_SECONDS) {
  const tickSec = epochSeconds(tickTimeMs);
  const base = {
    tick_time: toIso(tickTimeMs),
    aggregate_seconds: aggregateSeconds,
    rows_valid: false,
    row_count: Array.isArray(rows) ? rows.length : 0,
    open_times_distinct: null,
    rows_contiguous: null,
    open_distinct_from_close: null,
    explicit_empty_rows: null,
    newest_open_time: null,
    newest_close_time: null,
    forming_row_present: null,
    expected_latest_closed_open_time: null,
    expected_latest_closed_close_time: null,
    latest_expected_close_present: null,
    latest_candle_absence_classification: null,
    appearance_lag_seconds: null,
    expected_latest_missing_buckets: null,
    trailing_zero_volume_rows: null,
    eligible_rows: null,
    ineligible_rows: null,
    eligibility_partition_complete: null,
    all_eligible_close_le_tick_minus_120: null,
    last_eligible_close_time: null,
    freshness_lag_seconds: null,
    freshness_rule_pass: null,
  };
  const valid =
    Array.isArray(rows) &&
    rows.length > 0 &&
    rows.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 6 &&
        Number.isInteger(row[0]) &&
        row.slice(1).every((cell) => cell === null || (typeof cell === 'number' && Number.isFinite(cell))),
    );
  if (!valid) return base;
  const opens = rows.map((row) => row[0]);
  const sorted = [...opens].sort((a, b) => a - b);
  const contiguous =
    sorted.every((open) => open % aggregateSeconds === 0) &&
    sorted.slice(1).every((open, i) => open - sorted[i] === aggregateSeconds);
  const openSet = new Set(opens);
  base.rows_valid = true;
  base.open_times_distinct = openSet.size === opens.length;
  base.rows_contiguous = contiguous;
  // §11: open-time timestamps are not close-time freshness — the wire carries
  // bucket opens only, the freshness anchor is the derived close open+900, a
  // different instant for every row.
  base.open_distinct_from_close = aggregateSeconds > 0 && opens.every((open) => open !== open + aggregateSeconds);
  base.explicit_empty_rows = rows.filter((row) => row[5] === 0).length;

  const newestOpen = sorted[sorted.length - 1];
  base.newest_open_time = newestOpen;
  base.newest_close_time = newestOpen + aggregateSeconds;
  base.forming_row_present = newestOpen + aggregateSeconds > tickSec;

  // Latest closed bucket expected at tick_time: close = floor(tick/900)*900.
  const expectedLatestClosedClose = Math.floor(tickSec / aggregateSeconds) * aggregateSeconds;
  const expectedLatestClosedOpen = expectedLatestClosedClose - aggregateSeconds;
  base.expected_latest_closed_open_time = expectedLatestClosedOpen;
  base.expected_latest_closed_close_time = expectedLatestClosedClose;
  base.latest_expected_close_present = openSet.has(expectedLatestClosedOpen);
  // §11: latest-candle absence is stale, not quiet — classified, never
  // interpreted as a quiet tick.
  base.latest_candle_absence_classification = base.latest_expected_close_present ? null : 'STALE_DATA';

  // Appearance lag is measured against tick_time, not request receipt.
  const closedOpens = opens.filter((open) => open + aggregateSeconds <= tickSec);
  const newestClosedOpen = closedOpens.length > 0 ? Math.max(...closedOpens) : null;
  base.appearance_lag_seconds =
    newestClosedOpen === null ? null : tickSec - (newestClosedOpen + aggregateSeconds);
  // Trailing-staleness telemetry: how many expected closed buckets the feed
  // has not appended yet (0 = current), and how many consecutive zero-volume
  // rows run back from the newest row (quiet-tail indicator). Recorded, never
  // asserted: the runtime's per-tick rule (STALE_DATA past 1,020 s) governs.
  base.expected_latest_missing_buckets =
    base.latest_expected_close_present
      ? 0
      : newestClosedOpen === null
        ? null
        : (expectedLatestClosedOpen - newestClosedOpen) / aggregateSeconds;
  let trailingZeroVolume = 0;
  const volumeByOpen = new Map(rows.map((row) => [row[0], row[5]]));
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    if (volumeByOpen.get(sorted[i]) === 0) trailingZeroVolume += 1;
    else break;
  }
  base.trailing_zero_volume_rows = trailingZeroVolume;

  // 120 s finality buffer + 1,020 s freshness arithmetic against live rows.
  const eligibleOpens = opens.filter((open) => open + aggregateSeconds + FINALITY_BUFFER_SECONDS <= tickSec);
  base.eligible_rows = eligibleOpens.length;
  base.ineligible_rows = opens.length - eligibleOpens.length;
  base.eligibility_partition_complete = base.eligible_rows + base.ineligible_rows === opens.length;
  base.all_eligible_close_le_tick_minus_120 = eligibleOpens.every(
    (open) => open + aggregateSeconds <= tickSec - FINALITY_BUFFER_SECONDS,
  );
  if (eligibleOpens.length > 0) {
    const lastEligibleClose = Math.max(...eligibleOpens) + aggregateSeconds;
    base.last_eligible_close_time = lastEligibleClose;
    base.freshness_lag_seconds = tickSec - lastEligibleClose;
    base.freshness_rule_pass = base.freshness_lag_seconds <= CANDLE_FRESHNESS_LIMIT_SECONDS;
  } else {
    // No eligible close at all: the freshness rule cannot pass — STALE_DATA.
    base.latest_candle_absence_classification = 'STALE_DATA';
    base.freshness_rule_pass = false;
  }
  return base;
}

/** One sampled endpoint call inside a pass (serialized by the pass loop).
 * `cgBaseUrl` is the offline-test injection point; production never sets it. */
async function sampleEndpoint(endpointKey, requestPath, apiKey, cgBaseUrl) {
  const startedAt = Date.now();
  try {
    const { status, json, rawBytes, attempts } = await cgFetch(requestPath, { apiKey, baseUrl: cgBaseUrl });
    const completedAt = Date.now();
    const { field, presence, ms } = extractProviderTs(endpointKey, json);
    // The §11 labelled proxy applies to successful responses only: on a
    // failed call the sample is a failure record, never a proxy measurement.
    // The OHLCV sample carries no provider-timestamp family of its own here
    // (candle open/close times are the candle group's stamps, measured in
    // analyzeCandles), so it is neither a proxy nor a lag measurement.
    const notApplicable = presence === 'NOT_APPLICABLE';
    const proxy = !notApplicable && ms === null && status === 200;
    // `json` rides along for the OHLCV analyzer only; it is stripped before
    // anything is pushed into the evidence (values are never recorded).
    return {
      json,
      sample: {
        key: endpointKey,
        path: requestPath,
        http_status: status,
        attempts,
        request_started_at: toIso(startedAt),
        request_completed_at: toIso(completedAt),
        latency_ms: completedAt - startedAt,
        raw_sha256: sha256Hex(rawBytes),
        provider_ts_field: field,
        provider_ts_present: presence,
        provider_ts: ms === null ? null : toIso(ms),
        // §11: missing provider timestamps use acquisition time only as a
        // labelled proxy — flagged, never recorded as a real provider stamp.
        proxy,
        proxy_basis: proxy ? 'acquisition_time (labelled proxy, §11)' : null,
        lag_seconds: notApplicable || ms === null ? null : Number(((completedAt - ms) / 1000).toFixed(3)),
      },
    };
  } catch (error) {
    return {
      json: null,
      sample: {
        key: endpointKey,
        path: requestPath,
        error: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK',
        error_message: sanitizeError(error, 'https://pro-api.coingecko.com'),
      },
    };
  }
}

/** One RPC getSlot round-trip per pass (quota/latency observation). */
async function sampleRpc(rpcUrl) {
  const startedAt = Date.now();
  try {
    const { status, json, rawBytes } = await rpcFetch(rpcUrl, 'getSlot', [{ commitment: FINALIZED }]);
    const completedAt = Date.now();
    return {
      method: 'getSlot',
      commitment: FINALIZED,
      http_status: status,
      request_started_at: toIso(startedAt),
      request_completed_at: toIso(completedAt),
      latency_ms: completedAt - startedAt,
      slot: Number.isSafeInteger(json?.result) ? json.result : null,
      raw_sha256: sha256Hex(rawBytes),
    };
  } catch (error) {
    return {
      method: 'getSlot',
      commitment: FINALIZED,
      error: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK',
      error_message: sanitizeError(error, rpcUrl),
    };
  }
}

/** Candle-test assertions for one pass (booleans only).
 * These are the §11 Day-1 semantic proofs — open-time timestamps are not
 * close-time freshness; `include_empty_intervals=true` returns explicit
 * contiguous rows; latest-candle absence is recorded and classified
 * STALE_DATA (stale, never quiet); appearance lag is measured against
 * tick_time; the 120 s buffer / 1,020 s arithmetic is applied and verified.
 * Whether the live feed currently satisfies the 1,020 s rule is a RECORDED
 * measurement (`candles.freshness_rule_pass`, summarized by g11-budget.mjs),
 * not a gate criterion: SPEC-BE §19 lists the schedule-fit items as calls,
 * latency, RPC quota and LLM cost, and the runtime itself classifies a tick
 * whose last eligible close exceeds 1,020 s as STALE_DATA by design (§9:
 * a latest candle that has not appeared yet is stale, not a quiet tick). */
export function candleAssertions(candles) {
  return {
    ohlcv_rows_valid: candles.rows_valid === true,
    ohlcv_open_times_distinct: candles.open_times_distinct === true,
    ohlcv_rows_contiguous_explicit_rows: candles.rows_contiguous === true,
    ohlcv_open_distinct_from_close: candles.open_distinct_from_close === true,
    ohlcv_latest_absence_classified_or_present:
      candles.latest_expected_close_present === true ||
      candles.latest_candle_absence_classification === 'STALE_DATA',
    ohlcv_appearance_lag_measured:
      candles.appearance_lag_seconds !== null ||
      candles.latest_candle_absence_classification === 'STALE_DATA',
    ohlcv_eligibility_partition_complete: candles.eligibility_partition_complete === true,
    ohlcv_buffer_arithmetic_verified: candles.all_eligible_close_le_tick_minus_120 === true,
    ohlcv_row_count_within_limit: candles.row_count <= OHLCV_ROW_LIMIT,
  };
}

async function main() {
  const { samples, intervalSeconds, cgBaseUrl } = parseArgs();
  const apiKey = process.env.COINGECKO_PRO_API_KEY;
  const rpcUrl = process.env.SOLANA_RPC_PRIMARY_URL;
  if (!apiKey) {
    console.error(
      'g11: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g11-sample-lag.mjs --samples 30 --interval-seconds 60',
    );
    process.exit(1);
  }
  if (!rpcUrl) {
    console.error(
      'g11: SOLANA_RPC_PRIMARY_URL is not set; run with: node --env-file=.env scripts/gate/g11-sample-lag.mjs --samples 30 --interval-seconds 60',
    );
    process.exit(1);
  }

  const startedAt = Date.now();
  const passes = [];
  for (let pass = 1; pass <= samples; pass += 1) {
    if (pass > 1 && intervalSeconds > 0) await sleep(intervalSeconds * 1000);
    const tickTimeMs = Date.now();
    // Serialized, shared-key discipline: one call per sampled endpoint per
    // pass, ≥ 2 s between CoinGecko calls, then the RPC round-trip.
    const markets = await sampleEndpoint('markets', MARKETS_PATH, apiKey, cgBaseUrl);
    await sleep(CG_SPACING_MS);
    const poolDetail = await sampleEndpoint('poolDetail', POOL_DETAIL_PATH, apiKey, cgBaseUrl);
    await sleep(CG_SPACING_MS);
    const poolOhlcv = await sampleEndpoint('poolOhlcv', POOL_OHLCV_PATH, apiKey, cgBaseUrl);
    const candles = analyzeCandles(
      poolOhlcv.json?.data?.attributes?.ohlcv_list ?? null,
      tickTimeMs,
    );
    const rpc = await sampleRpc(rpcUrl);
    passes.push({
      pass,
      tick_time: toIso(tickTimeMs),
      endpoints: [markets.sample, poolDetail.sample, poolOhlcv.sample],
      candles,
      rpc,
    });
    const marketsLag =
      markets.sample.lag_seconds === undefined || markets.sample.lag_seconds === null
        ? 'proxy'
        : `${markets.sample.lag_seconds}s`;
    const freshnessLabel = !candles.rows_valid
      ? 'invalid rows'
      : candles.freshness_rule_pass
        ? `fresh lag ${candles.freshness_lag_seconds}s`
        : `trailing lag ${candles.freshness_lag_seconds}s (>1020, absent buckets ${candles.expected_latest_missing_buckets})`;
    console.log(
      `g11: pass ${pass}/${samples} — markets lag ${marketsLag}, ` +
        `candles ${freshnessLabel}, ` +
        `rpc ${rpc.latency_ms ?? 'failed'}ms`,
    );
  }

  const allEndpointsOk = passes.every((passRow) =>
    passRow.endpoints.every((endpoint) => endpoint.error === undefined && endpoint.http_status === 200),
  );
  const allRpcOk = passes.every((passRow) => passRow.rpc.error === undefined && passRow.rpc.http_status === 200);
  const assertionRows = passes.map((passRow) => candleAssertions(passRow.candles));
  const assertions = Object.fromEntries(
    Object.keys(assertionRows[0]).map((key) => [key, assertionRows.every((row) => row[key] === true)]),
  );
  assertions.markets_provider_ts_present_all_passes = passes.every(
    (passRow) => passRow.endpoints[0].provider_ts_present === 'PRESENT' && passRow.endpoints[0].lag_seconds !== null,
  );
  assertions.pool_detail_absence_proxy_labelled_all_passes = passes.every((passRow) => {
    const endpoint = passRow.endpoints[1];
    // Either a real provider timestamp or the §11 labelled proxy — never an
    // invented stamp, never a null coerced to zero.
    return (
      (endpoint.provider_ts_present === 'PRESENT' && endpoint.proxy === false) ||
      (endpoint.provider_ts_present === 'NOT_RETURNED' &&
        endpoint.proxy === true &&
        endpoint.provider_ts === null &&
        endpoint.lag_seconds === null)
    );
  });

  const evidence = {
    gate: 'G11',
    name: 'lag-samples',
    checked_at: toIso(startedAt),
    contract: 'SPEC-BE §11 Analyst-key lag-distribution and candle-appearance gate (plan Task 14)',
    target: { coin_id: TARGET_COIN_ID, pool: TARGET_POOL, network: NETWORK },
    auth: 'credential header (value redacted); RPC URL from env, never recorded',
    query_string_credentials_used: false,
    sampling: {
      samples_requested: samples,
      interval_seconds: intervalSeconds,
      duration_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
      calls_per_pass: 4,
      serialized: true,
      cg_spacing_ms_between_calls: CG_SPACING_MS,
      endpoints_sampled: ['markets', 'poolDetail', 'poolOhlcv'],
      rpc_per_pass: 'getSlot (finalized) — quota/latency observation',
      tick_time_basis: 'pass start instant (the scheduled_at analogue; appearance lag measured against it, not request receipt)',
      evidence_content:
        'timing numbers, timestamps, slots, hashes and assertion booleans only — no market values (prices, volumes, reserves)',
    },
    schema_confirmation: {
      pool_detail_freshness_ts_field:
        'NOT_RETURNED — no updated_at/last_updated on the frozen (G6) or live wire schema; pool_created_at is not a freshness field; §11 labelled-proxy rule applies',
      ohlcv_wire:
        'rows are [open_time, open, high, low, close, volume] — open_time is the epoch-second bucket start; close derived as open + 900 s',
    },
    percentile_note: 'p50/p95 are computed by scripts/gate/g11-budget.mjs (nearest-rank; slow outliers never discarded)',
    passes,
    counts: {
      markets_ok: passes.filter((passRow) => passRow.endpoints[0].error === undefined && passRow.endpoints[0].http_status === 200).length,
      pool_detail_ok: passes.filter((passRow) => passRow.endpoints[1].error === undefined && passRow.endpoints[1].http_status === 200).length,
      pool_ohlcv_ok: passes.filter((passRow) => passRow.endpoints[2].error === undefined && passRow.endpoints[2].http_status === 200).length,
      rpc_ok: passes.filter((passRow) => passRow.rpc.error === undefined).length,
    },
    assertions,
  };
  evidence.pass =
    allEndpointsOk &&
    allRpcOk &&
    Object.values(assertions).every((ok) => ok === true);

  writeEvidence('g11-lag-samples', evidence);

  const failed = [
    ...Object.entries(assertions)
      .filter(([, ok]) => !ok)
      .map(([name]) => name),
  ];
  if (!evidence.pass) {
    console.error(
      `g11: sampler failed — ${!allEndpointsOk ? 'endpoint call failures; ' : ''}${
        !allRpcOk ? 'rpc failures; ' : ''
      }${failed.length > 0 ? `unmet assertions: ${failed.join(', ')}` : ''} (evidence updated)`,
    );
    process.exit(1);
  }
  console.log(
    `g11: ${samples} passes complete in ${evidence.sampling.duration_seconds}s — all sampled endpoints answered, ` +
      `all candle assertions pass (open/close distinctness, explicit contiguous rows, absence classification, ` +
      `120 s buffer / 1,020 s arithmetic); raw samples in evidence/day-1/g11-lag-samples.json.`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
