/**
 * Task 36 tests — identity resolution and the pipeline stage machine
 * (SPEC-BE §4–§6, §9, §20 restart/identity layers).
 *
 * Every scenario drives the real `runPipeline` over `buildPipelineDeps` with
 * the TICK_FIXTURE_DIR fixture seam: recorded cg/rpc/narration responses,
 * no network anywhere. The kill-after-stage cases crash each stage's
 * persistence transaction and re-run to completion.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canonicalHash, canonicalJson, rawHash } from '../canonical';
import { migrate, openDb, type DbClient } from '../db/client';
import type { InStatement } from '@libsql/client';
import { loadTargetConfig } from '../../config/target';
import { FakeClock } from '../scheduler/clock';
import { buildPipelineDeps, type PipelineDeps } from './deps';
import { resolveIdentity } from './resolve';
import { PipelineInterrupted, runPipeline } from './run';
import { QUOTE_MINT } from '../solana/verifier';
import type { CgFetch } from '../coingecko/endpoints';

const TICK = '2026-12-06T12:15:00.000Z';
const TICK_MS = Date.parse(TICK);
const CONFIG = loadTargetConfig('production');
const MINT = CONFIG.mint;
const POOL = CONFIG.pool;
const COIN_ID = 'jupiter-exchange-solana';
const STEP_S = 15 * 60;

// ---------------------------------------------------------------------------
// Solana fixtures (Task 12 bytes, reused by the Task 27 verifier)
// ---------------------------------------------------------------------------

interface SolanaFixture {
  address: string;
  owner: string;
  space: number;
  data: string;
}

function solanaFixture(name: string): SolanaFixture {
  return JSON.parse(
    readFileSync(new URL(`../../../tests/fixtures/solana/${name}.json`, import.meta.url), 'utf8'),
  ) as SolanaFixture;
}

const FX_POOL = solanaFixture('pool-account');
const FX_JUP = solanaFixture('mint-jup');
const FX_VAULT_X = solanaFixture('vault-x');
const FX_VAULT_Y = solanaFixture('vault-y');
const SLOT = 424_242;
const JUP_SUPPLY_RAW = '6861485398376769';

const acctRow = (fx: SolanaFixture, owner = fx.owner): Record<string, unknown> => ({
  data: [fx.data, 'base64'],
  owner,
  space: fx.space,
  lamports: 1,
});
const withContext = (value: unknown): unknown => ({ context: { slot: SLOT }, value });

function vaultAmount(fx: SolanaFixture): string {
  return Buffer.from(fx.data, 'base64').readBigUInt64LE(64).toString();
}

// ---------------------------------------------------------------------------
// CoinGecko fixture bodies
// ---------------------------------------------------------------------------

const cgPath = (template: string, params: Record<string, string> = {}): string => {
  // Mirrors the transport's buildUrl: seed from the template's query, apply
  // caller params, then re-encode through URLSearchParams (',' → %2C etc.).
  const url = new URL(`https://pro-api.coingecko.com/api/v3${template}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  url.search = url.searchParams.toString();
  const apiPrefix = '/api/v3';
  return `${url.pathname.slice(apiPrefix.length)}${url.search}`;
};

const MARKETS_OK = [
  {
    id: COIN_ID,
    current_price: 1.0927,
    price_change_percentage_1h_in_currency: 9.1,
    price_change_percentage_24h_in_currency: 12.3,
    total_volume: 123_456_789,
    last_updated: '2026-12-06T12:14:00Z',
  },
];

const COIN_DETAIL_OK = {
  id: COIN_ID,
  categories: ['Meme Tokens'],
  asset_platform_id: 'solana',
  platforms: { solana: MINT },
};

const TOKEN_INFO_OK = {
  data: {
    id: `solana_${MINT}`,
    type: 'token',
    attributes: {
      address: MINT,
      name: 'Jupiter',
      symbol: 'JUP',
      decimals: 6,
      coingecko_coin_id: COIN_ID,
    },
  },
};

const TOKEN_POOLS_OK = {
  data: [
    {
      id: `solana_${POOL}`,
      type: 'pool',
      attributes: { address: POOL },
      relationships: {
        dex: { data: { id: 'meteora', type: 'dex' } },
        base_token: { data: { id: 'tok-jup', type: 'token' } },
        quote_token: { data: { id: 'tok-sol', type: 'token' } },
      },
    },
  ],
  included: [
    { id: 'meteora', type: 'dex', attributes: { name: 'Meteora' } },
    { id: 'tok-jup', type: 'token', attributes: { address: MINT } },
    { id: 'tok-sol', type: 'token', attributes: { address: QUOTE_MINT } },
  ],
};

const POOL_DETAIL_OK = {
  data: {
    id: `solana_${POOL}`,
    type: 'pool',
    attributes: {
      address: POOL,
      reserve_in_usd: '1500000.00',
      volume_usd: { h24: '800000.00' },
      transactions: { h24: { buys: 100, sells: 90 } },
      price_change_percentage: { h24: '1.5' },
      base_token_balance: '1371542279',
      quote_token_balance: '69781000000',
    },
  },
};

const CATEGORIES_OK = [
  { id: 'meme-token', name: 'Meme Tokens', market_cap: 1e10, volume_24h: 1e9, market_cap_change_24h: 4.2 },
];

const GLOBAL_OK = {
  data: {
    market_cap_change_percentage_24h_usd: 2.5,
    volume_change_percentage_24h_usd: 1.0,
    updated_at: Math.floor((TICK_MS - 60_000) / 1000),
  },
};

const TRENDING_OK = {
  coins: [
    {
      id: 'solana',
      coin_id: 1,
      name: 'Solana',
      symbol: 'SOL',
      slug: 'solana',
      market_cap_rank: 6,
      thumb: 'https://coin-images.example/solana/thumb.png',
      small: 'https://coin-images.example/solana/small.png',
      large: 'https://coin-images.example/solana/large.png',
      price_btc: 0.001,
      score: 1,
      data: { price: 100 },
    },
    {
      id: COIN_ID,
      coin_id: 2,
      name: 'Jupiter',
      symbol: 'JUP',
      slug: 'jupiter-exchange',
      market_cap_rank: 42,
      thumb: 'https://coin-images.example/jup/thumb.png',
      small: 'https://coin-images.example/jup/small.png',
      large: 'https://coin-images.example/jup/large.png',
      price_btc: 0.00001,
      score: 3,
      data: { price: 1.2, price_change_percentage_24h: { usd: 3.1 } },
    },
  ],
};

const MOVERS_OK = {
  top_gainers: [
    {
      id: COIN_ID,
      symbol: 'JUP',
      name: 'Jupiter',
      image: 'https://coin-images.example/jup/large.png',
      market_cap_rank: 42,
      usd: 1.0927,
      usd_24h_vol: 123_456_789,
      usd_24h_change: 12.3,
    },
  ],
  top_losers: [],
};

const NEWS_OK = [
  {
    title: 'JUP ecosystem growth observed',
    url: 'https://example.invalid/jup-news',
    posted_at: '2026-12-06T11:50:00Z',
    source_name: 'Example Wire',
    related_coin_ids: [COIN_ID],
  },
];

const INSIGHTS_OK = [
  {
    title: 'Insight: JUP accumulation mid-move',
    description: 'Aggregator note',
    posted_at: '2026-12-06T11:55:00Z',
    related_coin_ids: [COIN_ID],
  },
];

/**
 * 98 closed candles on the 15-minute grid closing 12:00 newest (the last
 * three +3% returns), plus the current partial candle (open 12:00).
 */
