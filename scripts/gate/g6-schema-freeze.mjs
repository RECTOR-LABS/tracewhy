// G6 — market/category/trade schema freeze gate (SPEC-BE §13). This is a live
// Day-1 gate step: its only network calls are the header-authenticated
// CoinGecko reads made through the gate library, one bounded call per
// evidence-bearing endpoint with ≥ 2 s spacing between calls. Run from the
// repository root:
//   node --env-file=.env scripts/gate/g6-schema-freeze.mjs
// Exit 0: every endpoint returned its §13-documented fields (specifically
// tx_hash, block_timestamp, kind, volume_in_usd, is_anomalous on trades rows).
// Exit 1: a documented field was not returned, a response had an unexpected
// shape, or a call failed — the lane holds for RECTOR because Task 25's zod
// schemas pin this frozen matrix, and a schema freeze may only be adjusted
// for an actually-observed compatible schema ("simplify claims, not
// truthfulness"), never asserted across a missing contract.
// The evidence carries the per-endpoint field-presence matrix: field names and
// observed JSON types (plus presence counts) only — no licensed market
// content. The only values recorded are the pre-registered ADR-5 identities
// and the category taxonomy needed for the §13 slug mapping. The credential
// never appears in any recorded string and never travels in a query string
// (cgFetch sends it in the credential header only).
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

const NETWORK = 'solana';
const TARGET_COIN_ID = 'jupiter-exchange-solana';
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
// Off-peak spacing between the nine bounded calls (§13 quota discipline).
const ENDPOINT_SPACING_MS = 2_000;
// Gate sampling windows. These are the brief's schema-sampling windows; the
// product's §13 windows (30 days market chart, move±300 s trades) are set by
// the runtime, not by this gate.
const MARKET_CHART_DAYS = 7;
const TRADES_WINDOW_SECONDS = 3_600; // most recent 1 hour, inclusive ends
const TRADES_PER_PAGE = 300;

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g6: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g6-schema-freeze.mjs',
  );
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSec = Math.floor(Date.now() / 1000);

// ---- field observation (names and types only, never values) ----

/** JSON type descriptor for a value: scalars, null, array element kinds. */
const describeType = (value) => {
  if (value === undefined) return 'absent';
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    if (value.length === 0) return 'array<empty>';
    const scalarish = value.every(
      (entry) => entry === null || ['string', 'number', 'boolean'].includes(typeof entry),
    );
    if (scalarish) {
      const kinds = [
        ...new Set(value.map((entry) => (entry === null ? 'null' : typeof entry))),
      ].sort();
      return `array<${kinds.join('|')}>`;
    }
    if (value.every(Array.isArray)) return 'array<array>';
    return 'array<object>';
  }
  return typeof value;
};

const resolvePath = (obj, dotted) =>
  dotted
    .split('.')
    .reduce((acc, part) => (acc === null || acc === undefined ? acc : acc[part]), obj);

/** Presence per §15 missing-data taxonomy for a documented field. */
const fieldPresence = (value) =>
  value === undefined ? 'NOT_RETURNED' : value === null ? 'NULL' : 'PRESENT';

const documentedFieldMatrix = (obj, fields) =>
  Object.fromEntries(
    fields.map((field) => {
      // Root guard: a null/undefined root (error-shaped or empty body, no
      // data wrapper) means nothing was returned — every field is undefined,
      // NOT_RETURNED, so the documented-fields assertion fails. Without it,
      // resolvePath(null, f) would yield null (presence NULL) and false-pass.
      const value = obj === null || obj === undefined ? undefined : resolvePath(obj, field);
      return [
        field,
        { presence: fieldPresence(value), type: value === undefined ? null : describeType(value) },
      ];
    }),
  );

// Objects whose value trees are deliberately not walked (verbose, not part of
// the frozen contract); only their own type is recorded.
const NO_WALK_KEYS = new Set(['description', 'links', 'localization']);

