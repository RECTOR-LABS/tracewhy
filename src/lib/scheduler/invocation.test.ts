/**
 * Task 43 — the scheduler invocation layer, deterministic happy path.
 *
 * The HTTP suite (tests/http/scheduler.test.ts) pins the route arms over the
 * live server; it cannot pin a SUCCEEDED run at an arbitrary wall-clock
 * position because the §14 RPC evidence rule judges retrieval against the
 * tick instant and the routes build their own SystemClock deps. This module
 * test injects fixture-backed deps whose clock reads exactly the tick
 * instant — the same `buildPipelineDeps(env, { fixtureDir })` seam, with the
 * invocation layer's `deps` test override — and pins:
 *
 * - one invocation → `NEW_TICK_PUBLISH`, lifecycle SUCCEEDED, verdict
 *   CONTEXT_SUFFICIENT, `published: true`, exactly one run and publication;
 * - a same-tick retry → `DUPLICATE_NO_PUBLISH` with `published: false`, no
 *   second run or publication;
 * - the scheduler telemetry columns of record refreshed from the completed
 *   run (`last_completed_tick` = the tick's scheduled_at instant, accepted
 *   graph/publication hashes, last sufficient run).
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import { migrate, openDb, type DbClient } from '../db/client';
import { buildPipelineDeps, type PipelineDeps } from '../pipeline/deps';
import { writeTickFixtures } from '../../../tests/fixtures/tick-fixtures';
import { PRODUCTION_TICK_INTERVAL_MS, computeNextTick, tickKey, FakeClock } from './clock';
import { invokeScheduledTick } from './invocation';

let workDir: string;
let db: DbClient;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), 'tracewhy-invocation-'));
  db = await openDb({ url: `file:${join(workDir, 'invocation.db')}` });
  await migrate(db);
});

afterAll(async () => {
  await db.close();
  await rm(workDir, { recursive: true, force: true });
});

async function prepareDeps(): Promise<{ deps: PipelineDeps; anchorMs: number; key: string }> {
  const nowResult = await db.execute('SELECT unixepoch() AS now');
  const nowMs = Number(nowResult.rows[0]?.now) * 1000;
  const anchorMs = Math.floor(nowMs / PRODUCTION_TICK_INTERVAL_MS) * PRODUCTION_TICK_INTERVAL_MS;
  const fixtureDir = join(workDir, `fixtures-${anchorMs}`);
  await writeTickFixtures(fixtureDir, anchorMs);
  const deps = await buildPipelineDeps({}, {
    fixtureDir,
    db,
    clock: new FakeClock(new Date(anchorMs).toISOString()),
  });
  return { deps, anchorMs, key: tickKey(new Date(anchorMs).toISOString()) };
}

describe('invokeScheduledTick (Task 43)', () => {
  it('creates, publishes and telemetry-refreshes one run per tick, then deduplicates', async () => {
    const { deps, anchorMs, key } = await prepareDeps();

    const first = await invokeScheduledTick({}, { profile: 'production', deps });
    expect(first.disposition).toBe('NEW_TICK_PUBLISH');
    expect(first.tickKey).toBe(key);
    expect(first.runId).not.toBeNull();
    expect(first.lifecycle).toBe('SUCCEEDED');
    expect(first.sufficiency).toBe('CONTEXT_SUFFICIENT');
    expect(first.published).toBe(true);

    expect(
      (await db.execute({ sql: 'SELECT COUNT(*) AS n FROM runs WHERE schedule_tick = ?', args: [key] }))
        .rows[0]?.n,
    ).toBe(1);
    expect((await db.execute('SELECT COUNT(*) AS n FROM publications')).rows[0]?.n).toBe(1);

    const state = await db.execute(
      'SELECT last_completed_tick, last_accepted_graph_hash, last_publication_hash, last_sufficient_run_id, last_sufficient_run_at FROM scheduler_state WHERE state_id = 1',
    );
    const telemetry = state.rows[0] as Record<string, unknown> | undefined;
    expect(telemetry?.['last_completed_tick']).toBe(new Date(anchorMs).toISOString());
    expect(telemetry?.['last_accepted_graph_hash']).not.toBeNull();
    expect(telemetry?.['last_publication_hash']).not.toBeNull();
    expect(telemetry?.['last_sufficient_run_id']).toBe(first.runId);
    expect(telemetry?.['last_sufficient_run_at']).not.toBeNull();

    const second = await invokeScheduledTick({}, { profile: 'production', deps });
    expect(second.disposition).toBe('DUPLICATE_NO_PUBLISH');
    expect(second.published).toBe(false);
    expect(second.runId).toBe(first.runId);
    expect(
      (await db.execute({ sql: 'SELECT COUNT(*) AS n FROM runs WHERE schedule_tick = ?', args: [key] }))
        .rows[0]?.n,
    ).toBe(1);
    expect((await db.execute('SELECT COUNT(*) AS n FROM publications')).rows[0]?.n).toBe(1);

    // The demo profile writes its own profile-tagged run against the same
    // database without touching production telemetry pointers. Its tick is
    // the UTC minute floor of real database time — read before and after the
    // invocation, the route's own dbNow read sits between them, so the
    // scheduled_at must be one of the two floors (the only ambiguity is a
    // minute boundary crossed mid-invocation, where the fixture skew stays
    // within one minute and every freshness rule still holds).
    const readFloorMs = async (): Promise<number> => {
      const row = await db.execute('SELECT unixepoch() AS now');
      const nowMs = Number(row.rows[0]?.now) * 1000;
      return Math.floor(nowMs / 60_000) * 60_000;
    };
    const floorBefore = await readFloorMs();
    const demoDir = join(workDir, `fixtures-demo-${floorBefore}`);
    await writeTickFixtures(demoDir, floorBefore);
    const demoDeps = await buildPipelineDeps({}, {
      fixtureDir: demoDir,
      db,
      clock: new FakeClock(new Date(floorBefore).toISOString()),
      profile: 'demo',
    });
    const demo = await invokeScheduledTick({}, { profile: 'demo', deps: demoDeps });
    const floorAfter = await readFloorMs();
    expect(demo.disposition).toBe('NEW_TICK_PUBLISH');
    expect(demo.lifecycle).toBe('SUCCEEDED');
    const demoRow = await db.execute(
      `SELECT target_config_hash, scheduled_at FROM runs WHERE profile = 'demo'`,
    );
    expect(demoRow.rows).toHaveLength(1);
    const demoRecord = demoRow.rows[0] as Record<string, unknown>;
    expect(demoRecord['target_config_hash']).toBe(loadTargetConfig('demo').config_hash);
    expect([new Date(floorBefore).toISOString(), new Date(floorAfter).toISOString()]).toContain(
      demoRecord['scheduled_at'],
    );
    const after = await db.execute('SELECT last_completed_tick FROM scheduler_state WHERE state_id = 1');
    expect((after.rows[0] as Record<string, unknown>)['last_completed_tick']).toBe(
      new Date(anchorMs).toISOString(),
    );
    // T23-carry guards: the demo run must not advance the production due
    // pointer (it stays the anchor's next production boundary).
    const guarded = await db.execute(
      'SELECT config_hash, next_due_tick FROM scheduler_state WHERE state_id = 1',
    );
    const guardedRow = guarded.rows[0] as Record<string, unknown>;
    expect(guardedRow['next_due_tick']).toBe(
      computeNextTick(new Date(anchorMs), 'production').toISOString(),
    );
  });

  it('pins the production config hash and due pointer when a demo run is the first createRun', async () => {
    const demoDb = await openDb({ url: `file:${join(workDir, 'demo-first.db')}` });
    try {
      await migrate(demoDb);
      const readNowMs = async (): Promise<number> => {
        const row = await demoDb.execute('SELECT unixepoch() AS now');
        return Number(row.rows[0]?.now) * 1000;
      };
      const beforeMs = await readNowMs();
      const floorMs = Math.floor(beforeMs / 60_000) * 60_000;
      const demoDir = join(workDir, `fixtures-demo-first-${floorMs}`);
      await writeTickFixtures(demoDir, floorMs);
      const demoDeps = await buildPipelineDeps({}, {
        fixtureDir: demoDir,
        db: demoDb,
        clock: new FakeClock(new Date(floorMs).toISOString()),
        profile: 'demo',
      });
      const result = await invokeScheduledTick({}, { profile: 'demo', deps: demoDeps });
      const afterMs = await readNowMs();
      expect(result.disposition).toBe('NEW_TICK_PUBLISH');

      const state = await demoDb.execute(
        'SELECT config_hash, next_due_tick, active_run_id FROM scheduler_state WHERE state_id = 1',
      );
      const row = state.rows[0] as Record<string, unknown>;
      // Fresh insert made by a demo run still carries the production config
      // hash, and the due pointer advances with production semantics only.
      expect(row['config_hash']).toBe(loadTargetConfig('production').config_hash);
      const candidates = [beforeMs, afterMs].map(
        (nowMs) => computeNextTick(new Date(nowMs), 'production').toISOString(),
      );
      expect(candidates).toContain(row['next_due_tick']);
      // The shared active-run pointer keeps the demo run visible to
      // resumeOrRecover's terminal-repair path.
      expect(row['active_run_id']).toBe(result.runId);
    } finally {
      await demoDb.close();
    }
  });
});