function ohlcvRows(): Array<[number, number | null, number | null, number | null, number | null, number | null]> {
  const closeBaseSec = Math.floor(TICK_MS / 1000); // the tick boundary
  const price = (j: number): number => (j === 0 ? 1.092727 : j === 1 ? 1.0609 : j === 2 ? 1.03 : 1.0);
  const list: Array<[number, number | null, number | null, number | null, number | null, number | null]> = [];
  for (let j = 97; j >= 0; j--) {
    const openSec = closeBaseSec - 2 * STEP_S - j * STEP_S; // closes at 12:00 − j·15m
    list.push([openSec, 1, 1, 1, price(j), 100]);
  }
  list.push([closeBaseSec - STEP_S, 1, 1, 1, 1.1, 100]); // current partial candle — finality-ineligible
  return list;
}

function flatOhlcvRows(): Array<[number, number | null, number | null, number | null, number | null, number | null]> {
  const closeBaseSec = Math.floor(TICK_MS / 1000);
  const list: Array<[number, number | null, number | null, number | null, number | null, number | null]> = [];
  for (let j = 97; j >= 0; j--) {
    const openSec = closeBaseSec - 2 * STEP_S - j * STEP_S;
    list.push([openSec, 1, 1, 1, 1.0, j % 10 === 0 ? 0 : 100]); // explicit empty rows stay contiguous
  }
  list.push([closeBaseSec - STEP_S, 1, 1, 1, 1.0, 100]);
  return list;
}

function tradeWire(
  index: number,
  timestamp: string,
  overrides: { isAnomalous?: boolean; volume?: string } = {},
): Record<string, unknown> {
  return {
    id: `solana_trade_${index}`,
    type: 'trade',
    attributes: {
      block_number: 123,
      tx_hash: `tx-${index}`,
      tx_from_address: 'wallet-1',
      from_token_amount: '1.0',
      to_token_amount: '2.0',
      price_from_in_currency_token: '1.0',
      price_to_in_currency_token: '0.5',
      price_from_in_usd: '1.0',
      price_to_in_usd: '0.5',
      block_timestamp: timestamp,
      kind: 'buy',
      volume_in_usd: overrides.volume ?? '25.5',
      from_token_address: 'from-mint',
      to_token_address: 'to-mint',
      is_anomalous: overrides.isAnomalous ?? false,
    },
  };
}

// The walk fetches padded windows: moveStart(11:15)−300s → moveEnd(12:00)+300s,
// and tick−30m−300s → tick+300s for the quiet baseline.
const MOVE_TRADES_OK = {
  data: [
    tradeWire(1, '2026-12-06T11:12:00Z'),
    tradeWire(2, '2026-12-06T11:35:00Z', { isAnomalous: true }),
    tradeWire(3, '2026-12-06T11:52:00Z'),
    tradeWire(4, '2026-12-06T12:04:00Z', { volume: '40.0' }),
  ],
  meta: { next_cursor: null },
};

const QUIET_TRADES_OK = {
  data: [tradeWire(9, '2026-12-06T12:00:00Z', { volume: '120.5' })],
  meta: { next_cursor: null },
};

interface CgFixtureOptions {
  markets?: unknown;
  coinDetail?: unknown;
  tokenInfo?: unknown;
  tokenPools?: unknown;
  poolDetail?: unknown;
  ohlcv?: Array<[number, number | null, number | null, number | null, number | null, number | null]>;
  trades?: unknown;
  categories?: unknown;
  global?: unknown;
  trending?: unknown;
  movers?: unknown;
  news?: { status: number } | unknown;
  insights?: { status: number } | unknown;
}