/**
 * Names + types of an object's fields, one level deeper per recursion. Arrays
 * of objects record their first row's fields. Values are never recorded.
 */
const observeFields = (obj, depth = 1) => {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const out = {};
  for (const [key, value] of Object.entries(obj)) {
    const entry = { type: describeType(value) };
    const walkable =
      depth > 0 && !NO_WALK_KEYS.has(key) && value !== null && typeof value === 'object';
    if (Array.isArray(value)) {
      const first = value.find(
        (row) => row !== null && typeof row === 'object' && !Array.isArray(row),
      );
      if (walkable && first !== undefined) entry.first_row_fields = observeFields(first, depth - 1);
    } else if (walkable) {
      const nested = observeFields(value, depth - 1);
      if (nested !== null && Object.keys(nested).length > 0) entry.fields = nested;
    }
    out[key] = entry;
  }
  return out;
};

/** Sorted union of key names across rows (names only). */
const observedKeyUnion = (rows) => {
  const keys = new Set();
  for (const row of rows) {
    if (row !== null && typeof row === 'object' && !Array.isArray(row)) {
      for (const key of Object.keys(row)) keys.add(key);
    }
  }
  return [...keys].sort();
};

const isObjectRow = (row) => row !== null && typeof row === 'object' && !Array.isArray(row);

/**
 * Per-field counts across rows for the documented matrix: how many rows do
 * not return the field, and how many return an explicit null (a null is
 * returned-but-missing per §15 — recorded, never coerced).
 */
const documentedFieldCounts = (rows, fields) =>
  Object.fromEntries(
    fields.map((field) => {
      let notReturned = 0;
      let nulls = 0;
      for (const row of rows) {
        const value = resolvePath(row, field);
        if (value === undefined) notReturned += 1;
        else if (value === null) nulls += 1;
      }
      return [
        field,
        { not_returned_rows: notReturned, null_rows: nulls, sampled_rows: rows.length },
      ];
    }),
  );

const allReturned = (matrix) =>
  Object.values(matrix).every((entry) => entry.presence !== 'NOT_RETURNED');

// Request paths (exact §13 parameters), defined once so the gate loop and
// the evidence records cannot drift apart.
const marketsPath = `/coins/markets?vs_currency=usd&ids=${TARGET_COIN_ID}&price_change_percentage=1h,24h&precision=full`;
const coinDetailPath = `/coins/${TARGET_COIN_ID}?localization=false&tickers=false&market_data=false&sparkline=false`;
const categoriesPath = '/coins/categories';
const globalPath = '/global';
const trendingPath = '/search/trending?show_max=coins';
const poolDetailPath = `/onchain/networks/${NETWORK}/pools/${TARGET_POOL}?include=base_token,quote_token,dex&include_composition=true`;
const poolOhlcvPath = `/onchain/networks/${NETWORK}/pools/${TARGET_POOL}/ohlcv/minute?aggregate=15&include_empty_intervals=true&limit=99&currency=usd`;
const marketChartFromSec = nowSec - MARKET_CHART_DAYS * 86_400;
const marketChartPath = `/coins/${TARGET_COIN_ID}/market_chart/range?vs_currency=usd&from=${marketChartFromSec}&to=${nowSec}`;
const tradesFromSec = nowSec - TRADES_WINDOW_SECONDS;
const poolTradesPath = `/onchain/networks/${NETWORK}/pools/${TARGET_POOL}/trades/range?from=${tradesFromSec}&to=${nowSec}&include_anomalous=true&per_page=${TRADES_PER_PAGE}`;

const tradesDocumentedFields = [
  'tx_hash',
  'block_timestamp',
  'kind',
  'volume_in_usd',
  'is_anomalous',
];

// ---- per-endpoint analyzers (deterministic, no values recorded) ----

