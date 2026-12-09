/* Component tests for the evidence body (Task 50): the fact table keeps the
 * byte-exact decimal contract (every rendered numeric carries a data-fact-id
 * that exists in the input graph and renders the graph's decimal string
 * verbatim), derived rows disclose formula + input fact IDs, flags render as
 * chips, chain facts carry method/provider/context slot, the coverage panel
 * names forbidden hypotheses when trades were truncated, the acquisition log
 * shows lag pass/fail per field group, and attribution strings appear only
 * from props. Rendered through the Astro container API (zero-JS register). */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import type {
  Acquisition,
  ChainEvidence,
  FreshnessAssessment,
  MissingDataRecord,
  MoveInterval,
  Observation,
  TradeCoverage,
} from '../../lib/entities';

import AcquisitionLog from './AcquisitionLog.astro';
import ChainFacts from './ChainFacts.astro';
import CitationChip from './CitationChip.astro';
import CoveragePanel from './CoveragePanel.astro';
import FactTable from './FactTable.astro';
import MissingDataChips from './MissingDataChips.astro';

/** Container + render helper (created once per suite run). */
const container = await AstroContainer.create();

/** Renders a component to HTML with the given props. */
async function render(component: unknown, props: Record<string, unknown>): Promise<string> {
  return container.renderToString(component as never, { props });
}

/** Reads a component's source (for the attribution-props-only test). */
const source = (name: string): string =>
  readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');

const ATTRIBUTION = {
  coingecko_market: 'Market figures derived from CoinGecko OHLCV via the /range endpoint.',
  geckoterminal: 'Pool and token figures derived from GeckoTerminal pool OHLCV.',
  solana_rpc: 'Onchain figures read directly from Solana RPC (getAccountInfo, finalized).',
};

/**
 * The per-row attribution map the run page resolves via the data layer
 * (`rowAttribution`, Task 52's seam). Block assignments mirror that layer's
 * FR-24 ruling so the rendered-output assertions keep their teeth; the
 * resolution itself is asserted in src/lib/public/attribution.test.ts.
 */
const ROW_ATTRIBUTION: Record<string, string> = {
  'F-001': ATTRIBUTION.coingecko_market,
  'F-002': ATTRIBUTION.geckoterminal,
  'F-003': ATTRIBUTION.coingecko_market,
  'F-004': ATTRIBUTION.coingecko_market,
  'F-005': ATTRIBUTION.solana_rpc,
  'F-006': ATTRIBUTION.geckoterminal,
  'pool:reserve_ratio': ATTRIBUTION.solana_rpc,
  'pool:reserve_ratio_change_pct': ATTRIBUTION.solana_rpc,
};

const renderFactTable = async (rows: Observation[]): Promise<string> =>
  render(FactTable, {
    observations: rows,
    attributionByFactId: Object.fromEntries(
      rows.map((o) => [o.fact_id, ROW_ATTRIBUTION[o.fact_id] ?? ATTRIBUTION.coingecko_market]),
    ),
  });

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

