// G5 — RPC provider behavior gate (both providers; plan Task 13). This is a
// live Day-1 gate step: for each configured provider — primary
// (`SOLANA_RPC_PRIMARY_URL`) and fallback (`SOLANA_RPC_FALLBACK_URL`), the
// RECTOR-selected pair recorded in evidence/day-1/rpc-providers.md (the
// fallback endpoint's observed behavior is recorded in this gate's evidence) —
// the five required read-only methods are called at the `finalized` commitment
// against the pre-registered ADR-5 target accounts: getSlot, getMultipleAccounts,
// getAccountInfo, getTokenSupply, getSignaturesForAddress (limit 10), with
// per-method latency measured and a small sequential rate probe recorded.
// Rates/latency are measured observations with no pass threshold; the pass
// criterion is that all five methods succeed on BOTH providers.
// Run from the repository root:
//   node --env-file=.env scripts/gate/g5-rpc-providers.mjs
// Exit 0: every required method succeeded on both providers and the evidence
// (per-provider, per-method latency table in ms) is written. Exit 1: a method
// failed on either provider — evidence is still written first (full table, the
// failure recorded per method row); the lane then continues with the provider
// that has its methods or stops for RECTOR to re-pick.
// Both endpoint URLs are credential-bearing and handled like keys: they stay
// inside the environment in memory and are never logged or recorded — this
// evidence carries provider role + env name only, no URLs (Step 2). No keypair
// material, no airdrop, no transactions, no simulation — reads only; the
// runtime-forbidden method guard rejects them before any request is built.
import { pathToFileURL } from 'node:url';
import { redactUrl, rpcFetch, writeEvidence } from './lib.mjs';

// Pre-registered target (ADR-5; Global Constraints). Public chain data — the
// probes read the pool and the JUP mint so every method exercises the same
// accounts the runtime verifier uses.
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const TARGET_ACCOUNTS = [TARGET_POOL, TARGET_MINT];
const NETWORK = 'solana';
const FINALIZED = 'finalized';
const SIGNATURES_LIMIT = 10;
// Sequential getSlot round after the five methods: measured sequential call
// rate, no pass threshold. Skipped for a provider whose methods failed.
const RATE_PROBE_CALLS = 10;

// Runtime-forbidden RPC calls (Global Constraints §1/§18). Never built, never
// sent; a future edit that routes one through this gate fails hard.
export const FORBIDDEN_METHODS = new Set([
  'getTokenLargestAccounts',
  'requestAirdrop',
  'sendTransaction',
  'simulateTransaction',
]);

export function assertMethodAllowed(method) {
  if (FORBIDDEN_METHODS.has(method)) {
    throw new Error(`g5: forbidden method requested: ${method}`);
  }
}

function validateSlotResult(result) {
  const ok = Number.isSafeInteger(result) && result >= 0;
  return { ok, observed: { slot: Number.isSafeInteger(result) ? result : null } };
}

function validateMultipleAccountsResult(result) {
  const rows = Array.isArray(result?.value) ? result.value : null;
  const ok =
    rows !== null &&
    rows.length === TARGET_ACCOUNTS.length &&
    rows.every((row) => row !== null && typeof row === 'object' && Array.isArray(row.data));
  return {
    ok,
    observed: {
      context_slot: typeof result?.context?.slot === 'number' ? result.context.slot : null,
      accounts_returned: rows === null ? null : rows.filter((row) => row !== null).length,
      owners:
        rows === null
          ? null
          : rows.map((row) => (typeof row?.owner === 'string' ? row.owner : null)),
    },
  };
}

function validateAccountInfoResult(result) {
  const value = result?.value ?? null;
  const ok =
    value !== null &&
    typeof value === 'object' &&
    Array.isArray(value.data) &&
    typeof value.owner === 'string' &&
    Number.isSafeInteger(value.space);
  return {
    ok,
    observed: {
      context_slot: typeof result?.context?.slot === 'number' ? result.context.slot : null,
      account_present: value !== null,
      owner: typeof value?.owner === 'string' ? value.owner : null,
      space: Number.isSafeInteger(value?.space) ? value.space : null,
    },
  };
}

function validateTokenSupplyResult(result) {
  const supply = result?.value ?? null;
  const amount = typeof supply?.amount === 'string' ? supply.amount : null;
  const decimals = supply?.decimals;
  const ok =
    amount !== null &&
    /^\d+$/.test(amount) &&
    Number.isInteger(decimals) &&
    decimals >= 0 &&
    decimals <= 255;
  return {
    ok,
    observed: { amount, decimals: Number.isInteger(decimals) ? decimals : null },
  };
}

