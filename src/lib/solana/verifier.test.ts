/**
 * Task 27 — read-only Solana verifier and DLMM decode (SPEC-BE §14).
 *
 * Every scenario decodes the Task 12 fixture bytes with the real pinned
 * @meteora-ag/dlmm SDK over a scripted fetch — no network anywhere: the
 * `.invalid` TLD URLs can never resolve, and every response comes from the
 * script. Assertions follow §14's five verification checks, the 120 s RPC
 * freshness limit from `TargetConfig.freshness_limits.rpc`, and the
 * ChainEvidence schema of record (§15).
 */

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { Buffer } from 'node:buffer';
import { describe, expect, it } from 'vitest';
import { Connection } from '@solana/web3.js';

import { rawHash } from '../canonical';
import { loadTargetConfig } from '../../config/target';
import { ChainEvidenceSchema } from '../entities';
import { FakeClock } from '../scheduler/clock';
import { decodeDlmmPool } from '../dlmm/decode';
import { createVerifier, verifyChainState, type FetchLike } from './verifier';

const TICK = '2026-12-06T12:15:00.000Z';
const SLOT = 424_242;
const PRIMARY_URL = 'https://rpc-primary.invalid';
const FALLBACK_URL = 'https://rpc-fallback.invalid';
const QUOTE_MINT = 'So11111111111111111111111111111111111111112';
const JUP_SUPPLY_RAW = '6861485398376769';
const JUP_DECIMALS = 6;

interface Fixture {
  address: string;
  owner: string;
  space: number;
  data: string;
}

function fixture(name: string): Fixture {
  return JSON.parse(
    readFileSync(new URL(`../../../tests/fixtures/solana/${name}.json`, import.meta.url), 'utf8'),
  ) as Fixture;
}

const POOL = fixture('pool-account');
const JUP = fixture('mint-jup');
const VAULT_X = fixture('vault-x');
const VAULT_Y = fixture('vault-y');
const CONFIG = loadTargetConfig('production');

// The pinned SDK loads through its CommonJS entry (its ESM entry directory-
// imports @coral-xyz/anchor files, which Node ESM forbids) — the same proven
// path the decode module itself uses. The type side comes from the SDK's own
// declarations; only the value side takes the CJS bridge.
type DlmmModule = typeof import('@meteora-ag/dlmm');

const requireCjs = createRequire(import.meta.url);
const dlmm: DlmmModule = requireCjs('@meteora-ag/dlmm') as DlmmModule;
const lbPairProgram = dlmm.createProgram(new Connection('http://127.0.0.1.invalid'));

/** Re-encodes the fixture pool with a mutated activeId — decodable, different. */
async function poolBytesWithActiveIdDelta(delta: number): Promise<string> {
  const decoded = dlmm.decodeAccount(lbPairProgram, 'lbPair', Buffer.from(POOL.data, 'base64')) as {
    activeId: number;
  };
  decoded.activeId += delta;
  const reencoded = await lbPairProgram.coder.accounts.encode('lbPair', decoded);
  return Buffer.from(reencoded).toString('base64');
}

const bytesOf = (value: unknown): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify(value));
const ok = (result: unknown): Response =>
  new Response(bytesOf({ jsonrpc: '2.0', id: 1, result }), { status: 200 });

interface RecordedCall {
  provider: 'primary' | 'fallback';
  method: string;
  params: unknown;
  body: string;
}

type RpcHandler = (
  provider: 'primary' | 'fallback',
  method: string,
  params: unknown[],
) => Response | Error;

function makeFetch(handler: RpcHandler): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    const body = typeof init?.body === 'string' ? init.body : '';
    const parsed = JSON.parse(body) as { method: string; params: unknown[] };
    const provider = url === PRIMARY_URL ? 'primary' : 'fallback';
    calls.push({ provider, method: parsed.method, params: parsed.params, body });
    const outcome = handler(provider, parsed.method, parsed.params);
    if (outcome instanceof Error) throw outcome;
    return outcome;
  };
  return { fetchImpl, calls };
}

const acctRow = (fx: Fixture): Record<string, unknown> => ({
  data: [fx.data, 'base64'],
  owner: fx.owner,
  space: fx.space,
  lamports: 1,
});
const withContext = (value: unknown): unknown => ({ context: { slot: SLOT }, value });

