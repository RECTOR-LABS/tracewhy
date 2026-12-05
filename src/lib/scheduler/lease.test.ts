import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { loadTargetConfig } from '../../config/target';
import { migrate, openDb } from '../db/client';
import type { DbClient } from '../db/client';
import { FakeClock, computeNextTick, tickKey } from './clock';
import {
  acquireLease,
  createRun,
  heartbeat,
  markMissedTicks,
  resumeOrRecover,
} from './lease';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tracewhy-lease-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const START = '2026-12-05T00:00:00.000Z';

/** Opens a throwaway migrated file database for one test. */
async function openDbOn(name: string): Promise<DbClient> {
  const db = await openDb({ url: `file:${join(dir, name)}` });
  await migrate(db);
  return db;
}

function instantAt(offsetMinutes: number): string {
  return new Date(Date.parse(START) + offsetMinutes * 60_000).toISOString();
}

function clockAt(offsetMinutes = 0): FakeClock {
  return new FakeClock(instantAt(offsetMinutes));
}

async function runCount(db: DbClient): Promise<number> {
  const rs = await db.execute('SELECT COUNT(*) AS n FROM runs');
  const n = rs.rows[0]?.n;
  if (n === undefined) throw new Error('runs count missing');
  return Number(n);
}

interface StateRow {
  active_run_id: unknown;
  lease_owner: unknown;
  lease_expires_at: unknown;
  next_due_tick: unknown;
  last_completed_tick: unknown;
  duplicate_suppressed_count: unknown;
  restart_recovery_count: unknown;
}

async function schedulerState(db: DbClient): Promise<StateRow> {
  const rs = await db.execute(
    'SELECT active_run_id, lease_owner, lease_expires_at, next_due_tick, last_completed_tick, duplicate_suppressed_count, restart_recovery_count FROM scheduler_state WHERE state_id = 1',
  );
  const row = rs.rows[0];
  if (!row) throw new Error('scheduler_state row missing');
  return row as unknown as StateRow;
}

function createRunInput(tickKey: string, scheduledAt: string, clock: FakeClock) {
  return { tickKey, scheduledAt, profile: 'production' as const, clock };
}

