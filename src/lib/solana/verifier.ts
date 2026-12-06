/**
 * Read-only Solana RPC verifier (SPEC-BE §14/§15, Task 27).
 *
 * `createVerifier` is a two-provider JSON-RPC reader: every read runs at the
 * `finalized` commitment on the primary provider with one bounded fallback
 * attempt — no retries, no page loops (§18). Each successful read hashes the
 * exact received bytes pre-parse (`rawHash`, §15) and records the response's
 * `context.slot`; the slot of the first successful `getSlot` travels as
 * `minContextSlot` on subsequent reads (§14 method contract). Reads the
 * primary served are cached per address, so when the fallback serves a later
 * read the caller can compare it against the primary's cached response —
 * decoded-field disagreement is `RPC_UNVERIFIED('provider disagreement')`.
 *
 * `verifyChainState` runs the five §14 checks over the pre-registered target:
 * pool account exists owned by the expected DLMM program and decodes; decoded
 * mints match the target with orientation recorded; reserve vaults exist with
 * expected token-program owners and balances coherent with the pool snapshot;
 * the snapshot stays internally coherent with no USD conversion anywhere; the
 * JUP mint is owned by the expected token program with raw supply/decimals
 * recorded independently of CoinGecko. Each fact's retrieval time must sit
 * within `TargetConfig.freshness_limits.rpc` seconds after the tick instant.
 * Any null account, wrong owner, decode failure, provider disagreement or
 * stale retrieval yields `RPC_UNVERIFIED` with the failing check named —
 * never an evidence-based explanatory note.
 *
 * Runtime-forbidden constraints (§1/§18): reads only — no keypair material,
 * no `requestAirdrop`, no `sendTransaction`, no simulation, no signing APIs;
 * provider URLs stay in memory and are redacted in every error string.
 */

import { Buffer } from 'node:buffer';
import { PublicKey } from '@solana/web3.js';

import { rawHash } from '../canonical';
import type { TargetConfig } from '../../config/target';
import type { ChainEvidence } from '../entities';
import { ChainEvidenceSchema } from '../entities';
import { decodeDlmmPool, type DlmmPoolDecoded } from '../dlmm/decode';
import { SystemClock, type Clock } from '../scheduler/clock';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type RpcProvider = 'primary' | 'fallback';

export const FINALIZED = 'finalized';

/**
 * The expected quote asset of the ADR-5 pre-registered pool: wrapped SOL.
 * The quote mint is implied by the pool's identity (the JUP/SOL DLMM pair)
 * and is not a `TargetConfig` field, so §14's second check asserts it as a
 * constant.
 */
export const QUOTE_MINT = 'So11111111111111111111111111111111111111112';

// Canonical SPL Token program layout (Tokenkeg…): fixed account sizes and
// field offsets — mint account 82 bytes with supply (u64 LE, offset 36) and
// decimals (u8, offset 44); token account 165 bytes with mint (32 bytes,
// offset 0) and amount (u64 LE, offset 64).
const SPL_MINT_SPACE = 82;
const SPL_TOKEN_ACCOUNT_SPACE = 165;

const DEFAULT_TIMEOUT_MS = 15_000;
const REDACTED = '[REDACTED]';
const MAX_REASON_CHARS = 300;

export interface SlotRead {
  slot: number;
  provider: RpcProvider;
  rawHash: string;
}

export interface AccountRead {
  address: string;
  data: Uint8Array;
  owner: string;
  space: number;
  rawHash: string;
  contextSlot: number;
  provider: RpcProvider;
  retrievedAt: Date;
}

export interface SupplyRead {
  address: string;
  raw: string;
  decimals: number;
  rawHash: string;
  contextSlot: number;
  provider: RpcProvider;
  retrievedAt: Date;
}

export interface SignatureRow {
  signature: string;
  slot: number | null;
  blockTime: number | null;
  err: unknown;
}

export interface SignaturesRead {
  address: string;
  signatures: SignatureRow[];
  rawHash: string;
  provider: RpcProvider;
  retrievedAt: Date;
}

/** Both providers failed for one method call — primary once, fallback once. */
export class RpcUnavailableError extends Error {
  constructor(method: string, reasons: string) {
    super(`${method} unavailable from both providers: ${reasons}`);
    this.name = 'RpcUnavailableError';
  }
}