describe('FactTable — byte-exact numeric rendering', () => {
  const observations: Observation[] = [
    obs({ fact_id: 'F-001', class: 'MARKET_OBSERVATION', subject: 'SOL price', value: '123.4567', unit: 'USD' }),
    obs({ fact_id: 'F-002', class: 'POOL_OBSERVATION', subject: 'pool reserve base', value: '987654.321', unit: 'tokens' }),
    obs({
      fact_id: 'F-003',
      class: 'DERIVED_OBSERVATION',
      subject: 'price change over window',
      value: '-3.21',
      unit: '%',
      window_start: '2026-12-08T11:45:00Z',
      window_end: '2026-12-08T12:00:00Z',
      derivation_formula: '(end - start) / start * 100',
      derivation_input_fact_ids: ['F-001', 'F-004'],
      provisional: true,
      truncated: true,
    }),
    obs({
      fact_id: 'F-004',
      class: 'MARKET_OBSERVATION',
      subject: 'SOL price at window start',
      value: '127.5500',
      unit: 'USD',
    }),
    obs({ fact_id: 'F-005', class: 'CHAIN_OBSERVATION', subject: 'pool base reserve', value: '987654321', unit: 'tokens' }),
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

  it('every rendered numeric carries a data-fact-id from the graph and equals it byte-for-byte', async () => {
    const html = await renderFactTable(observations);
    const ids = [...html.matchAll(/data-fact-id="([^"]+)"/g)].map((m) => m[1]!);
    const graphIds = new Set(observations.map((o) => o.fact_id));
    // Reverse direction: every id the component emits exists in the input graph.
    for (const id of ids) expect(graphIds.has(id)).toBe(true);
    for (const o of observations) {
      expect(ids).toContain(o.fact_id);
      // The rendered string equals the graph's decimal string byte-for-byte.
      expect(html).toContain(`>${o.value}<`);
    }
  });

  it('each row shows class badge, subject, unit, window and as_of', async () => {
    const html = await renderFactTable(observations);
    expect(html).toContain('SOL price');
    expect(html).toContain('USD');
    expect(html).toContain('2026-12-08T11:45:00Z');
    expect(html).toContain('2026-12-08T12:00:00Z');
    expect(html).toContain('2026-12-08T12:00:00Z');
    expect(html).toContain('market observation');
    expect(html).toContain('title="MARKET_OBSERVATION"');
    expect(html).toContain('title="DERIVED_OBSERVATION"');
  });

  it('fact-class badges render reader labels with the code in title', async () => {
    const html = await renderFactTable([
      obs({ fact_id: 'F-021', class: 'MARKET_OBSERVATION', subject: 'SOL price', value: '10.00' }),
      obs({ fact_id: 'F-022', class: 'NOT_A_REAL_CLASS' as unknown as Observation['class'], subject: 'unknown class', value: '1.00' }),
    ]);
    expect(html).toContain('market observation');
    expect(html).toContain('title="MARKET_OBSERVATION"');
    // Unknown free-strings render verbatim, never hidden.
    expect(html).toContain('NOT_A_REAL_CLASS');
  });

  it('derived rows print the formula and input fact IDs verbatim', async () => {
    const html = await renderFactTable(observations);
    expect(html).toContain('(end - start) / start * 100');
    expect(html).toContain('F-001');
    expect(html).toContain('F-004');
  });

  it('provisional, stale and truncated flags render as chips', async () => {
    const html = await render(FactTable, {
      observations: [
        obs({ fact_id: 'F-010', class: 'DERIVED_OBSERVATION', subject: 'x', value: '1.0', unit: '%', provisional: true, stale: true, truncated: true }),
      ],
      attributionByFactId: { 'F-010': ATTRIBUTION.coingecko_market },
    });
    expect(html).toContain('provisional');
    expect(html).toContain('stale');
    expect(html).toContain('truncated');
  });

  it('renders each attribution string beside its row, strictly from props', async () => {
    const html = await renderFactTable(observations);
    // CoinGecko-market beside market/derived-from-market rows (F-001…F-004).
    expect(html).toContain(ATTRIBUTION.coingecko_market);
    // GeckoTerminal beside pool rows (F-002) and derived-from-pool rows (F-006).
    expect(html).toContain(ATTRIBUTION.geckoterminal);
    // Solana-RPC beside chain rows (F-005), not the CoinGecko string.
    expect(html).toContain(ATTRIBUTION.solana_rpc);
    const rows = html.split('data-testid="fact-row"').slice(1);
    expect(rows[0]).toContain(ATTRIBUTION.coingecko_market);
    expect(rows[1]).toContain(ATTRIBUTION.geckoterminal);
    expect(rows[2]).toContain(ATTRIBUTION.coingecko_market);
    expect(rows[4]).toContain(ATTRIBUTION.solana_rpc);
    expect(rows[4]).not.toContain(ATTRIBUTION.coingecko_market);
    expect(rows[5]).toContain(ATTRIBUTION.geckoterminal);
    // Chain-cited derived rows are RPC facts, not CoinGecko facts (FR-24).
    expect(rows[6]).toContain(ATTRIBUTION.solana_rpc);
    expect(rows[6]).not.toContain(ATTRIBUTION.coingecko_market);
    // Transitive: change-pct cites the DERIVED ratio row, which is chain-cited.
    expect(rows[7]).toContain(ATTRIBUTION.solana_rpc);
    expect(rows[7]).not.toContain(ATTRIBUTION.coingecko_market);
  });

  it('numbers render in tabular-nums mono (register trait)', async () => {
    const html = await renderFactTable(observations);
    expect(html).toMatch(/tabular-nums/);
    expect(html).toMatch(/font-mono/);
  });
});

describe('CitationChip — closed summary reads a short source label; hash stays inside', () => {
  const fullHash = '3f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f90';
  it('the closed citation chip reads a short source label, not a raw hash', async () => {
    const html = await render(CitationChip, {
      factId: 'F-012',
      subject: 'pool reserve',
      endpoint: '/coins/solana/market_chart/range',
      rawHash: fullHash,
      rawHashShort: '3f9a…',
    });
    // aria-label keeps today's full accessible name, verbatim.
    expect(html).toContain('aria-label="fact F-012, pool reserve, raw hash 3f9a…"');
    expect(html).toContain('<details');
    expect(html).toContain('<summary');
    // Closed label: short source name, no hash, no mono fact id.
    expect(html).toContain('CoinGecko price series');
    const summary = html.slice(html.indexOf('<summary'), html.indexOf('</summary>'));
    expect(summary).not.toContain('raw hash');
    expect(summary).not.toContain('3f9a');
    // Full hash and endpoint stay inside the disclosure.
    expect(html).toContain(fullHash);
    expect(html).toContain('/coins/solana/market_chart/range');
    expect(html).toContain('<code');
    expect(html).toMatch(/font-sans[^>]*>\s*CoinGecko price series/);
  });
});

describe('MissingDataChips — §15 taxonomy chips and disclosures', () => {
  it('chips render reader labels with the raw §15 code only in title', async () => {
    const missing: MissingDataRecord[] = [{ code: 'STALE', subject: 'market 24h stats', detail: 'exceeded the freshness limit' }];
    const optional: MissingDataRecord[] = [
      { code: 'NOT_RETURNED', subject: 'attention context', detail: 'news feeds empty for the window' },
    ];
    const html = await render(MissingDataChips, { missing, optional });
    // Plain labels visible; codes demoted to title attributes.
    expect(html).toContain('not returned');
    expect(html).toContain('stale');
    expect(html).toContain('title="NOT_RETURNED"');
    expect(html).toContain('title="STALE"');
    expect(html).toContain('No contemporaneous source was found in the acquired feeds.');
  });

  it('renders liquidity-prior statuses as disclosure lines, not §15 chip codes', async () => {
    const html = await render(MissingDataChips, {
      missing: [] as MissingDataRecord[],
      disclosures: ['liquidity prior unavailable: no accepted prior run within the configured window'],
    });
    expect(html).toContain('liquidity prior unavailable: no accepted prior run within the configured window');
    expect(html).not.toContain('data-testid="missing-chip"');
  });
});

describe('ChainFacts — method, provider, context slot, commitment, decoded accounts', () => {
  const facts: ChainEvidence[] = [
    {
      chain_fact_id: 'C-001',
      run_id: 'run-1',
      rpc_method: 'getAccountInfo',
      rpc_provider: 'primary',
      address: 'Pool1111111111111111111111111111111111111111',
      commitment: 'finalized',
      context_slot: 310_405_112,
      api_version: '2.1.0',
      retrieved_at: '2026-12-08T12:00:00Z',
      raw_response_sha256: 'a'.repeat(64),
      decoded_fields: { baseReserve: '987654321', quoteReserve: '12345', poolTokenSupply: '500' },
      verification_status: 'VERIFIED',
    },
    {
      chain_fact_id: 'C-002',
      run_id: 'run-1',
      rpc_method: 'getAccountInfo',
      rpc_provider: 'fallback',
      address: 'Mint1111111111111111111111111111111111111111',
      commitment: 'finalized',
      context_slot: 310_405_113,
      retrieved_at: '2026-12-08T12:00:01Z',
      raw_response_sha256: 'b'.repeat(64),
      decoded_fields: { decimals: 9 },
      verification_status: 'RPC_UNVERIFIED',
      verification_error: 'independent verification client unavailable',
    },
  ];

  it('renders rpc method, provider, context slot, commitment and decoded accounts', async () => {
    const html = await render(ChainFacts, { facts, attribution: ATTRIBUTION });
    expect(html).toContain('getAccountInfo');
    expect(html).toContain('primary');
    expect(html).toContain('fallback');
    expect(html).toContain('310405112');
    expect(html).toContain('finalized');
    expect(html).toContain('baseReserve');
    expect(html).toContain('987654321');
    expect(html).toContain('RPC_UNVERIFIED');
    expect(html).toContain('independent onchain verification unavailable');
  });

  it('carries the independent-RPC attribution with provider + context slot, from props only', async () => {
    const html = await render(ChainFacts, { facts, attribution: ATTRIBUTION });
    expect(html).toContain(ATTRIBUTION.solana_rpc);
    expect(html).toContain('data-fact-id="C-001"');
    expect(html).toMatch(/tabular-nums/);
  });
});

describe('CoveragePanel — candle status, trade coverage, allowed/forbidden hypotheses', () => {
  const move: MoveInterval = {
    classifier_version: 'move@1',
    threshold: '4.5',
    direction: 'up',
    move_start: '2026-12-08T11:45:00Z',
    move_end: '2026-12-08T12:00:00Z',
    pre_extension_start: '2026-12-08T11:30:00Z',
    pre_extension_end: '2026-12-08T12:15:00Z',
    cumulative_return_pre_extension: '5.12',
    cumulative_return_extended: '5.90',
    candle_count: 96,
    search_cap_intervals: 192,
    no_configured_move: false,
    candle_coverage_status: 'FULL',
    source_call_ids: ['call-2'],
  };
  const coverage: TradeCoverage = {
    requested_start: '2026-12-08T11:30:00Z',
    requested_end: '2026-12-08T12:15:00Z',
    padded_start: '2026-12-08T11:00:00Z',
    padded_end: '2026-12-08T12:30:00Z',
    returned_rows: 4_096,
    first_trade_time: '2026-12-08T11:31:02Z',
    last_trade_time: '2026-12-08T12:14:58Z',
    next_cursor: 'cursor-9',
    truncated: true,
    coverage_state: 'TRUNCATED',
    allowed_hypotheses: ['TOKEN_SPECIFIC_REPORT', 'POOL_ACTIVITY_CONTEXT'],
  };

  it('shows candle coverage status and trade coverage state as reader labels with codes in title', async () => {
    const html = await render(CoveragePanel, { move, coverage });
    expect(html).toContain('full');
    expect(html).toContain('truncated');
    expect(html).toContain('title="FULL"');
    expect(html).toContain('title="TRUNCATED"');
    expect(html).toContain('4096');
    expect(html).toContain('96');
    expect(html).toMatch(/tabular-nums/);
  });

  it('names allowed and forbidden hypotheses as reader labels with codes in title', async () => {
    const html = await render(CoveragePanel, { move, coverage });
    expect(html).toContain('token-specific report');
    expect(html).toContain('pool activity context');
    expect(html).toContain('category context');
    expect(html).toContain('broad market context');
    expect(html).toContain('anomalous trade context');
    expect(html).toContain('attention context');
    expect(html).toContain('liquidity context');
    expect(html).toContain('title="CATEGORY_CONTEXT"');
    expect(html).toContain('title="TOKEN_SPECIFIC_REPORT"');
  });

  it('with no truncation, forbidden hypotheses are not enumerated', async () => {
    const html = await render(CoveragePanel, {
      move,
      coverage: { ...coverage, truncated: false, coverage_state: 'FULL' },
    });
    expect(html).not.toContain('CATEGORY_CONTEXT');
    expect(html).not.toContain('category context');
    expect(html).toContain('token-specific report');
  });
});

describe('AcquisitionLog — judge-path endpoint log with lag pass/fail per group', () => {
  const acquisitions: Acquisition[] = [
    {
      call_id: 'call-1',
      run_id: 'run-1',
      endpoint_template: '/coins/{id}/ohlc',
      sanitized_params: { id: 'solana', vs_currency: 'usd', days: '1' },
      request_started_at: '2026-12-08T12:00:00Z',
      request_completed_at: '2026-12-08T12:00:01Z',
      http_status: 200,
      attempts: 1,
      data_as_of: '2026-12-08T11:55:00Z',
      raw_sha256: 'c'.repeat(64),
      canonical_sha256: 'd'.repeat(64),
      response_bytes: 4_096,
      schema_version: '1',
      truncated: false,
      created_at: '2026-12-08T12:00:01Z',
    },
    {
      call_id: 'call-2',
      run_id: 'run-1',
      endpoint_template: '/pools/{pool}/ohlcv/{interval}',
      sanitized_params: { pool: 'Pool1', interval: '15m' },
      request_started_at: '2026-12-08T12:00:00Z',
      http_status: 429,
      attempts: 3,
      retry_after_seconds: 30,
      data_as_of: null,
      schema_version: null,
      missing_reason: 'PROVIDER_ERROR',
      truncated: false,
      created_at: '2026-12-08T12:00:02Z',
    },
  ];
  const freshness: FreshnessAssessment[] = [
    {
      field_group: 'market_24h',
      provider_timestamp: '2026-12-08T11:55:00Z',
      acquisition_at: '2026-12-08T12:00:00Z',
      measured_lag_seconds: 300,
      applicable_limit_seconds: 900,
      p50_seconds: 280,
      p95_seconds: 320,
      proxy_timestamp: false,
      passed: true,
    },
    {
      field_group: 'candles',
      provider_timestamp: '2026-12-08T11:40:00Z',
      acquisition_at: '2026-12-08T12:00:00Z',
      measured_lag_seconds: 1_200,
      applicable_limit_seconds: 900,
      p50_seconds: 900,
      p95_seconds: 1_100,
      proxy_timestamp: false,
      passed: false,
    },
    {
      field_group: 'pool_trade',
      provider_timestamp: null,
      acquisition_at: '2026-12-08T12:00:00Z',
      measured_lag_seconds: null,
      applicable_limit_seconds: 900,
      p50_seconds: null,
      p95_seconds: null,
      proxy_timestamp: true,
      passed: true,
    },
    {
      field_group: 'rpc',
      provider_timestamp: '2026-12-08T12:00:00Z',
      acquisition_at: '2026-12-08T12:00:01Z',
      measured_lag_seconds: 1,
      applicable_limit_seconds: 60,
      p50_seconds: 1,
      p95_seconds: 2,
      proxy_timestamp: false,
      passed: true,
    },
  ];

  it('shows call, endpoint, data_as_of and lag pass/fail per field group', async () => {
    const html = await render(AcquisitionLog, { acquisitions, freshness });
    expect(html).toContain('call-1');
    expect(html).toContain('call-2');
    expect(html).toContain('/coins/{id}/ohlc');
    expect(html).toContain('2026-12-08T11:55:00Z');
    expect(html).toContain('PROVIDER_ERROR');
    expect(html).toContain('market_24h');
    expect(html).toContain('candles');
    expect(html).toContain('pool_trade');
    expect(html).toContain('rpc');
    // 3 of 4 groups passed; candles failed.
    expect(html).toMatch(/PASS/);
    expect(html).toMatch(/FAIL/);
  });

  it('the acquisition log renders inside its disclosure, closed by default', async () => {
    const html = await render(AcquisitionLog, { acquisitions, freshness });
    expect(html).toContain('data-testid="acquisition-disclosure"');
    expect(html).toContain('Acquisition log — calls, freshness and retries');
    // Content rows render inside; the details element is closed by default.
    expect(html).toContain('call-1');
    expect(html).toMatch(/<details(?![^>]*\bopen\b)[^>]*data-testid="acquisition-disclosure"/);
  });

  it('print route renders the acquisition disclosure open', async () => {
    const html = await render(AcquisitionLog, { acquisitions, freshness, open: true });
    expect(html).toMatch(/<details[^>]*data-testid="acquisition-disclosure"[^>]*\bopen\b/);
  });
});

describe('Attribution discipline — strings render only from props', () => {
  it('no component source contains any attribution string literal', () => {
    const sources = [
      'FactTable.astro',
      'ChainFacts.astro',
      'CoveragePanel.astro',
      'AcquisitionLog.astro',
      'MissingDataChips.astro',
      'CitationChip.astro',
    ].map(source);
    for (const text of Object.values(ATTRIBUTION)) {
      const needle = text.slice(0, 24);
      for (const src of sources) expect(src).not.toContain(needle);
    }
    // And the rendered output does carry them (they came from props).
  });

  it('zero-JS register: no script tags in any evidence-body component', () => {
    for (const name of ['FactTable.astro', 'ChainFacts.astro', 'CoveragePanel.astro', 'AcquisitionLog.astro', 'MissingDataChips.astro', 'CitationChip.astro']) {
      expect(source(name)).not.toMatch(/<script/);
    }
  });
});