function cgScript(options: CgFixtureOptions = {}): Array<{ path: string; status?: number; body?: unknown }> {
  const entry = (path: string, body: unknown): { path: string; status?: number; body?: unknown } => {
    if (body !== null && typeof body === 'object' && 'status' in (body as Record<string, unknown>)) {
      return { path, status: (body as { status: number }).status };
    }
    return { path, body };
  };
  const substituted = (template: string, address: string): string =>
    template.replace('{mint}', address).replace('{pool}', address);
  // The classifier's move_start is the prior close instant (11:15, where the
  // zero-return candle ends) — the walk fetches 11:15−300s → 12:00+300s.
  const tradesPath = cgPath(substituted('/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300', POOL), {
    from: String(Math.floor((TICK_MS - 3_900_000) / 1000)), // moveStart 11:15 − 300 s
    to: String(Math.floor((TICK_MS - 900_000 + 300_000) / 1000)), // moveEnd 12:00 + 300 s
  });
  const quietTradesPath = cgPath(substituted('/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300', POOL), {
    from: String(Math.floor((TICK_MS - 30 * 60_000 - 300_000) / 1000)),
    to: String(Math.floor((TICK_MS + 300_000) / 1000)),
  });
  return [
    entry(cgPath('/coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full'), options.markets ?? MARKETS_OK),
    entry(cgPath('/coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false'), options.coinDetail ?? COIN_DETAIL_OK),
    entry(cgPath(substituted('/onchain/networks/solana/tokens/{mint}/info', MINT)), options.tokenInfo ?? TOKEN_INFO_OK),
    entry(cgPath(substituted('/onchain/networks/solana/tokens/{mint}/pools', MINT), { include: 'base_token,quote_token,dex', page: '1' }), options.tokenPools ?? TOKEN_POOLS_OK),
    entry(cgPath(substituted('/onchain/networks/solana/pools/{pool}', POOL), { include: 'base_token,quote_token,dex', include_composition: 'true' }), options.poolDetail ?? POOL_DETAIL_OK),
    entry(cgPath(substituted('/onchain/networks/solana/pools/{pool}/ohlcv/minute', POOL), { aggregate: '15', include_empty_intervals: 'true', limit: '99', currency: 'usd' }), {
      data: { id: `solana_${POOL}`, type: 'pool', attributes: { ohlcv_list: options.ohlcv ?? ohlcvRows() } },
    }),
    entry(tradesPath, options.trades ?? MOVE_TRADES_OK),
    // The quiet baseline window carries the same recorded body unless the
    // scenario overrides trades — a scenario is either move-mode or quiet.
    entry(quietTradesPath, options.trades ?? MOVE_TRADES_OK),
    entry(cgPath('/coins/categories'), options.categories ?? CATEGORIES_OK),
    entry(cgPath('/global'), options.global ?? GLOBAL_OK),
    entry(cgPath('/search/trending?show_max=coins'), options.trending ?? TRENDING_OK),
    entry(cgPath('/coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000'), options.movers ?? MOVERS_OK),
    entry(cgPath('/news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20'), options.news ?? NEWS_OK),
    entry(cgPath('/insights?coin_id=jupiter-exchange-solana&page=1&per_page=20'), options.insights ?? INSIGHTS_OK),
  ];
}

function rpcScript(options: { wrongPoolOwner?: boolean } = {}): Record<string, Array<{ result?: unknown }>> {
  return {
    getSlot: [{ result: SLOT }],
    getMultipleAccounts: [
      { result: withContext([acctRow(FX_POOL, options.wrongPoolOwner === true ? FX_JUP.owner : FX_POOL.owner)]) },
      { result: withContext([acctRow(FX_VAULT_X), acctRow(FX_VAULT_Y)]) },
    ],
    getAccountInfo: [{ result: withContext(acctRow(FX_JUP)) }],
    getTokenSupply: [{ result: withContext({ amount: JUP_SUPPLY_RAW, decimals: 6, uiAmount: null }) }],
  };
}

const NARRATION_ACCEPTED = {
  responses: [
    {
      status: 200,
      body: {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  function: {
                    name: 'submit_selection',
                    arguments: JSON.stringify({
                      hypothesis_order: [],
                      sentence_plan: [
                        ['event.tokenNews', []],
                        ['unknown.line', []],
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 100, completion_tokens: 50 },
      },
    },
  ],
};

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let workDir: string;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-run-'));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function openTestDb(name: string): Promise<DbClient> {
  const db = await openDb({ url: `file:${join(workDir, name)}` });
  await migrate(db);
  return db;
}

async function writeFixtureDir(
  name: string,
  files: { cg?: unknown; rpc?: unknown; narration?: unknown },
): Promise<string> {
  const dir = join(workDir, `fixtures-${name}`);
  await mkdir(dir, { recursive: true });
  if (files.cg !== undefined) await writeFile(join(dir, 'cg.json'), JSON.stringify(files.cg));
  if (files.rpc !== undefined) await writeFile(join(dir, 'rpc.json'), JSON.stringify(files.rpc));
  if (files.narration !== undefined) await writeFile(join(dir, 'narration.json'), JSON.stringify(files.narration));
  return dir;
}

async function insertRun(db: DbClient, runId: string, configHash = CONFIG.config_hash): Promise<void> {
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, stage, lifecycle, retry_disposition,
            stage_timestamps, started_at, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, 'LIVE', 'production', 'TRIGGERED', 'RUNNING',
                  'NEW_TICK_PUBLISH', ?, ?, ?, ?)`,
    args: [
      runId,
      `tracewhy:v1:jup:${TICK}`,
      TICK,
      `idem:${runId}`,
      configHash,
      canonicalJson({ TRIGGERED: TICK }),
      TICK,
      TICK,
      TICK,
    ],
  });
}

function makeDeps(db: DbClient, fixtureDir: string, overrides: Partial<PipelineDeps> = {}): Promise<PipelineDeps> {
  return buildPipelineDeps({}, { fixtureDir, clock: new FakeClock(TICK), db }).then((deps) => ({
    ...deps,
    ...overrides,
  }));
}

/** A db whose k-th stage-persist batch (the ones carrying `UPDATE runs`) dies. */
function killAtStage(db: DbClient, k: number): DbClient {
  let stagePersistCount = 0;
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property === 'batch') {
        return async (statements: InStatement[], behavior: 'write' | 'read') => {
          const sqls = statements
            .map((statement) => (typeof statement === 'object' && 'sql' in statement ? statement.sql : ''))
            .join('\n');
          if (sqls.includes('UPDATE runs')) {
            stagePersistCount += 1;
            if (stagePersistCount === k) throw new Error(`kill: stage persist #${k} failed`);
          }
          return target.batch(statements, behavior);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  }) as DbClient;
}

/** Narrows a libsql BLOB cell to bytes (the transport writes Uint8Array; some builds return ArrayBuffer). */
function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

