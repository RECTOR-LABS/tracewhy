// G7 — event availability gate (SPEC-BE §3). This is a live Day-1 gate step:
// its network calls are the header-authenticated CoinGecko reads (JUP-filtered
// news and insights) made through the gate library: one bounded call per feed
// with ≥ 2 s spacing, plus — only when /insights is available and its primary
// window returned no items — one bounded wider-window probe to decide whether
// the dated filter is honored. Run from the repository root:
//   node --env-file=.env scripts/gate/g7-event-availability.mjs
// Exit 0 either way on feed availability: news and insights are optional
// context sources (SPEC-BE §212), so an unavailable feed is recorded as
// optional-missing (SPEC-BE §3: "Record as optional missing feeds; keep
// unknown handling") — never a hard failure, never a substitute for an event.
// Exit 1 only when an available feed's evidence fails an assertion: unusable
// items (missing or unparseable posted_at timestamps, malformed related coin
// IDs) or a provably ignored /insights window filter — schema drift, recorded
// like the sibling gates. The /insights plan availability is recorded
// explicitly in every outcome. The evidence
// carries counts, presence booleans and posted_at extremes only — permitted
// metadata (SPEC-BE §13: title, URL, posted_at, source, related_coin_ids
// only), no article bodies, no article URLs. The credential is never logged
// and never travels in a query string (cgFetch sends it in the credential
// header only).
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

const TARGET_COIN_ID = 'jupiter-exchange-solana';
// Off-peak spacing between the two bounded calls (§13 quota discipline).
const ENDPOINT_SPACING_MS = 2_000;
const FEED_PAGE_SIZE = 20;
// Backstop for the /insights wider-window probe (D0 − 30 days … D0): wide
// enough to separate "no insights in the day window" from "filter ignored".
const WIDER_WINDOW_DAYS = 30;

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g7: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g7-event-availability.mjs',
  );
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// {D-1} → {D0} insight window: yesterday through today, UTC calendar dates.
const now = new Date();
const utcDate = (date) => date.toISOString().slice(0, 10);
const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
const from = utcDate(new Date(dayStart.getTime() - 86_400_000));
const to = utcDate(dayStart);

const NEWS_PATH = `/news?coin_id=${TARGET_COIN_ID}&type=news&page=1&per_page=${FEED_PAGE_SIZE}`;
const INSIGHTS_PATH = `/insights?coin_id=${TARGET_COIN_ID}&from=${from}&to=${to}&page=1&per_page=${FEED_PAGE_SIZE}`;

// The documented wire format (CoinGecko Pro OpenAPI: "ISO 8601 timestamp"),
// e.g. 2026-05-27T10:27:57Z. A usable posted_at must parse as an instant.
const ISO_8601_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;
const usableTimestamp = (value) =>
  typeof value === 'string' && ISO_8601_TIMESTAMP.test(value) && !Number.isNaN(Date.parse(value));
const usableCoinIds = (value) =>
  Array.isArray(value) && value.every((id) => typeof id === 'string');

// Inclusive calendar-day window check for dated filters: [from 00:00Z, to+1d).
const withinWindow = (value, from, to) =>
  usableTimestamp(value) &&
  Date.parse(value) >= Date.parse(`${from}T00:00:00Z`) &&
  Date.parse(value) < Date.parse(`${to}T00:00:00Z`) + 86_400_000;

/**
 * Classifies one feed response. Both feeds document a top-level array of
 * items (CoinGecko Pro OpenAPI: News / Insights) with required posted_at
 * (ISO 8601) and related_coin_ids (string array). Availability means HTTP 200
 * with that documented root; anything else is optional-missing with a class
 * from the §15 missing-data taxonomy.
 */
function classify(status, json) {
  if (status === 401 || status === 403) {
    return {
      available: false,
      missing: { class: 'UNSUPPORTED', reason: 'endpoint not available on this plan' },
      planAvailability: 'not_available_on_plan',
    };
  }
  if (status === 429) {
    return {
      available: false,
      missing: { class: 'PROVIDER_ERROR', reason: 'rate limited after bounded retries' },
      planAvailability: 'unknown',
    };
  }
  if (status >= 500) {
    return {
      available: false,
      missing: { class: 'PROVIDER_ERROR', reason: `HTTP ${status} from provider` },
      planAvailability: 'unknown',
    };
  }
  if (status !== 200) {
    return {
      available: false,
      missing: { class: 'NOT_RETURNED', reason: `HTTP ${status} from provider` },
      planAvailability: 'unknown',
    };
  }
  if (!Array.isArray(json)) {
    return {
      available: false,
      missing: {
        class: 'INVALID_SCHEMA',
        reason: json === null ? 'unparseable body' : `root is ${typeof json}, not an array`,
      },
      planAvailability: 'unknown',
    };
  }
  return { available: true, missing: null, planAvailability: 'available' };
}

