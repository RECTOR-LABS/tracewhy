import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { migrate, openDb, openPublicDb, publicQuery } from './client';
import type { DbClient } from './client';

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'tracewhy-db-'));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** Opens a throwaway file: database through the node entry and migrates it. */
async function openMigratedDb(name: string) {
  const db = await openDb({ url: `file:${join(dir, name)}` });
  await migrate(db);
  return db;
}

const INSERT_RUN = `
  INSERT INTO runs (
    run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
    target_config_hash, mode, stage, lifecycle, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, 'LIVE', 'TRIGGERED', 'RUNNING', ?, ?)
`;

function insertRun(
  db: DbClient,
  runId: string,
  idempotencyKey: string,
): Promise<unknown> {
  return db.execute(INSERT_RUN, [
    runId,
    `tracewhy:v1:jup:${runId}`,
    '2026-12-05T00:00:00.000Z',
    'SCHEDULED',
    idempotencyKey,
    'config-hash',
    '2026-12-05T00:00:00.000Z',
    '2026-12-05T00:00:00.000Z',
  ]);
}

describe('migrate', () => {
  it('applies the schema idempotently', async () => {
    const db = await openMigratedDb('idempotent.db');
    try {
      const tableNames = async () =>
        (
          await db.execute(
            "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
          )
        ).rows.map((row) => String(row.name));

      const afterFirst = await tableNames();
      await migrate(db);
      expect(await tableNames()).toEqual(afterFirst);

      expect(afterFirst).toEqual([
        '_migrations',
        'acquisitions',
        'artifacts',
        'deliveries',
        'freshness_samples',
        'public_artifacts',
        'publications',
        'runs',
        'scheduler_state',
        'skipped_ticks',
      ]);
    } finally {
      db.close();
    }
  });
});

describe('runs', () => {
  it('rejects a duplicate idempotency key', async () => {
    const db = await openMigratedDb('idempotency.db');
    try {
      await insertRun(db, 'run-a', 'tracewhy:v1:jup:2026-12-05T00:00:00Z');
      await expect(
        insertRun(db, 'run-b', 'tracewhy:v1:jup:2026-12-05T00:00:00Z'),
      ).rejects.toThrow(/UNIQUE/i);
    } finally {
      db.close();
    }
  });

  it('defaults profile to production and pins it to the demo/production domain', async () => {
    const db = await openMigratedDb('profile.db');
    try {
      await insertRun(db, 'run-default', 'tracewhy:v1:jup:default');
      const defaulted = await db.execute(
        "SELECT profile FROM runs WHERE run_id = 'run-default'",
      );
      expect(String(defaulted.rows[0]!.profile)).toBe('production');

      const withProfile = `
        INSERT INTO runs (
          run_id, schedule_tick, scheduled_at, trigger_type, idempotency_key,
          target_config_hash, mode, stage, lifecycle, profile, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'LIVE', 'TRIGGERED', 'RUNNING', ?, ?, ?)
      `;
      await db.execute(withProfile, [
        'run-demo',
        'tracewhy:v1:jup:demo',
        '2026-12-05T00:00:00.000Z',
        'MANUAL',
        'tracewhy:v1:jup:demo',
        'config-hash',
        'demo',
        '2026-12-05T00:00:00.000Z',
        '2026-12-05T00:00:00.000Z',
      ]);
      const demoRow = await db.execute(
        "SELECT profile FROM runs WHERE run_id = 'run-demo'",
      );
      expect(String(demoRow.rows[0]!.profile)).toBe('demo');

      await expect(
        db.execute(withProfile, [
          'run-bad',
          'tracewhy:v1:jup:bad',
          '2026-12-05T00:00:00.000Z',
          'SCHEDULED',
          'tracewhy:v1:jup:bad',
          'config-hash',
          'staging',
          '2026-12-05T00:00:00.000Z',
          '2026-12-05T00:00:00.000Z',
        ]),
      ).rejects.toThrow(/CHECK/i);
    } finally {
      db.close();
    }
  });
});

describe('publications', () => {
  it('rejects a second publication for the same run', async () => {
    const db = await openMigratedDb('publications.db');
    try {
      await insertRun(db, 'run-a', 'idem-a');
      const insert = `
        INSERT INTO publications (
          publication_hash, published_run_id, note_hash, graph_hash, run_hash,
          stored_keys, published_at
        ) VALUES (?, 'run-a', ?, ?, ?, '{}', ?)
      `;
      await db.execute(insert, [
        'ph-1',
        'note-hash-1',
        'graph-hash-1',
        'run-hash-1',
        '2026-12-05T00:01:00.000Z',
      ]);
      await expect(
        db.execute(insert, [
          'ph-2',
          'note-hash-2',
          'graph-hash-2',
          'run-hash-2',
          '2026-12-05T00:02:00.000Z',
        ]),
      ).rejects.toThrow(/UNIQUE/i);
    } finally {
      db.close();
    }
  });
});