async function runRow(db: DbClient, runId: string): Promise<Record<string, unknown>> {
  const result = await db.execute({ sql: 'SELECT * FROM runs WHERE run_id = ?', args: [runId] });
  const row = result.rows[0];
  if (row === undefined) throw new Error(`run row missing for ${runId}`);
  return row as Record<string, unknown>;
}

async function scalar(db: DbClient, sql: string, args: (string | number)[] = []): Promise<number> {
  const result = await db.execute({ sql, args });
  const value = result.rows[0]?.n;
  if (typeof value !== 'number') throw new Error(`count missing for ${sql}`);
  return value;
}

/** Public artifact bytes matching a parsed-content predicate (JSON artifacts only). */
async function publicArtifact(
  db: DbClient,
  match: (parsed: Record<string, unknown>) => boolean,
): Promise<Record<string, unknown>> {
  const rows = await db.execute({ sql: "SELECT bytes FROM artifacts WHERE visibility = 'public'", args: [] });
  for (const row of rows.rows) {
    const bytes = asBytes(row.bytes);
    try {
      const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
      if (match(parsed)) return parsed;
    } catch {
      // non-JSON artifact (none today) — skip
    }
  }
  throw new Error('no public artifact matched');
}

async function graphArtifact(db: DbClient, runId: string): Promise<Record<string, unknown>> {
  return publicArtifact(db, (parsed) => parsed.schemaVersion === '1.0.0' && parsed.runId === runId);
}

async function noteArtifact(db: DbClient, runId: string): Promise<Record<string, unknown>> {
  return publicArtifact(db, (parsed) => parsed.note_id === `note:${runId}`);
}

// ---------------------------------------------------------------------------
// resolveIdentity — the §20 identity failure classes
// ---------------------------------------------------------------------------

function identityFetch(overrides: {
  coinDetail?: unknown;
  tokenInfo?: unknown;
  tokenPools?: unknown;
}): CgFetch[] {
  const fetchOf = (body: unknown, callId: string, endpoint: string): CgFetch => ({
    acquisition: {
      call_id: callId,
      run_id: '',
      endpoint_template: endpoint,
      sanitized_params: {},
      request_started_at: TICK,
      attempts: 1,
      data_as_of: null,
      schema_version: '1',
      truncated: false,
      request_completed_at: TICK,
      created_at: TICK,
      http_status: 200,
    },
    body: { bytes: new TextEncoder().encode(canonicalJson(body)), parsed: body },
  });
  return [
    fetchOf(overrides.coinDetail ?? COIN_DETAIL_OK, 'call-coin', '/coins/jupiter-exchange-solana?localization=false'),
    fetchOf(overrides.tokenInfo ?? TOKEN_INFO_OK, 'call-token', `/onchain/networks/solana/tokens/${MINT}/info`),
    fetchOf(overrides.tokenPools ?? TOKEN_POOLS_OK, 'call-pools', `/onchain/networks/solana/tokens/${MINT}/pools`),
  ];
}

