/**
 * CoinGecko endpoint registry (Task 25, SPEC-BE §13).
 *
 * - The registry is the §13 allowlist: exactly the 15 endpoint keys, paths and
 *   pinned query fragments verbatim (the OHLCV aggregate/include_empty/limit
 *   pins, the trades cursor-pagination form with `per_page=300`), and the
 *   plan tier §13 documents per endpoint. `fetchAcquisition` resolves the
 *   `{mint}` / `{pool}` path segments from params — reserved keys never reach
 *   the query string.
 * - Schemas pin the G6-frozen field matrix plus the vendor-documented domains
 *   (trades rows: `type: 'trade'`, `kind: buy|sell`, ISO `block_timestamp`;
 *   `/coins/categories` nullable aggregate trio; pool composition balances as
 *   optional strings). Unconsumed provider fields are ignored, never guessed
 *   at — a shape mismatch is an `INVALID_SCHEMA` acquisition failure (§13),
 *   not a prompt to re-interpret.
 * - `CG_SCHEMA_VERSION` versions the frozen shapes; `fetchAcquisition` sets it
 *   on every schema-valid acquisition. Bump it when the pinned shapes change.
 * - `MAX_RUN_ACQUISITIONS` is the §13 quota discipline (≤18 requests/run incl.
 *   `/key`); acquisition rows are the unit of count, so failed calls count
 *   toward the budget too.
 */

import { z } from 'zod';

import type { Acquisition } from '../entities';
import type { CgCallBody, CgClient } from './client';

export type EndpointKey =
  | 'key'
  | 'markets'
  | 'coinDetail'
  | 'tokenInfo'
  | 'tokenPools'
  | 'poolDetail'
  | 'poolOhlcv'
  | 'marketChart'
  | 'categories'
  | 'global'
  | 'trending'
  | 'topGainersLosers'
  | 'news'
  | 'insights'
  | 'poolTrades';

export type PlanTier = 'all' | 'analyst';

export interface EndpointSpec {
  path: string;
  schema: z.ZodType;
  planTier: PlanTier;
}

export const CG_SCHEMA_VERSION = '1';

export const MAX_RUN_ACQUISITIONS = 18;

const MarketsSchema = z.array(
  z.object({
    id: z.string(),
    current_price: z.number(),
    price_change_percentage_1h_in_currency: z.number(),
    price_change_percentage_24h_in_currency: z.number(),
    total_volume: z.number(),
    last_updated: z.string(),
  }),
);

const CoinDetailSchema = z.object({
  id: z.string(),
  categories: z.array(z.string()),
  asset_platform_id: z.string().nullable(),
  platforms: z.record(z.string(), z.string()),
});

const TokenInfoSchema = z.object({
  data: z.object({
    id: z.string(),
    type: z.literal('token'),
    attributes: z.object({
      address: z.string(),
      name: z.string(),
      symbol: z.string(),
      decimals: z.number().int(),
      coingecko_coin_id: z.string().nullable(),
    }),
  }),
});

const IncludedResource = z.object({
  id: z.string(),
  type: z.string(),
  attributes: z.record(z.string(), z.unknown()),
});

const TokenPoolsSchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.literal('pool'),
      attributes: z.object({ address: z.string() }),
    }),
  ),
  included: z.array(IncludedResource).optional(),
});

const PoolDetailSchema = z.object({
  data: z.object({
    id: z.string(),
    type: z.literal('pool'),
    attributes: z.object({
      address: z.string(),
      reserve_in_usd: z.string(),
      volume_usd: z.record(z.string(), z.string()),
      transactions: z.record(z.string(), z.record(z.string(), z.number())),
      price_change_percentage: z.record(z.string(), z.string().nullable()),
      // Present only with include_composition=true (§13: retain composition
      // only when present).
      base_token_balance: z.string().optional(),
      quote_token_balance: z.string().optional(),
    }),
    relationships: z.record(z.string(), z.unknown()).optional(),
  }),
  included: z.array(IncludedResource).optional(),
});

const OhlcvValue = z.number().nullable();

const PoolOhlcvSchema = z.object({
  data: z.object({
    id: z.string(),
    type: z.string(),
    attributes: z.object({
      ohlcv_list: z.array(
        z.tuple([z.number(), OhlcvValue, OhlcvValue, OhlcvValue, OhlcvValue, OhlcvValue]),
      ),
    }),
  }),
  meta: z.record(z.string(), z.unknown()).optional(),
});

const ChartPair = z.tuple([z.number(), z.number()]);

