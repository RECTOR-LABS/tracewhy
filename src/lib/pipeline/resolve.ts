/**
 * Identity resolution (Task 36; SPEC-BE §4 Resolve, §10 Identity, §20).
 *
 * `resolveIdentity` compares the CoinGecko-side identity acquisitions against
 * the pre-registered target with exact equality only — identity is never
 * inferred from symbol, name, market-cap rank, GT Verified badges, or the
 * first search result (§9). Coin/mint/platform disagreement resolves
 * `IDENTITY_MISMATCH`; a provider-side missing pool or another DEX family
 * resolves `POOL_UNSUPPORTED`. The run cycle records every compared pair in
 * the `IdentityResolution` checks (published in the manifest), so an
 * unresolved run shows expected versus observed values.
 *
 * Caller contract: the run cycle passes exactly one acquisition per identity
 * endpoint (coin detail, token info, token pools), each carrying a validated
 * 2xx body. The §15 `Acquisition` record deliberately carries no body bytes
 * (raw bodies are content-addressed separately), so the compared provider
 * values travel beside each record — the `acquisition`/`parsed` pair
 * `fetchAcquisition` returns. Bodies are schema-parsed here (the boundary
 * this module owns), so every compared field is a typed read.
 */

import { z } from 'zod';

import { IdentityResolutionSchema, type Acquisition, type IdentityResolution } from '../entities';
import { QUOTE_MINT } from '../solana/verifier';
import type { TargetConfig } from '../../config/target';
import type { CgFetch } from '../coingecko/endpoints';

/** One identity acquisition: the §15 record plus its validated parsed body. */
export type IdentityAcquisition = CgFetch;

export type ResolveResult =
  | { ok: true; resolution: IdentityResolution }
  | { ok: false; code: 'IDENTITY_MISMATCH' | 'POOL_UNSUPPORTED'; detail: string; resolution: IdentityResolution };

/** G3 pin: the CoinGecko data-layer dex id for the `meteora_dlmm` family. */
const EXPECTED_DEX_ID = 'meteora';

const CoinDetailBodySchema = z.object({
  id: z.string(),
  categories: z.array(z.string()),
  asset_platform_id: z.string().nullable(),
  platforms: z.record(z.string(), z.string()),
});

const TokenInfoBodySchema = z.object({
  data: z.object({
    id: z.string(),
    attributes: z.object({
      address: z.string(),
      coingecko_coin_id: z.string().nullable(),
    }),
  }),
});

const RelationshipDataSchema = z.object({ data: z.object({ id: z.string() }).optional() }).optional();

const TokenPoolsBodySchema = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      attributes: z.object({ address: z.string() }),
      relationships: z
        .object({
          dex: RelationshipDataSchema,
          base_token: RelationshipDataSchema,
          quote_token: RelationshipDataSchema,
        })
        .optional(),
    }),
  ),
  included: z
    .array(z.object({ id: z.string(), type: z.string(), attributes: z.record(z.string(), z.unknown()) }))
    .optional(),
});

type IdentityBodies = {
  coinDetail: z.infer<typeof CoinDetailBodySchema>;
  tokenInfo: z.infer<typeof TokenInfoBodySchema>;
  tokenPools: z.infer<typeof TokenPoolsBodySchema>;
};

function bodiesOf(acquisitions: readonly IdentityAcquisition[]): IdentityBodies {
  const parsed = <S extends z.ZodType>(
    match: (endpoint: string) => boolean,
    schema: S,
  ): { acquisition: Acquisition; body: z.infer<S> } => {
    const found = acquisitions.find((candidate) => match(candidate.acquisition.endpoint_template.split('?')[0] ?? ''));
    if (found === undefined || found.body === null) {
      throw new TypeError(
        'resolveIdentity requires one acquisition per identity endpoint, each with a validated 2xx body',
      );
    }
    return { acquisition: found.acquisition, body: schema.parse(found.body.parsed) };
  };
  const coinDetail = parsed((endpoint) => endpoint === '/coins/jupiter-exchange-solana', CoinDetailBodySchema);
  const tokenInfo = parsed(
    (endpoint) => endpoint.startsWith('/onchain/networks/solana/tokens/') && endpoint.endsWith('/info'),
    TokenInfoBodySchema,
  );
  const tokenPools = parsed(
    (endpoint) => endpoint.startsWith('/onchain/networks/solana/tokens/') && endpoint.endsWith('/pools'),
    TokenPoolsBodySchema,
  );
  return { coinDetail: coinDetail.body, tokenInfo: tokenInfo.body, tokenPools: tokenPools.body };
}

interface PoolRow {
  address: string;
  dexId: string | null;
  baseTokenAddress: string | null;
  quoteTokenAddress: string | null;
}

