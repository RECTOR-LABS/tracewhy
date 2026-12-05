// G12 — WebSocket probe gate (SPEC-BE §3; ADR-2 outcome slot; plan Task 9).
// This is a live Day-1 gate step. Its network calls are: one CoinGecko developer
// docs page fetch (no credential) to confirm the advertised Analyst WebSocket
// endpoint URL and auth at run time, one WebSocket connection to the extracted
// URL subscribing to OnchainTrade for the pre-registered pool, and bounded REST
// trades polls through the gate library on the same 5-minute window. The G0-
// ratified decision 9 default is REJECT: WS is adopted only when trade frames
// for the pool are confirmed AND the measured WS p50 latency is at least 2x
// faster than the REST p50. The REST evidence plane is unaffected either way
// (ADR-2), so a rejection costs nothing.
// Run from the repository root (≈5.5 minutes wall clock):
//   node --env-file=.env scripts/gate/g12-ws-probe.mjs
// Exit 0: the probe produced a recorded adopt-or-reject decision with latency
// evidence. Exit 1: the probe infrastructure failed (docs URL not confirmed,
// connection never established, subscription never acknowledged with no frames
// observed, or zero successful REST calls) — no decision, no ADR tick.
// The credential is never logged, never printed, and never written to evidence:
// it travels only inside the documented WS handshake query parameter in memory
// (Node's standard WebSocket client cannot send custom handshake headers, and
// the header variant the docs offer is therefore unusable here), and every
// recorded URL/endpoint string carries the placeholder/redacted form only.
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

// Pre-registered target (ADR-5; Global Constraints).
const TARGET_COIN_ID = 'jupiter-exchange-solana';
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const TARGET_NETWORK = 'solana';

// Step 1 — docs discovery targets. The plan marks the WS URL "unverified —
// confirm first": the script extracts the advertised URL at run time from the
// developer docs and connects to the extracted host, never to a hardcoded one.
const DOCS_PRIMARY_URL = 'https://docs.coingecko.com/websocket/onchaintrade.md';
const DOCS_FALLBACK_URL = 'https://docs.coingecko.com/websocket/onchaintrade';
const WSS_URL_PATTERN = /wss:\/\/[^\s"'`<>()\\]+/g;
const QUERY_PARAM_AUTH_MARKER = 'x_cg_pro_api_key';
const HEADER_AUTH_MARKER = 'x-cg-pro-api-key';

// Step 2 — probe window. WS subscribes for the full window; REST polls the
// same pinned endpoint G6 froze, on a shared 15 s schedule, with a rolling
// 5-minute trades range so both channels cover the same wall-clock interval.
const PROBE_WINDOW_MS = 300_000;
const REST_POLL_INTERVAL_MS = 15_000;
const REST_PER_PAGE = 300;
const HANDSHAKE_TIMEOUT_MS = 15_000;
const RECONNECT_BACKOFF_MS = 2_000; // docs: reconnect on disconnect with backoff; one bounded attempt
const MAX_RECONNECTS = 1;
const DOCS_TIMEOUT_MS = 15_000;
const WS_ONCHAINTRADE_CHANNEL = 'G2';

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g12: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g12-ws-probe.mjs',
  );
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Replaces the credential and any credential-shaped query values in a string meant for evidence. */
function sanitize(text) {
  return String(text ?? '')
    .replaceAll(apiKey, '[REDACTED]')
    .replace(new RegExp(`${QUERY_PARAM_AUTH_MARKER}=[^&\\s"']+`, 'gi'), `${QUERY_PARAM_AUTH_MARKER}=[REDACTED]`)
    .slice(0, 200);
}

/** Linear-interpolation percentile over a numeric array (null when empty). */
function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const h = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(h);
  const hi = Math.ceil(h);
  if (lo === hi) return round2(sorted[lo]);
  return round2(sorted[lo] + (sorted[hi] - sorted[lo]) * (h - lo));
}

const round2 = (value) => Math.round(value * 100) / 100;

// ---------------------------------------------------------------------------
// Step 1: confirm the Analyst WS endpoint URL and auth from the docs page.
// ---------------------------------------------------------------------------
async function fetchDocsPage(url) {
  const response = await fetch(url, {
    headers: { accept: 'text/markdown, text/html' },
    signal: AbortSignal.timeout(DOCS_TIMEOUT_MS),
  });
  return { status: response.status, text: await response.text() };
}