const MarketChartSchema = z.object({
  prices: z.array(ChartPair),
  market_caps: z.array(ChartPair),
  total_volumes: z.array(ChartPair),
});

const CategoriesSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    // Nullable across large parts of the live catalogue (G6 review).
    market_cap: z.number().nullable(),
    volume_24h: z.number().nullable(),
    market_cap_change_24h: z.number().nullable(),
  }),
);

const GlobalSchema = z.object({
  data: z.object({
    market_cap_change_percentage_24h_usd: z.number(),
    volume_change_percentage_24h_usd: z.number(),
    updated_at: z.number(),
  }),
});

const TrendingSchema = z.object({
  coins: z.array(
    z.object({
      id: z.string(),
      coin_id: z.number(),
      name: z.string(),
      symbol: z.string(),
      slug: z.string(),
      market_cap_rank: z.number().nullable(),
      thumb: z.string(),
      small: z.string(),
      large: z.string(),
      price_btc: z.number(),
      score: z.number(),
      data: z.record(z.string(), z.unknown()),
    }),
  ),
});

const GainersLosersItem = z.object({
  id: z.string(),
  symbol: z.string(),
  name: z.string(),
  image: z.string(),
  market_cap_rank: z.number().int().nullable(),
  usd: z.number(),
  usd_24h_vol: z.number(),
  usd_24h_change: z.number().nullable(),
});

const TopGainersLosersSchema = z.object({
  top_gainers: z.array(GainersLosersItem),
  top_losers: z.array(GainersLosersItem),
});

const NewsSchema = z.array(
  z.object({
    title: z.string(),
    url: z.string(),
    posted_at: z.iso.datetime(),
    source_name: z.string(),
    related_coin_ids: z.array(z.string()),
  }),
);

const InsightsSchema = z.array(
  z.object({
    title: z.string(),
    description: z.string(),
    related_coin_ids: z.array(z.string()),
    posted_at: z.iso.datetime(),
  }),
);

const KeyUsageSchema = z.object({
  plan: z.string(),
  rate_limit_request_per_minute: z.number().int(),
  monthly_call_credit: z.number().int(),
  current_total_monthly_calls: z.number().int(),
  current_remaining_monthly_calls: z.number().int(),
  api_key_rate_limit_request_per_minute: z.number().int(),
  api_key_monthly_call_credit: z.number().int(),
  api_key_current_total_monthly_calls: z.number().int(),
});

export const TRADES_RESPONSE_SCHEMA = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.literal('trade'),
      attributes: z.object({
        tx_hash: z.string(),
        block_timestamp: z.iso.datetime(),
        kind: z.enum(['buy', 'sell']),
        volume_in_usd: z.string(),
        is_anomalous: z.boolean(),
      }),
    }),
  ),
  // The terminal wire form is unobserved (T6): meta absent, meta present
  // without next_cursor, and a null next_cursor are all cursor-exhausted.
  meta: z.object({ next_cursor: z.string().nullable().optional() }).optional(),
});

export type TradesResponse = z.infer<typeof TRADES_RESPONSE_SCHEMA>;

export type CategoryRow = z.infer<typeof CategoriesSchema>[number];

export const ENDPOINT_REGISTRY: Record<EndpointKey, EndpointSpec> = {
  key: { path: '/key', schema: KeyUsageSchema, planTier: 'all' },
  markets: {
    path: '/coins/markets?vs_currency=usd&ids=jupiter-exchange-solana&price_change_percentage=1h,24h&precision=full',
    schema: MarketsSchema,
    planTier: 'all',
  },
  coinDetail: {
    path: '/coins/jupiter-exchange-solana?localization=false&tickers=false&market_data=false&sparkline=false',
    schema: CoinDetailSchema,
    planTier: 'all',
  },
  tokenInfo: {
    path: '/onchain/networks/solana/tokens/{mint}/info',
    schema: TokenInfoSchema,
    planTier: 'all',
  },
  tokenPools: {
    path: '/onchain/networks/solana/tokens/{mint}/pools?include=base_token,quote_token,dex&page=1',
    schema: TokenPoolsSchema,
    planTier: 'all',
  },
  poolDetail: {
    path: '/onchain/networks/solana/pools/{pool}?include=base_token,quote_token,dex&include_composition=true',
    schema: PoolDetailSchema,
    planTier: 'all',
  },
  poolOhlcv: {
    path: '/onchain/networks/solana/pools/{pool}/ohlcv/minute?aggregate=15&include_empty_intervals=true&limit=99&currency=usd',
    schema: PoolOhlcvSchema,
    planTier: 'all',
  },
  marketChart: {
    path: '/coins/jupiter-exchange-solana/market_chart/range?vs_currency=usd',
    schema: MarketChartSchema,
    planTier: 'all',
  },
  categories: { path: '/coins/categories', schema: CategoriesSchema, planTier: 'all' },
  global: { path: '/global', schema: GlobalSchema, planTier: 'all' },
  trending: { path: '/search/trending?show_max=coins', schema: TrendingSchema, planTier: 'all' },
  topGainersLosers: {
    path: '/coins/top_gainers_losers?vs_currency=usd&duration=24h&price_change_percentage=24h&top_coins=1000',
    schema: TopGainersLosersSchema,
    planTier: 'analyst',
  },
  news: {
    path: '/news?coin_id=jupiter-exchange-solana&type=news&page=1&per_page=20',
    schema: NewsSchema,
    planTier: 'analyst',
  },
  insights: {
    path: '/insights?coin_id=jupiter-exchange-solana&page=1&per_page=20',
    schema: InsightsSchema,
    planTier: 'analyst',
  },
  poolTrades: {
    path: '/onchain/networks/solana/pools/{pool}/trades/range?include_anomalous=true&per_page=300',
    schema: TRADES_RESPONSE_SCHEMA,
    planTier: 'analyst',
  },
};

