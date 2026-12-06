// G3 — Pool identity gate (SPEC-BE §3, ADR-5 pre-registered target). This is a
// live Day-1 gate step: its only network call is the header-authenticated
// CoinGecko read made through the gate library. Run from the repository root:
//   node --env-file=.env scripts/gate/g3-pool-identity.mjs
// Exit 0: the pools response for the pre-registered JUP mint contains the
// pre-registered Meteora DLMM pool with JUP as base token, SOL as quote token,
// and the Meteora DLMM dex family. Exit 1: not confirmed — the lane holds for
// RECTOR before implementation moves forward (re-selecting a pool and locking
// its decoder is a RECTOR decision, never a script edit). The gate asserts the
// exact pre-registered pool — no substitution, no rank inference: pool order
// and reserves in the response never influence the match. The credential is
// never logged and never travels in a query string (cgFetch sends it in the
// credential header only).
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

const NETWORK = 'solana';
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const QUOTE_MINT = 'So11111111111111111111111111111111111111112';
// ADR-5 dex_family is `meteora_dlmm`. CoinGecko has no `meteora-dlmm` id: the
// classic DLMM family is recorded as dex id `meteora`, with distinct ids only
// for the newer Meteora products (`meteora-damm-v2`, `meteora-dbc`,
// `meteora-dlmm-pro`). On-chain DLMM program-owner confirmation of the target
// pool itself is gate G4, not this CoinGecko-side identity gate.
const ADR5_DEX_FAMILY = 'meteora_dlmm';
const PROVIDER_DEX_ID_METEORA_DLMM = 'meteora';
const MAX_POOLS_PER_PAGE = 20;
const POOLS_PATH = `/onchain/networks/${NETWORK}/tokens/${TARGET_MINT}/pools?include=base_token,quote_token,dex&page=1`;

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g3: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g3-pool-identity.mjs',
  );
  process.exit(1);
}

const pools = await cgFetch(POOLS_PATH, { apiKey });
const poolsJson = pools.json ?? {};
// Non-object rows are dropped at ingestion and counted, so downstream passes
// never dereference null rows and every failure shape still yields evidence.
const isObjectRow = (row) => row !== null && typeof row === 'object';
const rawPoolRows = Array.isArray(poolsJson.data) ? poolsJson.data : [];
const rawIncludedRows = Array.isArray(poolsJson.included) ? poolsJson.included : [];
const poolRows = rawPoolRows.filter(isObjectRow);
const includedRows = rawIncludedRows.filter(isObjectRow);
const droppedNonObjectRows =
  rawPoolRows.length - poolRows.length + (rawIncludedRows.length - includedRows.length);

// The pool id is network-prefixed (`solana_<address>`; a hyphenated variant is
// accepted for safety); the address field on attributes is the canonical
// identity when present.
const poolAddress = (pool) => {
  const address = pool.attributes?.address;
  if (typeof address === 'string' && address.length > 0) return address;
  const id = typeof pool.id === 'string' ? pool.id : '';
  const prefix = `${NETWORK}_`;
  const hyphenPrefix = `${NETWORK}-`;
  if (id.startsWith(prefix)) return id.slice(prefix.length);
  if (id.startsWith(hyphenPrefix)) return id.slice(hyphenPrefix.length);
  return id;
};

// Relationship targets resolve against the `included` payload records.
const includedById = new Map(includedRows.map((row) => [row.id, row]));
const relationshipId = (pool, name) => pool?.relationships?.[name]?.data?.id;
const includedAttributes = (pool, name) => includedById.get(relationshipId(pool, name))?.attributes ?? null;
const includedType = (pool, name) => includedById.get(relationshipId(pool, name))?.type ?? null;

const stringOrNull = (value) => (typeof value === 'string' ? value : null);
const normalizeFamily = (value) => stringOrNull(value)?.toLowerCase().replace(/-/g, '_') ?? null;

const matched = poolRows.filter((pool) => poolAddress(pool) === TARGET_POOL);
const matchedPool = matched[0] ?? null;
const matchedAttributes = matchedPool?.attributes ?? {};

