/**
 * Task 39 — the end-to-end fixture matrix (SPEC-BE §20).
 *
 * Two halves:
 * 1. Catalog coverage: `tests/fixtures/index.ts` names the fixture/scenario
 *    each Tasks 19–38 suite pins; the assertions here keep that catalog
 *    honest (≥48 entries, at least one per non-delivery layer, the named
 *    §20 rows present).
 * 2. The §20 end-to-end rows, executed as full `runPipeline` runs over
 *    `buildPipelineDeps` with the recorded-response fixture seam — no
 *    network anywhere. The time/units rows (rounding, provisional flag,
 *    null block timestamp) stay catalog references to Tasks 28/31's tests.
 */

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import type { InStatement } from '@libsql/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canonicalHash, canonicalJson, rawHash } from '../../src/lib/canonical';
import { migrate, openDb, type DbClient } from '../../src/lib/db/client';
import { loadTargetConfig } from '../../src/config/target';
import { FakeClock } from '../../src/lib/scheduler/clock';
import { buildPipelineDeps, type PipelineDeps } from '../../src/lib/pipeline/deps';
import { verifyPublication } from '../../src/lib/pipeline/publish';
import { PipelineInterrupted, runPipeline } from '../../src/lib/pipeline/run';
import { replayRun, type ReplayResult } from '../../src/lib/replay/run';
import { QUOTE_MINT } from '../../src/lib/solana/verifier';
import { FIXTURE_INDEX, type FixtureLayer } from '../fixtures';

const TICK = '2026-12-06T12:15:00.000Z';
const TICK_MS = Date.parse(TICK);
const REPLAY_AT = '2026-12-06T18:00:00.000Z';
const CONFIG = loadTargetConfig('production');
const MINT = CONFIG.mint;
const POOL = CONFIG.pool;
const COIN_ID = 'jupiter-exchange-solana';
const STEP_S = 15 * 60;

// ---------------------------------------------------------------------------
// Solana fixtures (the Task 12 bytes)
// ---------------------------------------------------------------------------

interface SolanaFixture {
  address: string;
  owner: string;
  space: number;
  data: string;
}