/** The happy §14 read set: pool, both vaults, JUP mint, JUP supply — primary. */
function happyRead(method: string, params: unknown[], poolData: string): Response | Error {
  if (method === 'getSlot') return ok(SLOT);
  if (method === 'getMultipleAccounts') {
    const addresses = params[0] as string[];
    if (addresses.length === 1 && addresses[0] === POOL.address) {
      return ok(withContext([{ ...acctRow(POOL), data: [poolData, 'base64'] }]));
    }
    return ok(withContext([acctRow(VAULT_X), acctRow(VAULT_Y)]));
  }
  if (method === 'getAccountInfo') return ok(withContext(acctRow(JUP)));
  if (method === 'getTokenSupply') {
    return ok(withContext({ amount: JUP_SUPPLY_RAW, decimals: JUP_DECIMALS, uiAmount: null }));
  }
  return new Error(`unexpected scripted method: ${method}`);
}

describe('decodeDlmmPool', () => {
  it('decodes the Task 12 pool fixture with the pinned SDK', () => {
    const decoded = decodeDlmmPool(new Uint8Array(Buffer.from(POOL.data, 'base64')));
    expect(decoded).toEqual({
      tokenXMint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
      tokenYMint: QUOTE_MINT,
      reserveX: VAULT_X.address,
      reserveY: VAULT_Y.address,
      activeId: 152,
      binStep: 80,
      status: 0,
      layoutVersion: 1,
    });
  });

  it('rejects bytes outside the pinned SDK layout', () => {
    expect(() => decodeDlmmPool(new Uint8Array(Buffer.alloc(904, 0)))).toThrow();
    expect(() => decodeDlmmPool(new Uint8Array(900))).toThrow();
  });
});