async function discoverAdvertisedWsEndpoint() {
  const attempts = [];
  for (const url of [DOCS_PRIMARY_URL, DOCS_FALLBACK_URL]) {
    try {
      const { status, text } = await fetchDocsPage(url);
      attempts.push({ url, http_status: status });
      if (status !== 200) continue;
      const wssMatches = [...new Set(text.match(WSS_URL_PATTERN) ?? [])].filter((candidate) =>
        candidate.includes('coingecko'),
      );
      if (wssMatches.length === 0) continue;
      const advertised = wssMatches[0];
      const base = advertised.split('?')[0];
      return {
        docs_url: url,
        http_status: status,
        wss_candidates_found: wssMatches.length,
        advertised_ws_url_template: advertised,
        advertised_ws_url_host: new URL(base).host,
        connect_base_url: base,
        auth_query_param_documented: text.includes(QUERY_PARAM_AUTH_MARKER),
        auth_header_documented: text.includes(HEADER_AUTH_MARKER),
        confirmed: true,
        fetch_attempts: attempts,
      };
    } catch (error) {
      attempts.push({ url, error: sanitize(error?.message) });
    }
  }
  return {
    docs_url: DOCS_PRIMARY_URL,
    http_status: null,
    confirmed: false,
    fetch_attempts: attempts,
  };
}

// ---------------------------------------------------------------------------
// Step 2: subscribe to trades for the pre-registered pool; poll REST in
// parallel on the shared window schedule; measure both latencies.
// ---------------------------------------------------------------------------
// The currently open socket (reconnects swap it); closed at window end so the
// process terminates deterministically even after a mid-window reconnect.
let activeSocket = null;

function createProbeState() {
  return {
    connected_at: null,
    welcome_received: false,
    channel_subscribe_sent: false,
    subscription_confirmed: false,
    set_pools_sent: false,
    set_pools_acked: false,
    ack_mentions_pool: false,
    frames: [], // { received_at_ms, event_ts_ms } for the pre-registered pool only
    frames_other_pool: 0,
    protocol_pings: 0,
    control_codes: {}, // numeric message `code` → count (e.g. 2000 acks, 3000 welcome)
    errors: [],
    closes: [],
    reconnects_used: 0,
  };
}

function openProbeSocket(state, connectBaseUrl, windowEndMs) {
  const WebSocketImpl = globalThis.WebSocket;
  if (typeof WebSocketImpl !== 'function') {
    state.errors.push('global WebSocket unavailable in this Node runtime');
    return null;
  }
  // The credential enters the URL only here, in this call expression; the
  // variable never leaves this scope and is never logged or serialized.
  const socket = new WebSocketImpl(`${connectBaseUrl}?${QUERY_PARAM_AUTH_MARKER}=${encodeURIComponent(apiKey)}`);
  activeSocket = socket;

  // Handshake progress is per connection: a reconnect re-runs the channel
  // subscribe before set_pools, since subscription state does not survive a
  // new socket. The state flags are gate-wide evidence and are idempotent.
  let channelSubscribeSent = false;
  let setPoolsSent = false;

  const safeSend = (payload) => {
    try {
      socket.send(payload);
    } catch (error) {
      state.errors.push(`send failed: ${sanitize(error?.message)}`);
    }
  };

  const sendSetPools = () => {
    if (setPoolsSent) return;
    setPoolsSent = true;
    state.set_pools_sent = true;
    safeSend(
      JSON.stringify({
        command: 'message',
        identifier: '{"channel":"OnchainTrade"}',
        data: JSON.stringify({
          'network_id:pool_addresses': [`${TARGET_NETWORK}:${TARGET_POOL}`],
          action: 'set_pools',
        }),
      }),
    );
  };

  const subscribe = () => {
    if (channelSubscribeSent) {
      sendSetPools();
      return;
    }
    channelSubscribeSent = true;
    state.channel_subscribe_sent = true;
    safeSend(JSON.stringify({ command: 'subscribe', identifier: '{"channel":"OnchainTrade"}' }));
  };

  socket.addEventListener('open', () => {
    state.connected_at = new Date().toISOString();
    subscribe();
  });

  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      state.errors.push(`unparseable frame: ${sanitize(event.data)}`);
      return;
    }
    if (message?.type === 'welcome' || message?.code === 3000) {
      state.welcome_received = true;
      if (!state.channel_subscribe_sent) subscribe();
      return;
    }
    if (message?.type === 'confirm_subscription') {
      state.subscription_confirmed = true;
      sendSetPools();
      return;
    }
    if (message?.type === 'ping') {
      state.protocol_pings += 1;
      return;
    }
    if (typeof message?.code === 'number') {
      const code = String(message.code);
      state.control_codes[code] = (state.control_codes[code] ?? 0) + 1;
      if (message.code === 2000 && typeof message.message === 'string') {
        state.set_pools_acked = true;
        if (message.message.includes(TARGET_POOL)) state.ack_mentions_pool = true;
      }
      return;
    }
    if (message?.c === WS_ONCHAINTRADE_CHANNEL) {
      if (message.pa === TARGET_POOL && message.n === TARGET_NETWORK) {
        state.frames.push({ received_at_ms: Date.now(), event_ts_ms: message.t });
      } else {
        state.frames_other_pool += 1;
      }
    }
  });

  socket.addEventListener('error', (event) => {
    state.errors.push(sanitize(event?.message ?? 'socket error'));
  });

  socket.addEventListener('close', (event) => {
    state.closes.push({
      at: new Date().toISOString(),
      code: event?.code ?? null,
      clean: event?.wasClean === true,
      reason: sanitize(event?.reason ?? ''),
    });
    // One bounded reconnect so a mid-window drop cannot silently end the
    // 5-minute measurement; documented client behavior, gate-recorded.
    if (Date.now() < windowEndMs && state.reconnects_used < MAX_RECONNECTS) {
      state.reconnects_used += 1;
      setTimeout(() => {
        const reopened = openProbeSocket(state, connectBaseUrl, windowEndMs);
        if (!reopened) state.errors.push('reconnect failed: WebSocket unavailable');
      }, RECONNECT_BACKOFF_MS);
    }
  });

  return socket;
}