const baseAttrs = matchedPool ? includedAttributes(matchedPool, 'base_token') : null;
const quoteAttrs = matchedPool ? includedAttributes(matchedPool, 'quote_token') : null;
const dexAttrs = matchedPool ? includedAttributes(matchedPool, 'dex') : null;
const normalizeToken = (attrs) => ({
  id: stringOrNull(attrs?.address ?? null),
  symbol: stringOrNull(attrs?.symbol ?? null),
  name: stringOrNull(attrs?.name ?? null),
  coingecko_coin_id: stringOrNull(attrs?.coingecko_coin_id ?? null),
});

const assertions = {
  pools_http_200: pools.status === 200,
  pools_page_within_contract: poolRows.length > 0 && poolRows.length <= MAX_POOLS_PER_PAGE,
  target_pool_present_without_substitution: matched.length === 1,
  target_pool_base_token_is_jup_mint: stringOrNull(baseAttrs?.address ?? null) === TARGET_MINT,
  target_pool_quote_token_is_sol_mint: stringOrNull(quoteAttrs?.address ?? null) === QUOTE_MINT,
  target_pool_dex_family_is_meteora_dlmm:
    normalizeFamily(relationshipId(matchedPool, 'dex')) === PROVIDER_DEX_ID_METEORA_DLMM,
};

const evidence = {
  gate: 'G3',
  name: 'pool-identity',
  checked_at: new Date().toISOString(),
  network: NETWORK,
  target: {
    mint: TARGET_MINT,
    pool: TARGET_POOL,
    quote_mint: QUOTE_MINT,
    dex_family: ADR5_DEX_FAMILY,
    provider_dex_id: PROVIDER_DEX_ID_METEORA_DLMM,
  },
  endpoint: POOLS_PATH,
  auth: 'credential header (value redacted)',
  query_string_credentials_used: false,
  pools_status: pools.status,
  pools_page_count: poolRows.length,
  dropped_non_object_rows: droppedNonObjectRows,
  pools_page_addresses: poolRows.map(poolAddress),
  pools_page_dex_ids: poolRows.map((pool) => ({
    address: poolAddress(pool),
    dex_id: normalizeFamily(relationshipId(pool, 'dex')),
  })),
  dex_family_note:
    'CoinGecko records the classic Meteora DLMM family as dex id "meteora"; distinct ids exist for its newer Meteora products ("meteora-damm-v2", "meteora-dbc", "meteora-dlmm-pro"). On-chain DLMM program-owner confirmation of the target pool is gate G4.',
  matched_pool_count: matched.length,
  matched_pool:
    matchedPool === null
      ? null
      : {
          id: stringOrNull(matchedPool.id),
          type: stringOrNull(matchedPool.type),
          attributes: matchedAttributes,
          resolved: {
            base_token: normalizeToken(baseAttrs),
            quote_token: normalizeToken(quoteAttrs),
            dex: {
              id: normalizeFamily(relationshipId(matchedPool, 'dex')),
              included_type: includedType(matchedPool, 'dex'),
              name: stringOrNull(dexAttrs?.name ?? null),
            },
          },
        },
  assertions,
};

// Schema drift is data, not a crash: when a response does not carry the
// expected fields, record the received keys and fail the gate instead of
// throwing on the assertions.
const poolsShapeOk =
  poolRows.length > 0 &&
  includedRows.length > 0 &&
  poolRows.every((pool) => pool.attributes !== undefined) &&
  (matchedPool === null ||
    (relationshipId(matchedPool, 'base_token') !== undefined &&
      relationshipId(matchedPool, 'quote_token') !== undefined &&
      relationshipId(matchedPool, 'dex') !== undefined));
if (!poolsShapeOk) {
  evidence.response_keys = Object.keys(poolsJson).sort();
  evidence.first_pool_keys = Object.keys(poolRows[0] ?? {}).sort();
  evidence.schema_matches_expectations = false;
}

writeEvidence('g3-pool-identity', evidence);

if (!poolsShapeOk) {
  console.error(
    `g3: unexpected response shape (pools HTTP ${pools.status}, ${poolRows.length} pools, ${includedRows.length} included records); recorded response keys (evidence updated)`,
  );
  process.exit(1);
}

const failed = Object.entries(assertions)
  .filter(([, ok]) => !ok)
  .map(([name]) => name);
if (failed.length > 0) {
  console.error(`g3: gate failed — unmet assertions: ${failed.join(', ')} (evidence updated)`);
  process.exit(1);
}

console.log(
  `g3: Pool response contains the pre-registered pool ${TARGET_POOL}, JUP base and SOL quote, expected Meteora family; no substitution.`,
);
