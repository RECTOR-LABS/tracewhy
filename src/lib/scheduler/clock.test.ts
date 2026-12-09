import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { migrate, openDb } from '../db/client';
import {
  FakeClock,
  SystemClock,
  computeNextTick,
  dbNow,
  idempotencyKey,
  minuteFloorUtc,
  tickKey,
} from './clock';

const INTERVAL_MS = 8 * 60 * 60 * 1000;

describe('SystemClock', () => {
  it('reads the host instant', () => {
    const clock = new SystemClock();
    const before = Date.now();
    const now = clock.now();
    expect(now.getTime()).toBeGreaterThanOrEqual(before);
    expect(now.getTime()).toBeLessThanOrEqual(Date.now());
  });
});

describe('FakeClock', () => {
  it('starts at the given ISO instant and advances by exact seconds', () => {
    const clock = new FakeClock('2026-12-05T00:00:00.000Z');
    expect(clock.now().toISOString()).toBe('2026-12-05T00:00:00.000Z');
    clock.advance(90);
    expect(clock.now().toISOString()).toBe('2026-12-05T00:01:30.000Z');
    clock.advance(0);
    expect(clock.now().toISOString()).toBe('2026-12-05T00:01:30.000Z');
  });

  it('hands out independent Date copies', () => {
    const clock = new FakeClock('2026-12-05T00:00:00.000Z');
    const copy = clock.now();
    copy.setUTCFullYear(2000);
    expect(clock.now().toISOString()).toBe('2026-12-05T00:00:00.000Z');
  });

  it('rejects an invalid start instant and negative or non-finite advances', () => {
    expect(() => new FakeClock('not-a-date')).toThrow(TypeError);
    const clock = new FakeClock('2026-12-05T00:00:00.000Z');
    expect(() => clock.advance(-1)).toThrow(RangeError);
    expect(() => clock.advance(Number.NaN)).toThrow(RangeError);
    expect(() => clock.advance(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('computeNextTick', () => {
  it('lands on the next 00:00/08:00/16:00 UTC anchor from inside an interval', () => {
    expect(computeNextTick(new Date('2026-12-05T00:00:00.001Z')).toISOString()).toBe(
      '2026-12-05T08:00:00.000Z',
    );
    expect(computeNextTick(new Date('2026-12-05T06:14:59.999Z')).toISOString()).toBe(
      '2026-12-05T08:00:00.000Z',
    );
    expect(computeNextTick(new Date('2026-12-05T08:00:01.000Z')).toISOString()).toBe(
      '2026-12-05T16:00:00.000Z',
    );
    expect(computeNextTick(new Date('2026-12-05T15:47:12.500Z')).toISOString()).toBe(
      '2026-12-05T16:00:00.000Z',
    );
  });

  it('lands on each of the three anchors from a minute past each of them', () => {
    const base = Date.UTC(2026, 11, 5, 0, 0, 0, 0);
    for (const anchorHour of [0, 8, 16]) {
      const instant = new Date(base + (anchorHour + 1) * 60 * 60 * 1000);
      const next = computeNextTick(instant);
      expect(next.getTime() % INTERVAL_MS).toBe(0);
      expect(next.getUTCHours() % 8).toBe(0);
      expect(next.getUTCMinutes()).toBe(0);
      expect(next.getUTCSeconds()).toBe(0);
      expect(next.getUTCMilliseconds()).toBe(0);
      expect(next.getTime()).toBeGreaterThan(instant.getTime());
    }
  });

  it('returns the following boundary when now is exactly on an anchor', () => {
    expect(computeNextTick(new Date('2026-12-05T08:00:00.000Z')).toISOString()).toBe(
      '2026-12-05T16:00:00.000Z',
    );
  });

  it('crosses the UTC day boundary onto the next :00', () => {
    expect(computeNextTick(new Date('2026-12-05T16:01:00.000Z')).toISOString()).toBe(
      '2026-12-06T00:00:00.000Z',
    );
  });

  it('advances the demo profile by exactly 60 seconds', () => {
    const now = new Date('2026-12-05T00:02:30.250Z');
    expect(computeNextTick(now, 'demo').toISOString()).toBe('2026-12-05T00:03:30.250Z');
    expect(computeNextTick(now).toISOString()).toBe('2026-12-05T08:00:00.000Z');
  });
});

describe('minuteFloorUtc', () => {
  it('floors onto the UTC minute so demo retries within a minute deduplicate', () => {
    expect(minuteFloorUtc(new Date('2026-12-05T00:02:30.999Z')).toISOString()).toBe(
      '2026-12-05T00:02:00.000Z',
    );
    expect(minuteFloorUtc(new Date('2026-12-05T00:02:00.000Z')).toISOString()).toBe(
      '2026-12-05T00:02:00.000Z',
    );
  });
});

describe('tick keys', () => {
  it('prefixes the scheduled_at of record', () => {
    expect(tickKey('2026-12-05T00:15:00.000Z')).toBe(
      'tracewhy:v1:jup:2026-12-05T00:15:00.000Z',
    );
  });

  it('scopes demo keys away from the production idempotency namespace', () => {
    expect(tickKey('2026-12-05T00:15:00.000Z', 'demo')).toBe(
      'tracewhy:v1:jup:demo:2026-12-05T00:15:00.000Z',
    );
    expect(tickKey('2026-12-05T00:15:00.000Z', 'production')).toBe(
      'tracewhy:v1:jup:2026-12-05T00:15:00.000Z',
    );
  });

  it('uses the tick key itself as the idempotency key', () => {
    const key = tickKey('2026-12-05T00:15:00.000Z');
    expect(idempotencyKey(key)).toBe(key);
  });
});

describe('dbNow', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'tracewhy-clock-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('reads the connection time of a real libsql file database', async () => {
    const db = await openDb({ url: `file:${join(dir, 'dbnow.db')}` });
    try {
      await migrate(db);
      const before = Date.now();
      const now = await dbNow(db);
      const after = Date.now();
      expect(now).toBeInstanceOf(Date);
      expect(Number.isNaN(now.getTime())).toBe(false);
      // Same-host file database: unixepoch() tracks the host clock inside the
      // test window; sub-second precision is not asserted (unixepoch() is
      // integer seconds).
      expect(now.getTime()).toBeGreaterThanOrEqual(before - 1_000);
      expect(now.getTime()).toBeLessThanOrEqual(after + 1_000);
    } finally {
      db.close();
    }
  });
});