/** Runs one feed end to end: one bounded call, availability, usability. */
async function probeFeed(feedPath, window = null) {
  const result = {
    endpoint: feedPath,
    status: null,
    available: false,
    item_count: 0,
    items_exist: false,
    assertions: null,
    missing: null,
    plan_availability: 'unknown',
  };

  let json;
  try {
    ({ status: result.status, json } = await cgFetch(feedPath, { apiKey }));
  } catch {
    // Transport failure (network/timeout): the error text may embed request
    // details, so only a class label is recorded — keep unknown handling.
    result.available = false;
    result.missing = { class: 'PROVIDER_ERROR', reason: 'network failure or timeout' };
    result.plan_availability = 'unknown';
    return result;
  }

  const shape = classify(result.status, json);
  result.available = shape.available;
  result.missing = shape.missing;
  result.plan_availability = shape.planAvailability;

  if (!shape.available) return result;

  const items = json;
  result.item_count = items.length;
  result.items_exist = items.length > 0;

  // Usability is asserted only when items exist: an empty feed is available
  // and empty (empty is not missing), and has nothing to assert.
  if (!result.items_exist) return result;

  const perItemUsable = items.map(
    (item) => usableTimestamp(item?.posted_at) && usableCoinIds(item?.related_coin_ids),
  );
  result.assertions = {
    all_items_have_posted_at: items.every((item) => typeof item?.posted_at === 'string'),
    // Each field's assertion is computed independently so a failure in one
    // never distorts the recorded claim about the other.
    all_posted_at_usable_iso8601_timestamps: items.every((item) =>
      usableTimestamp(item?.posted_at),
    ),
    all_items_have_related_coin_ids: items.every((item) => Array.isArray(item?.related_coin_ids)),
    related_coin_ids_all_strings: items.every((item) => usableCoinIds(item?.related_coin_ids)),
  };
  // Dated-filter audit (/insights): claim filter honoring only when every
  // timestamp is usable — otherwise the unusable-timestamp assertions already
  // fail and an undecidable window claim must stay absent.
  if (window && items.every((item) => usableTimestamp(item?.posted_at))) {
    result.assertions.items_within_requested_window = items.every((item) =>
      withinWindow(item.posted_at, window.from, window.to),
    );
  }
  // Posted-at extremes and the target-coin hit count are permitted metadata;
  // titles, URLs and bodies are never recorded.
  const timestamps = items
    .filter((item) => usableTimestamp(item?.posted_at))
    .map((item) => Date.parse(item.posted_at));
  result.first_posted_at =
    timestamps.length > 0 ? new Date(Math.min(...timestamps)).toISOString() : null;
  result.last_posted_at =
    timestamps.length > 0 ? new Date(Math.max(...timestamps)).toISOString() : null;
  result.items_related_to_target_coin = items.filter(
    (item) =>
      Array.isArray(item?.related_coin_ids) && item.related_coin_ids.includes(TARGET_COIN_ID),
  ).length;

  // Schema drift is data, not a crash: record the received item keys for the
  // offending items and let the gate verdict fail on the assertions.
  if (Object.values(result.assertions).some((ok) => !ok)) {
    result.unusable_item_keys = perItemUsable
      .map((ok, index) => ({ ok, index }))
      .filter(({ ok }) => !ok)
      .map(({ index }) => ({
        item_index: index,
        received_keys: Object.keys(items[index] ?? {}).sort(),
      }));
  }

  return result;
}

const news = await probeFeed(NEWS_PATH);
await sleep(ENDPOINT_SPACING_MS);
const insights = await probeFeed(INSIGHTS_PATH, { from, to });