function waitFor(predicate, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (predicate() || Date.now() - started >= timeoutMs) {
        clearInterval(timer);
        resolve(predicate());
      }
    }, 250);
  });
}

async function runRestPoll(apiPathBuilder) {
  const startedAt = performance.now();
  try {
    const { status, json, attempts } = await cgFetch(apiPathBuilder(), { apiKey });
    const wallMs = performance.now() - startedAt;
    const rows = Array.isArray(json?.data) ? json.data : [];
    let newestBlockTs = null;
    for (const row of rows) {
      const ts = row?.attributes?.block_timestamp;
      if (typeof ts === 'string') {
        const parsed = Date.parse(ts);
        if (!Number.isNaN(parsed) && (newestBlockTs === null || parsed > newestBlockTs)) {
          newestBlockTs = parsed;
        }
      }
    }
    return {
      ok: status === 200,
      http_status: status,
      wall_ms: round2(wallMs),
      attempts,
      row_count: rows.length,
      freshness_lag_ms: newestBlockTs === null ? null : round2(Date.now() - newestBlockTs),
    };
  } catch (error) {
    return {
      ok: false,
      http_status: null,
      wall_ms: round2(performance.now() - startedAt),
      attempts: null,
      row_count: 0,
      error: sanitize(error?.message),
    };
  }
}

// ---------------------------------------------------------------------------
// Main probe.
// ---------------------------------------------------------------------------
const docs = await discoverAdvertisedWsEndpoint();

if (!docs.confirmed) {
  writeEvidence('g12-ws-probe', {
    gate: 'G12',
    name: 'ws-probe',
    checked_at: new Date().toISOString(),
    target: { coin_id: TARGET_COIN_ID, mint: TARGET_MINT, pool: TARGET_POOL, network: TARGET_NETWORK },
    ratified_default: 'reject',
    docs_discovery: docs,
    probe_valid: false,
    decision: null,
    note: 'docs page did not advertise a coingecko wss endpoint; never connected (Step 1 guard)',
  });
  console.error('g12: docs discovery failed — no advertised coingecko wss endpoint; evidence recorded');
  process.exit(1);
}

console.log(`g12: docs confirmed ${docs.advertised_ws_url_host} (auth query param=${docs.auth_query_param_documented}, header=${docs.auth_header_documented})`);

const state = createProbeState();
const windowStartMs = Date.now();
const windowEndMs = windowStartMs + PROBE_WINDOW_MS;

const socket = openProbeSocket(state, docs.connect_base_url, windowEndMs);
if (!socket) {
  writeEvidence('g12-ws-probe', {
    gate: 'G12',
    name: 'ws-probe',
    checked_at: new Date().toISOString(),
    target: { coin_id: TARGET_COIN_ID, mint: TARGET_MINT, pool: TARGET_POOL, network: TARGET_NETWORK },
    ratified_default: 'reject',
    docs_discovery: docs,
    probe_valid: false,
    decision: null,
    note: 'no usable WebSocket client in this runtime; never connected',
  });
  console.error('g12: global WebSocket unavailable; evidence recorded');
  process.exit(1);
}