/** Narrows an open-ended included-resource attributes record to its address. */
function includedAddressOf(
  included: ReadonlyArray<{ id: string; attributes: Record<string, unknown> }>,
  resourceId: string | undefined,
): string | null {
  if (resourceId === undefined) return null;
  const address = included.find((entry) => entry.id === resourceId)?.attributes['address'];
  return typeof address === 'string' ? address : null;
}

function poolRowOf(body: IdentityBodies['tokenPools']): PoolRow | null {
  const included = body.included ?? [];
  for (const row of body.data) {
    return {
      address: row.attributes.address,
      dexId: row.relationships?.dex?.data?.id ?? null,
      baseTokenAddress: includedAddressOf(included, row.relationships?.base_token?.data?.id),
      quoteTokenAddress: includedAddressOf(included, row.relationships?.quote_token?.data?.id),
    };
  }
  return null;
}

/**
 * The §4 Resolve comparison. Every check is exact equality against the
 * pre-registered config — a single disagreement fails the run, and a
 * disagreement anywhere in the coin/mint/platform layer outranks a pool-side
 * failure (§6: `IDENTITY_MISMATCH` before `POOL_UNSUPPORTED`).
 */
export function resolveIdentity(acquisitions: IdentityAcquisition[], config: TargetConfig): ResolveResult {
  const bodies = bodiesOf(acquisitions);
  const { coinDetail, tokenInfo, tokenPools } = bodies;
  const platformMint = coinDetail.platforms['solana'];
  const pool = poolRowOf(tokenPools);
  const tokenInfoCoinId = tokenInfo.data.attributes.coingecko_coin_id;

  const checks: IdentityResolution['checks'] = [
    {
      name: 'coin_detail_id',
      expected: config.coin_id,
      observed: coinDetail.id,
      pass: coinDetail.id === config.coin_id,
    },
    {
      name: 'asset_platform_id',
      expected: config.network,
      observed: coinDetail.asset_platform_id ?? 'absent',
      pass: coinDetail.asset_platform_id === config.network,
    },
    {
      name: 'platforms_solana_mint',
      expected: config.mint,
      observed: platformMint ?? 'absent',
      pass: platformMint === config.mint,
    },
    {
      name: 'token_info_address',
      expected: config.mint,
      observed: tokenInfo.data.attributes.address,
      pass: tokenInfo.data.attributes.address === config.mint,
    },
    {
      // Onchain token metadata is unvetted (§13): an absent coin id is
      // disclosed absence, a present disagreement is identity evidence.
      name: 'token_info_coin_id',
      expected: config.coin_id,
      observed: tokenInfoCoinId ?? 'absent',
      pass: tokenInfoCoinId === null || tokenInfoCoinId === config.coin_id,
    },
    {
      name: 'pool_listed_on_network',
      expected: config.pool,
      observed: pool?.address ?? 'absent',
      pass: pool !== null && pool.address === config.pool,
    },
    {
      name: 'pool_dex_id',
      expected: EXPECTED_DEX_ID,
      observed: pool?.dexId ?? 'absent',
      pass: pool !== null && pool.dexId === EXPECTED_DEX_ID,
    },
    {
      name: 'pool_base_quote_mints',
      expected: `${config.mint}+${QUOTE_MINT}`,
      observed: `${pool?.baseTokenAddress ?? 'absent'}+${pool?.quoteTokenAddress ?? 'absent'}`,
      pass:
        pool !== null &&
        ((pool.baseTokenAddress === config.mint && pool.quoteTokenAddress === QUOTE_MINT) ||
          (pool.baseTokenAddress === QUOTE_MINT && pool.quoteTokenAddress === config.mint)),
    },
  ];

  const resolution: IdentityResolution = IdentityResolutionSchema.parse({
    coinId: config.coin_id,
    mint: config.mint,
    network: config.network,
    pool: config.pool,
    dexFamily: config.dex_family,
    checks,
    sourceCallIds: acquisitions.map((acquisition) => acquisition.acquisition.call_id),
  });

  const identityFailures = checks.slice(0, 5).filter((check) => !check.pass);
  const poolFailures = checks.slice(5).filter((check) => !check.pass);
  const detail = (failures: IdentityResolution['checks']): string =>
    failures.map((check) => `${check.name}: expected ${check.expected}, observed ${check.observed}`).join('; ');

  if (identityFailures.length > 0) {
    return { ok: false, code: 'IDENTITY_MISMATCH', detail: detail(identityFailures), resolution };
  }
  if (poolFailures.length > 0) {
    return { ok: false, code: 'POOL_UNSUPPORTED', detail: detail(poolFailures), resolution };
  }
  return { ok: true, resolution };
}