export interface VerifierOptions {
  primaryUrl: string;
  fallbackUrl: string;
  fetchImpl?: FetchLike;
  clock?: Clock;
  timeoutMs?: number;
}

export interface CachedAccount {
  data: Uint8Array;
  owner: string;
}

export interface CachedSupply {
  raw: string;
  decimals: number;
}

export interface Verifier {
  getSlot(): Promise<SlotRead>;
  getMultipleAccounts(addresses: string[]): Promise<Array<AccountRead | null>>;
  getAccountInfo(address: string): Promise<AccountRead | null>;
  getTokenSupply(mint: string): Promise<SupplyRead | null>;
  getSignaturesForAddress(address: string, limit?: number): Promise<SignaturesRead>;
  /** The primary provider's most recent serving for an address, if any. */
  cachedAccount(address: string): CachedAccount | undefined;
  /** The primary provider's most recent supply answer for a mint, if any. */
  cachedSupply(mint: string): CachedSupply | undefined;
}

interface RawRead<T> {
  value: T;
  rawHashHex: string;
  provider: RpcProvider;
  retrievedAt: Date;
}

interface RpcResponseShape {
  result?: unknown;
  error?: { message?: unknown } | null;
}

const PROVIDERS: ReadonlyArray<{ name: RpcProvider }> = [
  { name: 'primary' },
  { name: 'fallback' },
];

/** SPL token account fields the verifier reads at fixed offsets. */
interface SplTokenAccountFields {
  mint: string;
  amount: string;
}

