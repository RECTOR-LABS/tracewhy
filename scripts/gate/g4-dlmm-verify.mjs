// G4 — DLMM account verification gate (ADR-5 pre-registered target, on-chain
// side; SPEC-BE §3). This is a live Day-1 gate step: its network calls are
// read-only JSON-RPC reads on the primary provider only, all at the
// `finalized` commitment — getSlot (recorded context slot), getMultipleAccounts
// (pool account, both mint accounts, then the two reserve vaults the decoded
// pool account names), and getTokenSupply(JUP mint). The pool account is
// decoded with the pinned @meteora-ag/dlmm SDK — read-only, offline decode of
// the exact fetched bytes, never a re-fetch.
// Run from the repository root:
//   node --env-file=.env scripts/gate/g4-dlmm-verify.mjs
// Exit 0: getMultipleAccounts decodes token_x_mint, token_y_mint, reserve_x,
// reserve_y; ownership/space checks pass at a recorded finalized slot; the
// five sanitized account fixtures under tests/fixtures/solana/ are written
// alongside the evidence. Exit 1: a check failed or a response shape drifted —
// the verifier is never built around an assumed layout (verified SDK path or
// stop), so a decode failure ends the gate with evidence and no fixtures.
// The endpoint credential is never logged and never recorded: it stays inside
// the endpoint URL in memory, and every recorded endpoint string carries only
// the redactUrl() form. No keypair material, no airdrop, no transactions, no
// simulation — reads only, per the runtime-forbidden constraints.
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { Connection } from '@solana/web3.js';
import { redactUrl, rpcFetch, sha256Hex, writeEvidence } from './lib.mjs';

// @meteora-ag/dlmm 1.9.14: the package's ESM entry cannot load under plain
// Node ESM (its @coral-xyz/anchor dependency directory-imports
// "dist/cjs/utils/bytes"), so the gate loads the same pinned package through
// its CommonJS entry. Identical decode code path (decodeAccount/createProgram),
// identical version — pinned in package.json.
const require = createRequire(import.meta.url);
const { createProgram, decodeAccount, getAccountDiscriminator } = require('@meteora-ag/dlmm');
// The exports map does not expose ./package.json; resolve it from the CJS main
// entry (<pkg>/dist/index.js → <pkg>/package.json).
const sdkPackage = JSON.parse(
  readFileSync(path.join(require.resolve('@meteora-ag/dlmm'), '..', '..', 'package.json'), 'utf8'),
);

// Pre-registered target (ADR-5; Global Constraints).
const TARGET_MINT = 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN';
const TARGET_POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const QUOTE_MINT = 'So11111111111111111111111111111111111111112';
const EXPECTED_POOL_PROGRAM_OWNER = 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo';
const EXPECTED_MINT_PROGRAM_OWNER = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const NETWORK = 'solana';
// Canonical SPL Token program layout sizes (Tokenkeg…: mint = 82, account = 165).
const SPL_MINT_SPACE = 82;
const SPL_TOKEN_ACCOUNT_SPACE = 165;
const FINALIZED = 'finalized';

const rpcUrl = process.env.SOLANA_RPC_PRIMARY_URL;
if (!rpcUrl) {
  console.error(
    'g4: SOLANA_RPC_PRIMARY_URL is not set; run with: node --env-file=.env scripts/gate/g4-dlmm-verify.mjs',
  );
  process.exit(1);
}

const calls = [];
const assertions = {};
const evidence = {
  gate: 'G4',
  name: 'dlmm-verify',
  checked_at: new Date().toISOString(),
  network: NETWORK,
  target: {
    mint: TARGET_MINT,
    quote_mint: QUOTE_MINT,
    pool: TARGET_POOL,
    expected_pool_program_owner: EXPECTED_POOL_PROGRAM_OWNER,
    expected_mint_program_owner: EXPECTED_MINT_PROGRAM_OWNER,
    dex_family: 'meteora_dlmm',
  },
  provider_role: 'primary',
  endpoint: redactUrl(rpcUrl),
  credential_transport:
    'endpoint URL only (query parameter or path segment; redacted above) — never a request body, never a logged string',
  commitment: FINALIZED,
  calls,
  assertions,
};