export type CallParams = Record<string, string | number | boolean | null>;

/** Fetch outcome: the acquisition plus the raw body when the call kept one. */
export interface CgFetch {
  acquisition: Acquisition;
  body: CgCallBody | null;
}

/** Schema drift on a 2xx body: the recorded acquisition is `INVALID_SCHEMA`. */
export class AcquisitionError extends Error {
  readonly acquisition: Acquisition;
  readonly rawBytes: Uint8Array | undefined;

  constructor(key: EndpointKey, acquisition: Acquisition, rawBytes?: Uint8Array) {
    super(`INVALID_SCHEMA for ${key}`);
    this.name = 'AcquisitionError';
    this.acquisition = acquisition;
    this.rawBytes = rawBytes;
  }
}

const PATH_SEGMENT = /\{(\w+)\}/g;

/**
 * Substitutes `{mint}` / `{pool}` segments from params and drops those
 * reserved keys from the query. A template segment without a param is a
 * caller bug and throws before any acquisition exists.
 */
function resolveCall(
  template: string,
  params: CallParams,
): { path: string; query: CallParams } {
  const query: CallParams = {};
  for (const [name, value] of Object.entries(params)) {
    if (name !== 'mint' && name !== 'pool') query[name] = value;
  }
  const path = template.replace(PATH_SEGMENT, (segment, name: string) => {
    const value = params[name];
    if (value === undefined || value === null || value === '') {
      throw new TypeError(`CoinGecko endpoint ${segment} requires a ${name} param`);
    }
    return String(value);
  });
  return { path, query };
}

/**
 * Fetches one allowlisted endpoint through the transport, validates the 2xx
 * body against the registry schema and stamps `schema_version` on success. A
 * provider failure (no body) passes through untouched; a shape mismatch
 * throws `AcquisitionError` carrying the `INVALID_SCHEMA` acquisition and the
 * raw bytes, so the caller can still record the call (FR-03).
 */
export async function fetchAcquisition(
  client: CgClient,
  key: EndpointKey,
  params: CallParams = {},
): Promise<CgFetch> {
  const entry = ENDPOINT_REGISTRY[key];
  const { path, query } = resolveCall(entry.path, params);
  const call = await client.request(path, query);
  const { acquisition, body } = call;
  if (body === null) return { acquisition, body: null };
  if (!entry.schema.safeParse(body.parsed).success) {
    throw new AcquisitionError(
      key,
      { ...acquisition, schema_version: null, missing_reason: 'INVALID_SCHEMA' },
      body.bytes,
    );
  }
  return { acquisition: { ...acquisition, schema_version: CG_SCHEMA_VERSION }, body };
}

export interface CategorySlug {
  readonly category: string;
  readonly categoryId: string | null;
}

/** Indexes `/coins/categories` rows by display name (coin detail lists names). */
export function categorySlugIndex(rows: CategoryRow[]): Record<string, string> {
  return Object.fromEntries(rows.map((row) => [row.name, row.id]));
}

/**
 * Maps coin-detail category names into `/coins/categories` ids (§13 slug
 * mapping). A name outside the returned catalogue stays null — recorded as
 * unmapped, never guessed.
 */
export function mapCoinCategories(
  index: Record<string, string>,
  names: readonly string[],
): CategorySlug[] {
  return names.map((category) => ({ category, categoryId: index[category] ?? null }));
}