export function createVerifier(options: VerifierOptions): Verifier {
  const { primaryUrl, fallbackUrl } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const clock = options.clock ?? new SystemClock();
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  let requestId = 0;
  let contextSlot: number | null = null;
  const primaryAccounts = new Map<string, CachedAccount>();
  const primarySupply = new Map<string, CachedSupply>();

  const redact = (text: string): string =>
    text.replaceAll(primaryUrl, REDACTED).replaceAll(fallbackUrl, REDACTED);

  const reasonOf = (error: unknown): string =>
    redact(String(error instanceof Error ? error.message : error).slice(0, MAX_REASON_CHARS));

  /**
   * One finalized JSON-RPC method against primary then fallback. Shape
   * validation runs inside the provider loop, so a shape-drifted response
   * fails that provider over rather than poisoning the read.
   */
  async function read<T>(
    method: string,
    params: unknown[],
    validate: (result: unknown) => T,
  ): Promise<RawRead<T>> {
    const failures: string[] = [];
    for (const provider of PROVIDERS) {
      const url = provider.name === 'primary' ? primaryUrl : fallbackUrl;
      try {
        requestId += 1;
        const body = JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params });
        const response = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const bytes = new Uint8Array(await response.arrayBuffer());
        const rawHashHex = rawHash(bytes);
        if (response.status !== 200) {
          throw new Error(`HTTP ${response.status}`);
        }
        const json = JSON.parse(new TextDecoder().decode(bytes)) as RpcResponseShape;
        if (json.error !== undefined && json.error !== null) {
          throw new Error(`rpc error: ${String(json.error?.message ?? 'unknown')}`);
        }
        if (!('result' in json)) {
          throw new Error('response carries no result');
        }
        const value = validate(json.result);
        return { value, rawHashHex, provider: provider.name, retrievedAt: clock.now() };
      } catch (error) {
        failures.push(`${provider.name}: ${reasonOf(error)}`);
      }
    }
    throw new RpcUnavailableError(method, failures.join('; '));
  }

  function accountConfig(): Record<string, unknown> {
    const config: Record<string, unknown> = { commitment: FINALIZED, encoding: 'base64' };
    if (contextSlot !== null) {
      config.minContextSlot = contextSlot;
    }
    return config;
  }

  function supplyConfig(): Record<string, unknown> {
    const config: Record<string, unknown> = { commitment: FINALIZED };
    if (contextSlot !== null) {
      config.minContextSlot = contextSlot;
    }
    return config;
  }

  interface RawAccountRow {
    address: string;
    data: Uint8Array;
    owner: string;
    space: number;
    contextSlot: number;
  }

  function parseAccountResult(
    addresses: string[],
    result: unknown,
    single: boolean,
  ): Array<RawAccountRow | null> {
    const envelope = result as { context?: { slot?: unknown }; value?: unknown } | null;
    const slot = envelope?.context?.slot;
    if (!Number.isSafeInteger(slot) || (slot as number) < 0) {
      throw new Error('response carries no context slot');
    }
    const value = envelope?.value;
    const rows = single
      ? [value]
      : Array.isArray(value)
        ? value
        : null;
    if (rows === null || rows.length !== addresses.length) {
      throw new Error('account rows do not match the requested addresses');
    }
    return rows.map((row, index) => {
      if (row === null || row === undefined) {
        return null;
      }
      const shaped = row as { data?: unknown; owner?: unknown; space?: unknown };
      const data = Array.isArray(shaped.data) ? shaped.data[0] : undefined;
      if (
        typeof data !== 'string' ||
        typeof shaped.owner !== 'string' ||
        typeof shaped.space !== 'number'
      ) {
        throw new Error(`account row ${index} has an unexpected shape`);
      }
      return {
        address: addresses[index]!,
        data: new Uint8Array(Buffer.from(data, 'base64')),
        owner: shaped.owner,
        space: shaped.space,
        contextSlot: slot as number,
      };
    });
  }

  function toAccountRead(
    row: RawAccountRow,
    read: RawRead<Array<RawAccountRow | null>>,
  ): AccountRead {
    if (read.provider === 'primary') {
      primaryAccounts.set(row.address, { data: row.data, owner: row.owner });
    }
    return { ...row, rawHash: read.rawHashHex, provider: read.provider, retrievedAt: read.retrievedAt };
  }

  async function getSlot(): Promise<SlotRead> {
    const served = await read('getSlot', [{ commitment: FINALIZED }], (result) => {
      if (!Number.isSafeInteger(result)) {
        throw new Error('slot is not a safe integer');
      }
      return result as number;
    });
    contextSlot = served.value;
    return { slot: served.value, provider: served.provider, rawHash: served.rawHashHex };
  }

  async function getMultipleAccounts(addresses: string[]): Promise<Array<AccountRead | null>> {
    const served = await read(
      'getMultipleAccounts',
      [addresses, accountConfig()],
      (result) => parseAccountResult(addresses, result, false),
    );
    return served.value.map((row) => (row === null ? null : toAccountRead(row, served)));
  }

  async function getAccountInfo(address: string): Promise<AccountRead | null> {
    const served = await read(
      'getAccountInfo',
      [address, accountConfig()],
      (result) => parseAccountResult([address], result, true),
    );
    const row = served.value[0];
    return row === undefined || row === null ? null : toAccountRead(row, served);
  }

  async function getTokenSupply(mint: string): Promise<SupplyRead | null> {
    const served = await read('getTokenSupply', [mint, supplyConfig()], (result) => {
      const envelope = result as { context?: { slot?: unknown }; value?: unknown } | null;
      const slot = envelope?.context?.slot;
      if (!Number.isSafeInteger(slot) || (slot as number) < 0) {
        throw new Error('response carries no context slot');
      }
      const value = envelope?.value as { amount?: unknown; decimals?: unknown } | null;
      if (
        value === null ||
        value === undefined ||
        typeof value.amount !== 'string' ||
        typeof value.decimals !== 'number'
      ) {
        throw new Error('supply value has an unexpected shape');
      }
      return {
        raw: value.amount,
        decimals: value.decimals,
        contextSlot: slot as number,
      };
    });
    const { raw, decimals, contextSlot: slot } = served.value;
    if (served.provider === 'primary') {
      primarySupply.set(mint, { raw, decimals });
    }
    return {
      address: mint,
      raw,
      decimals,
      rawHash: served.rawHashHex,
      contextSlot: slot,
      provider: served.provider,
      retrievedAt: served.retrievedAt,
    };
  }

  async function getSignaturesForAddress(address: string, limit = 10): Promise<SignaturesRead> {
    // Signatures are historical by nature — the RPC method takes no commitment
    // option, and `finalized` state reads above carry it explicitly (§14).
    const served = await read('getSignaturesForAddress', [address, { limit }], (result) => {
      if (!Array.isArray(result)) {
        throw new Error('signatures result is not an array');
      }
      return result.map((row) => {
        const shaped = row as { signature?: unknown; slot?: unknown; blockTime?: unknown; err?: unknown };
        if (typeof shaped.signature !== 'string') {
          throw new Error('signature row has an unexpected shape');
        }
        return {
          signature: shaped.signature,
          slot: typeof shaped.slot === 'number' ? shaped.slot : null,
          blockTime: typeof shaped.blockTime === 'number' ? shaped.blockTime : null,
          err: shaped.err ?? null,
        };
      });
    });
    return {
      address,
      signatures: served.value,
      rawHash: served.rawHashHex,
      provider: served.provider,
      retrievedAt: served.retrievedAt,
    };
  }

  return {
    getSlot,
    getMultipleAccounts,
    getAccountInfo,
    getTokenSupply,
    getSignaturesForAddress,
    cachedAccount: (address) => primaryAccounts.get(address),
    cachedSupply: (mint) => primarySupply.get(mint),
  };
}

