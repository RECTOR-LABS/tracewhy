/**
 * Task 43 — scheduler tick routes over the live harness (SPEC-BE §5, §11).
 *
 * The routes compute the tick from database time, so every pipeline-consuming
 * case derives its recorded fixtures from the current interval anchor
 * read through a second connection on the harness's file database (the suite
 * waits until it is safely inside the interval, then rewrites the seam
 * fixtures for exactly that anchor). Assertions pin:
 *
 * - bearer auth on `GET /api/scheduler/tick` and `GET /api/telemetry/lag-refresh`
 *   (`CRON_SECRET`) and `POST /api/scheduler/manual-tick` (`TICK_TRIGGER_SECRET`),
 *   failing closed before any database write;
 * - one run created and published per tick from fixtures (no live calls),
 *   second call in the same tick → `published: false`, still one publication;
 * - the `BUSY_SKIPPED` arm as a distinct response carrying the skipped tick's
 *   own key and no other run's identity;
 * - the manual route's demo-only profile gate and the minute-floored
 *   `scheduled_at` with the demo config hash;
 * - the daily lag refresh writing `freshness_samples` rows and the
 *   `scheduler_state` telemetry columns without touching the config limit.
 */

import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { setTimeout as delay } from 'node:timers/promises';

import { loadTargetConfig } from '../../src/config/target';
import { openDb, migrate, type DbClient } from '../../src/lib/db/client';
import { PRODUCTION_TICK_INTERVAL_MS, tickKey } from '../../src/lib/scheduler/clock';
import { acquireLease } from '../../src/lib/scheduler/lease';
import { FakeClock } from '../../src/lib/scheduler/clock';
import { fetchPage, harnessDbUrl, schedulerTestEnv } from './harness';
import { writeTickFixtures } from '../../tests/fixtures/tick-fixtures';

const PROD_MS = PRODUCTION_TICK_INTERVAL_MS;

let db: DbClient;

function bearer(secret: string): Record<string, string> {
  return { authorization: `Bearer ${secret}` };
}

async function dbNowMs(): Promise<number> {
  const result = await db.execute('SELECT unixepoch() AS now');
  return Number(result.rows[0]?.now) * 1000;
}

/**
 * The production interval anchor the route will compute, read late enough after the
 * last boundary and early enough before the next one that fixture rewrite →
 * route read cannot straddle a boundary, the demo minute floor cannot
 * collide with the production anchor, and market lag stays < 900 s.
 */
async function stableAnchorMs(): Promise<number> {
  for (;;) {
    const nowMs = await dbNowMs();
    const position = nowMs % PROD_MS;
    if (position >= 90_000 && position <= PROD_MS - 150_000) {
      return Math.floor(nowMs / PROD_MS) * PROD_MS;
    }
    await delay(position < 90_000 ? 90_000 - position : position - (PROD_MS - 150_000) + 1_000);
  }
}

async function prepareTick(): Promise<number> {
  const anchorMs = await stableAnchorMs();
  await writeTickFixtures(schedulerTestEnv().fixtureDir, anchorMs);
  return anchorMs;
}

async function runsCount(where: string, args: string[]): Promise<number> {
  const result = await db.execute({ sql: `SELECT COUNT(*) AS n FROM runs WHERE ${where}`, args });
  return Number(result.rows[0]?.n ?? 0);
}

async function publicationsCount(): Promise<number> {
  const result = await db.execute('SELECT COUNT(*) AS n FROM publications');
  return Number(result.rows[0]?.n ?? 0);
}

beforeAll(async () => {
  db = await openDb({ url: harnessDbUrl() });
  await migrate(db);
});

afterAll(async () => {
  await db.close();
});