function validateSignaturesResult(result) {
  const rows = Array.isArray(result) ? result : null;
  const ok =
    rows !== null &&
    rows.length <= SIGNATURES_LIMIT &&
    rows.every((row) => row !== null && typeof row === 'object' && typeof row.signature === 'string');
  return {
    ok,
    observed: {
      context_slot: typeof result?.context?.slot === 'number' ? result.context.slot : null,
      signatures_returned: rows === null ? null : rows.length,
    },
  };
}

export const PROBES = [
  { method: 'getSlot', params: () => [{ commitment: FINALIZED }], validate: validateSlotResult },
  {
    method: 'getMultipleAccounts',
    params: () => [TARGET_ACCOUNTS, { commitment: FINALIZED, encoding: 'base64' }],
    validate: validateMultipleAccountsResult,
  },
  {
    method: 'getAccountInfo',
    params: () => [TARGET_POOL, { commitment: FINALIZED, encoding: 'base64' }],
    validate: validateAccountInfoResult,
  },
  {
    method: 'getTokenSupply',
    params: () => [TARGET_MINT, { commitment: FINALIZED }],
    validate: validateTokenSupplyResult,
  },
  {
    method: 'getSignaturesForAddress',
    params: () => [TARGET_POOL, { commitment: FINALIZED, limit: SIGNATURES_LIMIT }],
    validate: validateSignaturesResult,
  },
];

const ROLE_ENV_NAMES = [
  { role: 'primary', env_name: 'SOLANA_RPC_PRIMARY_URL' },
  { role: 'fallback', env_name: 'SOLANA_RPC_FALLBACK_URL' },
];

const assertions = {};
const evidence = {
  gate: 'G5',
  name: 'rpc-providers',
  checked_at: new Date().toISOString(),
  network: NETWORK,
  commitment: FINALIZED,
  target: { mint: TARGET_MINT, pool: TARGET_POOL },
  // No URLs by design (Step 2): providers carry role + env name only. Both
  // endpoint URLs are credential-bearing and redactUrl()-handled if ever
  // surfaced in an error string below.
  endpoints_recorded: false,
  forbidden_methods_guarded: [...FORBIDDEN_METHODS],
  methods_used: PROBES.map((probe) => probe.method),
  token_largest_accounts_used: false,
  rate_probe_shape: {
    method: 'getSlot',
    calls: RATE_PROBE_CALLS,
    note: 'sequential; measured observation, no pass threshold',
  },
  providers: [],
  assertions,
};

/** Writes the evidence file and exits 1 with a one-line reason. */
function fail(message) {
  evidence.failed_assertions = Object.entries(assertions)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  evidence.pass = false;
  try {
    writeEvidence('g5-rpc-providers', evidence);
  } catch (writeError) {
    console.error(`g5: evidence write failed: ${writeError.message}`);
  }
  console.error(`g5: ${message} (evidence written)`);
  process.exit(1);
}

/** Error text with the endpoint URL replaced by its redacted form. */
function sanitizeError(error, url) {
  return String(error?.cause?.message ?? error?.message ?? error)
    .replaceAll(url, redactUrl(url))
    .slice(0, 300);
}

/** One JSON-RPC read at `finalized`, timed; never a forbidden method. */
async function timedCall(url, method, params) {
  assertMethodAllowed(method);
  const startedAt = performance.now();
  try {
    return { response: await rpcFetch(url, method, params), latency_ms: Math.round(performance.now() - startedAt) };
  } catch (error) {
    throw Object.assign(new Error(sanitizeError(error, url)), { latency_ms: Math.round(performance.now() - startedAt) });
  }
}