/** Writes the evidence file and exits 1 with a one-line reason. */
function fail(message, extra = null) {
  if (extra !== null) Object.assign(evidence, extra);
  evidence.failed_assertions = Object.entries(assertions)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);
  try {
    writeEvidence('g4-dlmm-verify', evidence);
  } catch (writeError) {
    console.error(`g4: evidence write failed: ${writeError.message}`);
  }
  console.error(`g4: ${message} (evidence updated)`);
  process.exit(1);
}

/**
 * One JSON-RPC read at `finalized`, never earlier than `minContextSlot`.
 * Transport failures throw (infrastructure, rerun); protocol-level failures
 * (HTTP status, non-JSON body, RPC error object) are recorded and fail the
 * gate with evidence.
 */
async function rpcCall(method, params) {
  let response;
  try {
    response = await rpcFetch(rpcUrl, method, params);
  } catch (error) {
    const message = String(error?.cause?.message ?? error?.message ?? error).replaceAll(
      rpcUrl,
      redactUrl(rpcUrl),
    );
    throw new Error(`g4: ${method} transport failed: ${message}`);
  }
  const call = { method, http_status: response.status, raw_hash: sha256Hex(response.rawBytes) };
  calls.push(call);
  if (response.status !== 200) {
    fail(`${method} returned HTTP ${response.status}`, { first_response_keys: null });
  }
  if (response.json === null || typeof response.json !== 'object' || Array.isArray(response.json)) {
    fail(`${method} returned a non-JSON body (sha256 ${call.raw_hash})`, {
      response_shape: 'non-object',
    });
  }
  if (response.json.error !== undefined && response.json.error !== null) {
    fail(`${method} returned an RPC error`, {
      rpc_error: JSON.stringify(response.json.error).slice(0, 300),
    });
  }
  const slot = response.json.result?.context?.slot;
  if (method !== 'getSlot') {
    call.context_slot = typeof slot === 'number' ? slot : null;
  }
  return response.json.result;
}

/** Normalizes one getMultipleAccounts value row into bytes + wire fields. */
function normalizeAccount(address, row) {
  if (row === null || typeof row !== 'object') return null;
  const data = Array.isArray(row.data) ? row.data[0] : null;
  if (typeof data !== 'string' || typeof row.owner !== 'string' || typeof row.space !== 'number') {
    return { malformed: true, keys: Object.keys(row).sort() };
  }
  return { address, owner: row.owner, space: row.space, data, bytes: Buffer.from(data, 'base64') };
}

const bnString = (value) => (value?.toString !== undefined ? String(value.toString()) : null);

// Step 1 — recorded context slot on the primary provider (`finalized`).
const slotResult = await rpcCall('getSlot', [{ commitment: FINALIZED }]);
const recordedSlot = slotResult;
if (!Number.isSafeInteger(recordedSlot)) {
  fail(`getSlot returned a non-integer slot (${JSON.stringify(slotResult)?.slice(0, 100)})`, {
    response_shape: { get_slot_result: typeof slotResult },
  });
}
evidence.recorded_slot = recordedSlot;

// Step 2 — pool account + both mint accounts in one `finalized` snapshot, never
// earlier than the recorded slot.
const coreParams = {
  encoding: 'base64',
  commitment: FINALIZED,
  minContextSlot: recordedSlot,
};
const coreResult = await rpcCall('getMultipleAccounts', [
  [TARGET_POOL, TARGET_MINT, QUOTE_MINT],
  coreParams,
]);
const coreRows = Array.isArray(coreResult?.value) ? coreResult.value : null;
if (coreRows === null || coreRows.length !== 3) {
  fail('getMultipleAccounts core response has an unexpected shape', {
    response_shape: { value_is_array: coreRows !== null, value_length: coreRows?.length ?? null },
  });
}
const [poolRow, jupRow, quoteRow] = coreRows.map((row, index) =>
  normalizeAccount(
    [TARGET_POOL, TARGET_MINT, QUOTE_MINT][index],
    row,
  ),
);
if (
  poolRow === null ||
  jupRow === null ||
  quoteRow === null ||
  poolRow.malformed ||
  jupRow.malformed ||
  quoteRow.malformed
) {
  fail('one or more core accounts are null or malformed on chain', {
    response_shape: {
      pool_null: poolRow === null,
      jup_mint_null: jupRow === null,
      quote_mint_null: quoteRow === null,
      pool_malformed: poolRow?.malformed === true,
      jup_mint_malformed: jupRow?.malformed === true,
      quote_mint_malformed: quoteRow?.malformed === true,
      malformed_row_keys:
        [poolRow, jupRow, quoteRow].find((row) => row?.malformed === true)?.keys ?? null,
    },
  });
}

