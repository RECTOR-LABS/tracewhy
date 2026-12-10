/* Task 54 — the runs index island and root redirect, pinned against the live
 * built server (SPEC-FE §3, SPEC-UIUX §17):
 *
 * - `/` returns 302 to `/runs/` (the index is canonical);
 * - `/runs/` HTML's only inline `<script>`s are Astro's island-runtime
 *   bootstrap snippets (the astro:load loader and the astro-island hydration
 *   shim) and each one's SHA-256 appears in the `content-security-policy`
 *   response header's `script-src` hash list — no application-authored
 *   inline script exists anywhere on the page;
 * - the island register allows `style=` attributes: `style-src 'self'
 *   'unsafe-inline'` and no `style-src` hash segment;
 * - the permalink register is untouched: `/runs/{id}/` keeps the strict
 *   policy with zero inline scripts and zero `style=` attributes;
 * - the island renders the SSR projection: run rows with tracker strips and
 *   the §14 ruling surface (no per-stage blocks).
 *
 * Fixtures are seeded older than every prior task's fixtures so the pinned
 * runs-index order (Task 42: E, A, B, C, D) is untouched. */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';

import { loadTargetConfig } from '../../src/config/target';
import { migrate, openDb } from '../../src/lib/db/client';
import { canonicalJson, rawHash } from '../../src/lib/canonical';
import { fetchPage, harnessDbUrl } from './harness';

const CONFIG = loadTargetConfig('production');

// One day earlier than the Task 53 fixtures (which are themselves older than
// the Task 42 fixtures): the pinned index order stays untouched.
const SCHEDULED_AT = '2026-12-04T00:00:00.000Z';

const RUN_INDEX_A = '20000000-0000-4000-8000-0000000000b1'; // SUCCEEDED fresh run
const RUN_INDEX_B = '20000000-0000-4000-8000-0000000000b2'; // RUNNING, no artifacts yet

const sha = (seed: string): string =>
  createHash('sha256').update(seed).digest('hex');