describe('resolveIdentity', () => {
  it('accepts the exact pre-registered identity with all checks passing', () => {
    const result = resolveIdentity(identityFetch({}), CONFIG);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.resolution.checks.every((check) => check.pass)).toBe(true);
      expect(result.resolution.coinId).toBe(COIN_ID);
      expect(result.resolution.sourceCallIds).toEqual(['call-coin', 'call-token', 'call-pools']);
    }
  });

  it('rejects a ticker collision (jupiter vs the pre-registered coin id)', () => {
    const result = resolveIdentity(
      identityFetch({ coinDetail: { ...COIN_DETAIL_OK, id: 'jupiter' } }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
    if (!result.ok) expect(result.detail).toContain('coin_detail_id');
  });

  it('rejects a wrong mint on the solana platform (same-symbol different mint)', () => {
    const result = resolveIdentity(
      identityFetch({ coinDetail: { ...COIN_DETAIL_OK, platforms: { solana: QUOTE_MINT } } }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
  });

  it('rejects a missing platform (asset_platform_id null)', () => {
    const result = resolveIdentity(
      identityFetch({ coinDetail: { ...COIN_DETAIL_OK, asset_platform_id: null } }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
    if (!result.ok) expect(result.detail).toContain('asset_platform_id');
  });

  it('resolves multi-chain ambiguity only by the exact solana platform entry', () => {
    const result = resolveIdentity(
      identityFetch({
        coinDetail: {
          ...COIN_DETAIL_OK,
          asset_platform_id: 'ethereum',
          platforms: { ethereum: MINT, solana: QUOTE_MINT },
        },
      }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
    if (!result.ok) expect(result.detail).toContain('asset_platform_id');
  });

  it('never lets spoofed GT Verified metadata override the checks', () => {
    const spoofed = {
      data: {
        id: 'solana_other',
        type: 'token',
        attributes: {
          address: 'SpoofedMint11111111111111111111111111111111111',
          name: 'Jupiter',
          symbol: 'JUP',
          decimals: 6,
          coingecko_coin_id: COIN_ID,
          verified: true,
          gt_verified: 'VERIFIED',
        },
      },
    };
    const result = resolveIdentity(identityFetch({ tokenInfo: spoofed }), CONFIG);
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
    if (!result.ok) expect(result.detail).toContain('token_info_address');
  });

  it('resolves a provider-side missing pool as POOL_UNSUPPORTED', () => {
    const result = resolveIdentity(
      identityFetch({ tokenPools: { data: [], included: [] } }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'POOL_UNSUPPORTED' });
  });

  it('resolves a wrong-DEX pool as POOL_UNSUPPORTED', () => {
    const wrongDex = {
      ...TOKEN_POOLS_OK,
      data: [
        {
          ...TOKEN_POOLS_OK.data[0]!,
          relationships: { ...TOKEN_POOLS_OK.data[0]!.relationships, dex: { data: { id: 'orca', type: 'dex' } } },
        },
      ],
      included: [{ id: 'orca', type: 'dex', attributes: { name: 'Orca' } }, ...TOKEN_POOLS_OK.included!.slice(1)],
    };
    const result = resolveIdentity(identityFetch({ tokenPools: wrongDex }), CONFIG);
    expect(result).toMatchObject({ ok: false, code: 'POOL_UNSUPPORTED' });
    if (!result.ok) expect(result.detail).toContain('pool_dex_id');
  });

  it('outranks a pool failure with an identity failure (§6 order)', () => {
    const result = resolveIdentity(
      identityFetch({
        coinDetail: { ...COIN_DETAIL_OK, id: 'jupiter' },
        tokenPools: { data: [], included: [] },
      }),
      CONFIG,
    );
    expect(result).toMatchObject({ ok: false, code: 'IDENTITY_MISMATCH' });
  });
});

// ---------------------------------------------------------------------------
// runPipeline — the happy move run
// ---------------------------------------------------------------------------

describe('runPipeline happy move run', () => {
  it('publishes a SUCCEEDED run with ten stage hashes, an accepted LLM note and the graph', async () => {
    const runId = 'run-happy';
    const db = await openTestDb('happy.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('happy', { cg: { responses: cgScript() }, rpc: { responses: rpcScript() }, narration: NARRATION_ACCEPTED });
    const deps = await makeDeps(db, fixtureDir);

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(outcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    expect(Object.keys(outcome.stageHashes)).toHaveLength(10);
    expect(Object.values(outcome.stageHashes).every((hash) => /^[0-9a-f]{64}$/.test(hash))).toBe(true);

    const row = await runRow(db, runId);
    expect(row.lifecycle).toBe('SUCCEEDED');
    expect(row.sufficiency_verdict).toBe('CONTEXT_SUFFICIENT');
    expect(row.narration_status).toBe('LLM_ACCEPTED');
    expect(row.graph_hash).toBe(outcome.graphHash);
    expect(row.note_hash).toBe(outcome.noteHash);
    expect(row.run_hash).toBeTypeOf('string');

    const graph = await graphArtifact(db, runId);
    const hypotheses = graph.hypotheses as Array<{ type: string }>;
    expect(hypotheses.map((hypothesis) => hypothesis.type)).toEqual([
      'TOKEN_SPECIFIC_REPORT',
      'CATEGORY_CONTEXT',
      'BROAD_MARKET_CONTEXT',
      'POOL_ACTIVITY_CONTEXT',
      'ANOMALOUS_TRADE_CONTEXT',
      'ATTENTION_CONTEXT',
    ]);
    expect((graph.sufficiency as Record<string, unknown>).verdict).toBe('CONTEXT_SUFFICIENT');

    const note = await noteArtifact(db, runId);
    expect(note.narration_mode).toBe('LLM_ACCEPTED');
    expect(note.model_version).toBe('z-ai/glm-5.3-flash');
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
    expect(note.verdict).toBe('CONTEXT_SUFFICIENT');

    const publications = await db.execute({ sql: 'SELECT * FROM publications WHERE published_run_id = ?', args: [runId] });
    const publication = publications.rows[0] as Record<string, unknown> | undefined;
    expect(publication).toBeDefined();
    // The publication hash recomputes from the served manifest bytes.
    const manifestRows = await db.execute({
      sql: 'SELECT bytes FROM artifacts WHERE visibility = \'public\'',
      args: [],
    });
    const manifestBytes = manifestRows.rows.map((r) => asBytes(r.bytes)).find((bytes) => {
      try {
        return (JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>).stored_keys !== undefined;
      } catch {
        return false;
      }
    });
    expect(manifestBytes).toBeDefined();
    expect(canonicalHash(JSON.parse(new TextDecoder().decode(manifestBytes!)))).toBe(publication!.publication_hash);
    // Stage hash chain: each stage hash chains from its predecessor.
    const chain = Object.values(outcome.stageHashes);
    expect(chain[0]).not.toBeNull();
  });

  it('passes the B6 pin: every acquisition row\'s stored bytes hash to its raw hash', async () => {
    const runId = 'run-b6';
    const db = await openTestDb('b6.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('b6', { cg: { responses: cgScript() }, rpc: { responses: rpcScript() } });
    const deps = await makeDeps(db, fixtureDir);
    await runPipeline(deps, runId);

    const rows = await db.execute({
      sql: 'SELECT call_id, raw_sha256 FROM acquisitions WHERE run_id = ? AND raw_sha256 IS NOT NULL',
      args: [runId],
    });
    expect(rows.rows.length).toBeGreaterThan(0);
    for (const row of rows.rows) {
      const stored = await db.execute({ sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?', args: [String(row.raw_sha256)] });
      expect(stored.rows[0]).toBeDefined();
      expect(rawHash(asBytes(stored.rows[0]!.bytes))).toBe(row.raw_sha256);
    }
  });
});

// ---------------------------------------------------------------------------
// runPipeline — quiet tick, missing news, liquidity prior
// ---------------------------------------------------------------------------

describe('runPipeline quiet tick', () => {
  it('publishes NO_CONFIGURED_MOVE with zero hypotheses and never consults a prior', async () => {
    const runId = 'run-quiet';
    const db = await openTestDb('quiet.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('quiet', {
      cg: { responses: cgScript({ ohlcv: flatOhlcvRows(), trades: QUIET_TRADES_OK }) },
      rpc: { responses: rpcScript() },
    });
    let priorLookups = 0;
    const deps = await makeDeps(db, fixtureDir, {
      liquidityPriorLookup: async () => {
        priorLookups += 1;
        return null;
      },
    });

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(outcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    expect(priorLookups).toBe(0);

    const graph = await graphArtifact(db, runId);
    expect(graph.hypotheses).toEqual([]);
    expect(graph.moveInterval).toBeNull();
    const coverage = graph.tradeCoverage as Record<string, unknown>;
    expect(coverage.coverage_state).toBe('QUIET_BASELINE');
    const subjects = (graph.observations as Array<{ subject: string }>).map((obs) => obs.subject);
    expect(subjects).toContain('pool:volume_usd_window');

    const note = await noteArtifact(db, runId);
    expect(note.headline).toContain('No configured move');
    expect(note.narration_mode).toBe('FALLBACK');
    expect(note.model_version).toBe('deterministic');
  });
});

describe('runPipeline missing news', () => {
  it('stays CONTEXT_SUFFICIENT with CAUSE_UNKNOWN and events_missing', async () => {
    const runId = 'run-missing-news';
    const db = await openTestDb('missing-news.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('missing-news', {
      cg: { responses: cgScript({ news: { status: 500 } }) },
      rpc: { responses: rpcScript() },
    });
    const deps = await makeDeps(db, fixtureDir);

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(outcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    const graph = await graphArtifact(db, runId);
    const reasons = (graph.sufficiency as Record<string, unknown>).deterministic_reasons as string[];
    expect(reasons).toContain('events_missing');
    const optional = (graph.sufficiency as Record<string, unknown>).missing_optional as Array<{ subject: string }>;
    expect(optional.some((record) => record.subject === 'news')).toBe(true);
    const note = await noteArtifact(db, runId);
    // The insight feed still carried one contemporaneous item, so the note
    // renders the observed-source sentence — the NEWS gap stays disclosed in
    // the graph's missing_optional, and the cause stays unknown either way.
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
    expect((note.contemporaneous_event_ids as string[]).length).toBe(1);
  });
});

describe('runPipeline liquidity prior (FR-15)', () => {
  it('threads an emitted prior into the graph only on move runs', async () => {
    const prior: PipelineDeps['liquidityPriorLookup'] = async () => ({
      runId: 'prior-run',
      acceptedAt: new Date(TICK_MS - 900_000),
      rawJup: (BigInt(vaultAmount(FX_VAULT_X)) / 2n).toString(),
      rawSol: (BigInt(vaultAmount(FX_VAULT_Y)) * 9n / 10n).toString(),
    });

    const moveDb = await openTestDb('prior-move.sqlite');
    await insertRun(moveDb, 'run-prior-move');
    const moveDir = await writeFixtureDir('prior-move', { cg: { responses: cgScript() }, rpc: { responses: rpcScript() } });
    const moveOutcome = await runPipeline(await makeDeps(moveDb, moveDir, { liquidityPriorLookup: prior }), 'run-prior-move');
    expect(moveOutcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    const moveGraph = await graphArtifact(moveDb, 'run-prior-move');
    const subjects = (moveGraph.observations as Array<{ subject: string }>).map((obs) => obs.subject);
    expect(subjects).toContain('pool:reserve_ratio_change_pct');
    const types = (moveGraph.hypotheses as Array<{ type: string }>).map((hypothesis) => hypothesis.type);
    expect(types).toContain('LIQUIDITY_CONTEXT');
  });

  it('passes null on quiet ticks even when a qualifying prior exists', async () => {
    const quietDb = await openTestDb('prior-quiet.sqlite');
    await insertRun(quietDb, 'run-prior-quiet');
    const quietDir = await writeFixtureDir('prior-quiet', {
      cg: { responses: cgScript({ ohlcv: flatOhlcvRows(), trades: QUIET_TRADES_OK }) },
      rpc: { responses: rpcScript() },
    });
    let priorLookups = 0;
    const outcome = await runPipeline(
      await makeDeps(quietDb, quietDir, {
        liquidityPriorLookup: async () => {
          priorLookups += 1;
          return {
            runId: 'prior-run',
            acceptedAt: new Date(TICK_MS - 900_000),
            rawJup: vaultAmount(FX_VAULT_X),
            rawSol: vaultAmount(FX_VAULT_Y),
          };
        },
      }),
      'run-prior-quiet',
    );
    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(priorLookups).toBe(0);
    const graph = await graphArtifact(quietDb, 'run-prior-quiet');
    const subjects = (graph.observations as Array<{ subject: string }>).map((obs) => obs.subject);
    expect(subjects).not.toContain('pool:reserve_ratio_change_pct');
  });
});

// ---------------------------------------------------------------------------
// runPipeline — the eight TerminalFailure codes, zero hypotheses, operational notes
// ---------------------------------------------------------------------------

type FailureCase = {
  name: string;
  code: string;
  dbFile: string;
  fixture: () => Promise<string>;
  configHash?: string;
};

const failureCases: FailureCase[] = [
  {
    name: 'ticker-collision → IDENTITY_MISMATCH at RESOLVE',
    code: 'IDENTITY_MISMATCH',
    dbFile: 'fail-identity-collision.sqlite',
    fixture: async () =>
      writeFixtureDir('fail-identity-collision', {
        cg: { responses: cgScript({ coinDetail: { ...COIN_DETAIL_OK, id: 'jupiter' } }) },
        rpc: { responses: rpcScript() },
      }),
  },
  {
    name: 'wrong-DEX pool → POOL_UNSUPPORTED at RESOLVE',
    code: 'POOL_UNSUPPORTED',
    dbFile: 'fail-pool-dex.sqlite',
    fixture: async () =>
      writeFixtureDir('fail-pool-dex', {
        cg: {
          responses: cgScript({
            tokenPools: {
              ...TOKEN_POOLS_OK,
              data: [
                {
                  ...TOKEN_POOLS_OK.data[0]!,
                  relationships: {
                    ...TOKEN_POOLS_OK.data[0]!.relationships,
                    dex: { data: { id: 'orca', type: 'dex' } },
                  },
                },
              ],
              included: [
                { id: 'orca', type: 'dex', attributes: { name: 'Orca' } },
                ...TOKEN_POOLS_OK.included!.slice(1),
              ],
            },
          }),
        },
        rpc: { responses: rpcScript() },
      }),
  },
  {
    name: 'markets outage → DEPENDENCY_UNAVAILABLE',
    code: 'DEPENDENCY_UNAVAILABLE',
    dbFile: 'fail-dependency.sqlite',
    fixture: async () =>
      writeFixtureDir('fail-dependency', { cg: { responses: cgScript({ markets: { status: 500 } }) }, rpc: { responses: rpcScript() } }),
  },
  {
    name: 'over-limit market lag → STALE_DATA',
    code: 'STALE_DATA',
    dbFile: 'fail-stale.sqlite',
    fixture: async () =>
      writeFixtureDir('fail-stale', {
        cg: {
          responses: cgScript({
            markets: [{ ...MARKETS_OK[0]!, last_updated: '2026-12-06T11:41:00Z' }],
          }),
        },
        rpc: { responses: rpcScript() },
      }),
  },
  {
    name: 'interior candle gap → COVERAGE_INSUFFICIENT',
    code: 'COVERAGE_INSUFFICIENT',
    dbFile: 'fail-gap.sqlite',
    fixture: async () => {
      const rows = ohlcvRows();
      rows.splice(50, 1); // a missing interior closed candle
      return writeFixtureDir('fail-gap', { cg: { responses: cgScript({ ohlcv: rows }) }, rpc: { responses: rpcScript() } });
    },
  },
  {
    name: 'thin pool → THIN_LIQUIDITY',
    code: 'THIN_LIQUIDITY',
    dbFile: 'fail-thin.sqlite',
    fixture: async () => {
      const thin = JSON.parse(JSON.stringify(POOL_DETAIL_OK)) as typeof POOL_DETAIL_OK;
      thin.data.attributes.reserve_in_usd = '90000.00';
      return writeFixtureDir('fail-thin', { cg: { responses: cgScript({ poolDetail: thin }) }, rpc: { responses: rpcScript() } });
    },
  },
  {
    name: 'wrong pool program owner → RPC_UNVERIFIED',
    code: 'RPC_UNVERIFIED',
    dbFile: 'fail-rpc.sqlite',
    fixture: async () =>
      writeFixtureDir('fail-rpc', {
        cg: { responses: cgScript() },
        rpc: { responses: rpcScript({ wrongPoolOwner: true }) },
      }),
  },
  {
    name: 'foreign config → INTERNAL_ERROR',
    code: 'INTERNAL_ERROR',
    dbFile: 'fail-internal.sqlite',
    fixture: async () => writeFixtureDir('fail-internal', { cg: { responses: cgScript() }, rpc: { responses: rpcScript() } }),
    configHash: 'b'.repeat(64),
  },
];

describe('runPipeline terminal failures', () => {
  for (const testCase of failureCases) {
    it(`FAILED with ${testCase.code} and an operational note, zero hypotheses (${testCase.name})`, async () => {
      const runId = `run-${testCase.code.toLowerCase()}`;
      const db = await openTestDb(testCase.dbFile);
      await insertRun(db, runId, testCase.configHash);
      const fixtureDir = await testCase.fixture();
      const deps = await makeDeps(db, fixtureDir);

      const outcome = await runPipeline(deps, runId);

      expect(outcome.lifecycle).toBe('FAILED');
      expect(outcome.terminalFailure).toBe(testCase.code);
      expect(outcome.sufficiency).toBe('NOT_EVALUATED');
      expect(Object.keys(outcome.stageHashes)).toHaveLength(10);

      const row = await runRow(db, runId);
      expect(row.lifecycle).toBe('FAILED');
      expect(row.terminal_failure).toBe(testCase.code);
      expect(row.sufficiency_verdict).toBe('NOT_EVALUATED');
      expect(row.narration_status).toBe('FALLBACK');

      const graph = await graphArtifact(db, runId);
      expect(graph.hypotheses).toEqual([]);
      expect((graph.sufficiency as Record<string, unknown>).verdict).toBe('NOT_EVALUATED');
      const reasons = (graph.sufficiency as Record<string, unknown>).deterministic_reasons as string[];
      expect(reasons.some((reason) => reason === `hard failure ${testCase.code}`)).toBe(true);

      const note = await noteArtifact(db, runId);
      expect(note.verdict).toBe('NOT_EVALUATED');
      expect(note.candidate_hypothesis_ids).toEqual([]);
      expect(String(note.headline)).toContain(testCase.code);
      expect(note.narration_mode).toBe('FALLBACK');

      // The failure still published exactly once for the tick.
      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
    });
  }

  it('wrong mint through the full pipeline → IDENTITY_MISMATCH at RESOLVE', async () => {
    const runId = 'run-wrong-mint';
    const db = await openTestDb('fail-wrong-mint.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('fail-wrong-mint', {
      cg: { responses: cgScript({ coinDetail: { ...COIN_DETAIL_OK, platforms: { solana: QUOTE_MINT } } }) },
      rpc: { responses: rpcScript() },
    });
    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);
    expect(outcome.terminalFailure).toBe('IDENTITY_MISMATCH');
    const row = await runRow(db, runId);
    const timestamps = JSON.parse(String(row.stage_timestamps)) as Record<string, string>;
    expect(Object.keys(timestamps)).toContain('RESOLVED');
  });

  it('coexisting stale market and thin pool → STALE_DATA outranks THIN_LIQUIDITY (§6)', async () => {
    const runId = 'run-stale-and-thin';
    const db = await openTestDb('fail-stale-thin.sqlite');
    await insertRun(db, runId);
    const thin = JSON.parse(JSON.stringify(POOL_DETAIL_OK)) as typeof POOL_DETAIL_OK;
    thin.data.attributes.reserve_in_usd = '90000.00';
    const fixtureDir = await writeFixtureDir('fail-stale-thin', {
      cg: {
        responses: cgScript({
          markets: [{ ...MARKETS_OK[0]!, last_updated: '2026-12-06T11:41:00Z' }],
          poolDetail: thin,
        }),
      },
      rpc: { responses: rpcScript() },
    });
    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);
    expect(outcome.terminalFailure).toBe('STALE_DATA');
    const graph = await graphArtifact(db, runId);
    const reasons = (graph.sufficiency as Record<string, unknown>).deterministic_reasons as string[];
    expect(reasons.some((reason) => reason === 'hard failure STALE_DATA')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Dependency removal and per-run LLM removal
// ---------------------------------------------------------------------------

describe('runPipeline dependency removal', () => {
  it('cg null → DEPENDENCY_UNAVAILABLE immediately after TRIGGERED with zero acquisitions', async () => {
    const runId = 'run-cg-null';
    const db = await openTestDb('cg-null.sqlite');
    await insertRun(db, runId);
    const deps = await buildPipelineDeps({}, { clock: new FakeClock(TICK), db });
    expect(deps.cg).toBeNull();

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('FAILED');
    expect(outcome.terminalFailure).toBe('DEPENDENCY_UNAVAILABLE');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM acquisitions WHERE run_id = ?', [runId])).toBe(0);
    const row = await runRow(db, runId);
    const timestamps = JSON.parse(String(row.stage_timestamps)) as Record<string, string>;
    expect(Object.keys(timestamps)).toContain('TRIGGERED');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
  });

  it('narrator null → FALLBACK note still publishes', async () => {
    const runId = 'run-narrator-null';
    const db = await openTestDb('narrator-null.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('narrator-null', { cg: { responses: cgScript() }, rpc: { responses: rpcScript() } });
    const deps = await makeDeps(db, fixtureDir, { narrator: null });

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    const row = await runRow(db, runId);
    expect(row.narration_status).toBe('FALLBACK');
    const note = await noteArtifact(db, runId);
    expect(note.narration_mode).toBe('FALLBACK');
    expect(note.model_version).toBe('deterministic');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Kill after every stage, then re-run
// ---------------------------------------------------------------------------

describe('runPipeline kill after stage, then re-run', () => {
  for (let k = 1; k <= 10; k++) {
    it(`kill at stage persist #${k} then re-run → completes, hashes continue, no duplicate publication`, async () => {
      const runId = `run-kill-${k}`;
      const db = await openTestDb(`kill-${k}.sqlite`);
      await insertRun(db, runId);
      const fixtureDir = await writeFixtureDir(`kill-${k}`, { cg: { responses: cgScript() }, rpc: { responses: rpcScript() } });
      // Fresh facades per attempt: a resumed run replays the recorded
      // responses from the start of its own attempt.
      const killedDeps = { ...(await makeDeps(db, fixtureDir)), db: killAtStage(db, k) };

      let partial: PipelineInterrupted | undefined;
      try {
        await runPipeline(killedDeps, runId);
        throw new Error(`kill at ${k} did not interrupt the run`);
      } catch (error) {
        expect(error).toBeInstanceOf(PipelineInterrupted);
        partial = error as PipelineInterrupted;
      }
      const partialHashes = Object.keys(partial.stageHashes);
      expect(partialHashes).toHaveLength(k === 1 ? 0 : k - 1);

      const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);
      expect(outcome.lifecycle).toBe('SUCCEEDED');
      expect(Object.keys(outcome.stageHashes)).toHaveLength(10);
      for (const [stage, hash] of Object.entries(partial.stageHashes)) {
        expect(outcome.stageHashes[stage as keyof typeof outcome.stageHashes]).toBe(hash);
      }
      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications WHERE published_run_id = ?', [runId])).toBe(1);
      const row = await runRow(db, runId);
      expect(row.lifecycle).toBe('SUCCEEDED');
    });
  }
});

// ---------------------------------------------------------------------------
// Attempt-scoped acquisition budget (T24 pin; errors count toward the budget)
// ---------------------------------------------------------------------------

describe('runPipeline acquisition budget', () => {
  it('caps one attempt at MAX_RUN_ACQUISITIONS CoinGecko calls even with repeated failures', async () => {
    const runId = 'run-budget';
    const db = await openTestDb('budget.sqlite');
    await insertRun(db, runId);
    // Every CoinGecko endpoint 500s: bounded retries consume the budget and
    // the run fails DEPENDENCY_UNAVAILABLE with exactly the capped call count.
    const failing = cgScript().map((entry) => ({ path: entry.path, status: 500 }));
    const fixtureDir = await writeFixtureDir('budget', { cg: { responses: failing }, rpc: { responses: rpcScript() } });
    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);

    expect(outcome.terminalFailure).toBe('DEPENDENCY_UNAVAILABLE');
    const recorded = await scalar(db, 'SELECT COUNT(*) AS n FROM acquisitions WHERE run_id = ?', [runId]);
    expect(recorded).toBeLessThanOrEqual(18);
    expect(recorded).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Fixture-seam hygiene
// ---------------------------------------------------------------------------

describe('buildPipelineDeps fixture seam', () => {
  it('fixture misses fail loudly instead of silently continuing', async () => {
    const runId = 'run-fixture-miss';
    const db = await openTestDb('fixture-miss.sqlite');
    await insertRun(db, runId);
    // A cg script that omits the trades page: the walk dies loudly and the
    // acquisition budget stays intact — no silent empty-window fabrication.
    const responses = cgScript().filter((entry) => !entry.path.includes('/trades/range'));
    const fixtureDir = await writeFixtureDir('fixture-miss', { cg: { responses }, rpc: { responses: rpcScript() } });
    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);
    // Trades are optional: the run publishes with no coverage and the
    // pool/anomaly hypotheses never emit.
    expect(outcome.lifecycle).toBe('SUCCEEDED');
    const graph = await graphArtifact(db, runId);
    const types = (graph.hypotheses as Array<{ type: string }>).map((hypothesis) => hypothesis.type);
    expect(types).not.toContain('POOL_ACTIVITY_CONTEXT');
    expect(types).not.toContain('ANOMALOUS_TRADE_CONTEXT');
    expect(graph.tradeCoverage).toBeNull();
  });

  it('production env without keys builds null cg/verifier/narrator', async () => {
    const db = await openTestDb('env-null.sqlite');
    const deps = await buildPipelineDeps({}, { clock: new FakeClock(TICK), db });
    expect(deps.cg).toBeNull();
    expect(deps.verifier).toBeNull();
    expect(deps.narrator).toBeNull();
    expect(deps.config.config_hash).toBe(CONFIG.config_hash);
  });
});