const analyzeMarkets = ({ status, json }) => {
  const rows = Array.isArray(json) ? json : [];
  const row = rows.find(isObjectRow) ?? null;
  const documented = [
    'id',
    'current_price',
    'price_change_percentage_1h_in_currency',
    'price_change_percentage_24h_in_currency',
    'total_volume',
    'last_updated',
  ];
  const matrix = documentedFieldMatrix(row, documented);
  const assertions = {
    markets_http_200: status === 200,
    markets_target_row_returned: rows.length === 1 && row !== null,
    markets_row_id_matches_target: row?.id === TARGET_COIN_ID,
    markets_documented_fields_returned: allReturned(matrix),
  };
  return {
    key: 'markets',
    path: marketsPath,
    http_status: status,
    row_count: rows.length,
    documented_fields: matrix,
    documented_field_counts: documentedFieldCounts(rows, documented),
    observed_first_row_fields: observeFields(row),
    assertions,
  };
};

const analyzeCoinDetail = ({ status, json }) => {
  // /coins/{id} returns the coin object directly — no JSON:API data wrapper.
  const data = isObjectRow(json) ? json : null;
  const documented = ['id', 'categories', 'asset_platform_id', 'platforms.solana'];
  const matrix = documentedFieldMatrix(data, documented);
  const categories = Array.isArray(data?.categories)
    ? data.categories.filter((entry) => typeof entry === 'string')
    : [];
  const assertions = {
    coin_detail_http_200: status === 200,
    coin_detail_id_matches_target: data?.id === TARGET_COIN_ID,
    coin_detail_platforms_solana_matches_mint: data?.platforms?.[NETWORK] === TARGET_MINT,
    coin_detail_categories_non_empty_array:
      Array.isArray(data?.categories) && data.categories.length > 0,
    coin_detail_documented_fields_returned: allReturned(matrix),
  };
  return {
    key: 'coinDetail',
    path: coinDetailPath,
    http_status: status,
    coin_detail_categories: categories,
    documented_fields: matrix,
    observed_fields: observeFields(data),
    assertions,
  };
};

const analyzeCategories = ({ status, json }) => {
  const rows = Array.isArray(json) ? json.filter(isObjectRow) : [];
  const documented = ['id', 'name', 'market_cap', 'volume_24h', 'market_cap_change_24h'];
  const matrix = documentedFieldMatrix(rows[0] ?? null, documented);
  const assertions = {
    categories_http_200: status === 200,
    categories_rows_returned: rows.length > 0,
    categories_row_ids_all_strings:
      rows.length > 0 && rows.every((row) => typeof row.id === 'string'),
    categories_documented_fields_returned: allReturned(matrix),
  };
  return {
    key: 'categories',
    path: categoriesPath,
    http_status: status,
    row_count: rows.length,
    documented_fields: matrix,
    documented_field_counts: documentedFieldCounts(rows, documented),
    observed_first_row_fields: observeFields(rows[0] ?? null),
    observed_key_union: observedKeyUnion(rows),
    assertions,
  };
};

const analyzeGlobal = ({ status, json }) => {
  const data = isObjectRow(json?.data) ? json.data : null;
  const documented = [
    'market_cap_change_percentage_24h_usd',
    'volume_change_percentage_24h_usd',
    'updated_at',
  ];
  const matrix = documentedFieldMatrix(data, documented);
  const assertions = {
    global_http_200: status === 200,
    global_documented_fields_returned: allReturned(matrix),
  };
  return {
    key: 'global',
    path: globalPath,
    http_status: status,
    documented_fields: matrix,
    observed_fields: observeFields(data),
    assertions,
  };
};

