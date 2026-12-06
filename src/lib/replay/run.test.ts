/**
 * Task 38 tests — the replay engine (SPEC-BE §5 Replay semantics, §15 hash
 * layers, §20 replay layer).
 *
 * Every scenario replays a fixture run the real `runPipeline` published over
 * `buildPipelineDeps` with the fixture seam — no network anywhere. The
 * replay itself runs under a global fetch sentinel that throws, so any
 * network attempt fails the test loudly; the engine reads only recorded
 * bytes (raw bodies by the acquisitions' raw hashes, the published
 * canonical bundle) and recorded timestamps.
 */

import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { canonicalJson } from '../canonical';
import { migrate, openDb, type DbClient } from '../db/client';
import { loadTargetConfig } from '../../config/target';
import { FakeClock } from '../scheduler/clock';
import { buildPipelineDeps, type PipelineDeps } from '../pipeline/deps';
import { runPipeline } from '../pipeline/run';
import { QUOTE_MINT } from '../solana/verifier';
import { planFallbackSentencePlan, renderPlannedSentence, type SentenceId } from '../notes/library';
import type { EvidenceGraph } from '../graph/graph';
import { replayRun, type ReplayResult } from './run';

const TICK = '2026-12-06T12:15:00.000Z';
const TICK_MS = Date.parse(TICK);
const REPLAY_AT = '2026-12-06T18:00:00.000Z';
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

// ---------------------------------------------------------------------------
// CoinGecko fixture bodies (the Task 36 golden move run)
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

const QUIET_TRADES_OK = {
  data: [tradeWire(9, '2026-12-06T12:00:00Z', { volume: '120.5' })],
  meta: { next_cursor: null },
};

const THIN_POOL_DETAIL_OK = {
  data: {
    id: `solana_${POOL}`,
    type: 'pool',
    attributes: { ...POOL_DETAIL_OK.data.attributes, reserve_in_usd: '5000.00' },
  },
};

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

function cgScript(
  options: { ohlcv?: Array<[number, number | null, number | null, number | null, number | null, number | null]>; trades?: unknown } = {},
): Array<{ path: string; status?: number; body?: unknown }> {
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
    { path: cgPath('/coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full'), body: MARKETS_OK },
    { path: cgPath('/coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false'), body: COIN_DETAIL_OK },
    { path: cgPath(substituted('/onchain/networks/solana/tokens/{mint}/info', MINT)), body: TOKEN_INFO_OK },
    { path: cgPath(substituted('/onchain/networks/solana/tokens/{mint}/pools', MINT), { include: 'base_token,quote_token,dex', page: '1' }), body: TOKEN_POOLS_OK },
    { path: cgPath(substituted('/onchain/networks/solana/pools/{pool}', POOL), { include: 'base_token,quote_token,dex', include_composition: 'true' }), body: POOL_DETAIL_OK },
    { path: cgPath(substituted('/onchain/networks/solana/pools/{pool}/ohlcv/minute', POOL), { aggregate: '15', include_empty_intervals: 'true', limit: '99', currency: 'usd' }), body: { data: { id: `solana_${POOL}`, type: 'pool', attributes: { ohlcv_list: options.ohlcv ?? ohlcvRows() } } } },
    { path: tradesPath, body: options.trades ?? MOVE_TRADES_OK },
    { path: quietTradesPath, body: options.trades ?? MOVE_TRADES_OK },
    { path: cgPath('/coins/categories'), body: CATEGORIES_OK },
    { path: cgPath('/global'), body: GLOBAL_OK },
    { path: cgPath('/search/trending?show_max=coins'), body: TRENDING_OK },
    { path: cgPath('/coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000'), body: MOVERS_OK },
    { path: cgPath('/news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20'), body: NEWS_OK },
    { path: cgPath('/insights?coin_id=jupiter-exchange-solana&page=1&per_page=20'), body: INSIGHTS_OK },
  ];
}

function rpcScript(): Record<string, Array<{ result?: unknown }>> {
  return {
    getSlot: [{ result: SLOT }],
    getMultipleAccounts: [
      { result: withContext([acctRow(FX_POOL)]) },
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
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-replay-'));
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

async function insertRun(db: DbClient, runId: string): Promise<void> {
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
      CONFIG.config_hash,
      canonicalJson({ TRIGGERED: TICK }),
      TICK,
      TICK,
      TICK,
    ],
  });
}

/** The single-row scheduler state production runs always carry (createRun's ensureState). */
async function insertSchedulerState(db: DbClient): Promise<void> {
  await db.execute({
    sql: `INSERT INTO scheduler_state (state_id, config_hash, next_due_tick, schema_version, updated_at)
          VALUES (1, ?, ?, '1', ?)
          ON CONFLICT (state_id) DO NOTHING`,
    args: [CONFIG.config_hash, TICK, TICK],
  });
}

