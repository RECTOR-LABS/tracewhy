/* Component tests for the provenance footer (Task 52; SPEC-FE §4.9): hashes
 * render as 8-char short forms with the full hash available and copyable,
 * attribution strings come only from the manifest (tampering the manifest
 * attribution changes the render; no component or helper source carries an
 * attribution literal), chain fields render when present and omit on first
 * publication, and the attribution helper composes the RPC form with provider
 * and context slot. Rendered through the Astro container API (zero-JS). */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { SOLANA_RPC_ATTRIBUTION } from '../../lib/pipeline/publish';
import { attributionFor, type AttributionSource } from '../../lib/public/attribution';
import type { Manifest } from '../../lib/entities';

import ProvenanceFooter from './ProvenanceFooter.astro';

const container = await AstroContainer.create();

async function render(props: Record<string, unknown>): Promise<string> {
  return container.renderToString(ProvenanceFooter as never, { props });
}

const source = (name: string): string =>
  readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8');

const HASH_A = 'aa'.repeat(32);
const HASH_B = 'bb'.repeat(32);
const HASH_C = 'cc'.repeat(32);
const HASH_D = 'dd'.repeat(32);
const HASH_PREV = 'ee'.repeat(32);

/** Distinctive fixture strings — never appear in any source file (asserted). */
const ATTRIBUTIONS = {
  coingecko_market: 'CG-ATTR-MARKET-STRING',
  geckoterminal: 'GT-ATTR-POOL-STRING',
  solana_rpc: 'RPC-ATTR-STRING',
};

const manifestFixture = (over: Partial<Manifest> = {}): Manifest =>
  ({
    run_id: 'run-1',
    lifecycle: 'COMPLETED',
    sufficiency_verdict: 'CONTEXT_SUFFICIENT',
    mode: 'MOVE',
    profile: 'STANDARD',
    scheduled_at: '2026-12-08T11:45:00Z',
    graph_hash: HASH_B,
    note_hash: HASH_C,
    run_hash: HASH_A,
    stored_keys: { manifest: HASH_D, graph: HASH_B, note: HASH_C },
    published_at: '2026-12-08T12:05:00Z',
    attributions: ATTRIBUTIONS,
    model_version: 'z-ai/glm-5.3-flash',
    prompt_version: 'FALLBACK',
    config_hash: HASH_PREV,
    p95_evidence: { pool_trade: 260 },
    identity_resolution: {
      subject: 'SOL',
      resolved: true,
      coingecko_id: 'solana',
      pool_address: 'pool-1',
    },
    acquisitions: [],
    freshness: [],
    ...over,
  }) as Manifest;

const shortOf = (html: string, testId: string): string => {
  const m = html.match(new RegExp(`data-testid="${testId}"[^>]*>([0-9a-f]{8})<`));
  expect(m, `short form ${testId} rendered`).toBeTruthy();
  return m![1]!;
};

const fullOf = (html: string, testId: string): string => {
  const m = html.match(new RegExp(`data-testid="${testId}"[^>]*>([0-9a-f]{64})<`));
  expect(m, `full hash ${testId} rendered`).toBeTruthy();
  return m![1]!;
};

describe('ProvenanceFooter — hash short forms', () => {
  it('short forms are 8 chars with the full hash available', async () => {
    const html = await render({ manifest: manifestFixture() });
    const rows: Array<[string, string]> = [
      ['pf-run-hash', HASH_A],
      ['pf-manifest-hash', HASH_D],
      ['pf-graph-hash', HASH_B],
      ['pf-note-hash', HASH_C],
      ['pf-config-hash', HASH_PREV],
    ];
    for (const [testId, full] of rows) {
      expect(shortOf(html, testId), `${testId} short form`).toBe(full.slice(0, 8));
      expect(shortOf(html, testId)).toMatch(/^[0-9a-f]{8}$/);
      expect(fullOf(html, testId.replace('-hash', '-hash-full')), `${testId} full`).toBe(full);
    }
  });

  it('each short form carries the full hash in its title', async () => {
    const html = await render({ manifest: manifestFixture() });
    for (const h of [HASH_A, HASH_B, HASH_C, HASH_D, HASH_PREV]) {
      expect(html).toContain(`title="full hash ${h}"`);
    }
  });
});

