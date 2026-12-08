import { rm } from 'node:fs/promises';
import { join } from 'node:path';

import { canonicalJson } from '../../src/lib/canonical';

import { migrate, openDb } from '../../src/lib/db/client';
import {
  task55Graph,
  task55Manifest,
  task55Note,
  task55SeedArtifact,
  task55SeedRun,
} from '../http/task55-fixtures';

export const RUN_MOVE = '0d000000-0000-4000-8000-0000000000c1';
export const RUN_FAILURE = '0d000000-0000-4000-8000-0000000000c2';
export const RUN_REPLAY = '0d000000-0000-4000-8000-0000000000c3';
export const RUN_QUIET = '0d000000-0000-4000-8000-0000000000c4';
export const RUN_DEMO = '0d000000-0000-4000-8000-0000000000c5';
// No artifacts seeded for this run row: the loadRunBundle throw renders the
// fail-closed 503 view on both HTML routes (§20 artifactless bundle).
export const RUN_ARTIFACTLESS = '0d000000-0000-4000-8000-0000000000c6';

export const DB_FILE = join(process.cwd(), '.tracewhy-axe.db');
export const DB_URL = `file:${DB_FILE}`;

/**
 * Playwright globalSetup (Task 55): migrates and seeds the axe database
 * BEFORE the webServer boots, so the readiness probe (GET /runs/) gets a
 * 2xx instead of a no-tables 500 — Playwright does not accept 5xx as ready.
 */
export default async function globalSetup(): Promise<void> {
  await rm(DB_FILE, { force: true });
  await rm(`${DB_FILE}-journal`, { force: true });
  const db = await openDb({ url: DB_URL });
  try {
    await migrate(db);
    await task55SeedRun(db, { runId: RUN_MOVE, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', withStages: true });
    await task55SeedRun(db, {
      runId: RUN_FAILURE,
      lifecycle: 'FAILED',
      terminalFailure: 'DEPENDENCY_UNAVAILABLE',
      verdict: 'NOT_EVALUATED',
    });
    await task55SeedRun(db, {
      runId: RUN_REPLAY,
      lifecycle: 'SUCCEEDED',
      verdict: 'CONTEXT_SUFFICIENT',
      mode: 'REPLAY',
      replayOf: RUN_MOVE,
      withStages: true,
    });
    await task55SeedRun(db, { runId: RUN_QUIET, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT', withStages: true });
    await task55SeedRun(db, {
      runId: RUN_DEMO,
      lifecycle: 'SUCCEEDED',
      verdict: 'CONTEXT_SUFFICIENT',
      profile: 'demo',
      withStages: true,
    });
    // Run row only — no projections: loadRunBundle throws, both HTML routes
    // render the fail-closed 503 view the matrix scans below.
    await task55SeedRun(db, { runId: RUN_ARTIFACTLESS, lifecycle: 'SUCCEEDED', verdict: 'CONTEXT_SUFFICIENT' });

    for (const [runId, kind, verdict] of [
      [RUN_MOVE, 'move', 'CONTEXT_SUFFICIENT'],
      [RUN_FAILURE, 'failure', 'NOT_EVALUATED'],
      [RUN_REPLAY, 'move', 'CONTEXT_SUFFICIENT'],
      [RUN_QUIET, 'quiet', 'CONTEXT_SUFFICIENT'],
      [RUN_DEMO, 'move', 'CONTEXT_SUFFICIENT'],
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
    }
  } finally {
    await db.close();
  }
}
