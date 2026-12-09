/**
 * Clock, tick keys, and the DB-time authority (§5, Task 23).
 *
 * - `Clock` / `SystemClock` / `FakeClock` — the time seam: production reads
 *   the host instant; tests drive deterministic instants. Every scheduled
 *   decision compares instants through this seam.
 * - `computeNextTick` — the production schedule is the 8-hour UTC anchor set
 *   00:00/08:00/16:00 (2026-12-09 RECTOR directive); the demo profile
 *   advances 60 s per manual trigger.
 * - `dbNow` — **database time is authoritative for scheduling** (§5); host
 *   time is diagnostics only. All lease expiries and due-tick decisions read
 *   the DB connection's clock through this function or a `Clock` the caller
 *   pinned from it.
 * - `tickKey` / `idempotencyKey` — the tick identity of record:
 *   `tracewhy:v1:jup:{scheduled_at}`; the tick key is itself the idempotency
 *   key. `tick_time = scheduled_at` everywhere (finality, freshness, windows).
 * - `minuteFloorUtc` — the demo profile's `scheduled_at`: the UTC minute
 *   floor of DB time, so retries within the same minute deduplicate.
 */

import type { DbClient } from '../db/client';

export interface Clock {
  now(): Date;
}

export class SystemClock implements Clock {
  now(): Date {
    return new Date();
  }
}

export class FakeClock implements Clock {
  private current: Date;

  constructor(startIso: string) {
    const start = new Date(startIso);
    if (Number.isNaN(start.getTime())) {
      throw new TypeError(`FakeClock: startIso is not a valid instant: ${startIso}`);
    }
    this.current = start;
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  /** Advances the fake instant by an exact, non-negative number of seconds. */
  advance(seconds: number): void {
    if (!Number.isFinite(seconds) || seconds < 0) {
      throw new RangeError(`FakeClock: advance needs a finite non-negative seconds, got ${seconds}`);
    }
    this.current = new Date(this.current.getTime() + seconds * 1000);
  }
}

export const PRODUCTION_TICK_INTERVAL_MS = 8 * 60 * 60 * 1000;
/** Human description of the LIVE production schedule (display only — never
 * used for scheduling math). Update this line alongside
 * PRODUCTION_TICK_INTERVAL_MS whenever the live cadence changes. */
export const PRODUCTION_TICK_DESCRIPTION = 'every 8 hours (00:00/08:00/16:00 UTC), live since 2026-12-09';
const DEMO_ADVANCE_MS = 60 * 1000;

/**
 * The next tick instant after `now`. Production: the next 00:00/08:00/16:00 UTC
 * anchor (every 8 hours, per the 2026-12-09 RECTOR directive — OpenRouter cost
 * control during the hackathon window), strictly after `now` (an exact anchor instant yields the following
 * anchor — the tick at `now` itself belongs to the invocation that computed
 * it). Demo: `now + 60 s`. UTC anchor alignment falls out of epoch arithmetic:
 * the epoch is itself an anchor instant.
 */
export function computeNextTick(now: Date, profile: 'production' | 'demo' = 'production'): Date {
  if (profile === 'demo') {
    return new Date(now.getTime() + DEMO_ADVANCE_MS);
  }
  const nextAnchor =
    Math.floor(now.getTime() / PRODUCTION_TICK_INTERVAL_MS) * PRODUCTION_TICK_INTERVAL_MS
    + PRODUCTION_TICK_INTERVAL_MS;
  return new Date(nextAnchor);
}

/**
 * The UTC minute floor of `now` — the demo profile's `scheduled_at`, so two
 * manual triggers within the same minute resolve to the same tick key.
 */
export function minuteFloorUtc(now: Date): Date {
  return new Date(Math.floor(now.getTime() / 60_000) * 60_000);
}

/**
 * The authoritative scheduling instant: the DB connection's own time via
 * `SELECT unixepoch()`. Sub-second precision is not represented (unixepoch()
 * returns integer seconds).
 */
export async function dbNow(db: DbClient): Promise<Date> {
  const result = await db.execute('SELECT unixepoch() AS now');
  const value = result.rows[0]?.now;
  if (value === undefined || value === null) {
    throw new Error('dbNow: SELECT unixepoch() returned no row');
  }
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) {
    throw new Error(`dbNow: unixepoch() did not return a number: ${String(value)}`);
  }
  return new Date(seconds * 1000);
}

const TICK_KEY_PREFIX = 'tracewhy:v1:jup';

/**
 * The tick identity of record: `tracewhy:v1:jup:{scheduled_at}` (§5). The
 * demo profile scopes its keys (`…:demo:{scheduled_at}`) so demo
 * invocations share neither the production idempotency namespace nor its
 * pre-cron race window.
 */
export function tickKey(scheduledAt: string, profile: 'production' | 'demo' = 'production'): string {
  return profile === 'demo'
    ? `${TICK_KEY_PREFIX}:demo:${scheduledAt}`
    : `${TICK_KEY_PREFIX}:${scheduledAt}`;
}

/** The idempotency key is the tick key itself (§5 idempotency). */
export function idempotencyKey(tickKey: string): string {
  return tickKey;
}
