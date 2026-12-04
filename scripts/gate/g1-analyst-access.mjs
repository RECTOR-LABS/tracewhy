// G1 — Analyst access gate (SPEC-BE §3). This is a live Day-1 gate step: its
// only network call is the header-authenticated CoinGecko Pro /key endpoint,
// made through the gate library. Run from the repository root:
//   node --env-file=.env scripts/gate/g1-analyst-access.mjs
// Exit 0: Analyst access confirmed with adequate rate limit and monthly
// credits. Exit 1: not confirmed — the lane holds for RECTOR; no keyless
// substitution. The credential is never logged and never travels in a query
// string (cgFetch sends it in the credential header only).
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

const MIN_RATE_LIMIT_REQUEST_PER_MINUTE = 300;
const MIN_CURRENT_REMAINING_MONTHLY_CALLS = 10_000;

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g1: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g1-analyst-access.mjs',
  );
  process.exit(1);
}

const { status, json } = await cgFetch('/key', { apiKey });

const value = (name) => (typeof json?.[name] === 'number' ? json[name] : null);

const plan = typeof json?.plan === 'string' ? json.plan : null;
const rateLimitRequestPerMinute = value('rate_limit_request_per_minute');
const monthlyCallCredit = value('monthly_call_credit');
const currentRemainingMonthlyCalls = value('current_remaining_monthly_calls');

const shapeOk =
  json !== null &&
  plan !== null &&
  rateLimitRequestPerMinute !== null &&
  monthlyCallCredit !== null &&
  currentRemainingMonthlyCalls !== null;

const assertions = {
  http_200: status === 200,
  rate_limit_request_per_minute_gte_300:
    rateLimitRequestPerMinute !== null && rateLimitRequestPerMinute >= MIN_RATE_LIMIT_REQUEST_PER_MINUTE,
  current_remaining_monthly_calls_gt_10000:
    currentRemainingMonthlyCalls !== null &&
    currentRemainingMonthlyCalls > MIN_CURRENT_REMAINING_MONTHLY_CALLS,
};

const evidence = {
  gate: 'G1',
  name: 'analyst-access',
  checked_at: new Date().toISOString(),
  endpoint: '/key',
  auth: 'credential header (value redacted)',
  query_string_used: false,
  status,
  plan,
  rate_limit_request_per_minute: rateLimitRequestPerMinute,
  monthly_call_credit: monthlyCallCredit,
  current_remaining_monthly_calls: currentRemainingMonthlyCalls,
  thresholds: {
    min_rate_limit_request_per_minute: MIN_RATE_LIMIT_REQUEST_PER_MINUTE,
    min_current_remaining_monthly_calls: MIN_CURRENT_REMAINING_MONTHLY_CALLS,
  },
  assertions,
};

// Schema drift is data, not a crash: when the response does not carry the
// expected fields, record the received keys and fail the gate instead of
// throwing on the assertions.
if (!shapeOk) {
  evidence.response_keys = Object.keys(json ?? {}).sort();
  evidence.schema_matches_expectations = false;
}

writeEvidence('g1-analyst-access', evidence);

if (!shapeOk) {
  console.error(
    `g1: unexpected /key response shape (HTTP ${status}); recorded response keys: ${evidence.response_keys.join(', ')}`,
  );
  process.exit(1);
}

const failed = Object.entries(assertions)
  .filter(([, ok]) => !ok)
  .map(([name]) => name);
if (failed.length > 0) {
  console.error(`g1: gate failed — unmet assertions: ${failed.join(', ')} (evidence updated)`);
  process.exit(1);
}

console.log(
  `g1: Analyst access confirmed — plan=${plan}, rate_limit_request_per_minute=${rateLimitRequestPerMinute}, monthly_call_credit=${monthlyCallCredit}, current_remaining_monthly_calls=${currentRemainingMonthlyCalls}`,
);