describe('GET /api/scheduler/tick', () => {
  it('rejects a missing bearer before touching the database', async () => {
    const before = await runsCount("profile = 'production'", []);
    const response = await fetchPage('/api/scheduler/tick');
    expect(response.status).toBe(401);
    expect((await runsCount("profile = 'production'", []))).toBe(before);
  });

  it('rejects a wrong bearer', async () => {
    const response = await fetchPage('/api/scheduler/tick', {
      headers: bearer('not-the-cron-secret'),
    });
    expect(response.status).toBe(401);
  });

  it('reports BUSY_SKIPPED as its own distinct response while a foreign lease holds the target', async () => {
    const anchorMs = await prepareTick();
    const holder = await openDb({ url: harnessDbUrl() });
    try {
      // A lease expiring long after the route's dbNow keeps the target busy.
      // The holder clock sits a full interval past the anchor: the route's
      // dbNow may sit anywhere in [anchor + 90 s, anchor + PROD_MS - 150 s]
      // (stableAnchorMs), so the lease's fixed +900 s expiry must clear that
      // whole window — a smaller offset (the pre-8 h +1 h) expires deep in
      // the interval and the route takes the lease over instead of skipping.
      await acquireLease(holder, 'tracewhy:v1:jup:foreign-holder', {
        clock: new FakeClock(new Date(anchorMs + PROD_MS).toISOString()),
      });
      const response = await fetchPage('/api/scheduler/tick', {
        headers: bearer(schedulerTestEnv().cronSecret),
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        disposition: string;
        tickKey: string;
        runId: string | null;
        published: boolean;
      };
      expect(body.disposition).toBe('BUSY_SKIPPED');
      expect(body.tickKey).toBe(tickKey(new Date(anchorMs).toISOString()));
      expect(body.runId).toBeNull();
      expect(body.published).toBe(false);

      const skipped = await db.execute({
        sql: 'SELECT tick_key FROM skipped_ticks WHERE tick_key = ?',
        args: [body.tickKey],
      });
      expect(skipped.rows).toHaveLength(1);
      await db.execute({ sql: 'DELETE FROM skipped_ticks WHERE tick_key = ?', args: [body.tickKey] });
    } finally {
      await holder.execute(
        'UPDATE scheduler_state SET lease_owner = NULL, lease_expires_at = NULL WHERE state_id = 1',
      );
      await holder.close();
    }
  }, 300_000);

  it('creates exactly one run and publishes it from fixtures', async () => {
    const anchorMs = await prepareTick();
    const key = tickKey(new Date(anchorMs).toISOString());

    const response = await fetchPage('/api/scheduler/tick', {
      headers: bearer(schedulerTestEnv().cronSecret),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const body = (await response.json()) as {
      disposition: string;
      tickKey: string;
      runId: string | null;
      lifecycle: string | null;
      sufficiency: string | null;
      published: boolean;
    };
    expect(body.disposition).toBe('NEW_TICK_PUBLISH');
    expect(body.tickKey).toBe(key);
    expect(body.runId).not.toBeNull();
    expect(body.published).toBe(true);

    expect(await runsCount('schedule_tick = ?', [key])).toBe(1);
    expect(await publicationsCount()).toBe(1);

    const row = await db.execute({
      sql: 'SELECT lifecycle, target_config_hash, profile, completed_at FROM runs WHERE schedule_tick = ?',
      args: [key],
    });
    const run = row.rows[0] as Record<string, unknown> | undefined;
    // Response contract: the reported lifecycle is the run row's lifecycle.
    expect(body.lifecycle).toBe(run?.['lifecycle']);
    expect(run?.['target_config_hash']).toBe(loadTargetConfig('production').config_hash);
    expect(run?.['profile']).toBe('production');
    expect(run?.['completed_at']).not.toBeNull();
    // The deterministic full happy path (SUCCEEDED / CONTEXT_SUFFICIENT with
    // this fixture script) is pinned at module level
    // (src/lib/scheduler/invocation.test.ts) with an injected clock: the
    // §14 RPC evidence rule judges retrieval against the tick instant, so a
    // live invocation deep inside the interval honestly fails RPC evidence
    // and publishes the status-only note instead.
  }, 300_000);

  it('returns published: false for a same-tick retry without a second publication', async () => {
    const anchorMs = await prepareTick();
    const key = tickKey(new Date(anchorMs).toISOString());
    // Same stable anchor as the success test: the run of record exists.
    expect(await runsCount('schedule_tick = ?', [key])).toBe(1);

    const response = await fetchPage('/api/scheduler/tick', {
      headers: bearer(schedulerTestEnv().cronSecret),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      disposition: string;
      runId: string | null;
      published: boolean;
    };
    expect(body.disposition).toBe('DUPLICATE_NO_PUBLISH');
    expect(body.published).toBe(false);
    expect(await runsCount('schedule_tick = ?', [key])).toBe(1);
    expect(await publicationsCount()).toBe(1);
  }, 300_000);
});

describe('POST /api/scheduler/manual-tick', () => {
  it('rejects a wrong secret', async () => {
    const response = await fetchPage('/api/scheduler/manual-tick', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer('not-the-trigger-secret') },
      body: JSON.stringify({ profile: 'demo' }),
    });
    expect(response.status).toBe(401);
  });

  it('rejects a missing secret', async () => {
    const response = await fetchPage('/api/scheduler/manual-tick', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ profile: 'demo' }),
    });
    expect(response.status).toBe(401);
  });

  it('rejects the production profile with 400', async () => {
    const response = await fetchPage('/api/scheduler/manual-tick', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(schedulerTestEnv().tickTriggerSecret) },
      body: JSON.stringify({ profile: 'production' }),
    });
    expect(response.status).toBe(400);
  });

  it('rejects a body without a valid profile with 400', async () => {
    const response = await fetchPage('/api/scheduler/manual-tick', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(schedulerTestEnv().tickTriggerSecret) },
      body: 'not-json',
    });
    expect(response.status).toBe(400);
  });

  it('creates a demo run with the demo config hash and a minute-floored scheduled_at', async () => {
    await writeTickFixtures(schedulerTestEnv().fixtureDir, Date.now());
    // The route floors its own dbNow read, which sits between these two
    // reads — the scheduled_at must be one of the two floors.
    const readFloorMs = async (): Promise<string> => {
      const row = await db.execute('SELECT unixepoch() AS now');
      const nowMs = Number(row.rows[0]?.now) * 1000;
      return new Date(Math.floor(nowMs / 60_000) * 60_000).toISOString();
    };
    const floorBefore = await readFloorMs();
    const response = await fetchPage('/api/scheduler/manual-tick', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(schedulerTestEnv().tickTriggerSecret) },
      body: JSON.stringify({ profile: 'demo' }),
    });
    const floorAfter = await readFloorMs();
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      disposition: string;
      runId: string | null;
      lifecycle: string | null;
      published: boolean;
    };
    expect(body.disposition).toBe('NEW_TICK_PUBLISH');
    expect(body.runId).not.toBeNull();
    // The demo tick's scheduled_at is the minute floor — at most 60 s old —
    // so retrieval satisfies the §14 RPC rule at any point in the interval
    // and the fixture-backed run completes the full happy path.
    expect(body.lifecycle).toBe('SUCCEEDED');
    expect(body.published).toBe(true);

    const rows = await db.execute({
      sql: `SELECT run_id, scheduled_at, target_config_hash, profile FROM runs WHERE profile = 'demo'`,
      args: [],
    });
    expect(rows.rows).toHaveLength(1);
    const run = rows.rows[0] as Record<string, unknown>;
    expect(run['run_id']).toBe(body.runId);
    expect([floorBefore, floorAfter]).toContain(run['scheduled_at']);
    expect(run['target_config_hash']).toBe(loadTargetConfig('demo').config_hash);
  }, 300_000);
});