describe('publicQuery', () => {
  it('refuses statements referencing tables outside the serving allowlist', async () => {
    const db = await openPublicDb({ url: `file:${join(dir, 'allowlist.db')}` });
    try {
      await migrate(db);
      await expect(
        publicQuery(db, 'SELECT bytes FROM artifacts'),
      ).rejects.toThrow(/allowlist/);
      // Comma-separated lists capture every listed table.
      await expect(
        publicQuery(db, 'SELECT bytes FROM runs, deliveries'),
      ).rejects.toThrow(/allowlist/);
      // A quoted identifier needs no space after the keyword.
      await expect(
        publicQuery(db, 'SELECT bytes FROM"artifacts"'),
      ).rejects.toThrow(/allowlist/);
      // String literals are stripped before comments, so a literal may
      // safely carry "--" without eating the real table reference.
      await expect(
        publicQuery(db, "SELECT 'a--', bytes FROM artifacts"),
      ).rejects.toThrow(/allowlist/);
      // A comment apostrophe cannot open a literal: the paired-quote mis-lex
      // must not mask away the table reference.
      await expect(
        publicQuery(db, "SELECT * /* note: it's big */ FROM artifacts WHERE k <> 'x'"),
      ).rejects.toThrow(/allowlist/);
      await expect(
        publicQuery(db, "SELECT 1 -- don't\nFROM artifacts -- won't\n"),
      ).rejects.toThrow(/allowlist/);
      // Doubled quotes stay inside the literal; an early close would let the
      // remainder swallow the table reference.
      await expect(
        publicQuery(db, "SELECT 'it''s', bytes FROM artifacts"),
      ).rejects.toThrow(/allowlist/);
      // An unterminated literal's tail stays in place (fail-closed).
      await expect(
        publicQuery(db, "SELECT 'foo FROM artifacts"),
      ).rejects.toThrow(/allowlist/);
      // A preceding token merely ending in "do" (alias `tdo`) never skips a
      // keyword: the JOIN must still be scanned.
      await expect(
        publicQuery(db, 'SELECT * FROM runs tdo JOIN deliveries ON 1'),
      ).rejects.toThrow(/allowlist/);
      // Allowed tables in a comma list, after a literal, and behind a `tdo`
      // alias all pass.
      const ok = await publicQuery(
        db,
        "SELECT runs.run_id FROM public_artifacts, runs WHERE runs.run_id <> 'a--b'",
      );
      expect(ok.rows).toEqual([]);
      const joined = await publicQuery(
        db,
        'SELECT tdo.run_id FROM runs tdo JOIN publications' +
          ' ON publications.published_run_id = tdo.run_id',
      );
      expect(joined.rows).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('serves the public_artifacts table', async () => {
    const db = await openPublicDb({ url: `file:${join(dir, 'serving.db')}` });
    try {
      await migrate(db);
      const result = await publicQuery(
        db,
        'SELECT bytes FROM public_artifacts',
      );
      expect(result.rows).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('accepts a delivery row and rewrites it per run', async () => {
    const db = await openMigratedDb('delivery-artifact.db');
    try {
      await insertRun(db, 'run-a', 'idem-a');
      const upsert = `
        INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
        VALUES (?, 'delivery', ?, ?, ?)
        ON CONFLICT (run_id, artifact_kind) DO UPDATE
        SET bytes = excluded.bytes, sha256 = excluded.sha256, updated_at = excluded.updated_at
      `;
      const encoder = new TextEncoder();
      await publicQuery(db, upsert, [
        'run-a',
        encoder.encode('{"delivery_status":"PENDING"}'),
        'sha-1',
        '2026-12-05T00:01:00.000Z',
      ]);
      await publicQuery(db, upsert, [
        'run-a',
        encoder.encode('{"delivery_status":"SENT"}'),
        'sha-2',
        '2026-12-05T00:02:00.000Z',
      ]);

      const rewritten = await publicQuery(
        db,
        "SELECT bytes, sha256 FROM public_artifacts WHERE run_id = 'run-a' AND artifact_kind = 'delivery'",
      );
      expect(rewritten.rows).toHaveLength(1);
      expect(rewritten.rows[0]?.sha256).toBe('sha-2');
      // The file client returns BLOBs as ArrayBuffer.
      const bytes = rewritten.rows[0]?.bytes;
      const buffer =
        bytes instanceof Uint8Array
          ? bytes
          : bytes instanceof ArrayBuffer
            ? new Uint8Array(bytes)
            : new Uint8Array();
      expect(new TextDecoder().decode(buffer)).toContain('SENT');

      // Another kind for the same run and the same kind for another run coexist.
      await insertRun(db, 'run-b', 'idem-b');
      await publicQuery(
        db,
        `INSERT INTO public_artifacts (run_id, artifact_kind, bytes, sha256, updated_at)
         VALUES ('run-a', 'manifest', x'00', 'manifest-sha', '2026-12-05T00:03:00.000Z')`,
      );
      await publicQuery(db, upsert, [
        'run-b',
        encoder.encode('{"delivery_status":"PENDING"}'),
        'sha-3',
        '2026-12-05T00:03:00.000Z',
      ]);
      const count = await publicQuery(
        db,
        'SELECT COUNT(*) AS n FROM public_artifacts',
      );
      expect(Number(count.rows[0]?.n)).toBe(3);
    } finally {
      db.close();
    }
  });
});

describe('openDb', () => {
  it('falls back to TURSO_DATABASE_URL / TURSO_AUTH_TOKEN when options are omitted', async () => {
    vi.stubEnv('TURSO_DATABASE_URL', `file:${join(dir, 'env.db')}`);
    vi.stubEnv('TURSO_AUTH_TOKEN', 'test-token');
    try {
      const db = await openDb();
      try {
        const result = await db.execute('SELECT 1 AS one');
        expect(Number(result.rows[0]?.one)).toBe(1);
      } finally {
        db.close();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
