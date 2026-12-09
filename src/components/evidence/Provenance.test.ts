/* Component tests for the provenance footer (Task 52; SPEC-FE §4.9; reader
 * first plan Task 4): hashes render INSIDE the provenance disclosure — a
 * native <details> closed by default whose summary carries the recorded
 * label — with the full hash available and copyable; the attribution strip
 * stays outside the disclosure, always visible at layer 1; attribution
 * strings come only from the manifest (tampering the manifest attribution
 * changes the render; no component or helper source carries an attribution
 * literal), chain fields render when present and omit on first publication,
 * and the attribution helper composes the RPC form with provider and context
 * slot. Rendered through the Astro container API (zero-JS). */
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { SOLANA_RPC_ATTRIBUTION } from '../../lib/pipeline/publish';
import { attributionFor, type AttributionSource } from '../../lib/public/attribution';
import type { Manifest } from '../../lib/entities';
import { layer1VisibleText } from '../../../tests/reader/layer1';

import ProvenanceFooter from './ProvenanceFooter.astro';

const container = await AstroContainer.create();

async function render(props: Record<string, unknown>): Promise<string> {
  return container.renderToString(ProvenanceFooter as never, { props });
}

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

/** The disclosure content: from the `<details>` open tag to the attribution strip. */
const disclosureOf = (html: string): string => {
  const start = html.indexOf('data-testid="provenance-disclosure"');
  const end = html.indexOf('data-testid="pf-attribution-strip"');
  expect(start, 'provenance disclosure rendered').toBeGreaterThan(-1);
  expect(end, 'attribution strip rendered outside the disclosure').toBeGreaterThan(start);
  return html.slice(start, end);
};

const HASH_ROWS: Array<[string, string]> = [
  ['pf-run-hash', HASH_A],
  ['pf-manifest-hash', HASH_D],
  ['pf-graph-hash', HASH_B],
  ['pf-note-hash', HASH_C],
  ['pf-config-hash', HASH_PREV],
];

describe('ProvenanceFooter — provenance disclosure', () => {
  it('hashes render inside the provenance disclosure, closed by default with the recorded label', async () => {
    const html = await render({ manifest: manifestFixture() });
    // Native details, closed by default (no client JS); print renders it open.
    // (Container renders carry extra data-astro-source-* attributes on the
    // tag; the open state is what the assertion pins.)
    const detailsTag = html.match(/<details[^>]*data-testid="provenance-disclosure"[^>]*>/)?.[0];
    expect(detailsTag, 'provenance disclosure rendered as <details>').toBeTruthy();
    expect(detailsTag, 'provenance disclosure closed by default').not.toMatch(/\bopen\b/);
    // The closed summary is the disclosure's only layer-1 text: the recorded label, verbatim.
    const summary = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/);
    expect(summary?.[1]?.trim()).toBe('Provenance — hashes and publication chain');
    // The four hashes + config hash render inside the disclosure, short + full.
    const disclosure = disclosureOf(html);
    for (const [testId, full] of HASH_ROWS) {
      expect(shortOf(disclosure, testId), `${testId} short form inside the disclosure`).toBe(
        full.slice(0, 8),
      );
      expect(shortOf(disclosure, testId)).toMatch(/^[0-9a-f]{8}$/);
      expect(fullOf(disclosure, testId.replace('-hash', '-hash-full')), `${testId} full`).toBe(full);
    }
  });

  it('renders open when disclosuresOpen is set (print route, Task 6)', async () => {
    const html = await render({ manifest: manifestFixture(), disclosuresOpen: true });
    expect(html).toMatch(/<details[^>]*data-testid="provenance-disclosure"[^>]*\bopen\b[^>]*>/);
  });

  it('keeps the pf-* test ids unchanged', async () => {
    const html = await render({
      manifest: manifestFixture({
        previous_publication_hash: HASH_A,
        supersedes: 'run-0',
      }),
      sentencePlanHash: HASH_B,
      validationReportHref: '/runs/run-1/validation',
    });
    const ids = [
      'pf-run-hash',
      'pf-run-hash-full',
      'pf-manifest-hash',
      'pf-manifest-hash-full',
      'pf-graph-hash',
      'pf-graph-hash-full',
      'pf-note-hash',
      'pf-note-hash-full',
      'pf-sentence-plan-hash',
      'pf-sentence-plan-hash-full',
      'pf-config-hash',
      'pf-config-hash-full',
      'pf-model-version',
      'pf-prompt-version',
      'pf-published-at',
      'pf-previous-publication',
      'pf-previous-publication-hash',
      'pf-previous-publication-hash-full',
      'pf-supersedes',
      'pf-validation-report',
      'pf-attribution-strip',
      'pf-attribution-coingecko_market',
      'pf-attribution-geckoterminal',
      'pf-attribution-solana_rpc',
    ];
    for (const id of ids) {
      expect(html, `data-testid="${id}"`).toContain(`data-testid="${id}"`);
    }
  });

  it('the attribution strip renders outside the provenance disclosure', async () => {
    const html = await render({ manifest: manifestFixture() });
    // Outside = after the disclosure's close, always rendered.
    expect(html.indexOf('data-testid="pf-attribution-strip"')).toBeGreaterThan(
      html.indexOf('</details>'),
    );
    const visible = layer1VisibleText(html);
    for (const text of [ATTRIBUTIONS.coingecko_market, ATTRIBUTIONS.geckoterminal, ATTRIBUTIONS.solana_rpc]) {
      expect(visible, `${text} stays visible at layer 1`).toContain(text);
    }
    // And nothing hash-shaped sits outside the disclosure.
    expect(visible).not.toContain(HASH_A);
    expect(visible).not.toContain('full hash');
  });
});

describe('ProvenanceFooter — hash short forms', () => {
  it('short forms are 8 chars with the full hash available', async () => {
    const html = await render({ manifest: manifestFixture() });
    const disclosure = disclosureOf(html);
    for (const [testId, full] of HASH_ROWS) {
      expect(shortOf(disclosure, testId), `${testId} short form`).toBe(full.slice(0, 8));
      expect(fullOf(disclosure, testId.replace('-hash', '-hash-full')), `${testId} full`).toBe(full);
    }
  });

  it('each short form carries the full hash in its title', async () => {
    const html = await render({ manifest: manifestFixture() });
    const disclosure = disclosureOf(html);
    for (const h of [HASH_A, HASH_B, HASH_C, HASH_D, HASH_PREV]) {
      expect(disclosure).toContain(`title="full hash ${h}"`);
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
    const disclosure = disclosureOf(chained);
    expect(disclosure).toContain('pf-previous-publication');
    expect(disclosure).toContain('run-0');

    const first = await render({ manifest: manifestFixture() });
    expect(first).not.toContain('pf-previous-publication');
    expect(first).not.toContain('supersedes');
  });

  it('renders model and prompt versions, FALLBACK verbatim, and the publication timestamp', async () => {
    const html = await render({ manifest: manifestFixture() });
    const disclosure = disclosureOf(html);
    expect(disclosure).toContain('z-ai/glm-5.3-flash');
    expect(disclosure).toContain('FALLBACK');
    expect(disclosure).toContain('2026-12-08T12:05:00Z');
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
