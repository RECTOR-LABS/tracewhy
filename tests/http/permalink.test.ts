/**
 * Task 53 — the run permalink, print view and attribution reference (SPEC-FE
 * §4/§7, SPEC-UIUX §5).
 *
 * Fixtures are seeded into the harness's throwaway file database (runs older
 * than the Task 42 fixtures so the runs-index order is untouched); every
 * assertion runs against the live built server, pinning:
 *
 * - `/runs/{id}/` — the three-zone DOM order (verdict strip + config panel →
 *   note body → facts → events → hypotheses → provenance footer), banners
 *   above zone 1, `<title>` = run ID + verdict, exactly one `h1`, the note as
 *   the only prose surface (plan-order sentences with `data-fact-id` wraps,
 *   the unknown line exactly at CONTEXT_SUFFICIENT, `note.word_count` equals
 *   the rendered count), the failure fixture rendering one status sentence and
 *   no hypothesis cards, the replay banner with its violet accent, the quiet
 *   fixture rendering zero hypothesis cards;
 * - the zero-JS register: zero `<script`, zero `<style`, zero `style=`
 *   attributes on both the permalink and print routes;
 * - `/runs/{id}/print` — the same DOM plus the print stylesheet, the note
 *   zone and footnote-style (`code[data-fact-id]`) citations present;
 * - HTML cache classes: `no-cache` + content-derived `ETag` with a 304 on
 *   `if-none-match`, and 404 for unknown runs on every HTML route;
 * - `/docs/attribution` — the zero-JS reference page with the official
 *   unmodified brand marks and FR-24 placement rules.
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../src/config/target';
import { canonicalJson, rawHash } from '../../src/lib/canonical';
import { migrate, openDb, type DbClient } from '../../src/lib/db/client';
import { fetchPage, harnessDbUrl } from './harness';

const CONFIG = loadTargetConfig('production');

// One tick earlier than the oldest Task 42 fixture (T0 − 1 tick): the runs
// index order those tests pin (E, A, B, C, D) stays untouched.
const T0 = Date.parse('2026-12-05T00:00:00.000Z');
const SCHEDULED_AT = new Date(T0).toISOString();

const RUN_MOVE = '10000000-0000-4000-8000-0000000000a1'; // fresh move run, CONTEXT_SUFFICIENT
const RUN_FAILURE = '10000000-0000-4000-8000-0000000000a2'; // terminal failure
const RUN_REPLAY = '10000000-0000-4000-8000-0000000000a3'; // replay of RUN_MOVE
const RUN_QUIET = '10000000-0000-4000-8000-0000000000a4'; // quiet tick

const ENCODER = new TextEncoder();

const sha = (seed: string): string => rawHash(ENCODER.encode(seed));

const IDENTITY = {
  coinId: CONFIG.coin_id,
  mint: CONFIG.mint,
  network: CONFIG.network,
  pool: CONFIG.pool,
  dexFamily: CONFIG.dex_family,
  checks: [{ name: 'pool_mint_pair_matches_config', expected: CONFIG.mint, observed: CONFIG.mint, pass: true }],
  sourceCallIds: ['call-1'],
};

function manifestOf(runId: string, verdict: string, mode: 'LIVE' | 'REPLAY', identityFailed = false): unknown {
  return {
    run_id: runId,
    lifecycle: verdict === 'NOT_EVALUATED' ? 'FAILED' : 'SUCCEEDED',
    sufficiency_verdict: verdict,
    mode,
    profile: 'production',
    scheduled_at: SCHEDULED_AT,
    graph_hash: sha(`${runId}-graph`),
    note_hash: sha(`${runId}-note`),
    run_hash: sha(`${runId}-run`),
    stored_keys: { manifest: sha(`${runId}-m`), graph: sha(`${runId}-g`), note: sha(`${runId}-n`) },
    published_at: SCHEDULED_AT,
    attributions: {
      coingecko_market: 'Market figures derived from CoinGecko OHLCV via the /range endpoint.',
      geckoterminal: 'Pool and token figures derived from GeckoTerminal pool OHLCV.',
      solana_rpc: 'Onchain figures read directly from Solana RPC (getAccountInfo, finalized).',
    },
    model_version: 'deterministic',
    prompt_version: 'PROMPT_V1',
    config_hash: CONFIG.config_hash,
    p95_evidence: { pool_trade: 0 },
    identity_resolution: identityFailed
      ? {
          ...IDENTITY,
          checks: [
            {
              name: 'pool_mint_pair_matches_config',
              expected: CONFIG.mint,
              observed: 'MintDecoy1111111111111111111111111111111',
              pass: false,
            },
          ],
        }
      : IDENTITY,
    acquisitions: [
      { call_id: 'call-1', endpoint: '/api/v3/coins/market-chart', data_as_of: SCHEDULED_AT, status: 200, raw_sha256: sha('raw-1') },
    ],
    freshness: [
      {
        field_group: 'market_24h',
        provider_timestamp: SCHEDULED_AT,
        acquisition_at: SCHEDULED_AT,
        measured_lag_seconds: 12,
        applicable_limit_seconds: 300,
        p50_seconds: 10,
        p95_seconds: 12,
        proxy_timestamp: false,
        passed: true,
      },
    ],
  };
}

function graphOf(runId: string, kind: 'move' | 'quiet' | 'failure'): unknown {
  if (kind === 'failure') {
    return {
      schemaVersion: '1.0.0',
      runId,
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
        graph_hash: sha(`${runId}-graph`),
        deterministic_reasons: ['DEPENDENCY_UNAVAILABLE'],
      },
    };
  }
  const quiet = kind === 'quiet';
  return {
    schemaVersion: '1.0.0',
    runId,
    observations: [
      {
        fact_id: 'F-move-return',
        run_id: runId,
        class: 'DERIVED_OBSERVATION',
        subject: 'move:cumulative_return_extended_pct',
        value: '3.42',
        unit: '%',
        as_of: SCHEDULED_AT,
        source_call_ids: ['call-1'],
        derivation_formula: '(end - start) / start * 100',
        derivation_input_fact_ids: ['F-start', 'F-end'],
        provisional: false,
        stale: false,
        truncated: false,
      },
    ],
    events: [],
    chainFacts: [],
    missing: [],
    moveInterval: quiet
      ? null
      : {
          classifier_version: 'v1',
          threshold: '2.0',
          direction: 'up',
          move_start: SCHEDULED_AT,
          move_end: SCHEDULED_AT,
          pre_extension_start: SCHEDULED_AT,
          pre_extension_end: SCHEDULED_AT,
          cumulative_return_pre_extension: '1.00',
          cumulative_return_extended: '3.42',
          candle_count: 4,
          search_cap_intervals: 96,
          no_configured_move: false,
          candle_coverage_status: 'FULL',
          source_call_ids: ['call-1'],
        },
    tradeCoverage: quiet
      ? {
          requested_start: SCHEDULED_AT,
          requested_end: SCHEDULED_AT,
          padded_start: SCHEDULED_AT,
          padded_end: SCHEDULED_AT,
          returned_rows: 2,
          first_trade_time: SCHEDULED_AT,
          last_trade_time: SCHEDULED_AT,
          next_cursor: null,
          truncated: false,
          coverage_state: 'QUIET_BASELINE',
          allowed_hypotheses: [],
        }
      : {
          requested_start: SCHEDULED_AT,
          requested_end: SCHEDULED_AT,
          padded_start: SCHEDULED_AT,
          padded_end: SCHEDULED_AT,
          returned_rows: 4,
          first_trade_time: SCHEDULED_AT,
          last_trade_time: SCHEDULED_AT,
          next_cursor: null,
          truncated: false,
          coverage_state: 'FULL',
          allowed_hypotheses: ['POOL_ACTIVITY_CONTEXT', 'ANOMALOUS_TRADE_CONTEXT'],
        },
    hypotheses: quiet
      ? []
      : [
          {
            hypothesis_id: 'HYP:1',
            type: 'POOL_ACTIVITY_CONTEXT',
            status: 'UNPROVEN',
            supporting_fact_ids: ['F-move-return'],
            supporting_event_ids: [],
            contradictory_fact_ids: [],
            contradictory_event_ids: [],
            alternative_hypothesis_ids: [],
          },
        ],
    sufficiency: {
      verdict: 'CONTEXT_SUFFICIENT',
      required_checks: [],
      missing_required: [],
      missing_optional: [{ code: 'NOT_RETURNED', subject: 'attention context', detail: 'feeds empty' }],
      allowed_note_class: 'EXPLANATORY',
      graph_hash: sha(`${runId}-graph`),
      deterministic_reasons: [],
    },
  };
}

function noteOf(runId: string, kind: 'move' | 'quiet' | 'failure'): unknown {
  if (kind === 'failure') {
    return {
      note_id: `note:${runId}`,
      run_id: runId,
      mode: 'LIVE',
      evidence_anchor: sha(`${runId}-graph`),
      headline: 'market data provider unavailable',
      facts: ['required data could not be acquired within its freshness limit'],
      contemporaneous_event_ids: [],
      candidate_hypothesis_ids: [],
      missing_or_unknown_text: 'the run failed before evidence could be evaluated',
      verdict: 'NOT_EVALUATED',
      cause_unknown: 'CAUSE_UNKNOWN',
      word_count: 14,
      narration_mode: 'FALLBACK',
      sentence_plan_hash: sha(`${runId}-plan`),
      model_version: 'deterministic',
      prompt_version: 'PROMPT_V1',
      validation_report: { ok: true, violations: [] },
      attribution: {
        coingecko_market: 'cg',
        geckoterminal: 'gt',
        solana_rpc: 'rpc',
      },
      source_text_sections: [],
    };
  }
  const quiet = kind === 'quiet';
  const headline = quiet
    ? 'no configured move was found in closed candles'
    : 'JUP moved 3.42% higher during the classified move window';
  const facts = quiet
    ? ['available evidence does not support a candidate explanation']
    : ['the move window closed 4 candles after it began'];
  const words = `${headline} ${facts.join(' ')}`.trim().split(/\s+/).length;
  return {
    note_id: `note:${runId}`,
    run_id: runId,
    mode: 'LIVE',
    evidence_anchor: sha(`${runId}-graph`),
    headline,
    facts,
    contemporaneous_event_ids: [],
    candidate_hypothesis_ids: quiet ? [] : ['HYP:1'],
    missing_or_unknown_text: 'the evidence does not support a defensible single cause',
    verdict: 'CONTEXT_SUFFICIENT',
    cause_unknown: 'CAUSE_UNKNOWN',
    word_count: words,
    narration_mode: 'FALLBACK',
    sentence_plan_hash: sha(`${runId}-plan`),
    model_version: 'deterministic',
    prompt_version: 'PROMPT_V1',
    validation_report: { ok: true, violations: [] },
    attribution: { coingecko_market: 'cg', geckoterminal: 'gt', solana_rpc: 'rpc' },
    source_text_sections: [],
  };
}

const SPARKLINE = ENCODER.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 160" role="img">' +
    '<title>Candle closes across the classified move window</title>' +
    '<polyline fill="none" stroke="currentColor" points="8,80 712,60"/>' +
    '<text data-fact-id="F-move-return">3.42%</text>' +
    '</svg>',
);

const SENT_DELIVERY = ENCODER.encode(
  canonicalJson({
    run_id: RUN_MOVE,
    delivery_status: 'SENT',
    channel: 'TELEGRAM',
    attempts: 1,
    next_attempt_at: null,
    terminal_at: SCHEDULED_AT,
    failure_reason: null,
    permalink: `https://tracewhy.test/runs/${RUN_MOVE}/`,
  }),
);

interface RunRow {
  runId: string;
  lifecycle: string;
  terminalFailure?: string;
  verdict: string;
  mode?: 'LIVE' | 'REPLAY';
  replayOf?: string;
  stageTimestamps?: Record<string, string>;
}

async function seedRun(db: DbClient, row: RunRow): Promise<void> {
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, replay_of_run_id, stage, stage_timestamps, lifecycle,
            terminal_failure, retry_disposition, narration_status, sufficiency_verdict,
            started_at, completed_at, graph_hash, note_hash, run_hash, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, ?, 'production', ?, 'COMPLETED', ?, ?, ?, 'NEW_TICK_PUBLISH', 'FALLBACK', ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      row.runId,
      `tracewhy:v1:jup:${SCHEDULED_AT}`,
      SCHEDULED_AT,
      `idem:${row.runId}`,
      CONFIG.config_hash,
      row.mode ?? 'LIVE',
      row.replayOf ?? null,
      row.stageTimestamps === undefined ? null : canonicalJson(row.stageTimestamps),
      row.lifecycle,
      row.terminalFailure ?? null,
      row.verdict,
      SCHEDULED_AT,
      SCHEDULED_AT,
      sha(`${row.runId}-graph`),
      sha(`${row.runId}-note`),
      sha(`${row.runId}-run`),
      SCHEDULED_AT,
      SCHEDULED_AT,
    ],
  });
}

async function seedArtifact(db: DbClient, runId: string, kind: string, bytes: Uint8Array): Promise<void> {
  await db.execute({
    sql: `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [runId, kind, bytes, rawHash(bytes), SCHEDULED_AT],
  });
}

let closeDb: (() => Promise<void>) | undefined;
let harnessDb: DbClient | undefined;

beforeAll(async () => {
  const db = await openDb({ url: harnessDbUrl() });
  harnessDb = db;
  closeDb = async () => {
    await db.close();
  };
  await migrate(db);
  const STAGES = { TRIGGERED: SCHEDULED_AT, VERIFIED: SCHEDULED_AT, PUBLISHED: SCHEDULED_AT, COMPLETED: SCHEDULED_AT };
  await seedRun(db, { runId: RUN_MOVE, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', stageTimestamps: STAGES });
  await seedRun(db, { runId: RUN_FAILURE, lifecycle: 'FAILED', terminalFailure: 'DEPENDENCY_UNAVAILABLE', verdict: 'NOT_EVALUATED' });
  await seedRun(db, { runId: RUN_REPLAY, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', mode: 'REPLAY', replayOf: RUN_MOVE });
  await seedRun(db, { runId: RUN_QUIET, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', stageTimestamps: STAGES });

  for (const [runId, kind, mode] of [
    [RUN_MOVE, 'move', 'LIVE'],
    [RUN_FAILURE, 'failure', 'LIVE'],
    [RUN_REPLAY, 'move', 'REPLAY'],
    [RUN_QUIET, 'quiet', 'LIVE'],
  ] as const) {
    const manifest = ENCODER.encode(
      canonicalJson(
        manifestOf(runId, kind === 'failure' ? 'NOT_EVALUATED' : 'CONTEXT_SUFFICIENT', mode, kind === 'failure'),
      ),
    );
    const graph = ENCODER.encode(canonicalJson(graphOf(runId, kind)));
    const note = ENCODER.encode(canonicalJson(noteOf(runId, kind)));
    await seedArtifact(db, runId, 'manifest', manifest);
    await seedArtifact(db, runId, 'graph', graph);
    await seedArtifact(db, runId, 'note', note);
    if (kind === 'move') await seedArtifact(db, runId, 'sparkline', SPARKLINE);
  }
  await seedArtifact(db, RUN_MOVE, 'delivery', SENT_DELIVERY);
});

afterAll(async () => {
  await closeDb?.();
});

async function body(path: string): Promise<string> {
  const response = await fetchPage(path);
  expect(response.status).toBe(200);
  return response.text();
}

describe('run permalink (Task 53)', () => {
  it('orders the three zones: verdict + config → note → facts → events → hypotheses → provenance', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    const order = [
      'data-testid="verdict-strip"',
      'data-testid="config-panel"',
      'data-testid="note-body"',
      'data-testid="fact-table"',
      'data-testid="events-timeline"',
      'data-testid="hypothesis-cards"',
      'data-testid="provenance-footer"',
    ];
    let last = -1;
    for (const probe of order) {
      const at = html.indexOf(probe);
      expect(at, `${probe} missing`).toBeGreaterThan(-1);
      expect(at, `${probe} out of order`).toBeGreaterThan(last);
      last = at;
    }
    // Banners above zone 1 (none on a live production run, so the strip is first).
    expect(html.indexOf('data-testid="zone-status"')).toBeLessThan(html.indexOf('data-testid="zone-evidence"'));
    expect(html.indexOf('data-testid="zone-evidence"')).toBeLessThan(html.indexOf('data-testid="zone-provenance"'));
  });

  it('carries title = run ID + verdict, exactly one h1, and the inlined sparkline with hash-fidelity ids', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    expect(html).toContain(`<title>${RUN_MOVE} — CONTEXT_SUFFICIENT</title>`);
    expect(html.match(/<h1/g)?.length).toBe(1);
    expect(html).toContain('data-testid="move-sparkline"');
    expect(html).toContain('data-fact-id="F-move-return"');
    expect(html).toContain('<polyline');
  });

  it('renders the note as the only prose surface: plan-order sentences with data-fact-id wraps', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    const noteZone = html.slice(html.indexOf('data-testid="note-body"'), html.indexOf('data-testid="fact-table"'));
    expect(noteZone).toContain('3.42%');
    expect(noteZone).toContain('<span data-fact-id="F-move-return">3.42</span>%');
    // The unknown line renders exactly at CONTEXT_SUFFICIENT.
    expect(noteZone).toContain('data-testid="note-unknown"');
    expect(noteZone).toContain('the evidence does not support a defensible single cause');
  });

  it('note.word_count equals the rendered sentence count', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    const noteZone = html.slice(html.indexOf('data-testid="note-headline"'), html.indexOf('data-testid="fact-table"'));
    const sentences = [...noteZone.matchAll(/data-testid="note-sentence"[^>]*>([\s\S]*?)<\/p>/g)].map((m) => m[1]!);
    const headline = noteZone.slice(noteZone.indexOf('>') + 1, noteZone.indexOf('</h1>'));
    const text = [headline, ...sentences]
      .join(' ')
      .replaceAll(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const count = text.split(' ').filter(Boolean).length;
    expect(count).toBeGreaterThan(0);
    const note = noteOf(RUN_MOVE, 'move') as { word_count: number };
    expect(count).toBe(note.word_count);
  });

  it('the failure fixture renders one status sentence, no hypothesis cards, and expected-vs-observed', async () => {
    const html = await body(`/runs/${RUN_FAILURE}/`);
    const sentences = html.match(/data-testid="note-sentence"/g) ?? [];
    expect(sentences.length).toBe(1);
    expect(html).not.toContain('data-testid="hypothesis-cards"');
    expect(html).not.toContain('data-testid="unknown-quiet-card"');
    expect(html).toContain('data-testid="status-panel"');
    expect(html).toContain('data-testid="panel-expected"');
    expect(html).toContain('data-testid="panel-observed"');
    expect(html).toContain('data-terminal-failure="DEPENDENCY_UNAVAILABLE"');
    expect(html).toContain('DEPENDENCY_UNAVAILABLE');
    expect(html).toContain(`<title>${RUN_FAILURE} — NOT_EVALUATED</title>`);
  });

  it('the replay fixture renders the REPLAY banner with the violet accent', async () => {
    const html = await body(`/runs/${RUN_REPLAY}/`);
    expect(html).toContain('data-testid="banner-replay"');
    expect(html).toContain('border-replay');
    expect(html).toContain(`data-testid="banner-original-run-id"`);
    expect(html).toContain('recorded evidence, not live');
  });

  it('renders the stage timeline strip from the runs row stage_timestamps', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    expect(html).toContain('data-testid="run-timeline-strip"');
    expect(html).toContain('data-token="SUCCEEDED"');
    expect(html).toContain('data-dim="PUBLISHED"');
    expect(html).not.toContain('data-quiet="true"');
  });

  it('a quiet tick renders the gray-blue timeline with QUIET tokens', async () => {
    const html = await body(`/runs/${RUN_QUIET}/`);
    expect(html).toContain('data-testid="run-timeline-strip"');
    expect(html).toContain('data-quiet="true"');
    expect(html).toContain('data-token="QUIET"');
    expect(html).not.toContain('data-token="SUCCEEDED"');
  });

  it('the quiet fixture renders zero hypothesis cards', async () => {
    const html = await body(`/runs/${RUN_QUIET}/`);
    expect(html).not.toContain('data-testid="hypothesis-cards"');
    expect(html).not.toContain('data-testid="hypothesis-card"');
    expect(html).not.toContain('data-testid="unknown-quiet-card"');
    expect(html).toContain('data-testid="note-unknown"');
  });

  it('keeps the zero-JS register: zero script tags, style tags, and style attributes', async () => {
    for (const path of [`/runs/${RUN_MOVE}/`, `/runs/${RUN_MOVE}/print`, `/runs/${RUN_FAILURE}/`, '/docs/attribution']) {
      const html = await body(path);
      expect(html).not.toMatch(/<script/i);
      expect(html).not.toMatch(/<style/i);
      expect(html).not.toMatch(/ style="/);
    }
  });

  it('serves no-cache HTML with a content-derived ETag and 304s on revalidation', async () => {
    const first = await fetchPage(`/runs/${RUN_MOVE}/`);
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toContain('no-cache');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();
    const revalidated = await fetchPage(`/runs/${RUN_MOVE}/`, { headers: { 'if-none-match': etag! } });
    expect(revalidated.status).toBe(304);
  });

  it('a delivery transition changes the etag: the old If-None-Match gets 200, never a stale 304', async () => {
    const first = await fetchPage(`/runs/${RUN_MOVE}/`);
    const oldEtag = first.headers.get('etag')!;
    // Mutate the mutable delivery row: SENT → PENDING (§22 transition class).
    const pending = ENCODER.encode(
      canonicalJson({
        run_id: RUN_MOVE,
        delivery_status: 'PENDING',
        channel: 'TELEGRAM',
        attempts: 2,
        next_attempt_at: SCHEDULED_AT,
        terminal_at: null,
        failure_reason: null,
        permalink: null,
      }),
    );
    await harnessDb!.execute({
      sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
      args: [pending, rawHash(pending), RUN_MOVE, 'delivery'],
    });
    try {
      const revalidated = await fetchPage(`/runs/${RUN_MOVE}/`, { headers: { 'if-none-match': oldEtag } });
      expect(revalidated.status).toBe(200);
      expect(revalidated.headers.get('etag')).not.toBe(oldEtag);
      const html = await revalidated.text();
      expect(html).toContain('data-testid="delivery-row"');
      expect(html).toContain('PENDING');
    } finally {
      // Restore the SENT projection so later suites and re-runs stay clean.
      await harnessDb!.execute({
        sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
        args: [SENT_DELIVERY, rawHash(SENT_DELIVERY), RUN_MOVE, 'delivery'],
      });
    }
  });

  it('404s unknown runs on both HTML routes', async () => {
    expect((await fetchPage('/runs/00000000-0000-4000-8000-ffffffffffff/')).status).toBe(404);
    expect((await fetchPage('/runs/00000000-0000-4000-8000-ffffffffffff/print')).status).toBe(404);
  });
});

describe('print view (Task 53)', () => {
  it('renders the same DOM with the print stylesheet, note zone, and footnote-style citations', async () => {
    const html = await body(`/runs/${RUN_MOVE}/print`);
    expect(html).toMatch(/\/_astro\/print\.[A-Za-z0-9]+\.css/);
    expect(html).toContain('data-testid="note-body"');
    expect(html).toContain('data-testid="fact-table"');
    expect(html).toContain('data-testid="provenance-footer"');
    // Footnote-style citations: fact-id anchors survive as stable references.
    expect(html).toContain('data-fact-id="F-move-return"');
    expect(html).toContain('id="HYP:1"');
    expect(html).toContain(`<title>${RUN_MOVE} (print) — CONTEXT_SUFFICIENT</title>`);
  });
});

describe('attribution reference (Task 53)', () => {
  it('documents the official unmodified marks and FR-24 placement rules, zero-JS', async () => {
    const html = await body('/docs/attribution');
    expect(html).toContain('/brand/third-party/coingecko-mark.svg');
    expect(html).toContain('/brand/third-party/geckoterminal-mark.svg');
    expect(html).toContain('Data powered by CoinGecko API');
    expect(html).toContain('On-chain data provided by GeckoTerminal');
    expect(html).toMatch(/implies\s+partnership or endorsement/);
    expect(html).not.toMatch(/<script/i);
  });
});