const analyzeTrending = ({ status, json }) => {
  // /search/trending?show_max=coins returns the lists at the top level
  // (observed keys: categories, coins, nfts, rwas) — no data wrapper.
  const coins = Array.isArray(json?.coins) ? json.coins.filter(isObjectRow) : [];
  const firstRow = coins[0] ?? null;
  const firstItem = isObjectRow(firstRow?.item)
    ? firstRow.item
    : isObjectRow(firstRow)
      ? firstRow
      : null;
  const documented = ['coins'];
  const matrix = documentedFieldMatrix(json, documented);
  const assertions = {
    trending_http_200: status === 200,
    trending_coins_list_returned: allReturned(matrix),
    trending_item_object_shape_recordable: coins.length === 0 || firstItem !== null,
  };
  return {
    key: 'trending',
    path: trendingPath,
    http_status: status,
    coins_count: coins.length,
    // Documented absence semantics: JUP not being in the set is "not observed
    // in returned trending set", never zero attention.
    jup_observed_in_trending: coins.some(
      (row) =>
        (typeof row.item?.symbol === 'string' && row.item.symbol.toUpperCase() === 'JUP') ||
        (typeof row.symbol === 'string' && row.symbol.toUpperCase() === 'JUP'),
    ),
    documented_fields: matrix,
    observed_first_row_fields: observeFields(firstRow),
    observed_first_item_fields: observeFields(firstRow?.item),
    assertions,
  };
};

const analyzePoolDetail = ({ status, json }) => {
  const data = isObjectRow(json?.data) ? json.data : null;
  const attributes = isObjectRow(data?.attributes) ? data.attributes : null;
  const documented = [
    'address',
    'reserve_in_usd',
    'volume_usd',
    'transactions',
    'price_change_percentage',
  ];
  const matrix = documentedFieldMatrix(attributes, documented);
  const assertions = {
    pool_detail_http_200: status === 200,
    pool_detail_attributes_returned: attributes !== null,
    pool_detail_address_matches_target: attributes?.address === TARGET_POOL,
    pool_detail_documented_fields_returned: allReturned(matrix),
  };
  return {
    key: 'poolDetail',
    path: poolDetailPath,
    http_status: status,
    included_record_count: Array.isArray(json?.included) ? json.included.length : null,
    documented_fields: matrix,
    // Composition arrives "only when present"; the observed matrix (which
    // includes any composition-bearing attributes) is what freezes.
    observed_attribute_fields: observeFields(attributes, 2),
    assertions,
  };
};

const analyzePoolOhlcv = ({ status, json }) => {
  const attributes = isObjectRow(json?.data?.attributes) ? json.data.attributes : null;
  const list = Array.isArray(attributes?.ohlcv_list) ? attributes.ohlcv_list : [];
  const rowShapeOk =
    list.length > 0 &&
    list.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 6 &&
        row.every((entry) => entry === null || typeof entry === 'number'),
    );
  const columnTypes = [0, 1, 2, 3, 4, 5].map((index) => {
    const kinds = [
      ...new Set(list.map((row) => (row[index] === null ? 'null' : typeof row[index]))),
    ].sort();
    return kinds.join('|');
  });
  const assertions = {
    ohlcv_http_200: status === 200,
    ohlcv_list_non_empty: list.length > 0,
    ohlcv_rows_six_columns_number_or_null: rowShapeOk,
    ohlcv_row_count_within_limit: list.length <= 99,
  };
  return {
    key: 'poolOhlcv',
    path: poolOhlcvPath,
    http_status: status,
    row_count: list.length,
    limit: 99,
    column_entry_types: {
      timestamp: columnTypes[0],
      open: columnTypes[1],
      high: columnTypes[2],
      low: columnTypes[3],
      close: columnTypes[4],
      volume: columnTypes[5],
    },
    observed_attribute_fields: observeFields(attributes),
    assertions,
  };
};