describe('GET /api/telemetry/lag-refresh', () => {
  it('rejects a missing bearer', async () => {
    const response = await fetchPage('/api/telemetry/lag-refresh');
    expect(response.status).toBe(401);
  });

  it('samples both field groups, refreshes sample percentiles and scheduler telemetry', async () => {
    await writeTickFixtures(schedulerTestEnv().fixtureDir, Date.now());
    const response = await fetchPage('/api/telemetry/lag-refresh', {
      headers: bearer(schedulerTestEnv().cronSecret),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      refreshed: boolean;
      sampled?: Record<string, { lag_seconds: number | null; passed: boolean }>;
    };
    expect(body.refreshed).toBe(true);
    expect(body.sampled?.['market_24h']?.passed).toBe(true);
    expect(body.sampled?.['pool_trade']?.passed).toBe(true);

    const samples = await db.execute(
      `SELECT field_group, run_id, provider_timestamp, acquisition_at, measured_lag_seconds,
              applicable_limit_seconds, p50_seconds, p95_seconds, proxy_timestamp, passed
       FROM freshness_samples WHERE field_group IN ('market_24h', 'pool_trade')
       ORDER BY sample_id DESC LIMIT 2`,
    );
    const rows = samples.rows as Array<Record<string, unknown>>;
    expect(rows).toHaveLength(2);
    const limits = loadTargetConfig('production').freshness_limits;
    for (const row of rows) {
      expect(row['run_id']).not.toBeNull();
      expect(row['p50_seconds']).not.toBeNull();
      expect(row['p95_seconds']).not.toBeNull();
      // Telemetry samples judge against the frozen config limit, never a
      // refreshed one.
      const expectedLimit =
        row['field_group'] === 'market_24h'
          ? limits.market_24h
          : Math.min(
              limits.pool_trade.cap,
              Math.max(limits.pool_trade.floor, limits.pool_trade.p95_seconds + 60),
            );
      expect(row['applicable_limit_seconds']).toBe(expectedLimit);
    }

    // Telemetry refresh: the latest completed production run's tick is the
    // last completed tick (its scheduled_at instant — markMissedTicks
    // derives missed boundaries from it), and the columns of record are
    // populated.
    const state = await db.execute(
      'SELECT last_completed_tick, last_accepted_graph_hash, last_publication_hash, last_sufficient_run_id FROM scheduler_state WHERE state_id = 1',
    );
    const telemetry = state.rows[0] as Record<string, unknown> | undefined;
    const lastCompleted = telemetry?.['last_completed_tick'];
    expect(lastCompleted).not.toBeNull();
    const completedMs = Date.parse(String(lastCompleted));
    expect(Number.isNaN(completedMs)).toBe(false);
    expect(completedMs % PROD_MS).toBe(0); // on the production tick grid
    expect(telemetry?.['last_accepted_graph_hash']).not.toBeNull();
    expect(telemetry?.['last_publication_hash']).not.toBeNull();
    // last_sufficient_run_* mirrors the runs table exactly — over HTTP the
    // tick run may honestly have failed RPC evidence deep inside the
    // interval, in which case no sufficient run exists yet (the module test
    // pins the populated case).
    const sufficient = await db.execute(
      `SELECT run_id FROM runs
       WHERE lifecycle = 'SUCCEEDED' AND sufficiency_verdict = 'CONTEXT_SUFFICIENT'
         AND profile = 'production' AND completed_at IS NOT NULL
       ORDER BY completed_at DESC, run_id DESC LIMIT 1`,
    );
    const expectedSufficient =
      sufficient.rows[0] === undefined ? null : String(sufficient.rows[0]!.run_id);
    expect(telemetry?.['last_sufficient_run_id']).toBe(expectedSufficient);
  }, 300_000);
});
