/**
 * Acquisition persistence (Task 25, SPEC-BE §5/§15/§19).
 *
 * - `recordAcquisition` writes the §15 `Acquisition` row bound to its run and,
 *   when the call kept body bytes, the raw licensed body into the
 *   content-addressed `artifacts` store with `visibility='private'` — the
 *   raw body is the system of record (replay re-reads it by the acquisition's
 *   raw hash) and is never referenced by serving code. Both writes are one
 *   transaction: a call is fully recorded or not at all.
 * - `countRunAcquisitions` reads the same rows back; recorded calls —
 *   successes and failures alike — are the §13 budget unit, so a budget
 *   check counts exactly what was persisted.
 */

import type { InValue } from '@libsql/client';

import { rawHash } from '../canonical';
import type { DbClient } from '../db/client';
import type { Acquisition } from '../entities';

const ARTIFACT_CONTENT_TYPE = 'application/json';

export interface RecordAcquisitionInput {
  runId: string;
  acquisition: Acquisition;
  rawBytes?: Uint8Array;
}

export async function recordAcquisition(db: DbClient, input: RecordAcquisitionInput): Promise<void> {
  const { runId, acquisition, rawBytes } = input;
  const statements: Array<{ sql: string; args: InValue[] }> = [
    {
      sql: `INSERT INTO acquisitions (
              call_id, run_id, endpoint_template, sanitized_params,
              request_started_at, request_completed_at, http_status, attempts,
              retry_after_seconds, data_as_of, raw_sha256, canonical_sha256,
              response_bytes, schema_version, missing_reason, truncation_cursor,
              truncated, created_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        acquisition.call_id,
        runId,
        acquisition.endpoint_template,
        JSON.stringify(acquisition.sanitized_params),
        acquisition.request_started_at,
        acquisition.request_completed_at ?? null,
        acquisition.http_status ?? null,
        acquisition.attempts,
        acquisition.retry_after_seconds ?? null,
        acquisition.data_as_of,
        acquisition.raw_sha256 ?? null,
        acquisition.canonical_sha256 ?? null,
        acquisition.response_bytes ?? null,
        acquisition.schema_version,
        acquisition.missing_reason ?? null,
        acquisition.truncation_cursor ?? null,
        acquisition.truncated ? 1 : 0,
        acquisition.created_at,
      ],
    },
  ];
  if (rawBytes) {
    statements.push({
      sql: `INSERT INTO artifacts (sha256, bytes, content_type, visibility, created_at)
            VALUES (?, ?, ?, 'private', ?)
            ON CONFLICT (sha256) DO NOTHING`,
      args: [rawHash(rawBytes), rawBytes, ARTIFACT_CONTENT_TYPE, acquisition.created_at],
    });
  }
  await db.batch(statements, 'write');
}

/** Number of acquisition calls already recorded for a run. */
export async function countRunAcquisitions(db: DbClient, runId: string): Promise<number> {
  const result = await db.execute({
    sql: 'SELECT COUNT(*) AS n FROM acquisitions WHERE run_id = ?',
    args: [runId],
  });
  const n = result.rows[0]?.n;
  if (typeof n !== 'number') throw new Error('countRunAcquisitions: count row missing');
  return n;
}
