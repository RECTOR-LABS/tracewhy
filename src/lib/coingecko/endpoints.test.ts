/**
 * Task 25 tests — endpoint registry, acquisition persistence, trade-window
 * fetch (SPEC-BE §13; shapes pinned by the G6 freeze + vendor contracts).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { rawHash } from '../canonical';
import { migrate, openDb } from '../db/client';
import type { DbClient } from '../db/client';
import { FakeClock } from '../scheduler/clock';
import type { Acquisition } from '../entities';
import { createCgClient, type CgClient, type FetchLike } from './client';
import {
  CG_SCHEMA_VERSION,
  ENDPOINT_REGISTRY,
  AcquisitionError,
  MAX_RUN_ACQUISITIONS,
  categorySlugIndex,
  fetchAcquisition,
  mapCoinCategories,
} from './endpoints';
import { recordAcquisition } from './persist';
import { fetchTradesWindow, TradesBudgetExhaustedError } from './trades';

const TICK = '2026-12-05T00:00:00.000Z';
const POOL = 'C8Gr6AUuq9hEdSYJzoEpNcdjpojPZwqG5MtQbeouNNwg';
const RUN_ID = '6a57975d-1c58-4d09-bd2a-2c5d2b7d5d10';
const HEX64 = /^[0-9a-f]{64}$/;

const EXPECTED_KEYS = [
  'key',
  'markets',
  'coinDetail',
  'tokenInfo',
  'tokenPools',
  'poolDetail',
  'poolOhlcv',
  'marketChart',
  'categories',
  'global',
  'trending',
  'topGainersLosers',
  'news',
  'insights',
  'poolTrades',
] as const;

/** G6-frozen /global shape: data wrapper, numeric fields, epoch-seconds updated_at. */
const GLOBAL_OK = {
  data: {
    market_cap_change_percentage_24h_usd: 1.5,
    volume_change_percentage_24h_usd: -0.4,
    updated_at: 1_764_883_200,
    active_cryptocurrencies: 17_000_000,
  },
};

/** G6-observed /search/trending coin item fields under `coins`. */
const TRENDING_OK = {
  coins: [
    {
      id: 'jupiter-exchange-solana',
      coin_id: 12_345,
      name: 'Jupiter',
      symbol: 'JUP',
      slug: 'jupiter-exchange',
      market_cap_rank: 42,
      thumb: 'https://coin-images.example/t.png',
      small: 'https://coin-images.example/s.png',
      large: 'https://coin-images.example/l.png',
      price_btc: 0.00001,
      score: 12,
      data: { price: 1.2, price_change_percentage_24h: { usd: 3.1 } },
    },
  ],
};

const CATEGORIES_OK = [
  {
    id: 'decentralized-exchange-dex',
    name: 'Decentralized Exchange (DEX)',
    market_cap: null,
    volume_24h: 123.5,
    market_cap_change_24h: null,
  },
  {
    id: 'exchange-based-tokens',
    name: 'Exchange-based Tokens',
    market_cap: 4_000_000.5,
    volume_24h: null,
    market_cap_change_24h: -1.25,
  },
];

interface TradeRowFixture {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
}

function tradeRow(index: number, timestamp: string, overrides: Record<string, unknown> = {}): TradeRowFixture {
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
      volume_in_usd: `${10 + index}.5`,
      from_token_address: 'from-mint',
      to_token_address: 'to-mint',
      is_anomalous: false,
      ...overrides,
    },
  };
}

function tradesPage(rows: unknown[], nextCursor?: string | null): unknown {
  return nextCursor === undefined ? { data: rows } : { data: rows, meta: { next_cursor: nextCursor } };
}

interface ScriptedCall {
  url: string;
}