// Step 3 — decode the fetched pool bytes with the pinned SDK (read-only,
// offline). Verified SDK path only: a decode failure stops the gate — the
// verifier is never built around an assumed layout.
const program = createProgram(new Connection(rpcUrl));
const lbPairDiscriminator = Buffer.from(getAccountDiscriminator('lbPair'));
let decoded = null;
let decodeError = null;
try {
  decoded = decodeAccount(program, 'lbPair', poolRow.bytes);
} catch (error) {
  decodeError = String(error?.message ?? error).slice(0, 300);
}

const tokenXMint = decoded?.tokenXMint?.toBase58?.() ?? null;
const tokenYMint = decoded?.tokenYMint?.toBase58?.() ?? null;
const reserveX = decoded?.reserveX?.toBase58?.() ?? null;
const reserveY = decoded?.reserveY?.toBase58?.() ?? null;

evidence.decoded_pool = {
  sdk: `@meteora-ag/dlmm@${sdkPackage.version}`,
  decode_path: 'decodeAccount(createProgram(connection), "lbPair", fetched bytes) — offline, read-only',
  token_x_mint: tokenXMint,
  token_y_mint: tokenYMint,
  reserve_x: reserveX,
  reserve_y: reserveY,
  active_id: bnString(decoded?.activeId),
  bin_step: decoded?.binStep ?? null,
  last_updated_at: bnString(decoded?.lastUpdatedAt),
  version: decoded?.version ?? null,
  pair_type: decoded?.pairType ?? null,
  status: decoded?.status ?? null,
  orientation_note:
    'Global Constraints record the JUP/SOL orientation as-is: the pair membership is asserted, which side holds JUP is recorded, never enforced',
};

assertions.pool_owner_matches_expected_program = poolRow.owner === EXPECTED_POOL_PROGRAM_OWNER;
assertions.pool_space_matches_data_length = poolRow.space === poolRow.bytes.length;
assertions.pool_discriminator_matches_lbpair = poolRow.bytes
  .subarray(0, 8)
  .equals(lbPairDiscriminator);
assertions.pool_decodes_with_pinned_sdk = decoded !== null;
assertions.mints_owner_matches_expected_token_program =
  jupRow.owner === EXPECTED_MINT_PROGRAM_OWNER && quoteRow.owner === EXPECTED_MINT_PROGRAM_OWNER;
assertions.mints_space_matches_spl_mint_layout =
  jupRow.space === SPL_MINT_SPACE && quoteRow.space === SPL_MINT_SPACE;
assertions.token_mints_match_global_constraints_pair =
  tokenXMint !== null &&
  tokenYMint !== null &&
  tokenXMint !== tokenYMint &&
  new Set([tokenXMint, tokenYMint]).has(TARGET_MINT) &&
  new Set([tokenXMint, tokenYMint]).has(QUOTE_MINT);
evidence.jup_side = tokenXMint === TARGET_MINT ? 'x' : tokenYMint === TARGET_MINT ? 'y' : null;

if (decoded === null) {
  fail(`pinned-SDK decode of the pool account failed: ${decodeError ?? 'unknown error'}`);
}

// Step 4 — the two reserve vaults the decoded pool account names, same slot
// floor. Fixture names follow the decoded orientation: vault-x is reserve_x.
const vaultResult = await rpcCall('getMultipleAccounts', [[reserveX, reserveY], coreParams]);
const vaultRows = Array.isArray(vaultResult?.value) ? vaultResult.value : null;
if (vaultRows === null || vaultRows.length !== 2) {
  fail('getMultipleAccounts vaults response has an unexpected shape', {
    response_shape: { vault_value_length: vaultRows?.length ?? null },
  });
}
const vaultX = normalizeAccount(reserveX, vaultRows[0]);
const vaultY = normalizeAccount(reserveY, vaultRows[1]);
if (vaultX === null || vaultY === null || vaultX.malformed || vaultY.malformed) {
  fail('one or both reserve vault accounts are null or malformed on chain', {
    response_shape: {
      vault_x_null: vaultX === null,
      vault_y_null: vaultY === null,
      vault_x_malformed: vaultX?.malformed === true,
      vault_y_malformed: vaultY?.malformed === true,
    },
  });
}