function makeDeps(db: DbClient, fixtureDir: string): Promise<PipelineDeps> {
  return buildPipelineDeps({}, { fixtureDir, clock: new FakeClock(TICK), db });
}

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

/** Publishes the golden fixture run (accepted LLM narration) and returns its run id. */
async function publishFixtureRun(db: DbClient, name: string): Promise<string> {
  const runId = `orig-${name}`;
  await insertRun(db, runId);
  const dir = await writeFixtureDir(name, { cg: { responses: cgScript() }, rpc: { responses: rpcScript() }, narration: NARRATION_ACCEPTED });
  const outcome = await runPipeline(await makeDeps(db, dir), runId);
  expect(outcome.lifecycle).toBe('SUCCEEDED');
  return runId;
}

function wordCountOf(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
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

// ---------------------------------------------------------------------------
// Task 38 — replay engine
// ---------------------------------------------------------------------------

describe('replayRun (Task 38)', () => {
  it('golden replay of a published fixture run → both hashes match, replay published with mode REPLAY and the three timestamps', async () => {
    const db = await openTestDb('golden.db');
    const originalRunId = await publishFixtureRun(db, 'golden');
    await insertSchedulerState(db);

    const originalGraph = await servingArtifact(db, originalRunId, 'graph');
    const originalGraphBytes = new TextDecoder().decode(asBytes(originalGraph.bytes));
    const originalGraphParsed = JSON.parse(originalGraphBytes) as {
      moveInterval: { move_start: string; move_end: string } | null;
    };
    const originalManifestParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, originalRunId, 'manifest')).bytes)),
    ) as { scheduled_at: string };

    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result).toBeDefined();
    const replayRunId = result!.replayRunId;
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);

    // The replay run of record.
    const row = await runRow(db, replayRunId);
    expect(row.mode).toBe('REPLAY');
    expect(row.replay_of_run_id).toBe(originalRunId);
    expect(row.lifecycle).toBe('SUCCEEDED');
    expect(row.graph_hash).not.toBeNull();
    expect(row.note_hash).not.toBeNull();
    expect(row.run_hash).not.toBeNull();

    // Its own published bundle.
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications WHERE published_run_id = ?', [replayRunId])).toBe(1);
    const manifestParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, replayRunId, 'manifest')).bytes)),
    ) as Record<string, unknown>;
    // The three timestamps: original run timestamp, original evidence window, replay instant.
    expect(manifestParsed['mode']).toBe('REPLAY');
    expect(manifestParsed['scheduled_at']).toBe(originalManifestParsed.scheduled_at);
    expect(manifestParsed['published_at']).toBe(REPLAY_AT);

    // Golden hash equality: the republished graph is byte-identical to the original's.
    const replayGraph = await servingArtifact(db, replayRunId, 'graph');
    expect(new TextDecoder().decode(asBytes(replayGraph.bytes))).toBe(originalGraphBytes);

    // The replay note shows the banner, original run ID, original evidence window and both instants.
    const noteParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, replayRunId, 'note')).bytes)),
    ) as { mode: string; headline: string; facts: string[] };
    const noteText = [noteParsed.headline, ...noteParsed.facts].join(' ');
    expect(noteParsed.mode).toBe('REPLAY');
    expect(noteText).toContain('REPLAY — recorded evidence, not live');
    expect(noteText).toContain(originalRunId);
    expect(noteText).toContain(TICK);
    expect(noteText).toContain(REPLAY_AT);
    if (originalGraphParsed.moveInterval !== null) {
      expect(noteText).toContain(originalGraphParsed.moveInterval.move_start);
      expect(noteText).toContain(originalGraphParsed.moveInterval.move_end);
    }
    expect(wordCountOf(noteText)).toBeLessThan(170);

    // The replay chains from the publication of record and increments replay_count,
    // never touching the scheduler's lease, active-run or last-publication pointers.
    const publication = await db.execute({
      sql: 'SELECT previous_publication_hash FROM publications WHERE published_run_id = ?',
      args: [replayRunId],
    });
    const originalPublication = await db.execute({
      sql: 'SELECT publication_hash FROM publications WHERE published_run_id = ?',
      args: [originalRunId],
    });
    expect(String(publication.rows[0]!.previous_publication_hash)).toBe(
      String(originalPublication.rows[0]!.publication_hash),
    );
    const state = await db.execute({ sql: 'SELECT * FROM scheduler_state WHERE state_id = 1', args: [] });
    expect(Number(state.rows[0]!.replay_count)).toBe(1);
    expect(state.rows[0]!.active_run_id).toBeNull();
    expect(state.rows[0]!.lease_owner).toBeNull();
    expect(state.rows[0]!.last_publication_hash).toBeNull();

    // Replays send nothing (§22).
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM deliveries', [])).toBe(0);
  });

  it('replay of a run whose stored graph bytes were flipped → no replay published, failure recorded', async () => {
    const db = await openTestDb('flipped.db');
    const originalRunId = await publishFixtureRun(db, 'flipped');
    await insertSchedulerState(db);

    // Flip one stored graph byte after publication.
    const graphRow = await servingArtifact(db, originalRunId, 'graph');
    const bytes = asBytes(graphRow.bytes);
    const flipped = bytes.slice();
    flipped[flipped.length - 2] = flipped[flipped.length - 2]! ^ 0xff;
    await db.execute({
      sql: 'UPDATE public_artifacts SET bytes = ? WHERE run_id = ? AND artifact_kind = ?',
      args: [flipped, originalRunId, 'graph'],
    });

    const result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    expect(result.graphHashMatch).toBe(false);
    expect(result.sufficiencyHashMatch).toBe(false);

    // No replay published; the failure is recorded on the replay run row.
    const row = await runRow(db, result.replayRunId);
    expect(row.lifecycle).toBe('FAILED');
    expect(row.terminal_failure).toBe('INTERNAL_ERROR');
    expect(row.sufficiency_verdict).toBe('NOT_EVALUATED');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications WHERE published_run_id = ?', [result.replayRunId])).toBe(0);
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM public_artifacts WHERE run_id = ?', [result.replayRunId])).toBe(0);
    // The original publication of record is untouched.
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications', [])).toBe(1);
    expect(Number((await db.execute({ sql: 'SELECT replay_count FROM scheduler_state WHERE state_id = 1', args: [] })).rows[0]!.replay_count)).toBe(0);
  });

  it('replay of a run with a tampered raw body → fail closed, no replay published', async () => {
    const db = await openTestDb('rawtamper.db');
    const originalRunId = await publishFixtureRun(db, 'rawtamper');
    await insertSchedulerState(db);

    // Flip one byte of a recorded private raw body in the content-addressed store.
    const stored = await db.execute(
      {
        sql: `SELECT a.sha256 AS sha256, a.bytes AS bytes FROM artifacts a
              JOIN acquisitions ac ON ac.raw_sha256 = a.sha256 LIMIT 1`,
        args: [],
      },
    );
    const sha = String(stored.rows[0]!.sha256);
    const bytes = asBytes(stored.rows[0]!.bytes);
    const flipped = bytes.slice();
    flipped[0] = flipped[0]! ^ 0xff;
    await db.execute({ sql: 'UPDATE artifacts SET bytes = ? WHERE sha256 = ?', args: [flipped, sha] });

    const result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    expect(result.graphHashMatch).toBe(false);
    expect(result.sufficiencyHashMatch).toBe(false);
    const row = await runRow(db, result.replayRunId);
    expect(row.lifecycle).toBe('FAILED');
    expect(await scalar(db, 'SELECT COUNT(*) AS n FROM publications WHERE published_run_id = ?', [result.replayRunId])).toBe(0);
  });

  it('golden replay of a quiet published run → both hashes match with no configured move', async () => {
    const db = await openTestDb('quiet.db');
    const originalRunId = 'orig-quiet';
    await insertRun(db, originalRunId);
    const dir = await writeFixtureDir('quiet', {
      cg: { responses: cgScript({ ohlcv: flatOhlcvRows(), trades: QUIET_TRADES_OK }) },
      rpc: { responses: rpcScript() },
      narration: NARRATION_ACCEPTED,
    });
    expect((await runPipeline(await makeDeps(db, dir), originalRunId)).lifecycle).toBe('SUCCEEDED');
    await insertSchedulerState(db);

    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);
    const row = await runRow(db, result!.replayRunId);
    expect(row.mode).toBe('REPLAY');
    expect(row.lifecycle).toBe('SUCCEEDED');
    const noteParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, result!.replayRunId, 'note')).bytes)),
    ) as { headline: string; facts: string[] };
    const noteText = [noteParsed.headline, ...noteParsed.facts].join(' ');
    expect(noteText).toContain('REPLAY — recorded evidence, not live');
    expect(noteText).toContain(originalRunId);
  });

  it('golden replay of a THIN_LIQUIDITY failed run → classifier un-run state reconstructs', async () => {
    const db = await openTestDb('thin.db');
    const originalRunId = 'orig-thin';
    await insertRun(db, originalRunId);
    const dir = await writeFixtureDir('thin', {
      cg: { responses: cgScript().map((entry) => (entry.body === POOL_DETAIL_OK ? { path: entry.path, body: THIN_POOL_DETAIL_OK } : entry)) },
      rpc: { responses: rpcScript() },
      narration: NARRATION_ACCEPTED,
    });
    const outcome = await runPipeline(await makeDeps(db, dir), originalRunId);
    expect(outcome.lifecycle).toBe('FAILED');
    expect(outcome.terminalFailure).toBe('THIN_LIQUIDITY');
    await insertSchedulerState(db);

    // OHLCV bytes are recorded yet the classifier never ran — the reconstruction
    // must mirror the un-run classification, not rerun it.
    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);
    const row = await runRow(db, result!.replayRunId);
    expect(row.mode).toBe('REPLAY');
    expect(row.lifecycle).toBe('SUCCEEDED');
    const noteParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, result!.replayRunId, 'note')).bytes)),
    ) as { facts: string[] };
    const noteText = noteParsed.facts.join(' ');
    expect(noteText).toContain('REPLAY — recorded evidence, not live');
    expect(noteText).toContain(TICK);
  });

  it('golden replay of a near-cap fallback → prose plus disclosure stay under the 170-word cap', async () => {
    const db = await openTestDb('nearcap.db');
    const originalRunId = 'orig-nearcap';
    await insertRun(db, originalRunId);
    // Trending without the token: the fallback gains its attention sentence,
    // pushing the full plan over the reduced budget the disclosure reserves.
    const trendingWithoutToken = { coins: [TRENDING_OK.coins[0]] };
    const dir = await writeFixtureDir('nearcap', {
      cg: {
        responses: cgScript().map((entry) =>
          entry.path.includes('/search/trending') ? { path: entry.path, body: trendingWithoutToken } : entry,
        ),
      },
      rpc: { responses: rpcScript() },
      narration: NARRATION_ACCEPTED,
    });
    expect((await runPipeline(await makeDeps(db, dir), originalRunId)).lifecycle).toBe('SUCCEEDED');
    await insertSchedulerState(db);

    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);

    const noteParsed = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, result!.replayRunId, 'note')).bytes)),
    ) as { headline: string; facts: string[] };
    const visible = [noteParsed.headline, ...noteParsed.facts];
    // The combined-word contract: prose + disclosure strictly under 170.
    const totalWords = wordCountOf(visible.join(' '));
    expect(totalWords).toBeLessThan(170);
    expect(totalWords).toBeGreaterThanOrEqual(130);
    expect(visible.join(' ')).toContain('REPLAY — recorded evidence, not live');

    // The published prose is a prefix of the full fallback plan (trailing
    // sentences dropped under the reduced budget), not an arbitrary subset.
    const replayGraph = JSON.parse(
      new TextDecoder().decode(asBytes((await servingArtifact(db, result!.replayRunId, 'graph')).bytes)),
    ) as EvidenceGraph;
    const fullPlan = planFallbackSentencePlan(replayGraph as Parameters<typeof planFallbackSentencePlan>[0], replayGraph.sufficiency);
    // The plan's sentences after the headline are the note's facts.
    const fullFacts = fullPlan.sentences
      .slice(1)
      .map((sentence) =>
        renderPlannedSentence(sentence.sentence_id as SentenceId, sentence.fact_slot_ids, {
          graph: replayGraph as Parameters<typeof renderPlannedSentence>[2]['graph'],
          sufficiency: replayGraph.sufficiency,
        }),
      );
    const publishedProse = noteParsed.facts.slice(0, -1); // minus the disclosure line
    if (wordCountOf(fullFacts.join(' ')) + wordCountOf(noteParsed.facts[noteParsed.facts.length - 1]!) >= 170) {
      expect(publishedProse.length).toBeLessThan(fullFacts.length);
    }
    expect(fullFacts.slice(0, publishedProse.length)).toEqual(publishedProse);
  });

  it('replay never constructs an HTTP client', async () => {
    // Static: the module's source names no fetch symbol and imports no
    // network-bound subsystem; its only export takes no client argument.
    const source = await readFile(new URL('./run.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/\bfetch\b/i);
    expect(source).not.toMatch(/coingecko|solana\/|pipeline\/deps/);
    expect(replayRun.length).toBe(2);

    // Dynamic: a full golden replay under a throwing global fetch sentinel.
    const db = await openTestDb('nonetwork.db');
    const originalRunId = await publishFixtureRun(db, 'nonetwork');
    await insertSchedulerState(db);
    let result: ReplayResult | undefined;
    await withFetchSentinel(async () => {
      result = await replayRun(db, { replayOfRunId: originalRunId, clock: new FakeClock(REPLAY_AT) });
    });
    expect(result!.graphHashMatch).toBe(true);
    expect(result!.sufficiencyHashMatch).toBe(true);
  });
});