/** Five required methods, each timed and shape-validated; failures recorded, not fatal. */
async function probeMethods(provider) {
  const methods = {};
  const latencyTable = {};
  for (const probe of PROBES) {
    const row = { method: probe.method };
    try {
      const { response, latency_ms } = await timedCall(provider.url, probe.method, probe.params());
      row.latency_ms = latency_ms;
      row.http_status = response.status;
      if (response.status !== 200) {
        row.ok = false;
        row.reason = `HTTP ${response.status}`;
        // Provider error bodies carry the actionable reason (e.g. a plan/
        // add-on gate). Record the JSON-RPC error code and a bounded message
        // with the credential-bearing endpoint URL redacted — never the URL.
        const rpcError = response.json?.error;
        if (rpcError !== null && typeof rpcError === 'object') {
          if (typeof rpcError.code === 'number' || typeof rpcError.code === 'string') {
            row.error_code = rpcError.code;
          }
          if (typeof rpcError.message === 'string') {
            row.error_message = rpcError.message
              .replaceAll(provider.url, redactUrl(provider.url))
              .slice(0, 300);
          }
        }
      } else if (response.json === null || typeof response.json !== 'object' || Array.isArray(response.json)) {
        row.ok = false;
        row.reason = 'non-JSON body';
      } else if (response.json.error !== undefined && response.json.error !== null) {
        row.ok = false;
        row.rpc_error = JSON.stringify(response.json.error)
          // Provider-controlled text: the credential-bearing endpoint URL is
          // redacted before anything is recorded (Global Constraints: RPC URLs
          // redacted like keys at every recording point).
          .replaceAll(provider.url, redactUrl(provider.url))
          .slice(0, 300);
      } else {
        const { ok, observed } = probe.validate(response.json.result);
        row.ok = ok;
        row.observed = observed;
        if (!ok) row.reason = 'result shape failed validation';
      }
    } catch (error) {
      row.ok = false;
      row.latency_ms = error.latency_ms;
      row.transport_error = error.message;
    }
    methods[probe.method] = row;
    latencyTable[probe.method] = row.latency_ms;
  }
  return { methods, latencyTable };
}

async function probeProvider(provider) {
  const { methods, latencyTable } = await probeMethods(provider);
  const providerRecord = {
    role: provider.role,
    env_name: provider.env_name,
    methods,
    latency_table_ms: latencyTable,
  };
  if (!PROBES.every((probe) => methods[probe.method].ok === true)) {
    return {
      ...providerRecord,
      rate_probe: { skipped: true, reason: 'a required method failed; sequential rate not measured' },
    };
  }
  const latencies = [];
  let failures = 0;
  const startedAt = performance.now();
  for (let i = 0; i < RATE_PROBE_CALLS; i += 1) {
    const callStartedAt = performance.now();
    try {
      const { response } = await timedCall(provider.url, 'getSlot', [{ commitment: FINALIZED }]);
      if (response.status !== 200 || !Number.isSafeInteger(response.json?.result)) failures += 1;
    } catch {
      failures += 1;
    }
    latencies.push(Math.round(performance.now() - callStartedAt));
  }
  const elapsedMs = Math.round(performance.now() - startedAt);
  return {
    ...providerRecord,
    rate_probe: {
      calls: RATE_PROBE_CALLS,
      failures,
      elapsed_ms: elapsedMs,
      calls_per_second: Math.round((RATE_PROBE_CALLS / (elapsedMs / 1000)) * 100) / 100,
      min_latency_ms: Math.min(...latencies),
      max_latency_ms: Math.max(...latencies),
    },
  };
}

async function main() {
  const providers = ROLE_ENV_NAMES.map(({ role, env_name }) => ({
    role,
    env_name,
    url: process.env[env_name],
  }));
  const missing = providers.filter((provider) => !provider.url).map((provider) => provider.env_name);
  if (missing.length > 0) {
    console.error(
      `g5: ${missing.join(' and ')} is not set; run with: node --env-file=.env scripts/gate/g5-rpc-providers.mjs`,
    );
    process.exit(1);
  }

  for (const provider of providers) {
    evidence.providers.push(await probeProvider(provider));
  }

  const [primary, fallback] = evidence.providers;
  assertions.primary_all_five_methods_succeed = PROBES.every(
    (probe) => primary.methods[probe.method].ok === true,
  );
  assertions.fallback_all_five_methods_succeed = PROBES.every(
    (probe) => fallback.methods[probe.method].ok === true,
  );
  assertions.reads_work_without_token_largest_accounts =
    PROBES.every((probe) => !FORBIDDEN_METHODS.has(probe.method)) &&
    evidence.methods_used.every((method) => !FORBIDDEN_METHODS.has(method));

  const failedRecords = evidence.providers.flatMap((provider) =>
    PROBES.filter((probe) => provider.methods[probe.method].ok !== true).map(
      (probe) => `${provider.role}:${probe.method}`,
    ),
  );
  if (failedRecords.length > 0) {
    fail(`gate failed — required methods unavailable: ${failedRecords.join(', ')}`);
  }

  evidence.pass = true;
  writeEvidence('g5-rpc-providers', evidence);
  const slots = evidence.providers
    .map((provider) => `${provider.role} slot ${provider.methods.getSlot.observed.slot}`)
    .join(', ');
  console.log(
    `g5: both providers answer all five required methods at finalized — ${slots}; ` +
      `per-method latency tables recorded; sequential rate probes ` +
      `(${RATE_PROBE_CALLS} getSlot each, ` +
      `${primary.rate_probe.failures + fallback.rate_probe.failures} failures); ` +
      `no getTokenLargestAccounts anywhere.`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  await main();
}
