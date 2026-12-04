// G2 — Coin identity gate (SPEC-BE §3, ADR-5 pre-registered target). This is a
// live Day-1 gate step: its only network calls are the two header-
// authenticated CoinGecko reads made through the gate library. Run from the
// repository root:
//   node --env-file=.env scripts/gate/g2-coin-identity.mjs
// Exit 0: coin detail and token info agree on jupiter-exchange-solana, the
// exact JUP mint, decimals, Solana platform. Exit 1: not confirmed — the lane
// holds for RECTOR before implementation moves forward (re-target is a RECTOR
// decision, never a script edit). The credential is never logged and never
// travels in a query string (cgFetch sends it in the credential header only).
import process from 'node:process';
import { cgFetch, writeEvidence } from './lib.mjs';

const COIN_ID = 'jupiter-exchange-solana';
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const NETWORK = 'solana';
const COIN_PATH = `/coins/${COIN_ID}?localization=false&tickers=false&market_data=false&sparkline=false`;
const TOKEN_INFO_PATH = `/onchain/networks/${NETWORK}/tokens/${TARGET_MINT}/info`;

const apiKey = process.env.COINGECKO_PRO_API_KEY;
if (!apiKey) {
  console.error(
    'g2: COINGECKO_PRO_API_KEY is not set; run with: node --env-file=.env scripts/gate/g2-coin-identity.mjs',
  );
  process.exit(1);
}

const coin = await cgFetch(COIN_PATH, { apiKey });
const tokenInfo = await cgFetch(TOKEN_INFO_PATH, { apiKey });

const coinJson = coin.json ?? {};
const tokenJson = tokenInfo.json?.data ?? {};
const tokenAttributes = tokenJson.attributes ?? {};

// Integer decimals on both sides; a present-but-non-integer value is schema
// drift, not agreement.
const coinDecimalPlace = coinJson.detail_platforms?.[NETWORK]?.decimal_place;
const tokenDecimals = tokenAttributes.decimals;
const isInteger = (value) => typeof value === 'number' && Number.isInteger(value);

const assertions = {
  coin_http_200: coin.status === 200,
  token_info_http_200: tokenInfo.status === 200,
  coin_id_matches_target: coinJson.id === COIN_ID,
  coin_asset_platform_id_is_solana: coinJson.asset_platform_id === NETWORK,
  coin_platforms_solana_is_target_mint: coinJson.platforms?.[NETWORK] === TARGET_MINT,
  token_address_is_target_mint: tokenAttributes.address === TARGET_MINT,
  token_coin_id_matches_coin_detail: tokenAttributes.coingecko_coin_id === coinJson.id,
  coin_decimal_place_present_and_integer: isInteger(coinDecimalPlace),
  token_decimals_present_and_integer: isInteger(tokenDecimals),
  decimals_agree_across_sides: isInteger(coinDecimalPlace) && coinDecimalPlace === tokenDecimals,
};

const evidence = {
  gate: 'G2',
  name: 'coin-identity',
  checked_at: new Date().toISOString(),
  network: NETWORK,
  target: {
    coin_id: COIN_ID,
    mint: TARGET_MINT,
  },
  endpoints: {
    coin_detail: `/coins/${COIN_ID}?localization=false&tickers=false&market_data=false&sparkline=false`,
    token_info: `/onchain/networks/${NETWORK}/tokens/${TARGET_MINT}/info`,
  },
  auth: 'credential header (value redacted)',
  query_string_credentials_used: false,
  coin_status: coin.status,
  token_info_status: tokenInfo.status,
  coin_side: {
    id: coinJson.id ?? null,
    symbol: typeof coinJson.symbol === 'string' ? coinJson.symbol : null,
    asset_platform_id: coinJson.asset_platform_id ?? null,
    platforms_solana: coinJson.platforms?.[NETWORK] ?? null,
    detail_platform_solana_decimal_place: typeof coinDecimalPlace === 'number' ? coinDecimalPlace : null,
  },
  token_side: {
    address: tokenAttributes.address ?? null,
    coingecko_coin_id: tokenAttributes.coingecko_coin_id ?? null,
    decimals: typeof tokenDecimals === 'number' ? tokenDecimals : null,
    symbol: typeof tokenAttributes.symbol === 'string' ? tokenAttributes.symbol : null,
    name: typeof tokenAttributes.name === 'string' ? tokenAttributes.name : null,
  },
  assertions,
};

// Schema drift is data, not a crash: when a response does not carry the
// expected fields, record the received keys and fail the gate instead of
// throwing on the assertions.
const coinShapeOk = coinJson.id !== undefined && coinJson.asset_platform_id !== undefined;
const tokenShapeOk =
  tokenAttributes.address !== undefined &&
  tokenAttributes.coingecko_coin_id !== undefined &&
  tokenAttributes.decimals !== undefined;
if (!coinShapeOk || !tokenShapeOk) {
  evidence.coin_response_keys = Object.keys(coinJson).sort();
  evidence.token_response_keys = Object.keys(tokenAttributes).sort();
  evidence.schema_matches_expectations = false;
}

writeEvidence('g2-coin-identity', evidence);

if (!coinShapeOk || !tokenShapeOk) {
  console.error(
    `g2: unexpected response shape (coin HTTP ${coin.status}, token info HTTP ${tokenInfo.status}); recorded response keys for both sides (evidence updated)`,
  );
  process.exit(1);
}

const failed = Object.entries(assertions)
  .filter(([, ok]) => !ok)
  .map(([name]) => name);
if (failed.length > 0) {
  console.error(`g2: gate failed — unmet assertions: ${failed.join(', ')} (evidence updated)`);
  process.exit(1);
}

console.log(
  `g2: Coin detail and token info agree on ${COIN_ID}, the exact JUP mint, decimals=${tokenDecimals}, Solana platform.`,
);
