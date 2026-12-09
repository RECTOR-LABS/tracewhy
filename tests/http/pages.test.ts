/**
 * Task 55 — the §5 status matrix through real routes, over the §20 fixture
 * bundle set (fresh move, quiet, replay, failure, failed quiet, demo profile,
 * artifactless run), seeded into the harness's throwaway file database at a
 * tick older than every other suite's fixtures (id prefix 0e…) so runs-index
 * ordering stays untouched. Pins, end to end over the live built server:
 *
 * - failure states render no explanatory note; quiet renders zero hypothesis
 *   cards; the replay banner renders on replay and only on replay;
 * - the demo badge renders only on demo-profile runs;
 * - delivery: quiet/replay render `NOT_SENT`, never `SENT`; a FAILED delivery
 *   never changes verdict, lifecycle or note body and carries no causal
 *   language (T53 carry, Task 55);
 * - a failed quiet run still terminates its timeline strip with FAILED — the
 *   quiet styling never hides a terminal failure (T53 carry, Task 55);
 * - a known run with a missing bundle renders the designed fail-closed 503
 *   state, never a bare 500 or partial evidence (T53 carry, Task 55);
 * - regenerating the `delivery` projection never invalidates the manifest
 *   chain: `manifest.json` stays byte-identical while the page's delivery
 *   row and ETag follow the mutable projection (§17);
 * - hash fidelity (SPEC-FE §1.3/§199): every rendered `data-fact-id` resolves
 *   in the graph and the rendered string equals the graph's decimal string,
 *   byte-for-byte; attribution renders only from the manifest;
 * - no enum code string renders in the run permalink's layer-1 visible text
 *   (reader-first plan Task 4): the front door reads plain language, enum
 *   codes live only inside disclosures or title text.
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { outcomeSentence } from '../../src/components/evidence/status';
import { canonicalJson, rawHash } from '../../src/lib/canonical';
import { migrate, openDb } from '../../src/lib/db/client';
import { ENUM_TOKENS, layer1VisibleText } from '../reader/layer1';
import { fetchPage, harnessDbUrl } from './harness';
import {
  task55Delivery,
  task55Graph,
  task55Manifest,
  task55Note,
  task55SeedArtifact,
  task55SeedRun,
  task55Sha,
  TASK55_SPARKLINE,
} from './task55-fixtures';

const RUN_MOVE = '0e000000-0000-4000-8000-0000000000b1'; // fresh move, SENT delivery
const RUN_QUIET = '0e000000-0000-4000-8000-0000000000b2'; // quiet, NO delivery artifact
const RUN_REPLAY = '0e000000-0000-4000-8000-0000000000b3'; // replay of RUN_MOVE, NOT_SENT
const RUN_FAILED_QUIET = '0e000000-0000-4000-8000-0000000000b4'; // quiet graph, FAILED run, FAILED delivery
const RUN_DEMO = '0e000000-0000-4000-8000-0000000000b5'; // demo profile
const RUN_ARTIFACTLESS = '0e000000-0000-4000-8000-0000000000b6'; // run row only — fail-closed
const RUN_FAILURE = '0e000000-0000-4000-8000-0000000000b7'; // terminal failure

let closeDb: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const db = await openDb({ url: harnessDbUrl() });
  closeDb = async () => {
    await db.close();
  };
  await migrate(db);
  await task55SeedRun(db, { runId: RUN_MOVE, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', withStages: true });
  await task55SeedRun(db, { runId: RUN_QUIET, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', withStages: true });
  await task55SeedRun(db, {
    runId: RUN_REPLAY,
    lifecycle: 'SUCCEEDED',
    verdict: 'CONTEXT_SUFFICIENT',
    mode: 'REPLAY',
    replayOf: RUN_MOVE,
    withStages: true,
  });
  await task55SeedRun(db, {
    runId: RUN_FAILED_QUIET,
    lifecycle: 'FAILED',
    terminalFailure: 'INTERNAL_ERROR',
    verdict: 'CONTEXT_SUFFICIENT',
    withStages: true,
  });
  await task55SeedRun(db, {
    runId: RUN_DEMO,
    lifecycle: 'SUCCEEDED',
    verdict: 'CONTEXT_SUFFICIENT',
    profile: 'demo',
    withStages: true,
  });
  await task55SeedRun(db, { runId: RUN_ARTIFACTLESS, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT' });
  await task55SeedRun(db, {
    runId: RUN_FAILURE,
    lifecycle: 'FAILED',
    terminalFailure: 'DEPENDENCY_UNAVAILABLE',
    verdict: 'NOT_EVALUATED',
  });

  for (const [runId, kind, verdict] of [
    [RUN_MOVE, 'move', 'CONTEXT_SUFFICIENT'],
    [RUN_QUIET, 'quiet', 'CONTEXT_SUFFICIENT'],
    [RUN_REPLAY, 'move', 'CONTEXT_SUFFICIENT'],
    [RUN_FAILED_QUIET, 'quiet', 'CONTEXT_SUFFICIENT'],
    [RUN_DEMO, 'move', 'CONTEXT_SUFFICIENT'],
    [RUN_FAILURE, 'failure', 'NOT_EVALUATED'],
  ] as const) {
    const mode = runId === RUN_REPLAY ? 'REPLAY' : 'LIVE';
    const profile = runId === RUN_DEMO ? 'demo' : 'production';
    await task55SeedArtifact(
      db,
      runId,
      'manifest',
      new TextEncoder().encode(canonicalJson(task55Manifest({ runId, verdict, mode, kind, profile }))),
    );
    await task55SeedArtifact(db, runId, 'graph', new TextEncoder().encode(canonicalJson(task55Graph(runId, kind))));
    await task55SeedArtifact(db, runId, 'note', new TextEncoder().encode(canonicalJson(task55Note(runId, kind))));
    if (kind === 'move') await task55SeedArtifact(db, runId, 'sparkline', TASK55_SPARKLINE);
  }
  await task55SeedArtifact(db, RUN_MOVE, 'delivery', task55Delivery(RUN_MOVE, 'SENT', null));
  await task55SeedArtifact(db, RUN_REPLAY, 'delivery', task55Delivery(RUN_REPLAY, 'NOT_SENT', null));
  await task55SeedArtifact(
    db,
    RUN_FAILED_QUIET,
    'delivery',
    task55Delivery(RUN_FAILED_QUIET, 'FAILED', 'TELEGRAM_HTTP_502'),
  );
});

afterAll(async () => {
  // The demo-profile fixture must not outlive this suite: scheduler.test
  // asserts exactly one demo run in the shared harness database.
  const db = await openDb({ url: harnessDbUrl() });
  try {
    await db.execute({ sql: 'DELETE FROM public_artifacts WHERE run_id = ?', args: [RUN_DEMO] });
    await db.execute({ sql: 'DELETE FROM runs WHERE run_id = ?', args: [RUN_DEMO] });
  } finally {
    await db.close();
  }
  await closeDb?.();
});

async function body(path: string, status = 200): Promise<string> {
  const response = await fetchPage(path);
  expect(response.status, path).toBe(status);
  return response.text();
}

describe('§5 matrix through real routes (Task 55)', () => {
  it('failure states render no explanatory note: one status sentence, no hypothesis cards, the operational panel', async () => {
    const html = await body(`/runs/${RUN_FAILURE}/`);
    expect((html.match(/data-testid="note-sentence"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('data-testid="hypothesis-cards"');
    expect(html).not.toContain('data-testid="unknown-quiet-card"');
    expect(html).toContain('data-testid="status-panel"');
    expect(html).toContain('data-testid="panel-no-note"');
    expect(html).toContain('No evidence-based explanatory note exists for this run.');
  });

  it('quiet renders zero hypothesis cards', async () => {
    const html = await body(`/runs/${RUN_QUIET}/`);
    expect(html).not.toContain('data-testid="hypothesis-card"');
    expect(html).not.toContain('data-testid="hypothesis-cards"');
    expect(html).not.toContain('data-testid="unknown-quiet-card"');
  });

  it('the replay banner renders on replay and only on replay', async () => {
    const replay = await body(`/runs/${RUN_REPLAY}/`);
    expect(replay).toContain('data-testid="banner-replay"');
    expect(replay).toContain('role="note"');
    expect(replay).toContain('border-replay');
    for (const live of [RUN_MOVE, RUN_QUIET, RUN_FAILURE]) {
      const html = await body(`/runs/${live}/`);
      expect(html, live).not.toContain('data-testid="banner-replay"');
    }
  });

  it('the demo badge renders only on demo-profile runs', async () => {
    const demo = await body(`/runs/${RUN_DEMO}/`);
    expect(demo).toContain('data-testid="banner-demo"');
    expect(demo).toContain('DEMO SCHEDULE');
    for (const production of [RUN_MOVE, RUN_QUIET, RUN_FAILURE]) {
      const html = await body(`/runs/${production}/`);
      expect(html, production).not.toContain('data-testid="banner-demo"');
    }
  });

  it('quiet and replay delivery rows read NOT_SENT, never SENT', async () => {
    const quiet = await body(`/runs/${RUN_QUIET}/`);
    const replay = await body(`/runs/${RUN_REPLAY}/`);
    for (const [html, name] of [
      [quiet, 'quiet'],
      [replay, 'replay'],
    ] as const) {
      const row = html.slice(
        html.indexOf('data-testid="delivery-row"'),
        html.indexOf('data-testid="provenance-footer"'),
      );
      expect(row, name).toContain('data-delivery-status="NOT_SENT"');
      expect(row, name).not.toContain('data-delivery-status="SENT"');
      expect(row, name).toContain('no push trigger (quiet tick / replay)');
    }
  });

  it('a FAILED delivery never changes verdict, lifecycle or note body, and carries no causal language', async () => {
    const html = await body(`/runs/${RUN_FAILED_QUIET}/`);
    expect(html).toContain(`<title>${RUN_FAILED_QUIET} — CONTEXT_SUFFICIENT</title>`);
    expect(html).toContain('data-testid="status-panel"');
    expect(html).toContain('The run failed'); // the operational panel states the lifecycle in plain words
    const row = html.slice(
      html.indexOf('data-testid="delivery-row"'),
      html.indexOf('data-testid="provenance-footer"'),
    );
    expect(row).toContain('data-delivery-status="FAILED"');
    expect(row).toContain('TELEGRAM_HTTP_502');
    // No causal language: the failure reason is an opaque token, and the
    // delivery zone adds no because/cause/due-to prose.
    expect(row).not.toMatch(/because|caused by|due to/i);
    const noteZone = html.slice(html.indexOf('data-testid="note-body"'), html.indexOf('data-testid="fact-table"'));
    expect(noteZone).toContain('no configured move was found in closed candles');
  });

  it('a FAILED delivery on a healthy run never corrupts verdict, lifecycle or note body', async () => {
    // RUN_MOVE is SUCCEEDED with no terminal failure: flipping only its
    // delivery projection to FAILED must leave every run-level surface
    // byte-identical — the failure lives in the delivery row alone.
    const before = await body(`/runs/${RUN_MOVE}/`);
    const noteBefore = before.slice(before.indexOf('data-testid="note-body"'), before.indexOf('data-testid="fact-table"'));
    expect(before).toContain(`<title>${RUN_MOVE} — CONTEXT_SUFFICIENT</title>`);
    expect(before).not.toContain('data-testid="status-panel"');
    const db = await openDb({ url: harnessDbUrl() });
    try {
      const failed = task55Delivery(RUN_MOVE, 'FAILED', 'TELEGRAM_HTTP_502');
      await db.execute({
        sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
        args: [failed, rawHash(failed), RUN_MOVE, 'delivery'],
      });
      try {
        const after = await body(`/runs/${RUN_MOVE}/`);
        expect(after).toContain(`<title>${RUN_MOVE} — CONTEXT_SUFFICIENT</title>`);
        expect(after).not.toContain('data-testid="status-panel"'); // no run lifecycle corruption
        const noteAfter = after.slice(
          after.indexOf('data-testid="note-body"'),
          after.indexOf('data-testid="fact-table"'),
        );
        // Non-vacuity guards: if either marker is missing (indexOf → −1) or
        // fact-table precedes note-body, both slices collapse and the
        // byte-identical check would pass on '' === ''. slice() excludes the
        // end marker, so assert marker presence and order on the full page.
        expect(before.indexOf('data-testid="note-body"')).toBeGreaterThan(-1);
        expect(before.indexOf('data-testid="fact-table"')).toBeGreaterThan(
          before.indexOf('data-testid="note-body"'),
        );
        expect(noteAfter).toBe(noteBefore); // the note body is byte-identical
        const row = after.slice(
          after.indexOf('data-testid="delivery-row"'),
          after.indexOf('data-testid="provenance-footer"'),
        );
        expect(row).toContain('data-delivery-status="FAILED"');
        expect(row).not.toMatch(/because|caused by|due to/i);
      } finally {
        const sent = task55Delivery(RUN_MOVE, 'SENT', null);
        await db.execute({
          sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
          args: [sent, rawHash(sent), RUN_MOVE, 'delivery'],
        });
      }
    } finally {
      await db.close();
    }
  });

  it('a failed quiet run terminates its timeline strip with FAILED — quiet never hides a terminal failure', async () => {
    const html = await body(`/runs/${RUN_FAILED_QUIET}/`);
    expect(html).toContain('data-token="FAILED"');
    expect(html).toContain('data-terminated="true"');
    expect(html).toContain('data-testid="timeline-terminated"');
    // The pre-carry bug: quietTick precedence produced data-quiet="true" here.
    expect(html).not.toContain('data-quiet="true"');
    const quiet = await body(`/runs/${RUN_QUIET}/`);
    expect(quiet).toContain('data-quiet="true"'); // healthy quiet strips stay quiet
  });

  it('a known run with a missing bundle renders the designed fail-closed 503, not a 500 or partial evidence', async () => {
    for (const path of [`/runs/${RUN_ARTIFACTLESS}/`, `/runs/${RUN_ARTIFACTLESS}/print`]) {
      const html = await body(path, 503);
      expect(html).toContain('data-testid="bundle-unavailable"');
      expect(html).toContain('role="note"');
      expect(html).toContain('The evidence bundle for this run is unavailable');
      // Fail closed: no evidence markup of any zone leaks onto the page.
      expect(html).not.toContain('data-testid="note-body"');
      expect(html).not.toContain('data-testid="fact-table"');
      expect(html).not.toContain('data-testid="verdict-strip"');
      expect(html).not.toMatch(/<script/i);
    }
  });

  it('regenerating the delivery projection never invalidates the manifest chain', async () => {
    const db = await openDb({ url: harnessDbUrl() });
    try {
      const manifestBefore = await body(`/runs/${RUN_MOVE}/manifest.json`);
      const first = await fetchPage(`/runs/${RUN_MOVE}/`);
      const oldEtag = first.headers.get('etag');
      expect(oldEtag).toBeTruthy();
      // Regenerate the mutable delivery projection: SENT → PENDING.
      const pending = task55Delivery(RUN_MOVE, 'PENDING', null);
      await db.execute({
        sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
        args: [pending, rawHash(pending), RUN_MOVE, 'delivery'],
      });
      try {
        const manifestAfter = await body(`/runs/${RUN_MOVE}/manifest.json`);
        expect(manifestAfter).toBe(manifestBefore); // immutable chain, byte-for-byte
        const second = await fetchPage(`/runs/${RUN_MOVE}/`);
        expect(second.headers.get('etag')).not.toBe(oldEtag); // the page follows the projection
        const html = await second.text();
        expect(html).toContain('data-delivery-status="PENDING"');
      } finally {
        const sent = task55Delivery(RUN_MOVE, 'SENT', null);
        await db.execute({
          sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
          args: [sent, rawHash(sent), RUN_MOVE, 'delivery'],
        });
      }
    } finally {
      await db.close();
    }
  });

  it('hash fidelity: every rendered data-fact-id resolves in the graph, byte-for-byte (§199)', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    const graph = task55Graph(RUN_MOVE, 'move') as { observations: Array<{ fact_id: string; value: string; unit: string }> };
    const byId = new Map(graph.observations.map((o) => [o.fact_id, o]));
    const rendered = [...html.matchAll(/data-fact-id="([^"]+)"[^>]*>([^<]*)</g)]
      // Only value-bearing spans carry a rendered number; id-anchor wraps
      // (chain-fact slots, hypothesis links) render the fact id itself.
      .filter((m) => /^-?\d/.test(m[2]!))
      .map((m) => [m[1]!, m[2]!] as const);
    expect(rendered.length).toBeGreaterThan(0);
    for (const [factId, text] of rendered) {
      const observation = byId.get(factId);
      expect(observation, `${factId} must resolve to a graph observation`).toBeDefined();
      // Byte-for-byte decimal; the sparkline may append the unit in the same
      // text node (publisher-generated SVG, still the graph's string).
      expect(
        text === observation!.value || text === observation!.value + observation!.unit,
        `${factId} rendered string must equal the graph decimal string`,
      ).toBe(true);
    }
    // The sparkline's inlined fact wrap participates on the same terms.
    expect(html).toContain('data-fact-id="F-move-return"');
  });

  it('the outcome sentence renders above the verdict strip on every fixture view', async () => {
    const cases: Array<[string, string]> = [
      [
        RUN_MOVE,
        outcomeSentence({ lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: false, sourcesMissing: true }),
      ],
      [RUN_QUIET, outcomeSentence({ lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: true })],
      [
        RUN_REPLAY,
        outcomeSentence({ lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: false, sourcesMissing: true }),
      ],
      [
        RUN_DEMO,
        outcomeSentence({ lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', quiet: false, sourcesMissing: true }),
      ],
      [
        RUN_FAILURE,
        outcomeSentence({
          lifecycle: 'FAILED',
          verdict: 'NOT_EVALUATED',
          terminalFailure: 'DEPENDENCY_UNAVAILABLE',
          quiet: false,
        }),
      ],
    ];
    for (const [runId, expected] of cases) {
      const html = await body(`/runs/${runId}/`);
      const zone = html.slice(html.indexOf('data-testid="zone-status"'));
      const oi = zone.indexOf('data-testid="outcome-sentence"');
      const viRaw = zone.indexOf('data-testid="verdict-strip"');
      const vi = viRaw < 0 ? -1 : zone.lastIndexOf('<section', viRaw);
      expect(oi, runId).toBeGreaterThan(-1);
      expect(vi, runId).toBeGreaterThan(oi); // outcome sentence leads zone 1
      const sentence = zone
        .slice(zone.indexOf('>', oi) + 1, vi)
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      expect(sentence, runId).toBe(expected);
    }
  });

  it('the config summary is visible with the full config and config_hash inside the disclosure', async () => {
    const html = await body(`/runs/${RUN_MOVE}/`);
    const zone = html.slice(
      html.indexOf('data-testid="zone-status"'),
      html.indexOf('data-testid="zone-evidence"'),
    );
    const layer1 = zone
      .slice(0, zone.indexOf('data-testid="config-disclosure"'))
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // The summary line is visible at layer 1 — two-part truthful cadence:
    // what the hash-pinned config registered + the live scheduler cadence.
    expect(layer1).toContain('Registered: every 15 min');
    expect(layer1).toContain('Live schedule: every 8 hours (00:00/08:00/16:00 UTC), live since 2026-12-09');
    expect(layer1).not.toContain('checked every 15 min (:00/:15/:30/:45 UTC).');
    // The config_hash enum label is demoted into the disclosure.
    expect(layer1).not.toContain('config_hash');
    const disclosure = zone.slice(zone.indexOf('data-testid="config-disclosure"'));
    expect(disclosure).toContain('config_hash');
    // Native details, closed by default (no client JS); print route renders it open.
    expect(zone).toMatch(/<details data-testid="config-disclosure">/);
    expect(zone).not.toMatch(/<details[^>]*open[^>]*data-testid="config-disclosure"/);
    const print = await body(`/runs/${RUN_MOVE}/print`);
    expect(print).toMatch(/<details data-testid="config-disclosure" open/);
    expect(html).not.toMatch(/<script/i);
  });

  it('the print route renders every disclosure open with hashes intact', async () => {
    const print = await body(`/runs/${RUN_MOVE}/print`);
    // SPEC-FE §7: citation permalinks leave with hashes intact, zero client JS
    // — every disclosure server-renders with the `open` attribute.
    for (const testId of ['config-disclosure', 'provenance-disclosure', 'acquisition-disclosure']) {
      expect(
        print.match(new RegExp(`<details data-testid="${testId}" open`)),
        `${testId} renders open on the print route`,
      ).toBeTruthy();
    }
    // Citation chips are their own <details> (class/aria-first tag order, so
    // not covered by the loop above) — every chip must render open or print
    // hides the hash it carries.
    const chipTags = print.match(/<details[^>]*data-testid="citation-chip"[^>]*>/g) ?? [];
    expect(chipTags.length, 'citation chips rendered on print').toBeGreaterThan(0);
    for (const tag of chipTags) {
      expect(tag, 'citation chip renders open on the print route').toMatch(/\sopen(?=[\s>])/);
    }
    // Full hashes, never truncated in the print HTML (config hash lives inside
    // the config disclosure; run/graph/note/manifest hashes in the footer).
    const manifest = task55Manifest({ runId: RUN_MOVE, verdict: 'CONTEXT_SUFFICIENT', mode: 'LIVE', kind: 'move' }) as {
      run_hash: string;
      graph_hash: string;
      note_hash: string;
      config_hash: string;
      stored_keys: { manifest: string };
    };
    for (const hash of [
      manifest.run_hash,
      manifest.graph_hash,
      manifest.note_hash,
      manifest.config_hash,
      manifest.stored_keys.manifest,
    ]) {
      expect(print).toContain(hash);
    }
    // A citation chip's full raw hash (never truncated in the code element).
    expect(print).toContain(task55Sha('raw-1'));
    // Zero client JS and zero inline styling on the print surface.
    expect(print).not.toMatch(/<script/i);
    expect(print).not.toMatch(/<style/i);
    expect(print).not.toMatch(/style=/i);
  });

  it('no enum code string renders in the run permalink\u2019s layer-1 visible text', async () => {
    for (const runId of [RUN_MOVE, RUN_QUIET, RUN_REPLAY, RUN_DEMO, RUN_FAILURE]) {
      const visible = layer1VisibleText(await body(`/runs/${runId}/`));
      expect(visible.length, `${runId} renders layer-1 text`).toBeGreaterThan(0);
      for (const token of ENUM_TOKENS) {
        expect(
          visible.includes(token),
          `${runId}: enum token "${token}" leaked into layer-1 visible text:\n${visible}`,
        ).toBe(false);
      }
    }
  });

  it('attribution renders only from the manifest: tampering the manifest changes the render', async () => {
    const before = await body(`/runs/${RUN_MOVE}/`);
    expect(before).toContain('Market figures derived from CoinGecko OHLCV via the /range endpoint.');
    const db = await openDb({ url: harnessDbUrl() });
    try {
      const manifest = task55Manifest({ runId: RUN_MOVE, verdict: 'CONTEXT_SUFFICIENT', mode: 'LIVE', kind: 'move' }) as {
        attributions: Record<string, string>;
      };
      manifest.attributions.coingecko_market = 'TASK55 TAMPERED ATTRIBUTION PROBE';
      const bytes = new TextEncoder().encode(canonicalJson(manifest));
      await db.execute({
        sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
        args: [bytes, rawHash(bytes), RUN_MOVE, 'manifest'],
      });
      try {
        const after = await body(`/runs/${RUN_MOVE}/`);
        expect(after).toContain('TASK55 TAMPERED ATTRIBUTION PROBE');
        expect(after).not.toContain('Market figures derived from CoinGecko OHLCV via the /range endpoint.');
      } finally {
        const original = new TextEncoder().encode(
          canonicalJson(task55Manifest({ runId: RUN_MOVE, verdict: 'CONTEXT_SUFFICIENT', mode: 'LIVE', kind: 'move' })),
        );
        await db.execute({
          sql: 'UPDATE public_artifacts SET bytes = ?, sha256 = ? WHERE run_id = ? AND artifact_kind = ?',
          args: [original, rawHash(original), RUN_MOVE, 'manifest'],
        });
      }
    } finally {
      await db.close();
    }
  });
});