function solanaFixture(name: string): SolanaFixture {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/solana/${name}.json`, import.meta.url), 'utf8'),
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

// ---------------------------------------------------------------------------
// CoinGecko fixture bodies
// ---------------------------------------------------------------------------

const cgPath = (template: string, params: Record<string, string> = {}): string => {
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
  const closeBaseSec = Math.floor(TICK_MS / 1000);
  const price = (j: number): number => (j === 0 ? 1.092727 : j === 1 ? 1.0609 : j === 2 ? 1.03 : 1.0);
  const list: Array<[number, number | null, number | null, number | null, number | null, number | null]> = [];
  for (let j = 97; j >= 0; j--) {
    const openSec = closeBaseSec - 2 * STEP_S - j * STEP_S;
    list.push([openSec, 1, 1, 1, price(j), 100]);
  }
  list.push([closeBaseSec - STEP_S, 1, 1, 1, 1.1, 100]);
  return list;
}

function flatOhlcvRows(): Array<[number, number | null, number | null, number | null, number | null, number | null]> {
  const closeBaseSec = Math.floor(TICK_MS / 1000);
  const list: Array<[number, number | null, number | null, number | null, number | null, number | null]> = [];
  for (let j = 97; j >= 0; j--) {
    const openSec = closeBaseSec - 2 * STEP_S - j * STEP_S;
    list.push([openSec, 1, 1, 1, 1.0, j % 10 === 0 ? 0 : 100]);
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
  news?: { status: number } | unknown;
}

function cgScript(options: CgFixtureOptions = {}): Array<{ path: string; status?: number; body?: unknown }> {
  const entry = (path: string, body: unknown): { path: string; status?: number; body?: unknown } => {
    // A status-only body is the outage sentinel; a real payload never
    // carries a bare numeric status at the top level.
    if (body !== null && typeof body === 'object' && 'status' in body && typeof body.status === 'number') {
      return { path, status: body.status };
    }
    return { path, body };
  };
  const substituted = (template: string, address: string): string =>
    template.replace('{mint}', address).replace('{pool}', address);
  const tradesPath = cgPath(substituted('/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300', POOL), {
    from: String(Math.floor((TICK_MS - 3_900_000) / 1000)),
    to: String(Math.floor((TICK_MS - 900_000 + 300_000) / 1000)),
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
    entry(quietTradesPath, options.trades ?? MOVE_TRADES_OK),
    entry(cgPath('/coins/categories'), CATEGORIES_OK),
    entry(cgPath('/global'), GLOBAL_OK),
    entry(cgPath('/search/trending?show_max=coins'), TRENDING_OK),
    entry(cgPath('/coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000'), MOVERS_OK),
    entry(cgPath('/news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20'), options.news ?? NEWS_OK),
    entry(cgPath('/insights?coin_id=jupiter-exchange-solana&page=1&per_page=20'), INSIGHTS_OK),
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

/**
 * The recorded normal fixture driving the fake narrator (§16): one accepted
 * forced-tool response with a selection valid for the pipeline's own graph —
 * no fact citations, so the slots bind positionally to nothing.
 */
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
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-matrix-'));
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

/** The single-row scheduler state production runs always carry (replay's counter). */
async function insertSchedulerState(db: DbClient): Promise<void> {
  await db.execute({
    sql: `INSERT INTO scheduler_state (state_id, config_hash, next_due_tick, schema_version, updated_at)
          VALUES (1, ?, ?, '1', ?)
          ON CONFLICT (state_id) DO NOTHING`,
    args: [CONFIG.config_hash, TICK, TICK],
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

function asBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error('artifact cell is not a byte blob');
}

/** Runtime-checked view of a parsed JSON object cell. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('expected a JSON object cell');
  }
  return value as Record<string, unknown>;
}

/** Runtime-checked view of a parsed JSON object-array cell. */
function asRecordArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error('expected a JSON object-array cell');
  return value.map(asRecord);
}

/** Runtime-checked view of a parsed JSON string-array cell. */
function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('expected a JSON string-array cell');
  return value.map((item) => String(item));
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

async function servingArtifact(
  db: DbClient,
  runId: string,
  kind: string,
): Promise<Record<string, unknown>> {
  const result = await db.execute({
    sql: 'SELECT bytes, sha256 FROM public_artifacts WHERE run_id = ? AND artifact_kind = ?',
    args: [runId, kind],
  });
  const row = result.rows[0];
  if (row === undefined) throw new Error(`serving artifact ${kind} missing for ${runId}`);
  return row as Record<string, unknown>;
}

/** Runs `body` under a global fetch sentinel that rejects on any invocation. */
async function withFetchSentinel(body: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => {
    throw new Error('replay attempted a network call: the fetch sentinel was invoked');
  }) as typeof fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = original;
  }
}

function wordCountOf(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

/** Publishes the golden fixture run (accepted LLM narration) and returns its run id. */
async function publishFixtureRun(db: DbClient, name: string, runId: string): Promise<void> {
  await insertRun(db, runId);
  const dir = await writeFixtureDir(name, {
    cg: { responses: cgScript() },
    rpc: { responses: rpcScript() },
    narration: NARRATION_ACCEPTED,
  });
  const outcome = await runPipeline(await makeDeps(db, dir), runId);
  expect(outcome.lifecycle).toBe('SUCCEEDED');
}

// ---------------------------------------------------------------------------
// Catalog coverage (SPEC-BE §20 index)
// ---------------------------------------------------------------------------

describe('FIXTURE_INDEX coverage', () => {
  it('carries at least 48 fixtures with unique ids and non-empty spec refs', () => {
    expect(FIXTURE_INDEX.length).toBeGreaterThanOrEqual(48);
    const ids = FIXTURE_INDEX.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const entry of FIXTURE_INDEX) {
      expect(entry.specRef.length).toBeGreaterThan(0);
      expect(entry.id.startsWith(`${entry.layer}/`)).toBe(true);
    }
  });

  it('has at least one fixture per non-delivery layer', () => {
    const layers: FixtureLayer[] = [
      'identity',
      'classifier',
      'freshness',
      'acquisition',
      'trades',
      'solana',
      'graph',
      'slot-output',
      'scheduler',
      'restart',
      'replay',
      'status-enums',
      'security',
      'e2e',
    ];
    for (const layer of layers) {
      expect(FIXTURE_INDEX.some((entry) => entry.layer === layer), `layer ${layer} uncovered`).toBe(true);
    }
  });

  it('has every named §20 row present by id', () => {
    const namedRows = [
      'identity/ticker-collision',
      'identity/spoofed-gt-verified-metadata',
      'freshness/over-limit-market-lag',
      'freshness/expired-rpc-retrieval',
      'classifier/quiet-with-full-coverage',
      'graph/missing-news-sufficient',
      'freshness/latest-candle-lag',
      'classifier/interior-gap',
      'trades/two-page-truncation',
      'scheduler/duplicate-tick',
      'scheduler/lease-expiry-takeover',
      'restart/kill-after-every-stage',
      'replay/golden-replay',
      'replay/tampered-raw-body',
      'e2e/coingecko-removal',
      'e2e/llm-removal',
    ];
    const ids = new Set(FIXTURE_INDEX.map((entry) => entry.id));
    for (const row of namedRows) {
      expect(ids.has(row), `§20 row ${row} missing from the catalog`).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// §20 end-to-end rows — full runPipeline executions
// ---------------------------------------------------------------------------

describe('§20 end-to-end rows', () => {
  it('fresh run → SUCCEEDED/CONTEXT_SUFFICIENT, accepted note, one publication, nothing sent', async () => {
    const runId = 'matrix-fresh';
    const db = await openTestDb('fresh.sqlite');
    await publishFixtureRun(db, 'fresh', runId);

    const row = await runRow(db, runId);
    expect(row.lifecycle).toBe('SUCCEEDED');
    expect(row.sufficiency_verdict).toBe('CONTEXT_SUFFICIENT');
    expect(row.narration_status).toBe('LLM_ACCEPTED');

    const graph = await graphArtifact(db, runId);
    const hypotheses = asRecordArray(graph.hypotheses);
    const types = hypotheses.map((hypothesis) => String(hypothesis.type));
    expect(types.length).toBeGreaterThan(0);
    expect(asRecord(graph.sufficiency)['verdict']).toBe('CONTEXT_SUFFICIENT');

    const note = await noteArtifact(db, runId);
    const noteText = [String(note.headline), ...asStringArray(note.facts)].join(' ');
    expect(wordCountOf(noteText)).toBeLessThan(170);
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');

    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM deliveries')).toBe(0);
  });

  it('quiet run → zero hypotheses, QUIET_BASELINE, deterministic fallback, nothing sent', async () => {
    const runId = 'matrix-quiet';
    const db = await openTestDb('quiet.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('quiet', {
      cg: { responses: cgScript({ ohlcv: flatOhlcvRows(), trades: QUIET_TRADES_OK }) },
      rpc: { responses: rpcScript() },
    });

    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(outcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    const graph = await graphArtifact(db, runId);
    expect(graph.hypotheses).toEqual([]);
    expect(graph.moveInterval).toBeNull();
    expect(asRecord(graph.tradeCoverage)['coverage_state']).toBe('QUIET_BASELINE');
    const note = await noteArtifact(db, runId);
    expect(note.headline).toContain('No configured move');
    expect(note.narration_mode).toBe('FALLBACK');
    expect(note.model_version).toBe('deterministic');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM deliveries')).toBe(0);
  });

  it('missing-news run → CONTEXT_SUFFICIENT + CAUSE_UNKNOWN with the events_missing disclosure', async () => {
    const runId = 'matrix-missing-news';
    const db = await openTestDb('missing-news.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('missing-news', {
      cg: { responses: cgScript({ news: { status: 500 } }) },
      rpc: { responses: rpcScript() },
    });

    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    expect(outcome.sufficiency).toBe('CONTEXT_SUFFICIENT');
    const graph = await graphArtifact(db, runId);
    const sufficiency = asRecord(graph.sufficiency);
    expect(asStringArray(sufficiency['deterministic_reasons'])).toContain('events_missing');
    const optional = asRecordArray(sufficiency['missing_optional']);
    expect(optional.some((record) => record['subject'] === 'news')).toBe(true);
    const note = await noteArtifact(db, runId);
    expect(note.verdict).toBe('CONTEXT_SUFFICIENT');
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
  });

  it('every failure status → FAILED with its code, NOT_EVALUATED, zero hypotheses, one publication', async () => {
    const thin = JSON.parse(JSON.stringify(POOL_DETAIL_OK)) as typeof POOL_DETAIL_OK;
    thin.data.attributes.reserve_in_usd = '90000.00';
    const gapped = ohlcvRows();
    gapped.splice(50, 1);
    const wrongDex = {
      ...TOKEN_POOLS_OK,
      data: [
        {
          ...TOKEN_POOLS_OK.data[0]!,
          relationships: { ...TOKEN_POOLS_OK.data[0]!.relationships, dex: { data: { id: 'orca', type: 'dex' } } },
        },
      ],
      included: [
        { id: 'orca', type: 'dex', attributes: { name: 'Orca' } },
        ...TOKEN_POOLS_OK.included!.slice(1),
      ],
    };
    const cases: Array<{ code: string; cg?: CgFixtureOptions; rpc?: { wrongPoolOwner?: boolean }; configHash?: string }> = [
      { code: 'IDENTITY_MISMATCH', cg: { coinDetail: { ...COIN_DETAIL_OK, id: 'jupiter' } } },
      { code: 'POOL_UNSUPPORTED', cg: { tokenPools: wrongDex } },
      { code: 'DEPENDENCY_UNAVAILABLE', cg: { markets: { status: 500 } } },
      { code: 'STALE_DATA', cg: { markets: [{ ...MARKETS_OK[0]!, last_updated: '2026-12-06T11:41:00Z' }] } },
      { code: 'COVERAGE_INSUFFICIENT', cg: { ohlcv: gapped } },
      { code: 'THIN_LIQUIDITY', cg: { poolDetail: thin } },
      { code: 'RPC_UNVERIFIED', rpc: { wrongPoolOwner: true } },
      { code: 'INTERNAL_ERROR', configHash: 'b'.repeat(64) },
    ];

    for (const [index, testCase] of cases.entries()) {
      const runId = `matrix-fail-${testCase.code.toLowerCase()}`;
      const db = await openTestDb(`fail-${index}-${testCase.code.toLowerCase()}.sqlite`);
      await insertRun(db, runId, testCase.configHash);
      const fixtureDir = await writeFixtureDir(`fail-${index}`, {
        cg: { responses: cgScript(testCase.cg ?? {}) },
        rpc: { responses: rpcScript(testCase.rpc) },
      });

      const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);

      expect(outcome.lifecycle, testCase.code).toBe('FAILED');
      expect(outcome.terminalFailure, testCase.code).toBe(testCase.code);
      expect(outcome.sufficiency, testCase.code).toBe('NOT_EVALUATED');
      expect(Object.keys(outcome.stageHashes)).toHaveLength(10);

      const row = await runRow(db, runId);
      expect(row.terminal_failure).toBe(testCase.code);
      expect(row.narration_status).toBe('FALLBACK');

      const graph = await graphArtifact(db, runId);
      expect(graph.hypotheses).toEqual([]);
      const reasons = asStringArray(asRecord(graph.sufficiency)['deterministic_reasons']);
      expect(reasons.some((reason) => reason === `hard failure ${testCase.code}`)).toBe(true);

      const note = await noteArtifact(db, runId);
      expect(String(note.headline)).toContain(testCase.code);

      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications'), testCase.code).toBe(1);
      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM deliveries'), testCase.code).toBe(0);
    }
  }, 60_000);

  it('replay of the published run → both hashes match, byte-identical graph, nothing sent', async () => {
    const db = await openTestDb('replay.sqlite');
    const originalRunId = 'matrix-replay-orig';
    await publishFixtureRun(db, 'replay', originalRunId);
    await insertSchedulerState(db);

    const originalGraphBytes = new TextDecoder().decode(asBytes((await servingArtifact(db, originalRunId, 'graph')).bytes));

    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result).toBeDefined();
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);

    const row = await runRow(db, result!.replayRunId);
    expect(row.mode).toBe('REPLAY');
    expect(row.replay_of_run_id).toBe(originalRunId);
    expect(row.lifecycle).toBe('SUCCEEDED');

    const replayGraph = await servingArtifact(db, result!.replayRunId, 'graph');
    expect(new TextDecoder().decode(asBytes(replayGraph.bytes))).toBe(originalGraphBytes);

    const replayManifest = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, result!.replayRunId, 'manifest')).bytes)),
    ) as Record<string, unknown>;
    expect(replayManifest['mode']).toBe('REPLAY');
    expect(replayManifest['published_at']).toBe(REPLAY_AT);

    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM deliveries')).toBe(0);
  });

  it('CoinGecko removal → DEPENDENCY_UNAVAILABLE immediately after TRIGGERED, zero acquisitions', async () => {
    const runId = 'matrix-cg-null';
    const db = await openTestDb('cg-null.sqlite');
    await insertRun(db, runId);
    const deps = await buildPipelineDeps({}, { clock: new FakeClock(TICK), db });
    expect(deps.cg).toBeNull();
    expect(deps.verifier).toBeNull();
    expect(deps.narrator).toBeNull();

    const outcome = await runPipeline(deps, runId);

    expect(outcome.lifecycle).toBe('FAILED');
    expect(outcome.terminalFailure).toBe('DEPENDENCY_UNAVAILABLE');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM acquisitions WHERE run_id = ?', [runId])).toBe(0);
    const row = await runRow(db, runId);
    const timestamps = JSON.parse(String(row.stage_timestamps)) as Record<string, string>;
    expect(Object.keys(timestamps)).toContain('TRIGGERED');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications')).toBe(1);
  });

  it('per-run LLM removal → the deterministic FALLBACK note still publishes', async () => {
    const runId = 'matrix-narrator-null';
    const db = await openTestDb('narrator-null.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('narrator-null', {
      cg: { responses: cgScript() },
      rpc: { responses: rpcScript() },
    });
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

  it('accepted-LLM-note → the recorded normal fixture drives the fake narrator to LLM_ACCEPTED', async () => {
    const runId = 'matrix-accepted-note';
    const db = await openTestDb('accepted-note.sqlite');
    await insertRun(db, runId);
    const fixtureDir = await writeFixtureDir('accepted-note', {
      cg: { responses: cgScript() },
      rpc: { responses: rpcScript() },
      narration: NARRATION_ACCEPTED,
    });

    const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);

    expect(outcome.lifecycle).toBe('SUCCEEDED');
    const row = await runRow(db, runId);
    expect(row.narration_status).toBe('LLM_ACCEPTED');
    const note = await noteArtifact(db, runId);
    expect(note.narration_mode).toBe('LLM_ACCEPTED');
    expect(note.model_version).toBe('z-ai/glm-5.3-flash');
    expect(note.cause_unknown).toBe('CAUSE_UNKNOWN');
    const noteText = [String(note.headline), ...asStringArray(note.facts)].join(' ');
    expect(noteText.length).toBeGreaterThan(0);
    expect(wordCountOf(noteText)).toBeLessThan(170);
  });

  it('restart — a kill at every stage persist re-runs to completion with one publication', async () => {
    for (let k = 1; k <= 10; k++) {
      const runId = `matrix-restart-${k}`;
      const db = await openTestDb(`restart-${k}.sqlite`);
      await insertRun(db, runId);
      const fixtureDir = await writeFixtureDir(`restart-${k}`, {
        cg: { responses: cgScript() },
        rpc: { responses: rpcScript() },
        narration: NARRATION_ACCEPTED,
      });
      const killedDeps = { ...(await makeDeps(db, fixtureDir)), db: killAtStage(db, k) };

      let partial: PipelineInterrupted | undefined;
      try {
        await runPipeline(killedDeps, runId);
        throw new Error(`kill at ${k} did not interrupt the run`);
      } catch (error) {
        expect(error).toBeInstanceOf(PipelineInterrupted);
        partial = error as PipelineInterrupted;
      }
      expect(Object.keys(partial.stageHashes)).toHaveLength(k === 1 ? 0 : k - 1);

      const outcome = await runPipeline(await makeDeps(db, fixtureDir), runId);
      expect(outcome.lifecycle, `stage ${k}`).toBe('SUCCEEDED');
      expect(Object.keys(outcome.stageHashes)).toHaveLength(10);
      for (const [stage, hash] of Object.entries(partial.stageHashes)) {
        expect(outcome.stageHashes[stage as keyof typeof outcome.stageHashes]).toBe(hash);
      }
      expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications'), `stage ${k}`).toBe(1);
      const row = await runRow(db, runId);
      expect(row.lifecycle).toBe('SUCCEEDED');
    }
  }, 120_000);

  it('public-artifact hash verification — served bytes, raw bodies and the manifest reproduce their hashes', async () => {
    const runId = 'matrix-hashes';
    const db = await openTestDb('hashes.sqlite');
    await publishFixtureRun(db, 'hashes', runId);

    // Every recorded raw body's stored bytes hash to the acquisition's raw hash.
    const acquisitionRows = await db.execute({
      sql: 'SELECT call_id, raw_sha256 FROM acquisitions WHERE run_id = ? AND raw_sha256 IS NOT NULL',
      args: [runId],
    });
    expect(acquisitionRows.rows.length).toBeGreaterThan(0);
    for (const row of acquisitionRows.rows) {
      const stored = await db.execute({ sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?', args: [String(row.raw_sha256)] });
      expect(stored.rows[0], `call ${String(row.call_id)}`).toBeDefined();
      expect(rawHash(asBytes(stored.rows[0]!.bytes))).toBe(row.raw_sha256);
    }

    // Every serving row's bytes hash to its sha256.
    const servingRows = await db.execute({ sql: 'SELECT artifact_kind, bytes, sha256 FROM public_artifacts WHERE run_id = ?', args: [runId] });
    expect(servingRows.rows.length).toBeGreaterThan(0);
    for (const row of servingRows.rows) {
      expect(rawHash(asBytes(row.bytes))).toBe(row.sha256);
    }

    // The manifest reproduces the publication hash from its served bytes.
    const publication = await db.execute({ sql: 'SELECT publication_hash FROM publications WHERE published_run_id = ?', args: [runId] });
    const manifestBytes = asBytes((await servingArtifact(db, runId, 'manifest')).bytes);
    expect(canonicalHash(JSON.parse(new TextDecoder().decode(manifestBytes)) as Record<string, unknown>)).toBe(
      String(publication.rows[0]!.publication_hash),
    );

    // Every canonical JSON serving copy is stored content-addressed: its
    // bytes live in `artifacts` under the raw hash of those bytes. (The
    // sparkline is publisher-rendered SVG — a serving copy only.)
    const canonicalKinds: Record<string, true> = { manifest: true, graph: true, note: true };
    for (const row of servingRows.rows) {
      const kind = String(row.artifact_kind);
      if (!canonicalKinds[kind]) continue;
      const raw = rawHash(asBytes(row.bytes));
      const stored = await db.execute({ sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?', args: [raw] });
      expect(stored.rows[0], `artifact ${kind}`).toBeDefined();
    }

    // The publisher's own verification passes (serving hashes, manifest and
    // graph-hash reproduction included).
    const verification = await verifyPublication(db, runId);
    expect(verification).toEqual({ ok: true });
  });
});