function scriptedFetch(script: Array<Response | Error>): {
  fetchImpl: FetchLike;
  calls: ScriptedCall[];
} {
  const calls: ScriptedCall[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push({ url });
    const next = script.shift();
    if (!next) throw new Error('scripted fetch queue exhausted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

function bytesOf(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

function jsonOk(value: unknown): Response {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(script: Array<Response | Error>): {
  client: CgClient;
  calls: ScriptedCall[];
} {
  const { fetchImpl, calls } = scriptedFetch(script);
  const client = createCgClient({
    apiKey: 'CG-fake-secret-abcdef0123456789',
    fetchImpl,
    clock: new FakeClock(TICK),
    sleep: async () => {},
  });
  return { client, calls };
}

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tracewhy-endpoints-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Opens a throwaway migrated file database for one test. */
async function openDbOn(name: string): Promise<DbClient> {
  const db = await openDb({ url: `file:${join(dir, name)}` });
  await migrate(db);
  return db;
}

async function insertRun(db: DbClient, runId: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, stage, lifecycle, created_at, updated_at
          )
          VALUES (?, 'tracewhy:v1:jup:2026-12-05T00:00:00Z', ?, 'SCHEDULED', ?,
                  '${'a'.repeat(64)}', 'LIVE', 'TRIGGERED', 'RUNNING', ?, ?)`,
    args: [runId, TICK, `tick:${runId}`, TICK, TICK],
  });
}

async function rowCount(db: DbClient, sql: string, args: string[] = []): Promise<number> {
  const result = await db.execute({ sql, args });
  const n = result.rows[0]?.n;
  if (typeof n !== 'number') throw new Error(`count missing for ${sql}`);
  return n;
}

function acqFixture(overrides: Partial<Acquisition> = {}): Acquisition {
  const bytes = bytesOf(GLOBAL_OK);
  return {
    call_id: crypto.randomUUID(),
    run_id: '',
    endpoint_template: '/global',
    sanitized_params: {},
    request_started_at: TICK,
    attempts: 1,
    data_as_of: null,
    schema_version: CG_SCHEMA_VERSION,
    truncated: false,
    request_completed_at: TICK,
    created_at: TICK,
    http_status: 200,
    raw_sha256: rawHash(bytes),
    canonical_sha256: rawHash(bytesOf({ canonical: true })),
    response_bytes: bytes.byteLength,
    ...overrides,
  };
}

describe('endpoint registry', () => {
  it('has exactly the 15 allowlisted keys with §13 paths and plan tiers', () => {
    expect(Object.keys(ENDPOINT_REGISTRY).sort()).toEqual([...EXPECTED_KEYS].sort());

    const ohlcv = ENDPOINT_REGISTRY.poolOhlcv.path;
    expect(ohlcv).toContain('aggregate=15');
    expect(ohlcv).toContain('limit=99');
    expect(ohlcv).toContain('include_empty_intervals=true');
    expect(ohlcv).toContain('currency=usd');

    expect(ENDPOINT_REGISTRY.poolTrades.path).toContain('per_page=300');
    expect(ENDPOINT_REGISTRY.poolTrades.path).toContain('include_anomalous=true');
    expect(ENDPOINT_REGISTRY.trending.path).toContain('show_max=coins');
    expect(ENDPOINT_REGISTRY.marketChart.path).toContain('vs_currency=usd');

    const analystTier = ['topGainersLosers', 'news', 'insights', 'poolTrades'];
    for (const key of EXPECTED_KEYS) {
      expect(ENDPOINT_REGISTRY[key].planTier).toBe(analystTier.includes(key) ? 'analyst' : 'all');
    }
  });

  it('pins the trades row schema: frozen fields, buy/sell kind, trade literal, ISO timestamps', () => {
    const schema = ENDPOINT_REGISTRY.poolTrades.schema;
    const timestamp = '2026-12-04T23:58:00Z';

    expect(
      schema.safeParse(tradesPage([tradeRow(1, timestamp)])).success,
    ).toBe(true);

    const missingAnomalous = tradeRow(1, timestamp);
    delete missingAnomalous.attributes.is_anomalous;
    expect(schema.safeParse(tradesPage([missingAnomalous])).success).toBe(false);

    expect(
      schema.safeParse(tradesPage([tradeRow(1, timestamp, { kind: 'hold' })])).success,
    ).toBe(false);
    const swapped = tradeRow(1, timestamp);
    swapped.type = 'swap';
    expect(schema.safeParse(tradesPage([swapped])).success).toBe(false);
    expect(
      schema.safeParse(tradesPage([tradeRow(1, 'not-a-timestamp')])).success,
    ).toBe(false);
    expect(
      schema.safeParse(tradesPage([tradeRow(1, timestamp, { is_anomalous: 'no' })])).success,
    ).toBe(false);

    // Cursor-exhausted wire form is terminal: meta absent, meta present
    // without next_cursor, or next_cursor null.
    expect(schema.safeParse({ data: [] }).success).toBe(true);
    expect(schema.safeParse({ data: [], meta: {} }).success).toBe(true);
    expect(schema.safeParse(tradesPage([], null)).success).toBe(true);
  });

  it('pins the G6 category nullability and the pool composition optionality', () => {
    expect(ENDPOINT_REGISTRY.categories.schema.safeParse(CATEGORIES_OK).success).toBe(true);

    const drifted = CATEGORIES_OK.map((row) => ({ ...row, market_cap: 'big' }));
    expect(ENDPOINT_REGISTRY.categories.schema.safeParse(drifted).success).toBe(false);

    const composition: {
      data: { id: string; type: string; attributes: Record<string, unknown> };
      included: unknown[];
    } = {
      data: {
        id: `solana_${POOL}`,
        type: 'pool',
        attributes: {
          address: POOL,
          reserve_in_usd: '257483.19',
          volume_usd: { h24: '912000.44', h1: '2400.1' },
          transactions: { h24: { buys: 10, sells: 4, buyers: 8, sellers: 4 } },
          price_change_percentage: { m15: '0.4', h1: null },
          base_token_balance: '53025037.682',
          quote_token_balance: '389231.29',
        },
      },
      included: [],
    };
    expect(ENDPOINT_REGISTRY.poolDetail.schema.safeParse(composition).success).toBe(true);
    delete composition.data.attributes.base_token_balance;
    delete composition.data.attributes.quote_token_balance;
    expect(ENDPOINT_REGISTRY.poolDetail.schema.safeParse(composition).success).toBe(true);
    composition.data.attributes.base_token_balance = 123;
    expect(ENDPOINT_REGISTRY.poolDetail.schema.safeParse(composition).success).toBe(false);
  });

  it('maps coin-detail category names into /coins/categories ids', () => {
    const index = categorySlugIndex(CATEGORIES_OK);
    const mapped = mapCoinCategories(index, [
      'Decentralized Exchange (DEX)',
      'Not A Real Category',
      'Exchange-based Tokens',
    ]);
    expect(mapped).toEqual([
      { category: 'Decentralized Exchange (DEX)', categoryId: 'decentralized-exchange-dex' },
      { category: 'Not A Real Category', categoryId: null },
      { category: 'Exchange-based Tokens', categoryId: 'exchange-based-tokens' },
    ]);
  });

  it('pins global and trending field shapes', () => {
    expect(ENDPOINT_REGISTRY.global.schema.safeParse(GLOBAL_OK).success).toBe(true);
    expect(
      ENDPOINT_REGISTRY.global.schema.safeParse({
        data: { ...GLOBAL_OK.data, updated_at: '2026-12-04T00:00:00Z' },
      }).success,
    ).toBe(false);

    expect(ENDPOINT_REGISTRY.trending.schema.safeParse(TRENDING_OK).success).toBe(true);
    expect(
      ENDPOINT_REGISTRY.trending.schema.safeParse({
        coins: [{ ...TRENDING_OK.coins[0], coin_id: 'not-a-number' }],
      }).success,
    ).toBe(false);
  });
});

describe('fetchAcquisition', () => {
  it('validates a known shape and sets the schema version', async () => {
    const { client } = makeClient([jsonOk(GLOBAL_OK)]);
    const fetched = await fetchAcquisition(client, 'global');
    expect(fetched.acquisition.schema_version).toBe(CG_SCHEMA_VERSION);
    expect(fetched.acquisition.missing_reason).toBeUndefined();
    expect(fetched.body).not.toBeNull();
    expect(fetched.body?.bytes.byteLength).toBeGreaterThan(0);
    expect(HEX64.test(fetched.acquisition.raw_sha256 ?? '')).toBe(true);
  });

  it('records INVALID_SCHEMA on an unexpected shape and throws AcquisitionError', async () => {
    const { client } = makeClient([
      jsonOk({ data: { ...GLOBAL_OK.data, updated_at: '2026-12-04T00:00:00Z' } }),
    ]);
    const err = await fetchAcquisition(client, 'global').then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AcquisitionError);
    const invalid = (err as AcquisitionError).acquisition;
    expect(invalid.missing_reason).toBe('INVALID_SCHEMA');
    expect(invalid.schema_version).toBeNull();
    expect(invalid.http_status).toBe(200);
    expect(HEX64.test(invalid.raw_sha256 ?? '')).toBe(true);
    expect((err as AcquisitionError).rawBytes?.byteLength).toBeGreaterThan(0);
  });

  it('passes a provider failure through without a schema verdict', async () => {
    const { client } = makeClient([new Response('unavailable', { status: 500 }), new Response('unavailable', { status: 500 })]);
    const fetched = await fetchAcquisition(client, 'global');
    expect(fetched.acquisition.missing_reason).toBe('PROVIDER_ERROR');
    expect(fetched.acquisition.schema_version).toBeNull();
    expect(fetched.body).toBeNull();
  });
});

describe('recordAcquisition', () => {
  it('writes the acquisitions row bound to the run and a private content-addressed artifact', async () => {
    const db = await openDbOn('record-ok.sqlite');
    await insertRun(db, RUN_ID);
    const bytes = bytesOf(GLOBAL_OK);
    const acquisition = acqFixture();

    await recordAcquisition(db, { runId: RUN_ID, acquisition, rawBytes: bytes });

    const rows = await db.execute({
      sql: 'SELECT * FROM acquisitions WHERE call_id = ?',
      args: [acquisition.call_id],
    });
    expect(rows.rows).toHaveLength(1);
    const row = rows.rows[0] as Record<string, unknown>;
    expect(row.run_id).toBe(RUN_ID);
    expect(row.raw_sha256).toBe(rawHash(bytes));
    expect(row.endpoint_template).toBe('/global');
    expect(row.schema_version).toBe(CG_SCHEMA_VERSION);
    expect(JSON.parse(String(row.sanitized_params))).toEqual({});
    expect(row.truncated).toBe(0);

    const artifacts = await db.execute({
      sql: 'SELECT * FROM artifacts WHERE sha256 = ?',
      args: [rawHash(bytes)],
    });
    expect(artifacts.rows).toHaveLength(1);
    const artifact = artifacts.rows[0] as Record<string, unknown>;
    expect(artifact.visibility).toBe('private');
    expect(artifact.content_type).toBe('application/json');
    expect(new Uint8Array(artifact.bytes as ArrayBuffer)).toEqual(bytes);
  });

  it('still records a failed call but stores no artifact without body bytes', async () => {
    const db = await openDbOn('record-failure.sqlite');
    await insertRun(db, RUN_ID);
    const acquisition = acqFixture({
      call_id: crypto.randomUUID(),
      endpoint_template: '/coins/categories',
      http_status: 500,
      attempts: 2,
      missing_reason: 'PROVIDER_ERROR',
      raw_sha256: undefined,
      canonical_sha256: undefined,
      response_bytes: undefined,
      schema_version: null,
    });

    await recordAcquisition(db, { runId: RUN_ID, acquisition });

    expect(
      await rowCount(db, 'SELECT COUNT(*) AS n FROM acquisitions'),
    ).toBe(1);
    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM artifacts')).toBe(0);
  });
});

describe('fetchTradesWindow', () => {
  const startMs = Date.parse('2026-12-05T00:00:00.000Z') - 10 * 60_000;
  const endMs = Date.parse('2026-12-05T00:00:00.000Z');
  const input = { runId: RUN_ID, pool: POOL, startMs, endMs };

  it('stops at two pages, never fetches a scripted third, and records both acquisitions', async () => {
    const db = await openDbOn('trades-cap.sqlite');
    await insertRun(db, RUN_ID);
    const t1 = '2026-12-04T23:51:00Z';
    const t2 = '2026-12-04T23:52:00Z';
    const t3 = '2026-12-04T23:56:00Z';
    const { client, calls } = makeClient([
      jsonOk(tradesPage([tradeRow(1, t1), tradeRow(2, t2)], 'cursor-1')),
      jsonOk(tradesPage([tradeRow(3, t3)], 'cursor-2')),
      jsonOk(tradesPage([])),
    ]);

    const result = await fetchTradesWindow(client, db, input);

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain('trades/range');
    expect(calls[0]!.url).toContain(POOL);
    expect(calls[0]!.url).toContain(`from=${Math.floor(startMs / 1000)}`);
    expect(calls[0]!.url).toContain(`to=${Math.floor(endMs / 1000)}`);
    expect(calls[0]!.url).toContain('include_anomalous=true');
    expect(calls[1]!.url).toContain('cursor=cursor-1');

    expect(result.pages).toHaveLength(2);
    expect(result.acquisitions).toHaveLength(2);
    expect(result.pages[0]!.rows).toEqual([
      { txHash: 'tx-1', blockTimestampMs: Date.parse(t1), kind: 'buy', volumeInUsd: '11.5', isAnomalous: false },
      { txHash: 'tx-2', blockTimestampMs: Date.parse(t2), kind: 'buy', volumeInUsd: '12.5', isAnomalous: false },
    ]);
    expect(result.pages[0]!.nextCursor).toBe('cursor-1');
    expect(result.pages[1]!.rows).toHaveLength(1);
    expect(result.pages[1]!.nextCursor).toBe('cursor-2');
    for (const acquisition of result.acquisitions) {
      expect(acquisition.run_id).toBe(RUN_ID);
    }

    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM acquisitions')).toBe(2);
    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM artifacts')).toBe(2);
  });

  it('treats an absent meta.next_cursor as the terminal page', async () => {
    const db = await openDbOn('trades-terminal.sqlite');
    await insertRun(db, RUN_ID);
    const { client, calls } = makeClient([
      jsonOk({ data: [tradeRow(1, '2026-12-04T23:51:00Z')], meta: {} }),
    ]);

    const result = await fetchTradesWindow(client, db, input);

    expect(calls).toHaveLength(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.rows).toHaveLength(1);
    expect(result.pages[0]!.nextCursor).toBeNull();
  });

  it('re-raises an INVALID_SCHEMA page after recording it', async () => {
    const db = await openDbOn('trades-invalid.sqlite');
    await insertRun(db, RUN_ID);
    const { client } = makeClient([
      jsonOk(tradesPage([tradeRow(1, '2026-12-04T23:51:00Z')], 'cursor-1')),
      jsonOk({ data: [{ id: 'broken', type: 'trade', attributes: { kind: 'buy' } }] }),
    ]);

    await expect(fetchTradesWindow(client, db, input)).rejects.toBeInstanceOf(AcquisitionError);

    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM acquisitions')).toBe(2);
    const reasons = await db.execute({ sql: 'SELECT missing_reason FROM acquisitions' });
    expect(reasons.rows.map((r) => r.missing_reason).sort()).toEqual(['INVALID_SCHEMA', null]);
  });

  it('throws when the run budget is exhausted before any real page response', async () => {
    const db = await openDbOn('trades-budget.sqlite');
    await insertRun(db, RUN_ID);
    for (let i = 0; i < MAX_RUN_ACQUISITIONS; i += 1) {
      await recordAcquisition(db, {
        runId: RUN_ID,
        acquisition: acqFixture({ call_id: crypto.randomUUID(), endpoint_template: `/coins/${i}` }),
        rawBytes: bytesOf(GLOBAL_OK),
      });
    }
    const { client, calls } = makeClient([jsonOk(tradesPage([tradeRow(1, '2026-12-04T23:51:00Z')]))]);

    await expect(fetchTradesWindow(client, db, input)).rejects.toBeInstanceOf(
      TradesBudgetExhaustedError,
    );

    // No request issued, nothing recorded, no empty-pages fabrication.
    expect(calls).toHaveLength(0);
    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM acquisitions')).toBe(MAX_RUN_ACQUISITIONS);
  });

  it('lets the eighteenth call through and stops before a nineteenth', async () => {
    const db = await openDbOn('trades-budget-edge.sqlite');
    await insertRun(db, RUN_ID);
    for (let i = 0; i < MAX_RUN_ACQUISITIONS - 1; i += 1) {
      await recordAcquisition(db, {
        runId: RUN_ID,
        acquisition: acqFixture({ call_id: crypto.randomUUID() }),
        rawBytes: bytesOf(GLOBAL_OK),
      });
    }
    const { client, calls } = makeClient([
      jsonOk(tradesPage([tradeRow(1, '2026-12-04T23:51:00Z')], 'cursor-1')),
      jsonOk(tradesPage([])),
    ]);

    const result = await fetchTradesWindow(client, db, input);

    expect(calls).toHaveLength(1);
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.nextCursor).toBe('cursor-1');
    expect(await rowCount(db, 'SELECT COUNT(*) AS n FROM acquisitions')).toBe(MAX_RUN_ACQUISITIONS);
  });
});