// The dated /insights filter must not fail silently: when the primary window
// returned no items, one bounded wider-window probe (D0 − 30 days … D0, after
// the standard spacing) decides between "window genuinely empty" and "filter
// silently ignored". Every probe outcome is recorded; an undecidable probe
// (no items, unusable timestamps, probe unavailable) keeps unknown handling
// and never invents a verdict.
let widerProbe = null;
if (insights.available && !insights.items_exist) {
  await sleep(ENDPOINT_SPACING_MS);
  const widerFrom = utcDate(new Date(dayStart.getTime() - WIDER_WINDOW_DAYS * 86_400_000));
  widerProbe = {
    endpoint: `/insights?coin_id=${TARGET_COIN_ID}&from=${widerFrom}&to=${to}&page=1&per_page=${FEED_PAGE_SIZE}`,
    from: widerFrom,
    to,
    status: null,
    item_count: 0,
    first_posted_at: null,
    last_posted_at: null,
    filter_honored: null,
    conclusion: null,
  };
  let json;
  try {
    ({ status: widerProbe.status, json } = await cgFetch(widerProbe.endpoint, { apiKey }));
  } catch {
    widerProbe.conclusion = 'probe_transport_failure';
  }
  if (widerProbe.conclusion === null) {
    const probeUsable = widerProbe.status === 200 && Array.isArray(json);
    if (probeUsable && json.length > 0) {
      const stamps = json
        .filter((item) => usableTimestamp(item?.posted_at))
        .map((item) => Date.parse(item.posted_at));
      widerProbe.item_count = json.length;
      widerProbe.first_posted_at =
        stamps.length > 0 ? new Date(Math.min(...stamps)).toISOString() : null;
      widerProbe.last_posted_at =
        stamps.length > 0 ? new Date(Math.max(...stamps)).toISOString() : null;
      if (stamps.length === json.length) {
        widerProbe.filter_honored = json.every((item) =>
          withinWindow(item.posted_at, widerFrom, to),
        );
        widerProbe.conclusion = widerProbe.filter_honored
          ? 'primary_window_genuinely_empty'
          : 'filter_ignored';
        insights.assertions = { insights_window_filter_honored: widerProbe.filter_honored };
      } else {
        widerProbe.conclusion = 'inconclusive_unusable_probe_timestamps';
      }
    } else if (probeUsable) {
      widerProbe.conclusion = 'inconclusive_no_items_in_wider_window';
    } else {
      widerProbe.conclusion = 'probe_unavailable';
    }
  }
  insights.wider_window_probe = widerProbe;
}

const optionalMissingFeeds = [news, insights]
  .filter((feed) => !feed.available)
  .map((feed) => feed.endpoint.split('?')[0]);

const evidence = {
  gate: 'G7',
  name: 'event-availability',
  checked_at: now.toISOString(),
  target: { coin_id: TARGET_COIN_ID },
  insight_window: { from, to, timezone: 'UTC' },
  endpoints: { news: NEWS_PATH, insights: INSIGHTS_PATH },
  auth: 'credential header (value redacted)',
  query_string_credentials_used: false,
  spacing_ms_between_calls: ENDPOINT_SPACING_MS,
  feeds: { news, insights },
  // /insights plan availability is recorded explicitly on every outcome:
  // available, not_available_on_plan, or unknown (SPEC-BE §13: "plan
  // availability must be verified (G7)").
  insights_plan_availability: insights.plan_availability,
  optional_missing_feeds: optionalMissingFeeds,
};

writeEvidence('g7-event-availability', evidence);

// The gate verdict: optional feeds may be missing (exit 0 either way), but an
// available feed must carry usable timestamps and related coin IDs on its
// items, and /insights must honor its dated window (SPEC-BE §3 G7 pass
// criterion) — schema drift fails the gate.
const driftFeeds = [news, insights].filter(
  (feed) => feed.available && feed.items_exist && Object.values(feed.assertions).some((ok) => !ok),
);
// The wider-window probe can prove a silently ignored filter even though the
// primary sample had no items to assert on.
const insightsFilterRejected =
  insights.available && insights.assertions?.insights_window_filter_honored === false;

if (driftFeeds.length > 0 || insightsFilterRejected) {
  const driftLabels = driftFeeds.map((feed) => feed.endpoint.split('?')[0]);
  if (insightsFilterRejected) driftLabels.push('/insights window filter');
  console.error(
    `g7: available feeds returned drift evidence (recorded): ${driftLabels.join(', ')}`,
  );
  process.exit(1);
}

const describe = (feed, label) =>
  feed.available
    ? `${label}: available, ${feed.item_count} item(s), plan=${feed.plan_availability}`
    : `${label}: optional-missing (${feed.missing.class}: ${feed.missing.reason}), plan=${feed.plan_availability}`;

console.log(`g7: ${describe(news, '/news')}`);
console.log(`g7: ${describe(insights, '/insights')}`);
if (widerProbe) console.log(`g7: /insights wider-window probe: ${widerProbe.conclusion}`);
console.log(
  'g7: event availability recorded — unavailable feeds stay optional-missing; no invented replacement events.',
);
