/**
 * Task 43 — recorded tick fixtures for the harness scheduler seam.
 *
 * The dynamic-instant variant of the Task 36 pipeline fixtures
 * (`src/lib/pipeline/run.test.ts`, whose instants are compile-time pinned):
 * every timestamp here derives from the caller's tick instant, because the
 * routes compute the tick from database time — the suite cannot know it at
 * module load. The shapes (paths, bodies, schemas) are otherwise the recorded
 * happy path: one published run (canonical 3% move → 8% extended interval,
 * accepted LLM narration). `writeTickFixtures` rewrites the three seam files;
 * the CoinGecko facade matches by path (replayable), the RPC and narration
 * facades are ordered queues consumed by the first full run.
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { CG_FIXTURE_FILE, NARRATION_FIXTURE_FILE, RPC_FIXTURE_FILE } from '../../src/lib/pipeline/deps';
import { QUOTE_MINT } from '../../src/lib/solana/verifier';

const STEP_S = 15 * 60;

interface SolanaFixture {
  address: string;
  owner: string;
  space: number;
  data: string;
}

function solanaFixture(name: string): SolanaFixture {
  return JSON.parse(
    readFileSync(new URL(`./solana/${name}.json`, import.meta.url), 'utf8'),
  ) as SolanaFixture;
}

const FX_POOL = solanaFixture('pool-account');
const FX_JUP = solanaFixture('mint-jup');
const FX_VAULT_X = solanaFixture('vault-x');
const FX_VAULT_Y = solanaFixture('vault-y');
const SLOT = 424_242;
const JUP_SUPPLY_RAW = '6861485398376769';

const acctRow = (fx: SolanaFixture): Record<string, unknown> => ({
  data: [fx.data, 'base64'],
  owner: fx.owner,
  space: fx.space,
  lamports: 1,
});
const withContext = (value: unknown): unknown => ({ context: { slot: SLOT }, value });

function vaultAmount(fx: SolanaFixture): string {
  return Buffer.from(fx.data, 'base64').readBigUInt64LE(64).toString();
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** Mirror of the transport's buildUrl: template query + caller params, re-encoded. */
function cgPath(template: string, params: Record<string, string> = {}): string {
  const url = new URL(`https://pro-api.coingecko.com/api/v3${template}`);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  url.search = url.searchParams.toString();
  const apiPrefix = '/api/v3';
  return `${url.pathname.slice(apiPrefix.length)}${url.search}`;
}

/**
 * Builds one full recorded happy path around `tickMs` (the route's scheduled
 * instant). Position-independent: candles close on the 15-minute grid at
 * tick−15m (eligible, 900 s old), provider timestamps are written relative to
 * the call, so market lag stays ~30 s wherever in the interval the suite runs.
 */