// Give the handshake a bounded grace, then run the full window regardless —
// late acks and frames still count as probe evidence.
const handshakeSettled = await waitFor(
  () => state.set_pools_acked || state.frames.length > 0,
  HANDSHAKE_TIMEOUT_MS,
);
if (!handshakeSettled) state.errors.push('handshake not acknowledged within grace; window continued');

const restEndpointPath = `/onchain/networks/${TARGET_NETWORK}/pools/${TARGET_POOL}/trades/range`;
const restCalls = [];
for (let pollIndex = 0; ; pollIndex += 1) {
  const nowMs = Date.now();
  const fromS = Math.floor((nowMs - PROBE_WINDOW_MS) / 1000);
  const toS = Math.floor(nowMs / 1000);
  const call = await runRestPoll(
    () => `${restEndpointPath}?from=${fromS}&to=${toS}&include_anomalous=true&per_page=${REST_PER_PAGE}`,
  );
  call.sampled_at = new Date(nowMs).toISOString();
  restCalls.push(call);
  const nextAt = windowStartMs + (pollIndex + 1) * REST_POLL_INTERVAL_MS;
  if (nextAt >= windowEndMs) break;
  const remaining = Math.min(nextAt, windowEndMs) - Date.now();
  if (remaining > 0) await sleep(remaining);
}

// The polls above can end up to one interval short of the window; hold the
// remaining span so the WS subscription covers the full 5 minutes, including
// any reconnect tail, before shutdown and summary.
const windowRemainderMs = windowEndMs - Date.now();
if (windowRemainderMs > 0) await sleep(windowRemainderMs);

if (activeSocket !== socket && activeSocket !== null) {
  state.errors.push('active socket does not match the initial socket (reconnected)');
}
if (activeSocket !== null) {
  // Normal end-of-window shutdown; close() is a no-op on an already-closed socket.
  try {
    activeSocket.close();
  } catch {
    state.errors.push('close at window end failed (socket already closed)');
  }
}
await sleep(500); // drain trailing frames/close event before summarizing

const windowS = PROBE_WINDOW_MS / 1000;
const lagMs = state.frames
  .filter((frame) => typeof frame.event_ts_ms === 'number')
  .map((frame) => frame.received_at_ms - frame.event_ts_ms);
const negativeLags = lagMs.filter((lag) => lag < 0).length;
const restOk = restCalls.filter((call) => call.ok);
const restRoundTrips = restOk.map((call) => call.wall_ms);
const restFreshness = restOk.map((call) => call.freshness_lag_ms).filter((lag) => lag !== null);
const framesConfirmed = state.frames.length > 0;
const restSuccessful = restOk.length > 0;

const wsLagP50 = percentile(lagMs, 50);
const wsLagP95 = percentile(lagMs, 95);
const restRoundTripP50 = percentile(restRoundTrips, 50);
const restRoundTripP95 = percentile(restRoundTrips, 95);

// Step 3 — ratified decision 9 default is reject; adopt only on proof.
const adoptEligible =
  framesConfirmed &&
  wsLagP50 !== null &&
  restRoundTripP50 !== null &&
  wsLagP50 * 2 <= restRoundTripP50;
const decision = adoptEligible ? 'adopt' : 'reject';
const decisionBasis = adoptEligible
  ? 'frames confirmed for the pool and WS p50 at least 2x faster than REST p50 (threshold met)'
  : 'ratified default stands: benefit threshold not demonstrated (frames confirmed=false or WS p50 not at least 2x faster than REST p50)';

const probeValid =
  docs.confirmed &&
  state.welcome_received &&
  (state.set_pools_acked || framesConfirmed) &&
  restSuccessful;

const latencyRatio =
  wsLagP50 !== null && restRoundTripP50 !== null && restRoundTripP50 > 0
    ? round2(wsLagP50 / restRoundTripP50)
    : null;