describe('ProvenanceFooter — attribution from the manifest only', () => {
  it('tampering the manifest attribution changes the render', async () => {
    const untampered = await render({ manifest: manifestFixture() });
    const tampered = await render({
      manifest: manifestFixture({
        attributions: { ...ATTRIBUTIONS, coingecko_market: 'TAMPERED-CG-ATTR' },
      }),
    });
    expect(tampered).not.toBe(untampered);
    expect(tampered).toContain('TAMPERED-CG-ATTR');
    expect(tampered).not.toContain('CG-ATTR-MARKET-STRING');
  });

  it('no attribution literal exists in any component or helper source', () => {
    // The real server-side FR-24 literals (SPEC-FE §4.8): the policy.json
    // strings the pipeline injects, plus publish.ts's independent RPC form.
    const policy = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../lib/notes/policy.json', import.meta.url)), 'utf8'),
    ) as { ATTRIBUTION_CG: string; ATTRIBUTION_GT: string };
    const literals = [policy.ATTRIBUTION_CG, policy.ATTRIBUTION_GT, SOLANA_RPC_ATTRIBUTION];

    const evidenceDir = fileURLToPath(new URL('.', import.meta.url));
    const helperDir = fileURLToPath(new URL('../../lib/public/', import.meta.url));
    const sources = [
      ...readdirSync(evidenceDir)
        .filter((f) => f.endsWith('.astro') || f === 'status.ts')
        .map((f) => [f, readFileSync(`${evidenceDir}${f}`, 'utf8')] as const),
      ...readdirSync(helperDir)
        .filter((f) => f.endsWith('.ts'))
        .map((f) => [f, readFileSync(`${helperDir}${f}`, 'utf8')] as const),
    ];
    for (const [name, text] of sources) {
      for (const literal of literals) {
        expect(text.includes(literal), `${name} carries attribution literal`).toBe(false);
      }
    }
  });

  it('renders the full attribution strip with same-origin mark paths', async () => {
    const html = await render({ manifest: manifestFixture() });
    expect(html).toContain('CG-ATTR-MARKET-STRING');
    expect(html).toContain('GT-ATTR-POOL-STRING');
    expect(html).toContain('RPC-ATTR-STRING');
    expect(html).toContain('/brand/third-party/coingecko-mark.svg');
    expect(html).toContain('/brand/third-party/geckoterminal-mark.svg');
  });
});

describe('ProvenanceFooter — publication chain and versions', () => {
  it('chain fields render when present and omit on first publication', async () => {
    const chained = await render({
      manifest: manifestFixture({
        previous_publication_hash: HASH_A,
        supersedes: 'run-0',
      }),
    });
    expect(chained).toContain('pf-previous-publication');
    expect(chained).toContain('run-0');

    const first = await render({ manifest: manifestFixture() });
    expect(first).not.toContain('pf-previous-publication');
    expect(first).not.toContain('supersedes');
  });

  it('renders model and prompt versions, FALLBACK verbatim, and the publication timestamp', async () => {
    const html = await render({ manifest: manifestFixture() });
    expect(html).toContain('z-ai/glm-5.3-flash');
    expect(html).toContain('FALLBACK');
    expect(html).toContain('2026-12-08T12:05:00Z');
  });
});

describe('attributionFor — RPC form', () => {
  const manifest = manifestFixture();

  it('attributionFor returns the RPC form with provider and context slot', () => {
    expect(attributionFor(manifest, 'solana_rpc', { provider: 'Helius', contextSlot: 12345 })).toBe(
      'RPC-ATTR-STRING — provider Helius, context_slot 12345',
    );
  });

  it('appends only the meta parts present, in a stable order', () => {
    expect(attributionFor(manifest, 'solana_rpc', { contextSlot: 42 })).toBe(
      'RPC-ATTR-STRING — context_slot 42',
    );
    expect(attributionFor(manifest, 'solana_rpc', { provider: 'Helius' })).toBe(
      'RPC-ATTR-STRING — provider Helius',
    );
    expect(attributionFor(manifest, 'solana_rpc')).toBe('RPC-ATTR-STRING');
  });

  it('returns the market and pool forms verbatim from the manifest', () => {
    const sources: AttributionSource[] = ['coingecko_market', 'geckoterminal'];
    for (const s of sources) {
      expect(attributionFor(manifest, s, { provider: 'ignored', contextSlot: 1 })).toBe(
        manifest.attributions[s],
      );
    }
  });
});