const analyzeMarketChart = ({ status, json }) => {
  const prices = Array.isArray(json?.prices) ? json.prices : [];
  const documented = ['prices', 'market_caps', 'total_volumes'];
  const matrix = documentedFieldMatrix(json, documented);
  const pairsShapeOk =
    prices.length > 0 &&
    prices.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'number' &&
        (typeof pair[1] === 'number' || pair[1] === null),
    );
  const valueTypes = [
    ...new Set(prices.map((pair) => (pair?.[1] === null ? 'null' : typeof pair?.[1]))),
  ].sort();
  const assertions = {
    market_chart_http_200: status === 200,
    market_chart_prices_returned_non_empty: prices.length > 0,
    market_chart_prices_timestamp_value_pairs: pairsShapeOk,
    market_chart_documented_series_returned: allReturned(matrix),
  };
  return {
    key: 'marketChart',
    path: marketChartPath,
    http_status: status,
    window_days: MARKET_CHART_DAYS,
    row_count: prices.length,
    price_value_types: valueTypes.join('|'),
    documented_fields: matrix,
    assertions,
  };
};

const analyzePoolTrades = ({ status, json }) => {
  const rows = Array.isArray(json?.data) ? json.data.filter(isObjectRow) : [];
  // Trade rows arrive as JSON:API records: { id, type: 'trade', attributes:
  // { tx_hash, block_timestamp, kind, volume_in_usd, is_anomalous, ... } }.
  // The documented fields freeze from the attributes object.
  const rowAttributes = (row) => (isObjectRow(row?.attributes) ? row.attributes : {});
  const firstAttributes = rows.length > 0 ? rowAttributes(rows[0]) : null;
  const matrix = documentedFieldMatrix(firstAttributes, tradesDocumentedFields);
  const counts = documentedFieldCounts(rows.map(rowAttributes), tradesDocumentedFields);
  const cursor =
    json?.meta?.next_cursor !== undefined
      ? ['meta.next_cursor', json.meta.next_cursor]
      : json?.next_cursor !== undefined
        ? ['next_cursor', json.next_cursor]
        : null;
  const assertions = {
    trades_http_200: status === 200,
    trades_rows_returned_non_empty: rows.length > 0,
    trades_documented_fields_returned: Object.values(counts).every(
      (entry) => entry.not_returned_rows === 0,
    ),
    trades_page_within_cap: rows.length <= TRADES_PER_PAGE,
  };
  return {
    key: 'poolTrades',
    path: poolTradesPath,
    http_status: status,
    window_seconds: TRADES_WINDOW_SECONDS,
    per_page: TRADES_PER_PAGE,
    include_anomalous: true,
    pages_requested: 1,
    row_count: rows.length,
    row_envelope: 'jsonapi { id, type, attributes } — documented fields live under attributes',
    // Cursor location is part of the frozen contract (meta.next_cursor per
    // docs); its value is never recorded, only where it lives and its type.
    cursor:
      cursor === null
        ? { location: 'absent', presence: 'NOT_RETURNED', type: null }
        : {
            location: cursor[0],
            presence: fieldPresence(cursor[1]),
            type: describeType(cursor[1]),
          },
    documented_fields: matrix,
    documented_field_counts: counts,
    observed_first_row_fields: observeFields(rows[0] ?? null),
    observed_key_union: observedKeyUnion(rows.map(rowAttributes)),
    assertions,
  };
};

// ---- run the nine bounded calls, spaced ≥ 2 s apart ----

// One descriptor per evidence-bearing endpoint: the loop requests exactly
// these paths, so the recorded and the requested paths cannot drift.
const analyzers = [
  { key: 'markets', path: marketsPath, analyze: analyzeMarkets },
  { key: 'coinDetail', path: coinDetailPath, analyze: analyzeCoinDetail },
  { key: 'categories', path: categoriesPath, analyze: analyzeCategories },
  { key: 'global', path: globalPath, analyze: analyzeGlobal },
  { key: 'trending', path: trendingPath, analyze: analyzeTrending },
  { key: 'poolDetail', path: poolDetailPath, analyze: analyzePoolDetail },
  { key: 'poolOhlcv', path: poolOhlcvPath, analyze: analyzePoolOhlcv },
  { key: 'marketChart', path: marketChartPath, analyze: analyzeMarketChart },
  { key: 'poolTrades', path: poolTradesPath, analyze: analyzePoolTrades },
];