const evidence = {
  gate: 'G12',
  name: 'ws-probe',
  checked_at: new Date(windowStartMs).toISOString(),
  contract: 'SPEC-BE §3 G12; ADR-2 outcome slot; plan Task 9',
  target: { coin_id: TARGET_COIN_ID, mint: TARGET_MINT, pool: TARGET_POOL, network: TARGET_NETWORK },
  ratified_default: 'reject',
  adopt_threshold: 'WS frames confirmed for the pool AND WS p50 at least 2x faster than REST p50',
  docs_discovery: {
    docs_url: docs.docs_url,
    http_status: docs.http_status,
    wss_candidates_found: docs.wss_candidates_found,
    advertised_ws_url_template: docs.advertised_ws_url_template,
    advertised_ws_url_host: docs.advertised_ws_url_host,
    auth_query_param_documented: docs.auth_query_param_documented,
    auth_header_documented: docs.auth_header_documented,
    confirmed: docs.confirmed,
  },
  auth: 'credential in the documented WS handshake query param (value redacted here; header variant unusable — standard WebSocket client sends no custom handshake headers)',
  query_string_credentials_used: true,
  probe_window: {
    start: new Date(windowStartMs).toISOString(),
    end: new Date(windowEndMs).toISOString(),
    duration_s: windowS,
    rest_poll_interval_s: REST_POLL_INTERVAL_MS / 1000,
  },
  connection: {
    connected_at: state.connected_at,
    welcome_received: state.welcome_received,
    channel_subscribe_sent: state.channel_subscribe_sent,
    subscription_confirmed: state.subscription_confirmed,
    set_pools_sent: state.set_pools_sent,
    set_pools_acked: state.set_pools_acked,
    ack_mentions_pool: state.ack_mentions_pool,
    control_codes: state.control_codes,
    protocol_pings: state.protocol_pings,
    reconnects_used: state.reconnects_used,
    closes: state.closes,
    errors: state.errors,
  },
  ws: {
    channel: WS_ONCHAINTRADE_CHANNEL,
    frames_pool: state.frames.length,
    frames_confirmed: framesConfirmed,
    frames_other_pool: state.frames_other_pool,
    lag_measure: 'frame receive time minus frame last_updated_at (ms, provider event timestamp)',
    lag_samples: lagMs.length,
    lag_p50_ms: wsLagP50,
    lag_p95_ms: wsLagP95,
    lag_min_ms: lagMs.length > 0 ? round2(Math.min(...lagMs)) : null,
    lag_max_ms: lagMs.length > 0 ? round2(Math.max(...lagMs)) : null,
    negative_lags: negativeLags,
  },
  rest: {
    endpoint: restEndpointPath,
    query: `from={now-300s}&to={now}&include_anomalous=true&per_page=${REST_PER_PAGE} (rolling 5-minute window; G6-pinned endpoint form)`,
    calls: restCalls.length,
    successes: restOk.length,
    failures: restCalls.length - restOk.length,
    http_status_counts: restCalls.reduce((counts, call) => {
      const key = String(call.http_status);
      counts[key] = (counts[key] ?? 0) + 1;
      return counts;
    }, {}),
    rows_total: restCalls.reduce((sum, call) => sum + call.row_count, 0),
    retries_gt_1_attempt: restCalls.filter((call) => (call.attempts ?? 1) > 1).length,
    round_trip_measure: 'cgFetch call wall time per poll (ms); includes bounded 429 retry waits when attempts>1',
    round_trip_p50_ms: restRoundTripP50,
    round_trip_p95_ms: restRoundTripP95,
    freshness_lag_measure: 'response received minus newest row block_timestamp (ms, chain time)',
    freshness_lag_p50_ms: percentile(restFreshness, 50),
    freshness_lag_p95_ms: percentile(restFreshness, 95),
    per_call_wall_ms: restCalls.map((call) => call.wall_ms),
  },
  comparison: {
    ws_p50_ms: wsLagP50,
    ws_p95_ms: wsLagP95,
    rest_p50_ms: restRoundTripP50,
    rest_p95_ms: restRoundTripP95,
    ws_to_rest_p50_ratio: latencyRatio,
  },
  decision,
  decision_basis: decisionBasis,
  probe_valid: probeValid,
  evidence_plane_after_decision: 'REST regardless (ADR-2)',
  note: 'WS latency uses the documented frame event timestamp (t); REST latency uses poll round trip. Both channels were sampled on the same 5-minute window schedule.',
};

writeEvidence('g12-ws-probe', evidence);

if (!probeValid) {
  console.error(
    `g12: probe invalid — docs=${docs.confirmed}, welcome=${state.welcome_received}, ack=${state.set_pools_acked}, frames=${state.frames.length}, rest_ok=${restOk.length}; no decision recorded (evidence updated)`,
  );
  process.exit(1);
}

console.log(
  `g12: frames=${state.frames.length}, ws_lag_p50=${wsLagP50}ms p95=${wsLagP95}ms, rest_rt_p50=${restRoundTripP50}ms p95=${restRoundTripP95}ms over ${restCalls.length} polls, ratio=${latencyRatio}`,
);
console.log(`g12: decision=${decision.toUpperCase()} (${decisionBasis}) — evidence plane remains REST regardless`);
// Evidence is flushed synchronously above; the WS connection must not hold the
// event loop open past the recorded decision (an abnormal server-side drop or
// a slow close handshake would otherwise hang the gate process).
process.exit(0);