export function tickFixtureScript(tickMs: number, writtenAtMs: number): {
  cg: { responses: Array<{ path: string; status?: number; body?: unknown }> };
  rpc: { responses: Record<string, Array<{ result?: unknown }>> };
  narration: unknown;
} {
  const tickSec = Math.floor(tickMs / 1000);
  const config = {
    mint: JSON.parse(
      readFileSync(new URL('./solana/mint-jup.json', import.meta.url), 'utf8'),
    ) as SolanaFixture,
  };
  const MINT = config.mint.address;
  const POOL = FX_POOL.address;
  const COIN_ID = 'jupiter-exchange-solana';

  const markets = [
    {
      id: COIN_ID,
      current_price: 1.0927,
      price_change_percentage_1h_in_currency: 9.1,
      price_change_percentage_24h_in_currency: 12.3,
      total_volume: 123_456_789,
      last_updated: iso(writtenAtMs - 30_000),
    },
  ];
  const coinDetail = {
    id: COIN_ID,
    categories: ['Meme Tokens'],
    asset_platform_id: 'solana',
    platforms: { solana: MINT },
  };
  const tokenInfo = {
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
  const tokenPools = {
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
  const poolDetail = {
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
  const categories = [
    { id: 'meme-token', name: 'Meme Tokens', market_cap: 1e10, volume_24h: 1e9, market_cap_change_24h: 4.2 },
  ];
  const global = {
    data: {
      market_cap_change_percentage_24h_usd: 2.5,
      volume_change_percentage_24h_usd: 1.0,
      updated_at: Math.floor((writtenAtMs - 60_000) / 1000),
    },
  };
  const trending = {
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
  const movers = {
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
  const news = [
    {
      title: 'JUP ecosystem growth observed',
      url: 'https://example.invalid/jup-news',
      posted_at: iso(tickMs - 25 * 60_000),
      source_name: 'Example Wire',
      related_coin_ids: [COIN_ID],
    },
  ];
  const insights = [
    {
      title: 'Insight: JUP accumulation mid-move',
      description: 'Aggregator note',
      posted_at: iso(tickMs - 20 * 60_000),
      related_coin_ids: [COIN_ID],
    },
  ];

  // 98 closed candles on the 15-minute grid closing tick−15m newest (the last
  // three +3% returns), plus the current partial candle (finality-ineligible).
  const price = (j: number): number => (j === 0 ? 1.092727 : j === 1 ? 1.0609 : j === 2 ? 1.03 : 1.0);
  const ohlcv: Array<[number, number | null, number | null, number | null, number | null, number | null]> = [];
  for (let j = 97; j >= 0; j--) {
    ohlcv.push([tickSec - 2 * STEP_S - j * STEP_S, 1, 1, 1, price(j), 100]);
  }
  ohlcv.push([tickSec - STEP_S, 1, 1, 1, 1.1, 100]);

  const tradeWire = (
    index: number,
    timestamp: string,
    overrides: { isAnomalous?: boolean; volume?: string } = {},
  ): Record<string, unknown> => ({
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
  });

  // The walk fetches padded windows: moveStart(tick−15m)−300s →
  // moveEnd(tick−15m)+300s, and tick−30m−300s → tick+300s for the baseline.
  const trades = {
    data: [
      tradeWire(1, iso(tickMs - 3_900_000 - 180_000)),
      tradeWire(2, iso(tickMs - 2_400_000), { isAnomalous: true }),
      tradeWire(3, iso(tickMs - 1_380_000)),
      tradeWire(4, iso(tickMs - 660_000), { volume: '40.0' }),
    ],
    meta: { next_cursor: null },
  };

  const substituted = (template: string, address: string): string =>
    template.replace('{mint}', address).replace('{pool}', address);
  const moveTradesPath = cgPath(
    substituted('/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300', POOL),
    {
      from: String(tickSec - 3_900_000),
      to: String(tickSec - 900_000 + 300_000),
    },
  );
  const quietTradesPath = cgPath(
    substituted('/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300', POOL),
    {
      from: String(tickSec - 30 * 60_000 - 300_000),
      to: String(tickSec + 300_000),
    },
  );

  const cg = {
    responses: [
      { path: cgPath('/coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full'), body: markets },
      { path: cgPath('/coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false'), body: coinDetail },
      { path: cgPath(substituted('/onchain/networks/solana/tokens/{mint}/info', MINT)), body: tokenInfo },
      { path: cgPath(substituted('/onchain/networks/solana/tokens/{mint}/pools', MINT), { include: 'base_token,quote_token,dex', page: '1' }), body: tokenPools },
      { path: cgPath(substituted('/onchain/networks/solana/pools/{pool}', POOL), { include: 'base_token,quote_token,dex', include_composition: 'true' }), body: poolDetail },
      { path: cgPath(substituted('/onchain/networks/solana/pools/{pool}/ohlcv/minute', POOL), { aggregate: '15', include_empty_intervals: 'true', limit: '99', currency: 'usd' }), body: { data: { id: `solana_${POOL}`, type: 'pool', attributes: { ohlcv_list: ohlcv } } } },
      { path: moveTradesPath, body: trades },
      { path: quietTradesPath, body: trades },
      { path: cgPath('/coins/categories'), body: categories },
      { path: cgPath('/global'), body: global },
      { path: cgPath('/search/trending?show_max=coins'), body: trending },
      { path: cgPath('/coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000'), body: movers },
      { path: cgPath('/news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20'), body: news },
      { path: cgPath('/insights?coin_id=jupiter-exchange-solana&page=1&per_page=20'), body: insights },
    ],
  };

  const rpc = {
    responses: {
      getSlot: [{ result: SLOT }],
      getMultipleAccounts: [
        { result: withContext([acctRow(FX_POOL)]) },
        { result: withContext([acctRow(FX_VAULT_X), acctRow(FX_VAULT_Y)]) },
      ],
      getAccountInfo: [{ result: withContext(acctRow(FX_JUP)) }],
      getTokenSupply: [{ result: withContext({ amount: JUP_SUPPLY_RAW, decimals: 6, uiAmount: null }) }],
    },
  };

  const narration = {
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

  return { cg, rpc, narration };
}

/** Writes the three seam files for one happy-path run at `tickMs`. */
export async function writeTickFixtures(dir: string, tickMs: number): Promise<void> {
  const script = tickFixtureScript(tickMs, Date.now());
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, CG_FIXTURE_FILE), JSON.stringify(script.cg));
  await writeFile(join(dir, RPC_FIXTURE_FILE), JSON.stringify(script.rpc));
  await writeFile(join(dir, NARRATION_FIXTURE_FILE), JSON.stringify(script.narration));
}

/** Exposed for assertions on recorded trade volumes (vault balance cross-checks). */
export const FIXTURE_VAULT_AMOUNTS = {
  x: vaultAmount(FX_VAULT_X),
  y: vaultAmount(FX_VAULT_Y),
};
