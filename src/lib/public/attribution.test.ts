/* Attribution data-layer tests (Tasks 52→53 seam): `rowAttribution` resolves
 * the FR-24 block rule — non-derived rows take their own class block,
 * derived rows resolve transitively through derivation_input_fact_ids with a
 * cycle guard, chain-cited rows (the `chain_*` evidence records ChainFacts
 * renders) land in the RPC block — and `attributionFor` composes the
 * solana_rpc meta form in the data layer (em-dash ruling). Moved here from
 * the retired FactTable interim resolver. */

import { describe, expect, it } from 'vitest';

import type { Manifest, Observation } from '../entities';
import { attributionFor, rowAttribution } from './attribution';

const ATTRIBUTION = {
  coingecko_market: 'Market figures derived from CoinGecko OHLCV via the /range endpoint.',
  geckoterminal: 'Pool and token figures derived from GeckoTerminal pool OHLCV.',
  solana_rpc: 'Onchain figures read directly from Solana RPC (getAccountInfo, finalized).',
};

const manifest = { attributions: ATTRIBUTION } as Manifest;

const obs = (over: Partial<Observation> & Pick<Observation, 'fact_id' | 'class' | 'subject' | 'value'>): Observation => ({
  run_id: 'run-1',
  unit: '',
  as_of: '2026-12-08T12:00:00Z',
  source_call_ids: ['call-1'],
  provisional: false,
  stale: false,
  truncated: false,
  ...over,
});

const CHAIN_FACT_IDS = new Set(['chain_pool_account', 'chain_reserve_base', 'chain_reserve_quote']);

const observations: Observation[] = [
  obs({ fact_id: 'F-001', class: 'MARKET_OBSERVATION', subject: 'SOL price', value: '123.4567', unit: 'USD' }),
  obs({ fact_id: 'F-002', class: 'POOL_OBSERVATION', subject: 'pool reserve base', value: '987654.321', unit: 'tokens' }),
  obs({ fact_id: 'F-005', class: 'CHAIN_OBSERVATION', subject: 'pool base reserve', value: '987654321', unit: 'tokens' }),
  obs({
    fact_id: 'F-003',
    class: 'DERIVED_OBSERVATION',
    subject: 'price change over window',
    value: '-3.21',
    unit: '%',
    derivation_formula: '(end - start) / start * 100',
    derivation_input_fact_ids: ['F-001', 'F-004'],
  }),
  obs({ fact_id: 'F-004', class: 'MARKET_OBSERVATION', subject: 'SOL price at window start', value: '127.5500', unit: 'USD' }),
  obs({
    fact_id: 'F-006',
    class: 'DERIVED_OBSERVATION',
    subject: 'reserve change',
    value: '1.5',
    unit: '%',
    derivation_formula: '(now - prior) / prior * 100',
    derivation_input_fact_ids: ['F-002'],
  }),
  obs({
    fact_id: 'pool:reserve_ratio',
    class: 'DERIVED_OBSERVATION',
    subject: 'pool reserve ratio',
    value: '1.2345',
    unit: '',
    derivation_formula: 'base / quote',
    derivation_input_fact_ids: ['chain_pool_account', 'chain_reserve_base', 'chain_reserve_quote'],
  }),
  obs({
    fact_id: 'pool:reserve_ratio_change_pct',
    class: 'DERIVED_OBSERVATION',
    subject: 'pool reserve ratio change',
    value: '0.8',
    unit: '%',
    derivation_formula: '(now - prior) / prior * 100',
    derivation_input_fact_ids: ['pool:reserve_ratio'],
  }),
];

const attrOf = (factId: string): string => {
  const observation = observations.find((o) => o.fact_id === factId);
  if (observation === undefined) throw new Error(`unknown fixture ${factId}`);
  return rowAttribution(manifest, observations, observation, CHAIN_FACT_IDS);
};

describe('rowAttribution — the FR-24 block rule at the data layer', () => {
  it('non-derived rows take their own class block', () => {
    expect(attrOf('F-001')).toBe(ATTRIBUTION.coingecko_market);
    expect(attrOf('F-002')).toBe(ATTRIBUTION.geckoterminal);
    expect(attrOf('F-005')).toBe(ATTRIBUTION.solana_rpc);
  });

  it('derived rows resolve transitively to their strongest input provenance', () => {
    expect(attrOf('F-003')).toBe(ATTRIBUTION.coingecko_market);
    expect(attrOf('F-006')).toBe(ATTRIBUTION.geckoterminal);
  });

  it('chain-cited derived rows are RPC facts, not CoinGecko facts (FR-24)', () => {
    expect(attrOf('pool:reserve_ratio')).toBe(ATTRIBUTION.solana_rpc);
    expect(attrOf('pool:reserve_ratio')).not.toBe(ATTRIBUTION.coingecko_market);
  });

  it('transitively chain-cited derived rows stay in the RPC block', () => {
    // change-pct cites the DERIVED ratio row, which is itself chain-cited.
    expect(attrOf('pool:reserve_ratio_change_pct')).toBe(ATTRIBUTION.solana_rpc);
    expect(attrOf('pool:reserve_ratio_change_pct')).not.toBe(ATTRIBUTION.coingecko_market);
  });

  it('derivation cycles terminate (seen-set guard)', () => {
    const cyclic: Observation[] = [
      obs({ fact_id: 'A', class: 'DERIVED_OBSERVATION', subject: 'a', value: '1', derivation_input_fact_ids: ['B'] }),
      obs({ fact_id: 'B', class: 'DERIVED_OBSERVATION', subject: 'b', value: '2', derivation_input_fact_ids: ['A'] }),
    ];
    const a = cyclic[0]!;
    expect(rowAttribution(manifest, cyclic, a, CHAIN_FACT_IDS)).toBe(ATTRIBUTION.coingecko_market);
  });
});

describe('attributionFor — manifest strings, solana_rpc meta form', () => {
  it('returns the manifest string verbatim without meta', () => {
    expect(attributionFor(manifest, 'solana_rpc')).toBe(ATTRIBUTION.solana_rpc);
  });

  it('appends provider and context slot in a stable order (em-dash ruling)', () => {
    expect(attributionFor(manifest, 'solana_rpc', { provider: 'Helius', contextSlot: 424242 })).toBe(
      `${ATTRIBUTION.solana_rpc} — provider Helius, context_slot 424242`,
    );
    expect(attributionFor(manifest, 'solana_rpc', { contextSlot: 7 })).toBe(
      `${ATTRIBUTION.solana_rpc} — context_slot 7`,
    );
  });
});