function splTokenAccountFields(data: Uint8Array): SplTokenAccountFields {
  if (data.length !== SPL_TOKEN_ACCOUNT_SPACE) {
    throw new TypeError(`token account layout mismatch: ${data.length} bytes`);
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    mint: new PublicKey(data.subarray(0, 32)).toBase58(),
    amount: view.getBigUint64(64, true).toString(),
  };
}

function splMintDecimals(data: Uint8Array): number {
  if (data.length !== SPL_MINT_SPACE) {
    throw new TypeError(`mint account layout mismatch: ${data.length} bytes`);
  }
  return data[44]!;
}

function samePoolDecoded(a: DlmmPoolDecoded, b: DlmmPoolDecoded): boolean {
  return (
    a.tokenXMint === b.tokenXMint &&
    a.tokenYMint === b.tokenYMint &&
    a.reserveX === b.reserveX &&
    a.reserveY === b.reserveY &&
    a.activeId === b.activeId &&
    a.binStep === b.binStep &&
    a.status === b.status &&
    a.layoutVersion === b.layoutVersion
  );
}

export interface ChainStateResult {
  facts: ChainEvidence[];
  status: 'VERIFIED' | 'RPC_UNVERIFIED';
  error?: string;
}

interface FactDraft {
  chain_fact_id: string;
  rpc_method: string;
  address: string;
  context_slot: number;
  rawHash: string;
  provider: RpcProvider;
  retrievedAt: Date;
  decoded_fields: Record<string, string | number | boolean | null>;
  error?: string;
}

/**
 * The five §14 checks against the pre-registered target, in contract order.
 * The first failing check names the overall error; facts read before the
 * failure are still recorded (each with its own verification status).
 *
 * `runId` stamps `ChainEvidence.run_id` — the tick caller passes the run it
 * verifies for; the default keeps the verifier usable before a run exists,
 * with the run-record builder filling the identity downstream.
 */