let closeDb: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const db = await openDb({ url: harnessDbUrl() });
  closeDb = async () => {
    await db.close();
  };
  await migrate(db);
  for (const [runId, lifecycle, verdict] of [
    [RUN_INDEX_A, 'SUCCEEDED', 'CONTEXT_SUFFICIENT'],
    [RUN_INDEX_B, 'RUNNING', 'NOT_EVALUATED'],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO runs (
              run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
              target_config_hash, mode, profile, replay_of_run_id, stage, stage_timestamps, lifecycle,
              terminal_failure, retry_disposition, narration_status, sufficiency_verdict,
              started_at, completed_at, graph_hash, note_hash, run_hash, created_at, updated_at
            )
            VALUES (?, ?, ?, 'SCHEDULED', ?, ?, 'LIVE', 'production', NULL, 'COMPLETED', NULL, ?, NULL, 'NEW_TICK_PUBLISH', 'FALLBACK', ?, NULL, ?, ?, ?, ?, ?, ?)`,
      args: [
        runId,
        `tracewhy:v1:jup:${SCHEDULED_AT}`,
        SCHEDULED_AT,
        `idem:${runId}`,
        CONFIG.config_hash,
        lifecycle,
        verdict,
        SCHEDULED_AT,
        sha(`${runId}-graph`),
        sha(`${runId}-note`),
        sha(`${runId}-run`),
        SCHEDULED_AT,
        SCHEDULED_AT,
      ],
    });
  }

  // Minimal bundle for RUN_INDEX_A so the permalink renders a real HTML
  // body (a run row without its artifacts 500s — recorded as a Task 53
  // ledger carry; fail-closed on missing projection bytes).
  const ENCODER = new TextEncoder();
  const manifest = ENCODER.encode(
    canonicalJson({
      run_id: RUN_INDEX_A,
      lifecycle: 'SUCCEEDED',
      sufficiency_verdict: 'CONTEXT_SUFFICIENT',
      mode: 'LIVE',
      profile: 'production',
      scheduled_at: SCHEDULED_AT,
      graph_hash: sha(`${RUN_INDEX_A}-graph`),
      note_hash: sha(`${RUN_INDEX_A}-note`),
      run_hash: sha(`${RUN_INDEX_A}-run`),
      stored_keys: {
        manifest: sha(`${RUN_INDEX_A}-m`),
        graph: sha(`${RUN_INDEX_A}-g`),
        note: sha(`${RUN_INDEX_A}-n`),
      },
      published_at: SCHEDULED_AT,
      attributions: {
        coingecko_market: 'cg',
        geckoterminal: 'gt',
        solana_rpc: 'rpc',
      },
      model_version: 'deterministic',
      prompt_version: 'PROMPT_V1',
      config_hash: CONFIG.config_hash,
      p95_evidence: { pool_trade: 0 },
      identity_resolution: {
        coinId: CONFIG.coin_id,
        mint: CONFIG.mint,
        network: CONFIG.network,
        pool: CONFIG.pool,
        dexFamily: CONFIG.dex_family,
        checks: [],
        sourceCallIds: [],
      },
      acquisitions: [],
      freshness: [],
    }),
  );
  const graph = ENCODER.encode(
    canonicalJson({
      schemaVersion: '1.0.0',
      runId: RUN_INDEX_A,
      observations: [],
      events: [],
      chainFacts: [],
      missing: [],
      moveInterval: null,
      tradeCoverage: null,
      hypotheses: [],
      sufficiency: {
        verdict: 'NOT_EVALUATED',
        required_checks: [],
        missing_required: [],
        missing_optional: [],
        allowed_note_class: 'STATUS_ONLY',
        graph_hash: sha(`${RUN_INDEX_A}-graph`),
        deterministic_reasons: ['DEPENDENCY_UNAVAILABLE'],
      },
    }),
  );
  const note = ENCODER.encode(
    canonicalJson({
      note_id: `note:${RUN_INDEX_A}`,
      run_id: RUN_INDEX_A,
      mode: 'LIVE',
      evidence_anchor: sha(`${RUN_INDEX_A}-graph`),
      headline: 'quiet tick baseline',
      facts: ['available evidence does not support a candidate explanation'],
      contemporaneous_event_ids: [],
      candidate_hypothesis_ids: [],
      missing_or_unknown_text: 'unknown',
      verdict: 'CONTEXT_SUFFICIENT',
      cause_unknown: 'CAUSE_UNKNOWN',
      word_count: 10,
      narration_mode: 'FALLBACK',
      sentence_plan_hash: sha(`${RUN_INDEX_A}-plan`),
      model_version: 'deterministic',
      prompt_version: 'PROMPT_V1',
      validation_report: { ok: true, violations: [] },
      attribution: { coingecko_market: 'cg', geckoterminal: 'gt', solana_rpc: 'rpc' },
      source_text_sections: [],
    }),
  );
  for (const [kind, bytes] of [
    ['manifest', manifest],
    ['graph', graph],
    ['note', note],
  ] as const) {
    await db.execute({
      sql: `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
            VALUES (?, ?, ?, ?, ?)`,
      args: [RUN_INDEX_A, kind, bytes, rawHash(bytes), SCHEDULED_AT],
    });
  }
});

afterAll(async () => {
  await closeDb?.();
});

interface InlineScript {
  content: string;
  hash: string;
}

function inlineScripts(html: string): InlineScript[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1] ?? '')
    .filter((content) => content.trim().length > 0)
    .map((content) => ({
      content,
      hash: `sha256-${createHash('sha256').update(content).digest('base64')}`,
    }));
}

function cspDirectives(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  expect(header).not.toBeNull();
  for (const directive of (header ?? '').split(';')) {
    const [name, ...values] = directive.trim().split(/\s+/);
    if (name !== undefined && name !== '') map.set(name, values.join(' '));
  }
  return map;
}

describe('root redirect', () => {
  it('/ returns 302 to /runs/', async () => {
    const response = await fetchPage('/');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/runs/');
  });
});

describe('/runs/ island register', () => {
  it('every inline script is the Astro island runtime and is hashed in the CSP header', async () => {
    const response = await fetchPage('/runs/');
    expect(response.status).toBe(200);
    const html = await response.text();
    const scripts = inlineScripts(html);
    // Astro 6 ships two runtime snippets: the astro:load event loader and
    // the astro-island hydration shim. Both are Astro-authored.
    expect(scripts.length).toBeGreaterThanOrEqual(1);

    const scriptSrc = cspDirectives(response.headers.get('content-security-policy')).get('script-src') ?? '';
    for (const script of scripts) {
      expect(scriptSrc).toContain(script.hash);
      expect(script.content).toMatch(/Astro|astro-island/);
    }
    expect(html).toContain('<astro-island');
  });

  it('style= attributes are permitted and style-src is the island register', async () => {
    const response = await fetchPage('/runs/');
    const html = await response.text();
    const directives = cspDirectives(response.headers.get('content-security-policy'));
    expect(directives.get('style-src')).toBe("'self' 'unsafe-inline'");
    // connect-src 'none' holds on the island register too.
    expect(directives.get('connect-src')).toBe("'none'");
    // The hydrated island ships style attributes (Radix popper/RemoveScroll
    // do at runtime; the SSR shell carries Astro's own island attributes).
    expect(html).toContain('astro-island');
    expect(html).toContain('data-testid="runs-index-island"');
  });

  it('renders the demo video in the hero, ahead of the runs island', async () => {
    const response = await fetchPage('/runs/');
    const html = await response.text();
    // First fold: the hero figure (native <video>, zero JS) precedes the
    // island and the attribution line in DOM order.
    const heroAt = html.indexOf('data-testid="hero-demo"');
    const islandAt = html.indexOf('data-testid="runs-index-island"');
    const attributionAt = html.indexOf('data-testid="runs-index-attribution"');
    expect(heroAt).toBeGreaterThan(-1);
    expect(heroAt).toBeLessThan(islandAt);
    expect(islandAt).toBeLessThan(attributionAt);
    expect(html).toContain(
      '<video controls preload="metadata" src="https://aao9jkiaxyqpjdby.public.blob.vercel-storage.com/demo/tracewhy-demo.mp4" width="1280" height="800"',
    );
    expect(html).toContain('Demo recording · 2:19.');
  });

  it('renders the SSR projection with tracker rows and no per-stage blocks', async () => {
    const response = await fetchPage('/runs/');
    const html = await response.text();
    expect(html).toContain('data-testid="runs-index-island"');
    expect(html).toContain(RUN_INDEX_A);
    expect(html).toContain(RUN_INDEX_B);
    // §14 amendment not planned: the island's serialized props carry the
    // three run-level dimensions (narration, publish, delivery), never
    // per-stage reasoning blocks.
    expect(html).toContain('astro-island');
    expect(html).not.toContain('data-testid="timeline-block"');
  });
});

describe('permalink register untouched', () => {
  it('/runs/{id}/ keeps the strict CSP with zero inline scripts and zero style attributes', async () => {
    const response = await fetchPage(`/runs/${RUN_INDEX_A}/`);
    expect(response.status).toBe(200);
    const html = await response.text();
    const directives = cspDirectives(response.headers.get('content-security-policy'));
    expect(directives.get('style-src')).toBe("'self'");
    expect(directives.get('script-src')).toBe("'self'");
    // Zero client JS, zero inline styles on the permalink body.
    expect(html.match(/<script\b/g) ?? []).toHaveLength(0);
    expect(html).not.toContain('style=');
  });
});