describe('createRun', () => {
  it('creates a TRIGGERED LIVE run carrying the lease and the tick identity', async () => {
    const db = await openDbOn('shape.db');
    try {
      const clock = clockAt();
      const key = tickKey(instantAt(0));
      const created = await createRun(db, createRunInput(key, instantAt(0), clock));
      expect(created.disposition).toBe('NEW_TICK_PUBLISH');

      const rs = await db.execute({
        sql: 'SELECT * FROM runs WHERE run_id = ?',
        args: [created.runId],
      });
      const row = rs.rows[0];
      if (!row) throw new Error('run row missing');
      expect(row.schedule_tick).toBe(key);
      expect(row.idempotency_key).toBe(key);
      expect(row.scheduled_at).toBe(instantAt(0));
      expect(row.trigger_type).toBe('SCHEDULED');
      expect(row.mode).toBe('LIVE');
      expect(row.profile).toBe('production');
      expect(row.stage).toBe('TRIGGERED');
      expect(row.lifecycle).toBe('RUNNING');
      expect(row.retry_disposition).toBe('NEW_TICK_PUBLISH');
      expect(row.terminal_failure).toBeNull();
      expect(row.target_config_hash).toBe(loadTargetConfig('production').config_hash);
      expect(row.lease_owner).toBe(key);
      expect(row.lease_acquired_at).toBe(instantAt(0));
      expect(row.lease_expires_at).toBe(instantAt(15)); // 900 s expiry
      expect(row.started_at).toBe(instantAt(0));
      expect(row.previous_run_id).toBeNull();

      const state = await schedulerState(db);
      expect(state.active_run_id).toBe(created.runId);
      expect(state.lease_owner).toBe(key);
      expect(state.lease_expires_at).toBe(instantAt(15));
      expect(String(state.next_due_tick)).toBe(
        computeNextTick(new Date(instantAt(0)), 'production').toISOString(),
      );
    } finally {
      db.close();
    }
  });

  it('returns the same run for a duplicate tick key, without a second row, counting the suppression', async () => {
    const db = await openDbOn('duplicate.db');
    try {
      const clock = clockAt();
      const key = tickKey(instantAt(0));
      const first = await createRun(db, createRunInput(key, instantAt(0), clock));
      expect(first.disposition).toBe('NEW_TICK_PUBLISH');

      clock.advance(30);
      const second = await createRun(db, createRunInput(key, instantAt(0), clock));
      expect(second.disposition).toBe('DUPLICATE_NO_PUBLISH');
      expect(second.runId).toBe(first.runId);
      expect(await runCount(db)).toBe(1);
      expect(Number((await schedulerState(db)).duplicate_suppressed_count)).toBe(1);

      const third = await createRun(db, createRunInput(key, instantAt(0), clock));
      expect(third.runId).toBe(first.runId);
      expect(Number((await schedulerState(db)).duplicate_suppressed_count)).toBe(2);
    } finally {
      db.close();
    }
  });

  it('creates exactly one run for two concurrent createRun calls on the same tick', async () => {
    const db = await openDbOn('concurrent.db');
    try {
      const key = tickKey(instantAt(15));
      const input = createRunInput(key, instantAt(15), clockAt(15));
      const outcomes = await Promise.all([createRun(db, input), createRun(db, input)]);
      expect(outcomes.map((outcome) => outcome.disposition).sort()).toEqual([
        'DUPLICATE_NO_PUBLISH',
        'NEW_TICK_PUBLISH',
      ]);
      expect(outcomes[0]?.runId).toBe(outcomes[1]?.runId);
      expect(await runCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it('records a newer tick as skipped while another run actively holds the lease', async () => {
    const db = await openDbOn('busy.db');
    try {
      const clock = clockAt();
      const active = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );

      clock.advance(60); // the lease still has 840 s left
      const blocked = await createRun(
        db,
        createRunInput(tickKey(instantAt(15)), instantAt(15), clock),
      );
      expect(blocked.disposition).toBe('DUPLICATE_NO_PUBLISH');
      expect(blocked.runId).toBe(active.runId);
      expect(await runCount(db)).toBe(1);

      const rs = await db.execute('SELECT tick_key, scheduled_at FROM skipped_ticks');
      expect(rs.rows).toHaveLength(1);
      expect(String(rs.rows[0]?.tick_key)).toBe(tickKey(instantAt(15)));
      expect(String(rs.rows[0]?.scheduled_at)).toBe(instantAt(15));

      // Once the lease frees up, the same tick key finally creates its run and
      // the stale skip summary is dropped — a tick that ran is not skipped.
      clock.advance(900);
      const retry = await createRun(
        db,
        createRunInput(tickKey(instantAt(15)), instantAt(15), clock),
      );
      expect(retry.disposition).toBe('NEW_TICK_PUBLISH');
      expect(await runCount(db)).toBe(2);
      const after = await db.execute('SELECT tick_key FROM skipped_ticks');
      expect(after.rows).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('treats a recovery run of the same tick as a duplicate of that tick', async () => {
    const db = await openDbOn('duplicate-recovery.db');
    try {
      const clock = clockAt();
      const key = tickKey(instantAt(0));
      await createRun(db, createRunInput(key, instantAt(0), clock));
      clock.advance(901);
      const recovered = await resumeOrRecover(db, clock);
      expect(recovered.action).toBe('RECOVER');

      clock.advance(30);
      const retry = await createRun(db, createRunInput(key, instantAt(0), clock));
      expect(retry.disposition).toBe('DUPLICATE_NO_PUBLISH');
      expect(retry.runId).toBe(recovered.runId);
      expect(await runCount(db)).toBe(2); // original + recovery, no third run
    } finally {
      db.close();
    }
  });
});

describe('acquireLease', () => {
  it('takes a free lease, refuses while active, and takes over an expired one', async () => {
    const db = await openDbOn('lease.db');
    try {
      const clock = clockAt();
      const key = tickKey(instantAt(0));
      expect(await acquireLease(db, key, { clock })).toEqual({ acquired: true });
      expect(await acquireLease(db, key, { clock })).toEqual({
        acquired: false,
        reason: 'ACTIVE_RUN',
      });

      clock.advance(901); // past the 900 s expiry
      expect(await acquireLease(db, key, { clock })).toEqual({
        acquired: true,
        reason: 'EXPIRED_TAKEN',
      });
      expect((await schedulerState(db)).lease_owner).toBe(key);
    } finally {
      db.close();
    }
  });
});

describe('resumeOrRecover', () => {
  it('recovers a run whose lease expired past 900 s and links the new run to the old', async () => {
    const db = await openDbOn('recover.db');
    try {
      const clock = clockAt();
      const original = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );

      clock.advance(901);
      const outcome = await resumeOrRecover(db, clock);
      expect(outcome.action).toBe('RECOVER');
      expect(outcome.runId).toBeDefined();
      expect(outcome.runId).not.toBe(original.runId);

      const rs = await db.execute({
        sql: 'SELECT stage, lifecycle, retry_disposition, previous_run_id, idempotency_key, scheduled_at, lease_expires_at FROM runs WHERE run_id = ?',
        args: [outcome.runId ?? ''],
      });
      const row = rs.rows[0];
      if (!row) throw new Error('recovery run row missing');
      expect(row.stage).toBe('RECOVERING');
      expect(row.lifecycle).toBe('RUNNING');
      expect(row.retry_disposition).toBe('RECOVER');
      expect(row.previous_run_id).toBe(original.runId);
      expect(row.scheduled_at).toBe(instantAt(0)); // same tick, linked recovery
      expect(String(row.idempotency_key)).not.toBe(tickKey(instantAt(0))); // original key stays consumed
      expect(row.lease_expires_at).toBe(
        new Date(Date.parse(instantAt(15)) + 1_000 + 900_000).toISOString(),
      ); // fresh 900 s lease from the recovery instant (00:15:01)

      const state = await schedulerState(db);
      expect(state.active_run_id).toBe(outcome.runId);
      expect(Number(state.restart_recovery_count)).toBe(1);
      expect(await runCount(db)).toBe(2);

      // The abandoned run no longer holds a lease.
      const old = await db.execute({
        sql: 'SELECT lease_owner, lease_expires_at FROM runs WHERE run_id = ?',
        args: [original.runId],
      });
      expect(old.rows[0]?.lease_owner).toBeNull();
      expect(old.rows[0]?.lease_expires_at).toBeNull();
    } finally {
      db.close();
    }
  });

  it('resumes the active run while its lease is valid', async () => {
    const db = await openDbOn('resume.db');
    try {
      const clock = clockAt();
      const created = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );
      await expect(resumeOrRecover(db, clock)).resolves.toEqual({
        runId: created.runId,
        action: 'RESUME',
      });
      expect(await runCount(db)).toBe(1);
    } finally {
      db.close();
    }
  });

  it('heartbeats extend the lease inside the 300 s window and hold recovery off', async () => {
    const db = await openDbOn('heartbeat.db');
    try {
      const clock = clockAt();
      const created = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );

      clock.advance(250);
      await heartbeat(db, created.runId, clock); // lease now valid until t=550
      clock.advance(290); // t=540: inside the heartbeated window
      await expect(resumeOrRecover(db, clock)).resolves.toEqual({
        runId: created.runId,
        action: 'RESUME',
      });

      clock.advance(11); // t=551: past the heartbeated expiry
      const outcome = await resumeOrRecover(db, clock);
      expect(outcome.action).toBe('RECOVER');
      expect(outcome.runId).not.toBe(created.runId);
    } finally {
      db.close();
    }
  });

  it('reports NONE once the active run is no longer RUNNING and clears the stale pointer', async () => {
    const db = await openDbOn('completed.db');
    try {
      const clock = clockAt();
      const created = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );
      await db.execute({
        sql: "UPDATE runs SET lifecycle = 'SUCCEEDED' WHERE run_id = ?",
        args: [created.runId],
      });
      await expect(resumeOrRecover(db, clock)).resolves.toEqual({ action: 'NONE' });
      expect((await schedulerState(db)).active_run_id).toBeNull();
    } finally {
      db.close();
    }
  });

  it('reports NONE on a fresh scheduler state', async () => {
    const db = await openDbOn('fresh.db');
    try {
      await expect(resumeOrRecover(db, clockAt())).resolves.toEqual({ action: 'NONE' });
    } finally {
      db.close();
    }
  });
});

describe('markMissedTicks', () => {
  it('summarizes five boundary gaps as skipped ticks without creating runs', async () => {
    const db = await openDbOn('missed.db');
    try {
      const clock = clockAt();
      const created = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );
      // Simulate the pipeline's completion bookkeeping (completion lands in a
      // later task): the tick at START completed, nothing ran afterwards.
      await db.execute({
        sql: "UPDATE runs SET lifecycle = 'SUCCEEDED', stage = 'COMPLETED' WHERE run_id = ?",
        args: [created.runId],
      });
      await db.execute({
        sql: 'UPDATE scheduler_state SET active_run_id = NULL, lease_owner = NULL, lease_expires_at = NULL, last_completed_tick = ? WHERE state_id = 1',
        args: [instantAt(0)],
      });

      clock.advance(75 * 60 + 1); // five 15-minute boundaries have passed
      expect(await markMissedTicks(db, clock)).toBe(5);
      expect(await runCount(db)).toBe(1); // no runs created for missed ticks

      const rs = await db.execute(
        'SELECT tick_key, scheduled_at FROM skipped_ticks ORDER BY scheduled_at',
      );
      expect(rs.rows.map((row) => String(row.scheduled_at))).toEqual([
        instantAt(15),
        instantAt(30),
        instantAt(45),
        instantAt(60),
        instantAt(75),
      ]);
      expect(String(rs.rows[0]?.tick_key)).toBe(tickKey(instantAt(15)));

      expect(await markMissedTicks(db, clock)).toBe(0); // idempotent
    } finally {
      db.close();
    }
  });

  it('does not mark a boundary that already has a run', async () => {
    const db = await openDbOn('missed-with-run.db');
    try {
      const clock = clockAt();
      const completed = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );
      await db.execute({
        sql: "UPDATE runs SET lifecycle = 'SUCCEEDED', stage = 'COMPLETED' WHERE run_id = ?",
        args: [completed.runId],
      });
      await db.execute({
        sql: 'UPDATE scheduler_state SET active_run_id = NULL, lease_owner = NULL, lease_expires_at = NULL, last_completed_tick = ? WHERE state_id = 1',
        args: [instantAt(0)],
      });
      clock.advance(16 * 60);
      const second = await createRun(
        db,
        createRunInput(tickKey(instantAt(15)), instantAt(15), clock),
      );
      expect(second.disposition).toBe('NEW_TICK_PUBLISH');

      clock.advance(45 * 60); // t=01:01 — three boundaries since the :15 run
      expect(await markMissedTicks(db, clock)).toBe(3);
      const rs = await db.execute(
        'SELECT scheduled_at FROM skipped_ticks ORDER BY scheduled_at',
      );
      expect(rs.rows.map((row) => String(row.scheduled_at))).toEqual([
        instantAt(30),
        instantAt(45),
        instantAt(60),
      ]);
    } finally {
      db.close();
    }
  });

  it('marks nothing before the first completed tick', async () => {
    const db = await openDbOn('missed-fresh.db');
    try {
      const clock = clockAt();
      clock.advance(8 * 60); // hours could have "passed" before the first tick
      expect(await markMissedTicks(db, clock)).toBe(0);
      expect(await runCount(db)).toBe(0);
    } finally {
      db.close();
    }
  });

  it('fails loudly when last_completed_tick is not a parsable instant', async () => {
    const db = await openDbOn('missed-drift.db');
    try {
      const clock = clockAt();
      const created = await createRun(
        db,
        createRunInput(tickKey(instantAt(0)), instantAt(0), clock),
      );
      await db.execute({
        sql: "UPDATE runs SET lifecycle = 'SUCCEEDED', stage = 'COMPLETED' WHERE run_id = ?",
        args: [created.runId],
      });
      // Format drift in a future completion writer must not silently disable
      // SKIP_MISSED summarization (§5.7).
      await db.execute({
        sql: 'UPDATE scheduler_state SET active_run_id = NULL, lease_owner = NULL, lease_expires_at = NULL, last_completed_tick = ? WHERE state_id = 1',
        args: ['format-drift'],
      });

      clock.advance(75 * 60 + 1);
      await expect(markMissedTicks(db, clock)).rejects.toThrow(/last_completed_tick/);
      expect(await runCount(db)).toBe(1);
      const skipped = await db.execute('SELECT tick_key FROM skipped_ticks');
      expect(skipped.rows).toHaveLength(0); // the transaction rolled back whole
    } finally {
      db.close();
    }
  });
});