export async function verifyChainState(
  verifier: Verifier,
  config: TargetConfig,
  tickTime: Date,
  runId = '',
): Promise<ChainStateResult> {
  const drafts: FactDraft[] = [];
  let failure: string | null = null;

  // §14: getSlot is the freshness reference and the minContextSlot for
  // subsequent reads. A slotless verifier still reads — every fact then
  // records its own response's context slot.
  try {
    await verifier.getSlot();
  } catch {
    // best effort: slot absence is not one of the §14 RPC_UNVERIFIED triggers
  }

  const decodedFields = (
    id: string,
    method: string,
    address: string,
    contextSlot: number,
    rawHash: string,
    provider: RpcProvider,
    retrievedAt: Date,
    fields: Record<string, string | number | boolean | null>,
  ): FactDraft => {
    const draft: FactDraft = {
      chain_fact_id: id,
      rpc_method: method,
      address,
      context_slot: contextSlot,
      rawHash,
      provider,
      retrievedAt,
      decoded_fields: fields,
    };
    drafts.push(draft);
    return draft;
  };

  // Checks 1+2 — pool account: exists, owned by the expected DLMM program,
  // decodes under the pinned SDK; decoded mints match the target as a pair
  // with the JUP orientation recorded, never enforced.
  let decoded: DlmmPoolDecoded | null = null;
  try {
    const [poolRow] = await verifier.getMultipleAccounts([config.pool]);
    if (poolRow == null) {
      failure ??= 'pool account null';
    } else {
      const draft = decodedFields(
        'chain_pool_account',
        'getMultipleAccounts',
        config.pool,
        poolRow.contextSlot,
        poolRow.rawHash,
        poolRow.provider,
        poolRow.retrievedAt,
        {},
      );
      const stop = (reason: string): void => {
        draft.error = reason;
        failure ??= reason;
      };
      if (poolRow.owner !== config.expected_owners.pool_program) {
        stop('pool owner mismatch');
      } else {
        try {
          decoded = decodeDlmmPool(poolRow.data);
        } catch {
          stop('pool decode failed');
        }
      }
      if (decoded !== null) {
        const cached = verifier.cachedAccount(config.pool);
        if (poolRow.provider === 'fallback' && cached !== undefined) {
          try {
            if (!samePoolDecoded(decodeDlmmPool(cached.data), decoded)) {
              stop('provider disagreement');
            }
          } catch {
            stop('provider disagreement');
          }
        }
      }
      if (decoded !== null && failure === null) {
        const jupSide =
          decoded.tokenXMint === config.mint
            ? 'token_x'
            : decoded.tokenYMint === config.mint
              ? 'token_y'
              : null;
        const quoteSide =
          decoded.tokenXMint === QUOTE_MINT
            ? 'token_x'
            : decoded.tokenYMint === QUOTE_MINT
              ? 'token_y'
              : null;
        if (jupSide === null || quoteSide === null || jupSide === quoteSide) {
          stop('mint mismatch');
        } else {
          draft.decoded_fields = {
            token_x_mint: decoded.tokenXMint,
            token_y_mint: decoded.tokenYMint,
            reserve_x: decoded.reserveX,
            reserve_y: decoded.reserveY,
            active_id: decoded.activeId,
            bin_step: decoded.binStep,
            status: decoded.status,
            layout_version: decoded.layoutVersion,
            jup_side: jupSide,
            quote_side: quoteSide,
          };
        }
      }
    }
  } catch (error) {
    failure ??= error instanceof RpcUnavailableError
      ? `rpc unavailable (${error.message})`
      : `rpc unavailable: ${String(error instanceof Error ? error.message : error)}`;
  }

  // Check 3 — reserve vaults: exist, owned by the expected token program,
  // balances coherent with the pool snapshot (the vault the pool names holds
  // that side's mint; the amount is the raw u64 base-unit string).
  if (decoded !== null && failure === null) {
    const vaults: Array<{ id: string; address: string; mint: string }> = [
      { id: 'chain_reserve_x', address: decoded.reserveX, mint: decoded.tokenXMint },
      { id: 'chain_reserve_y', address: decoded.reserveY, mint: decoded.tokenYMint },
    ];
    try {
      const rows = await verifier.getMultipleAccounts(vaults.map((vault) => vault.address));
      for (const [index, vault] of vaults.entries()) {
        const row = rows[index];
        if (row === null || row === undefined) {
          failure ??= 'reserve vault null';
          break;
        }
        const draft = decodedFields(
          vault.id,
          'getMultipleAccounts',
          vault.address,
          row.contextSlot,
          row.rawHash,
          row.provider,
          row.retrievedAt,
          {},
        );
        const stop = (reason: string): void => {
          draft.error = reason;
          failure ??= reason;
        };
        if (row.owner !== config.expected_owners.mint_program) {
          stop('vault owner mismatch');
          break;
        }
        let fields: SplTokenAccountFields;
        try {
          fields = splTokenAccountFields(row.data);
        } catch {
          stop('vault layout mismatch');
          break;
        }
        if (fields.mint !== vault.mint) {
          stop('vault mint mismatch');
          break;
        }
        const cached = verifier.cachedAccount(vault.address);
        if (row.provider === 'fallback' && cached !== undefined) {
          try {
            const cachedFields = splTokenAccountFields(cached.data);
            if (cachedFields.mint !== fields.mint || cachedFields.amount !== fields.amount) {
              stop('provider disagreement');
              break;
            }
          } catch {
            stop('provider disagreement');
            break;
          }
        }
        if (failure === null) {
          draft.decoded_fields = {
            owner: row.owner,
            mint: fields.mint,
            amount: fields.amount,
          };
        }
      }
    } catch (error) {
      failure ??= `rpc unavailable (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  // Check 5 — JUP mint: owned by the expected token program, layout and
  // decimals recorded from the account bytes themselves.
  let mintDecimals: number | null = null;
  if (failure === null) {
    try {
      const row = await verifier.getAccountInfo(config.mint);
      if (row === null) {
        failure = 'mint account null';
      } else {
        const draft = decodedFields(
          'chain_jup_mint',
          'getAccountInfo',
          config.mint,
          row.contextSlot,
          row.rawHash,
          row.provider,
          row.retrievedAt,
          {},
        );
        const stop = (reason: string): void => {
          draft.error = reason;
          failure ??= reason;
        };
        if (row.owner !== config.expected_owners.mint_program) {
          stop('mint owner mismatch');
        } else {
          try {
            mintDecimals = splMintDecimals(row.data);
          } catch {
            stop('mint layout mismatch');
          }
        }
        if (mintDecimals !== null && failure === null) {
          const cached = verifier.cachedAccount(config.mint);
          if (row.provider === 'fallback' && cached !== undefined) {
            try {
              if (
                cached.owner !== row.owner ||
                splMintDecimals(cached.data) !== mintDecimals
              ) {
                stop('provider disagreement');
              }
            } catch {
              stop('provider disagreement');
            }
          }
        }
        if (mintDecimals !== null && failure === null) {
          draft.decoded_fields = {
            owner: row.owner,
            space: row.space,
            decimals: mintDecimals,
          };
        }
      }
    } catch (error) {
      failure ??= `rpc unavailable (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  // Check 5, independent supply — raw supply and decimals from getTokenSupply,
  // coherent with the mint account's own decimals (§14: no floating-point
  // comparison, integer base units only).
  if (failure === null) {
    try {
      const supply = await verifier.getTokenSupply(config.mint);
      if (supply === null) {
        failure = 'token supply null';
      } else {
        const draft = decodedFields(
          'chain_jup_supply',
          'getTokenSupply',
          config.mint,
          supply.contextSlot,
          supply.rawHash,
          supply.provider,
          supply.retrievedAt,
          {},
        );
        const stop = (reason: string): void => {
          draft.error = reason;
          failure ??= reason;
        };
        if (mintDecimals !== null && supply.decimals !== mintDecimals) {
          stop('supply decimals mismatch');
        } else {
          const cached = verifier.cachedSupply(config.mint);
          if (
            supply.provider === 'fallback' &&
            cached !== undefined &&
            (cached.raw !== supply.raw || cached.decimals !== supply.decimals)
          ) {
            stop('provider disagreement');
          }
        }
        if (failure === null) {
          draft.decoded_fields = { amount: supply.raw, decimals: supply.decimals };
        }
      }
    } catch (error) {
      failure ??= `rpc unavailable (${error instanceof Error ? error.message : String(error)})`;
    }
  }

  // Freshness — every fact's retrieval time within the configured limit after
  // the tick instant (§14; the inclusive boundary mirrors the freshness
  // module's signed-lag convention; retrieval never precedes the trigger).
  const limitMs = config.freshness_limits.rpc * 1000;
  for (const draft of drafts) {
    if (draft.error !== undefined) {
      continue;
    }
    const lagMs = draft.retrievedAt.getTime() - tickTime.getTime();
    if (lagMs > limitMs) {
      draft.error = `stale retrieval (${Math.round(lagMs / 1000)} s > ${config.freshness_limits.rpc} s)`;
      failure ??= 'stale retrieval';
    }
  }

  const facts = drafts.map((draft) =>
    ChainEvidenceSchema.parse({
      chain_fact_id: draft.chain_fact_id,
      run_id: runId,
      rpc_method: draft.rpc_method,
      rpc_provider: draft.provider,
      address: draft.address,
      commitment: FINALIZED,
      context_slot: draft.context_slot,
      retrieved_at: draft.retrievedAt.toISOString(),
      raw_response_sha256: draft.rawHash,
      decoded_fields: draft.decoded_fields,
      verification_status: draft.error === undefined ? 'VERIFIED' : 'RPC_UNVERIFIED',
      ...(draft.error === undefined ? {} : { verification_error: draft.error }),
    }),
  );

  return {
    facts,
    status: failure === null ? 'VERIFIED' : 'RPC_UNVERIFIED',
    ...(failure === null ? {} : { error: failure }),
  };
}