describe('createVerifier', () => {
  it('reads the finalized slot from the primary provider', async () => {
    const expectedBytes = bytesOf({ jsonrpc: '2.0', id: 1, result: SLOT });
    const { fetchImpl } = makeFetch((_provider, method) =>
      method === 'getSlot' ? ok(SLOT) : new Error('unexpected'),
    );
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const read = await verifier.getSlot();
    expect(read).toEqual({ slot: SLOT, provider: 'primary', rawHash: rawHash(expectedBytes) });
  });

  it('falls back once when the primary transport fails', async () => {
    const { fetchImpl } = makeFetch((provider, method) =>
      provider === 'primary'
        ? new Error('primary down')
        : method === 'getSlot'
          ? ok(SLOT)
          : new Error('unexpected'),
    );
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const read = await verifier.getSlot();
    expect(read.slot).toBe(SLOT);
    expect(read.provider).toBe('fallback');
  });

  it('passes the recorded slot as minContextSlot for subsequent reads', async () => {
    const { fetchImpl, calls } = makeFetch((_provider, method) => {
      if (method === 'getSlot') return ok(SLOT);
      if (method === 'getAccountInfo') return ok(withContext(acctRow(JUP)));
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    await verifier.getSlot();
    await verifier.getAccountInfo(JUP.address);
    const accountCall = calls.find((call) => call.method === 'getAccountInfo');
    expect(accountCall).toBeDefined();
    const config = (accountCall?.params as [string, Record<string, unknown>])[1];
    expect(config.commitment).toBe('finalized');
    expect(config.encoding).toBe('base64');
    expect(config.minContextSlot).toBe(SLOT);
  });

  it('returns a null row untouched and surfaces total provider failure', async () => {
    const { fetchImpl, calls } = makeFetch((_provider, method, params) => {
      if (method === 'getMultipleAccounts') {
        const addresses = params[0] as string[];
        if (addresses.length === 1) return ok(withContext([null]));
        return new Error('unexpected batch');
      }
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const rows = await verifier.getMultipleAccounts([POOL.address]);
    expect(rows).toEqual([null]);
    await expect(verifier.getMultipleAccounts([VAULT_X.address, VAULT_Y.address])).rejects.toThrow(
      /getMultipleAccounts/,
    );
    const providers = calls.map((call) => call.provider);
    expect(providers.includes('fallback')).toBe(true);
  });

  it('fetches recent signatures with the requested limit', async () => {
    const { fetchImpl, calls } = makeFetch((_provider, method) =>
      method === 'getSignaturesForAddress'
        ? ok([{ signature: 'sig1', slot: SLOT, blockTime: null, err: null }])
        : new Error('unexpected'),
    );
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const read = await verifier.getSignaturesForAddress(POOL.address, 3);
    expect(read.signatures).toHaveLength(1);
    expect(read.signatures[0]?.signature).toBe('sig1');
    const call = calls.find((entry) => entry.method === 'getSignaturesForAddress');
    expect((call?.params as [string, { limit: number }])[1].limit).toBe(3);
  });
});

describe('verifyChainState', () => {
  /** One verifier over the happy primary set; falls back with mutated bytes. */
  function harness(disagreeingPoolData: string | null) {
    const state = { primaryDown: false };
    const { fetchImpl, calls } = makeFetch((provider, method, params) => {
      if (provider === 'primary') {
        return state.primaryDown ? new Error('primary down') : happyRead(method, params, POOL.data);
      }
      return happyRead(method, params, disagreeingPoolData ?? POOL.data);
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    return { verifier, calls, state };
  }

  it('verifies the fixture chain state into five VERIFIED facts', async () => {
    const { verifier } = harness(null);
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));

    expect(result.status).toBe('VERIFIED');
    expect(result.error).toBeUndefined();
    expect(result.facts).toHaveLength(5);
    for (const fact of result.facts) {
      expect(() => ChainEvidenceSchema.parse(fact)).not.toThrow();
      expect(fact.commitment).toBe('finalized');
      expect(fact.rpc_provider).toBe('primary');
      expect(fact.context_slot).toBe(SLOT);
      expect(fact.verification_status).toBe('VERIFIED');
      expect(fact.retrieved_at).toBe(new Date(TICK).toISOString());
    }
    const ids = result.facts.map((fact) => fact.chain_fact_id);
    expect(ids).toEqual([
      'chain_pool_account',
      'chain_reserve_x',
      'chain_reserve_y',
      'chain_jup_mint',
      'chain_jup_supply',
    ]);

    const poolFact = result.facts[0]!;
    expect(poolFact.rpc_method).toBe('getMultipleAccounts');
    expect(poolFact.address).toBe(POOL.address);
    expect(poolFact.decoded_fields).toMatchObject({
      token_x_mint: CONFIG.mint,
      token_y_mint: QUOTE_MINT,
      reserve_x: VAULT_X.address,
      reserve_y: VAULT_Y.address,
      active_id: 152,
      bin_step: 80,
      status: 0,
      layout_version: 1,
      jup_side: 'token_x',
      quote_side: 'token_y',
    });

    const vaultX = result.facts[1]!;
    expect(vaultX.decoded_fields).toMatchObject({
      owner: CONFIG.expected_owners.mint_program,
      mint: CONFIG.mint,
      amount: '3520417338118',
    });
    const vaultY = result.facts[2]!;
    expect(vaultY.decoded_fields).toMatchObject({
      owner: CONFIG.expected_owners.mint_program,
      mint: QUOTE_MINT,
      amount: '11602405876576',
    });
    const mintFact = result.facts[3]!;
    expect(mintFact.rpc_method).toBe('getAccountInfo');
    expect(mintFact.decoded_fields).toMatchObject({
      owner: CONFIG.expected_owners.mint_program,
      space: 82,
      decimals: JUP_DECIMALS,
    });
    const supplyFact = result.facts[4]!;
    expect(supplyFact.rpc_method).toBe('getTokenSupply');
    expect(supplyFact.decoded_fields).toMatchObject({
      amount: JUP_SUPPLY_RAW,
      decimals: JUP_DECIMALS,
    });
  });

  it('fails pool account null', async () => {
    const { fetchImpl } = makeFetch((_provider, method, params) => {
      if (method === 'getMultipleAccounts' && (params[0] as string[]).length === 1) {
        return ok(withContext([null]));
      }
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('pool account null');
  });

  it('fails a pool account owned by the wrong program', async () => {
    const wrongOwner: Fixture = { ...POOL, owner: CONFIG.expected_owners.mint_program };
    const { fetchImpl } = makeFetch((_provider, method, params) => {
      if (method === 'getMultipleAccounts' && (params[0] as string[]).length === 1) {
        return ok(withContext([acctRow(wrongOwner)]));
      }
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('pool owner mismatch');
  });

  it('fails when the pool bytes do not decode under the pinned SDK', async () => {
    const undecodable: Fixture = {
      ...POOL,
      data: Buffer.alloc(904, 0).toString('base64'),
    };
    const { fetchImpl } = makeFetch((_provider, method, params) => {
      if (method === 'getMultipleAccounts' && (params[0] as string[]).length === 1) {
        return ok(withContext([acctRow(undecodable)]));
      }
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('pool decode failed');
  });

  it('fails a JUP mint owned by the wrong program', async () => {
    const { fetchImpl } = makeFetch((_provider, method, params) => {
      if (method === 'getSlot') return ok(SLOT);
      if (method === 'getMultipleAccounts') {
        const addresses = params[0] as string[];
        if (addresses.length === 1) return ok(withContext([acctRow(POOL)]));
        return ok(withContext([acctRow(VAULT_X), acctRow(VAULT_Y)]));
      }
      if (method === 'getAccountInfo') {
        return ok(withContext(acctRow({ ...JUP, owner: CONFIG.expected_owners.pool_program })));
      }
      return new Error('unexpected');
    });
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('mint owner mismatch');
  });

  it('fails when both providers are unavailable', async () => {
    const { fetchImpl } = makeFetch(() => new Error('transport down'));
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('rpc unavailable');
    expect(result.facts).toHaveLength(0);
    // URLs never leak into recorded error strings.
    expect(result.error).not.toContain('invalid');
  });

  it('records the fallback provider when the primary throws', async () => {
    const { fetchImpl: fallbackFetch } = makeFetch((provider, method, params) =>
      provider === 'primary'
        ? new Error('primary down')
        : happyRead(method, params, POOL.data),
    );
    const fallbackVerifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl: fallbackFetch,
      clock: new FakeClock(TICK),
    });
    const result = await verifyChainState(fallbackVerifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('VERIFIED');
    for (const fact of result.facts) {
      expect(fact.rpc_provider).toBe('fallback');
    }
  });

  it('rejects a fallback decode that disagrees with the primary cache', async () => {
    const mutated = await poolBytesWithActiveIdDelta(1);
    const { verifier, state } = harness(mutated);

    const first = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(first.status).toBe('VERIFIED');

    state.primaryDown = true;
    const second = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(second.status).toBe('RPC_UNVERIFIED');
    expect(second.error).toContain('provider disagreement');
    const poolFact = second.facts.find((fact) => fact.chain_fact_id === 'chain_pool_account');
    expect(poolFact?.rpc_provider).toBe('fallback');
    expect(poolFact?.verification_status).toBe('RPC_UNVERIFIED');
    expect(poolFact?.verification_error).toContain('provider disagreement');
    // Deterministic precedence: the first failing check stops the walk, so the
    // disagreement run records only the pool fact.
    expect(second.facts).toHaveLength(1);
  });

  it('accepts a fallback read whose decoded fields agree with the primary cache', async () => {
    const { verifier, state } = harness(null);
    const first = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(first.status).toBe('VERIFIED');

    state.primaryDown = true;
    const second = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(second.status).toBe('VERIFIED');
  });

  it('fails facts retrieved 121 s after the tick instant', async () => {
    const clock = new FakeClock(TICK);
    clock.advance(121);
    const { fetchImpl } = makeFetch((provider, method, params) =>
      provider === 'primary' ? happyRead(method, params, POOL.data) : new Error('unexpected'),
    );
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock,
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('RPC_UNVERIFIED');
    expect(result.error).toContain('stale retrieval');
    for (const fact of result.facts) {
      expect(fact.verification_status).toBe('RPC_UNVERIFIED');
      expect(fact.verification_error).toContain('stale retrieval');
    }
  });

  it('accepts facts retrieved exactly at the 120 s limit', async () => {
    const clock = new FakeClock(TICK);
    clock.advance(120);
    const { fetchImpl } = makeFetch((provider, method, params) =>
      provider === 'primary' ? happyRead(method, params, POOL.data) : new Error('unexpected'),
    );
    const verifier = createVerifier({
      primaryUrl: PRIMARY_URL,
      fallbackUrl: FALLBACK_URL,
      fetchImpl,
      clock,
    });
    const result = await verifyChainState(verifier, CONFIG, new Date(TICK));
    expect(result.status).toBe('VERIFIED');
  });

  it('decodes PublicKey-typed fields into plain base58 strings', async () => {
    // ChainEvidence.decoded_fields only admits string|number|boolean|null — a
    // leaked PublicKey object would fail the schema, so the decode surface
    // must be plain strings.
    const decoded = decodeDlmmPool(new Uint8Array(Buffer.from(POOL.data, 'base64')));
    expect(typeof decoded.tokenXMint).toBe('string');
    expect(typeof decoded.tokenYMint).toBe('string');
    expect(typeof decoded.reserveX).toBe('string');
    expect(typeof decoded.reserveY).toBe('string');
    expect(() => ChainEvidenceSchema.parse({
      chain_fact_id: 'chain_pool_account',
      run_id: '',
      rpc_method: 'getMultipleAccounts',
      rpc_provider: 'primary',
      address: POOL.address,
      commitment: 'finalized',
      context_slot: SLOT,
      retrieved_at: TICK,
      raw_response_sha256: 'a'.repeat(64),
      decoded_fields: {
        token_x_mint: decoded.tokenXMint,
        token_y_mint: decoded.tokenYMint,
        reserve_x: decoded.reserveX,
        reserve_y: decoded.reserveY,
        active_id: decoded.activeId,
        bin_step: decoded.binStep,
        status: decoded.status,
        layout_version: decoded.layoutVersion,
      },
      verification_status: 'VERIFIED',
    })).not.toThrow();
  });
});
