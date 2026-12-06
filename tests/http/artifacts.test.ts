/**
 * Task 42 — artifact JSON routes and cache classes (SPEC-BE §17/§18).
 *
 * Fixtures are seeded directly into the harness's throwaway file database;
 * every HTTP assertion then runs against the live built server, pinning:
 *
 * - `/runs/index.json` — last 50 runs newest-first, `delivery_status`
 *   projected from the mutable `delivery` artifact row with `NOT_SENT` for
 *   runs that had no push trigger (quiet ticks and replay runs, §22),
 *   served under `Cache-Control: no-cache` with a payload-hash `ETag`;
 * - `/runs/{id}/manifest.json|graph.json|note.json` — the exact stored
 *   bytes under `Cache-Control: public, max-age=31536000, immutable`;
 * - `/runs/{id}/delivery.json` — the mutable `delivery` row's bytes under
 *   `Cache-Control: no-store`, the deterministic `NOT_SENT` projection when
 *   no trigger exists;
 * - JSON content types everywhere (no markup can ever appear), 404 unknown
 *   runs, and fail-closed 500s with the CSP register header still present
 *   when the stored bytes fail their integrity check;
 * - the B5 pin: serving SQL naming `artifacts` or `deliveries` throws in
 *   the `publicQuery` data-layer scanner.
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../src/config/target';
import { canonicalJson, rawHash } from '../../src/lib/canonical';
import { migrate, openDb, publicQuery, type DbClient } from '../../src/lib/db/client';
import { loadRunBundle, loadRunsIndex } from '../../src/lib/public/load';
import { fetchPage, harnessDbUrl } from './harness';

const CONFIG = loadTargetConfig('production');
const T0 = Date.parse('2026-12-06T00:00:00.000Z');
const TICK_MS = 15 * 60 * 1000;
const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

// Fixed UUID-shaped ids; the newest-first index order is E, A, B, C, D.
const RUN_A = '00000000-0000-4000-8000-00000000000a'; // published move run, delivery SENT
const RUN_B = '00000000-0000-4000-8000-00000000000b'; // quiet REPLAY run, no push trigger
const RUN_C = '00000000-0000-4000-8000-00000000000c'; // terminal failure, delivery PENDING
const RUN_D = '00000000-0000-4000-8000-00000000000d'; // tampered manifest projection
const RUN_E = '00000000-0000-4000-8000-00000000000e'; // in-flight RUNNING run

const MANIFEST_A = ENCODER.encode(
  // Deliberately non-canonical key order — re-encoding would reorder keys,
  // so byte equality proves the route serves stored bytes untouched.
  `{"stored_keys":{"manifest":"${'a'.repeat(64)}","graph":"${'b'.repeat(64)}","note":"${'c'.repeat(64)}"},"run_id":"${RUN_A}"}`,
);
const GRAPH_A = ENCODER.encode(
  canonicalJson({ run_id: RUN_A, hypotheses: [], sufficiency: { verdict: 'CONTEXT_SUFFICIENT' } }),
);
const NOTE_A = ENCODER.encode(canonicalJson({ run_id: RUN_A, verdict: 'CONTEXT_SUFFICIENT' }));
const SPARKLINE_A = ENCODER.encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="160"></svg>',
);
const DELIVERY_A = ENCODER.encode(
  canonicalJson({
    run_id: RUN_A,
    delivery_status: 'SENT',
    channel: 'TELEGRAM',
    attempts: 1,
    next_attempt_at: null,
    terminal_at: '2026-12-06T00:31:05.000Z',
    failure_reason: null,
    permalink: `https://tracewhy.test/runs/${RUN_A}/`,
  }),
);
const DELIVERY_C = ENCODER.encode(
  canonicalJson({
    run_id: RUN_C,
    delivery_status: 'PENDING',
    channel: 'TELEGRAM',
    attempts: 2,
    next_attempt_at: '2026-12-06T00:07:00.000Z',
    terminal_at: null,
    failure_reason: null,
    permalink: null,
  }),
);
const MANIFEST_B = ENCODER.encode(canonicalJson({ run_id: RUN_B, stored_keys: {} }));
const GRAPH_B = ENCODER.encode(canonicalJson({ run_id: RUN_B, hypotheses: [] }));
const NOTE_B = ENCODER.encode(canonicalJson({ run_id: RUN_B, verdict: 'CONTEXT_SUFFICIENT' }));
const MANIFEST_D = ENCODER.encode(canonicalJson({ run_id: RUN_D, stored_keys: {} }));
const GRAPH_D = ENCODER.encode(canonicalJson({ run_id: RUN_D, hypotheses: [] }));
const NOTE_D = ENCODER.encode(canonicalJson({ run_id: RUN_D, verdict: 'CONTEXT_SUFFICIENT' }));

interface RunFixture {
  runId: string;
  offsetTicks: number;
  stage: string;
  lifecycle: string;
  terminalFailure?: string;
  retryDisposition?: string;
  narrationStatus?: string;
  sufficiencyVerdict?: string;
  mode?: 'LIVE' | 'REPLAY';
  replayOf?: string;
  graphHash?: string;
  noteHash?: string;
  runHash?: string;
  started?: boolean;
  completed?: boolean;
}

const RUN_FIXTURES: RunFixture[] = [
  {
    runId: RUN_E,
    offsetTicks: 3,
    stage: 'TRIGGERED',
    lifecycle: 'RUNNING',
    started: true,
  },
  {
    runId: RUN_A,
    offsetTicks: 2,
    stage: 'COMPLETED',
    lifecycle: 'SUCCEEDED',
    retryDisposition: 'NEW_TICK_PUBLISH',
    narrationStatus: 'LLM_ACCEPTED',
    sufficiencyVerdict: 'CONTEXT_SUFFICIENT',
    graphHash: rawHash(GRAPH_A),
    noteHash: rawHash(NOTE_A),
    runHash: rawHash(new TextEncoder().encode(`${RUN_A}-run`)),
    started: true,
    completed: true,
  },
  {
    runId: RUN_B,
    offsetTicks: 1,
    stage: 'COMPLETED',
    lifecycle: 'SUCCEEDED',
    mode: 'REPLAY',
    replayOf: RUN_A,
    retryDisposition: 'NEW_TICK_PUBLISH',
    narrationStatus: 'FALLBACK',
    sufficiencyVerdict: 'CONTEXT_SUFFICIENT',
    graphHash: rawHash(GRAPH_B),
    noteHash: rawHash(NOTE_B),
    runHash: rawHash(new TextEncoder().encode(`${RUN_B}-run`)),
    started: true,
    completed: true,
  },
  {
    runId: RUN_C,
    offsetTicks: 0,
    stage: 'RESOLVED',
    lifecycle: 'FAILED',
    terminalFailure: 'DEPENDENCY_UNAVAILABLE',
    sufficiencyVerdict: 'NOT_EVALUATED',
    started: true,
    completed: true,
  },
  {
    runId: RUN_D,
    offsetTicks: -1,
    stage: 'COMPLETED',
    lifecycle: 'SUCCEEDED',
    retryDisposition: 'NEW_TICK_PUBLISH',
    narrationStatus: 'LLM_ACCEPTED',
    sufficiencyVerdict: 'CONTEXT_SUFFICIENT',
    graphHash: rawHash(GRAPH_D),
    noteHash: rawHash(NOTE_D),
    runHash: rawHash(new TextEncoder().encode(`${RUN_D}-run`)),
    started: true,
    completed: true,
  },
];

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

async function seedRun(db: DbClient, fixture: RunFixture): Promise<void> {
  const scheduledAt = new Date(T0 + fixture.offsetTicks * TICK_MS).toISOString();
  const startedAt = fixture.started === true ? `${scheduledAt.slice(0, -1)}2Z` : null;
  const completedAt = fixture.completed === true ? `${scheduledAt.slice(0, -1)}30Z` : null;
  await db.execute({
    sql: `INSERT INTO runs (
            run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
            target_config_hash, mode, profile, replay_of_run_id, stage, lifecycle,
            terminal_failure, retry_disposition, narration_status, sufficiency_verdict,
            started_at, completed_at, graph_hash, note_hash, run_hash, created_at, updated_at
          )
          VALUES (?, ?, ?, 'SCHEDULED', ?, ?, ?, 'production', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      fixture.runId,
      `tracewhy:v1:jup:${scheduledAt}`,
      scheduledAt,
      `idem:${fixture.runId}`,
      CONFIG.config_hash,
      fixture.mode ?? 'LIVE',
      fixture.replayOf ?? null,
      fixture.stage,
      fixture.lifecycle,
      fixture.terminalFailure ?? null,
      fixture.retryDisposition ?? null,
      fixture.narrationStatus ?? null,
      fixture.sufficiencyVerdict ?? null,
      startedAt,
      completedAt,
      fixture.graphHash ?? null,
      fixture.noteHash ?? null,
      fixture.runHash ?? null,
      scheduledAt,
      completedAt ?? scheduledAt,
    ],
  });
}

async function seedArtifact(
  db: DbClient,
  runId: string,
  kind: string,
  bytes: Uint8Array,
  sha256: string = rawHash(bytes),
): Promise<void> {
  await db.execute({
    sql: `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
          VALUES (?, ?, ?, ?, ?)`,
    args: [runId, kind, bytes, sha256, new Date(T0).toISOString()],
  });
}

async function seedFixtures(db: DbClient): Promise<void> {
  for (const fixture of RUN_FIXTURES) {
    await seedRun(db, fixture);
  }
  for (const kind of ['manifest', 'graph', 'note', 'sparkline'] as const) {
    const bytes =
      kind === 'manifest' ? MANIFEST_A : kind === 'graph' ? GRAPH_A : kind === 'note' ? NOTE_A : SPARKLINE_A;
    await seedArtifact(db, RUN_A, kind, bytes);
  }
  await seedArtifact(db, RUN_A, 'delivery', DELIVERY_A);
  await seedArtifact(db, RUN_B, 'manifest', MANIFEST_B);
  await seedArtifact(db, RUN_B, 'graph', GRAPH_B);
  await seedArtifact(db, RUN_B, 'note', NOTE_B);
  await seedArtifact(db, RUN_C, 'delivery', DELIVERY_C);
  await seedArtifact(db, RUN_D, 'manifest', MANIFEST_D, rawHash(new TextEncoder().encode('tampered')));
  await seedArtifact(db, RUN_D, 'graph', GRAPH_D);
  await seedArtifact(db, RUN_D, 'note', NOTE_D);
}

describe('artifact serving (Task 42)', () => {
  let db: DbClient;

  beforeAll(async () => {
    db = await openDb({ url: harnessDbUrl() });
    await migrate(db);
    await seedFixtures(db);
  });

  afterAll(async () => {
    await db.close();
  });

  it('publicQuery refuses serving SQL naming artifacts or deliveries (B5 pin)', async () => {
    await expect(publicQuery(db, 'SELECT sha256, bytes FROM artifacts')).rejects.toThrow(
      /serving allowlist/,
    );
    await expect(
      publicQuery(db, 'SELECT delivery_status FROM deliveries WHERE run_id = ?'),
    ).rejects.toThrow(/serving allowlist/);
    await expect(
      publicQuery(
        db,
        `INSERT INTO deliveries (delivery_id, run_id, channel, delivery_status, attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ),
    ).rejects.toThrow(/serving allowlist/);
  });

  it('the runs index lists newest-first with NOT_SENT for quiet and replay runs', async () => {
    const response = await fetchPage('/runs/index.json');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(response.headers.get('cache-control')).toBe('no-cache');

    const bodyText = await response.text();
    const body = JSON.parse(bodyText) as { runs: Array<Record<string, unknown>> };
    // The harness database is shared: later HTTP test files may have added
    // their own runs. Scope the newest-first and projection assertions to
    // this file's seeded fixtures.
    const seeded = body.runs.filter((entry) =>
      [RUN_E, RUN_A, RUN_B, RUN_C, RUN_D].includes(String(entry.run_id)),
    );
    expect(seeded.map((entry) => entry.run_id)).toEqual([RUN_E, RUN_A, RUN_B, RUN_C, RUN_D]);

    const [e, a, b, c, d] = seeded;
    expect(e).toMatchObject({
      lifecycle: 'RUNNING',
      mode: 'LIVE',
      delivery_status: 'NOT_SENT',
      note_hash: null,
      graph_hash: null,
    });
    expect(a).toMatchObject({
      lifecycle: 'SUCCEEDED',
      mode: 'LIVE',
      delivery_status: 'SENT',
      narration_status: 'LLM_ACCEPTED',
      sufficiency_verdict: 'CONTEXT_SUFFICIENT',
      note_hash: rawHash(NOTE_A),
      graph_hash: rawHash(GRAPH_A),
      config_hash: CONFIG.config_hash,
    });
    expect('terminal_failure' in a!).toBe(false);
    expect(b).toMatchObject({ mode: 'REPLAY', delivery_status: 'NOT_SENT' });
    expect(c).toMatchObject({
      lifecycle: 'FAILED',
      terminal_failure: 'DEPENDENCY_UNAVAILABLE',
      delivery_status: 'PENDING',
      sufficiency_verdict: 'NOT_EVALUATED',
    });
    expect(d).toMatchObject({ lifecycle: 'SUCCEEDED', delivery_status: 'NOT_SENT' });

    // Deterministic body: canonical JSON, and the ETag is the payload hash.
    expect(canonicalJson(body)).toBe(bodyText);
    expect(response.headers.get('etag')).toBe(`"${rawHash(ENCODER.encode(bodyText))}"`);
  });

  it('the index revalidates through its ETag (304 on if-none-match)', async () => {
    const first = await fetchPage('/runs/index.json');
    const etag = first.headers.get('etag');
    expect(etag).toBeTruthy();

    const second = await fetchPage('/runs/index.json', { headers: { 'if-none-match': etag ?? '' } });
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.headers.get('cache-control')).toBe('no-cache');
  });

  it('artifact routes serve stored bytes byte-identical under the immutable class', async () => {
    const stored: Array<[string, Uint8Array]> = [
      [`/runs/${RUN_A}/manifest.json`, MANIFEST_A],
      [`/runs/${RUN_A}/graph.json`, GRAPH_A],
      [`/runs/${RUN_A}/note.json`, NOTE_A],
    ];
    for (const [path, bytes] of stored) {
      const response = await fetchPage(path);
      expect(response.status, path).toBe(200);
      expect(response.headers.get('content-type'), path).toBe('application/json');
      expect(response.headers.get('cache-control'), path).toBe(
        'public, max-age=31536000, immutable',
      );

      const body = new Uint8Array(await response.arrayBuffer());
      expect(sameBytes(body, bytes), path).toBe(true);

      const row = await publicQuery(
        db,
        'SELECT sha256 FROM public_artifacts WHERE run_id = ? AND artifact_kind = ?',
        [RUN_A, path.endsWith('manifest.json') ? 'manifest' : path.endsWith('graph.json') ? 'graph' : 'note'],
      );
      expect(rawHash(body)).toBe(String(row.rows[0]?.sha256));
    }
  });

  it('delivery.json serves stored bytes under no-store and synthesizes NOT_SENT without a trigger', async () => {
    const sent = await fetchPage(`/runs/${RUN_A}/delivery.json`);
    expect(sent.status).toBe(200);
    expect(sent.headers.get('content-type')).toBe('application/json');
    expect(sent.headers.get('cache-control')).toBe('no-store');
    const sentBytes = new Uint8Array(await sent.arrayBuffer());
    expect(sameBytes(sentBytes, DELIVERY_A)).toBe(true);

    // RUN_B is a quiet REPLAY run: no delivery worker trigger ever wrote a
    // row, so the endpoint serves the deterministic NOT_SENT projection.
    const quiet = await fetchPage(`/runs/${RUN_B}/delivery.json`);
    expect(quiet.status).toBe(200);
    expect(quiet.headers.get('content-type')).toBe('application/json');
    expect(quiet.headers.get('cache-control')).toBe('no-store');
    const quietText = DECODER.decode(new Uint8Array(await quiet.arrayBuffer()));
    const quietBody = JSON.parse(quietText) as Record<string, unknown>;
    expect(quietBody).toEqual({
      run_id: RUN_B,
      delivery_status: 'NOT_SENT',
      channel: null,
      attempts: 0,
      next_attempt_at: null,
      terminal_at: null,
      failure_reason: null,
      permalink: null,
    });
    expect(canonicalJson(quietBody)).toBe(quietText);
  });

  it('unknown runs 404 as JSON under no-store on every artifact route', async () => {
    const missing = `${RUN_A}missing`;
    for (const suffix of ['manifest.json', 'graph.json', 'note.json', 'delivery.json']) {
      const response = await fetchPage(`/runs/${missing}/${suffix}`);
      expect(response.status, suffix).toBe(404);
      expect(response.headers.get('content-type'), suffix).toBe('application/json');
      expect(response.headers.get('cache-control'), suffix).toBe('no-store');
    }
  });

  it('a tampered projection fails closed with the register header still present on error', async () => {
    const response = await fetchPage(`/runs/${RUN_D}/manifest.json`);
    expect(response.status).toBe(500);
    const csp = response.headers.get('content-security-policy');
    expect(csp, 'error responses must carry the register header').toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
  });

  it('the loader returns the run bundle and synthesizes NOT_SENT delivery for quiet runs', async () => {
    const bundle = await loadRunBundle(db, RUN_A);
    expect(bundle).not.toBeNull();
    expect(bundle?.run).toMatchObject({
      run_id: RUN_A,
      lifecycle: 'SUCCEEDED',
      profile: 'production',
      mode: 'LIVE',
      narration_status: 'LLM_ACCEPTED',
      sufficiency_verdict: 'CONTEXT_SUFFICIENT',
      note_hash: rawHash(NOTE_A),
    });
    expect(bundle?.run.terminal_failure).toBeUndefined();
    expect(sameBytes(bundle?.manifest ?? new Uint8Array(), MANIFEST_A)).toBe(true);
    expect(sameBytes(bundle?.graph ?? new Uint8Array(), GRAPH_A)).toBe(true);
    expect(sameBytes(bundle?.note ?? new Uint8Array(), NOTE_A)).toBe(true);
    expect(sameBytes(bundle?.delivery ?? new Uint8Array(), DELIVERY_A)).toBe(true);
    expect(bundle?.sparkline).not.toBeNull();

    const quiet = await loadRunBundle(db, RUN_B);
    expect(quiet).not.toBeNull();
    expect(quiet?.run.mode).toBe('REPLAY');
    expect(quiet?.sparkline).toBeNull();
    const quietText = DECODER.decode(quiet?.delivery ?? new Uint8Array());
    expect(JSON.parse(quietText)).toMatchObject({ run_id: RUN_B, delivery_status: 'NOT_SENT' });

    expect(await loadRunBundle(db, `${RUN_A}missing`)).toBeNull();
  });

  it('loadRunsIndex computes the newest-first entries with projected delivery status', async () => {
    const entries = await loadRunsIndex(db);
    // Shared harness database: assert against this file's seeded fixtures
    // only (later HTTP test files may have added their own runs).
    const seeded = entries.filter((entry) =>
      [RUN_E, RUN_A, RUN_B, RUN_C, RUN_D].includes(entry.run_id),
    );
    expect(seeded.map((entry) => entry.run_id)).toEqual([RUN_E, RUN_A, RUN_B, RUN_C, RUN_D]);
    expect(seeded.map((entry) => entry.delivery_status)).toEqual([
      'NOT_SENT',
      'SENT',
      'NOT_SENT',
      'PENDING',
      'NOT_SENT',
    ]);
    expect(entries.find((entry) => entry.run_id === RUN_E)?.config_hash).toBe(CONFIG.config_hash);
    expect(entries.find((entry) => entry.run_id === RUN_C)?.terminal_failure).toBe(
      'DEPENDENCY_UNAVAILABLE',
    );
    expect(entries.find((entry) => entry.run_id === RUN_A)?.terminal_failure).toBeUndefined();
  });
});