const endpointResults = [];
for (const [index, endpoint] of analyzers.entries()) {
  if (index > 0) await sleep(ENDPOINT_SPACING_MS);
  let result;
  try {
    result = await cgFetch(endpoint.path, { apiKey });
  } catch (error) {
    endpointResults.push({
      key: endpoint.key,
      path: endpoint.path,
      error: error?.name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK',
      error_message: String(error?.message ?? error),
    });
    continue;
  }
  const analyzed = endpoint.analyze(result);
  // Forensics for non-200 runs: top-level parsed shape, names only (an
  // unparsable body means the edge served a non-JSON payload, e.g. HTML).
  analyzed.response_shape =
    result.json === null || typeof result.json !== 'object'
      ? { parsed: result.json === null ? 'unparsable-body' : typeof result.json, keys: null }
      : {
          parsed: Array.isArray(result.json) ? 'array' : 'object',
          keys: Object.keys(result.json).sort(),
        };
  endpointResults.push(analyzed);
}

const evidence = {
  gate: 'G6',
  name: 'schema-freeze',
  checked_at: new Date().toISOString(),
  contract: 'SPEC-BE §13 (frozen here; the registry itself is product code, Task 25)',
  auth: 'credential header (value redacted)',
  query_string_credentials_used: false,
  target: { coin_id: TARGET_COIN_ID, mint: TARGET_MINT, pool: TARGET_POOL, network: NETWORK },
  sampling: {
    endpoints_called: analyzers.length,
    bounded_calls_per_endpoint: 1,
    spacing_ms_between_calls: ENDPOINT_SPACING_MS,
    evidence_content:
      'field names + observed JSON types + presence counts only; no licensed market content',
    window_note:
      'Gate sampling windows (7-day market chart, 1-hour trades) are schema-sampling windows set by the Task 6 brief; product windows differ per §13.',
  },
  endpoints: endpointResults,
};
evidence.schema_matches_expectations =
  endpointResults.length === analyzers.length &&
  endpointResults.every(
    (result) =>
      result.error === undefined &&
      Object.values(result.assertions ?? {}).every((ok) => ok === true),
  );

// Category slug mapping (§13: coin-detail categories map into /coins/categories
// ids). Recorded as taxonomy metadata; the binding assertion is product code,
// Task 25. Names/ids only, never market values.
const coinDetail = endpointResults.find((result) => result.key === 'coinDetail');
const categoryRows = endpointResults.find((result) => result.key === 'categories');
if (coinDetail?.coin_detail_categories !== undefined && categoryRows?.row_count > 0) {
  evidence.category_slug_mapping = {
    coin_detail_categories: coinDetail.coin_detail_categories,
    mapping_source: 'recorded in the categories endpoint run of this gate',
    mapped: null,
    unmapped: coinDetail.coin_detail_categories,
    note: 'Slug ids are mapped in Task 25 product code; the gate records mapping feasibility metadata only.',
  };
}

writeEvidence('g6-schema-freeze', evidence);

const failedEndpoints = endpointResults.filter((result) => result.error !== undefined);
if (failedEndpoints.length > 0) {
  console.error(
    `g6: gate failed — endpoint call errors: ${failedEndpoints
      .map((result) => `${result.key} (${result.error})`)
      .join(', ')} (evidence updated)`,
  );
  process.exit(1);
}
const failed = endpointResults.flatMap((result) =>
  Object.entries(result.assertions ?? {})
    .filter(([, ok]) => !ok)
    .map(([name]) => `${result.key}.${name}`),
);
if (failed.length > 0) {
  console.error(`g6: gate failed — unmet assertions: ${failed.join(', ')} (evidence updated)`);
  process.exit(1);
}

console.log(
  `g6: all ${analyzers.length} evidence-bearing endpoints returned their §13-documented fields (incl. ${tradesDocumentedFields.join(', ')} on trades rows); field matrix frozen in evidence/day-1/g6-schema-freeze.json.`,
);