const coreAddresses = new Set([TARGET_POOL, TARGET_MINT, QUOTE_MINT]);
assertions.reserve_addresses_match_fetched_vaults =
  vaultX.address === reserveX &&
  vaultY.address === reserveY &&
  reserveX !== reserveY &&
  !coreAddresses.has(reserveX) &&
  !coreAddresses.has(reserveY);
assertions.vaults_owner_matches_expected_token_program =
  vaultX.owner === EXPECTED_MINT_PROGRAM_OWNER && vaultY.owner === EXPECTED_MINT_PROGRAM_OWNER;
assertions.vaults_space_matches_spl_token_account_layout =
  vaultX.space === SPL_TOKEN_ACCOUNT_SPACE && vaultY.space === SPL_TOKEN_ACCOUNT_SPACE;

// Step 5 — JUP mint supply in integer units at the same slot floor.
const supplyResult = await rpcCall('getTokenSupply', [
  TARGET_MINT,
  { commitment: FINALIZED, minContextSlot: recordedSlot },
]);
const supplyValue = supplyResult?.value ?? null;
const supplyAmount = typeof supplyValue?.amount === 'string' ? supplyValue.amount : null;
const supplyDecimals = supplyValue?.decimals;
evidence.supply = {
  mint: TARGET_MINT,
  amount: supplyAmount,
  decimals: Number.isInteger(supplyDecimals) ? supplyDecimals : null,
};
assertions.jup_supply_integer_units = supplyAmount !== null && /^\d+$/.test(supplyAmount);
assertions.jup_supply_decimals_recorded =
  Number.isInteger(supplyDecimals) && supplyDecimals >= 0 && supplyDecimals <= 255;

// Step 6 — every check ran at (never earlier than) the recorded finalized
// slot: minContextSlot pinned each read, and each response's context slot is
// recorded and asserted not-before the recorded slot.
const responseSlots = calls
  .filter((call) => call.context_slot !== undefined)
  .map((call) => call.context_slot);
evidence.response_context_slots = responseSlots;
assertions.checks_at_recorded_slot =
  responseSlots.length > 0 && responseSlots.every((slot) => slot >= recordedSlot);

// Pass criterion — every assertion must hold.
const failed = Object.entries(assertions)
  .filter(([, ok]) => !ok)
  .map(([name]) => name);
if (failed.length > 0) {
  fail(`gate failed — unmet assertions: ${failed.join(', ')}`);
}

// Step 7 — evidence first, then the five sanitized fixtures (public account
// bytes + owners, no credentials). Fixtures are written only after every
// check passed, so Task 27 never decodes an unverified layout.
writeEvidence('g4-dlmm-verify', evidence);
const fixtureDir = path.resolve('tests', 'fixtures', 'solana');
mkdirSync(fixtureDir, { recursive: true });
const fixtures = [
  ['pool-account.json', poolRow],
  ['mint-jup.json', jupRow],
  ['mint-quote.json', quoteRow],
  ['vault-x.json', vaultX],
  ['vault-y.json', vaultY],
];
for (const [file, account] of fixtures) {
  const record = { address: account.address, owner: account.owner, space: account.space, data: account.data };
  writeFileSync(path.join(fixtureDir, file), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
}

console.log(
  `g4: pool ${TARGET_POOL} decodes as an LbPair at finalized slot ${recordedSlot} — ` +
    `token_x=${tokenXMint} token_y=${tokenYMint} (JUP on ${evidence.jup_side}), ` +
    `reserves match both fetched vault accounts, owners/space coherent, ` +
    `JUP supply ${supplyAmount} units (decimals ${supplyDecimals}); five fixtures written.`,
);
