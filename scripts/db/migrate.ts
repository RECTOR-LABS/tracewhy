#!/usr/bin/env node
/**
 * Durable-schema migration CLI (Task 20): `npx tsx scripts/db/migrate.ts`
 * migrates the database resolved from the environment and prints the applied
 * migration names only. Task 48 Step 1 runs it against the provisioned Turso
 * database (controller-run).
 */

import { migrate, openDb } from '../../src/lib/db/client';
import type { DbClient } from '../../src/lib/db/client';

// Loads .env from the working directory (Node >= 20.12 — no --env-file flag
// needed). A missing file is fine: the process environment is used as-is.
try {
  process.loadEnvFile();
} catch {
  // no .env file present
}

async function appliedMigrationNames(db: DbClient): Promise<Set<string>> {
  try {
    const result = await db.execute('SELECT name FROM _migrations ORDER BY name');
    return new Set(result.rows.map((row) => String(row.name)));
  } catch (error) {
    // Before the first migration the ledger table does not exist yet.
    if (error instanceof Error && /no such table/i.test(error.message)) {
      return new Set();
    }
    throw error;
  }
}

const db = await openDb();
try {
  const before = await appliedMigrationNames(db);
  await migrate(db);
  const after = await appliedMigrationNames(db);
  for (const name of after) {
    if (!before.has(name)) {
      console.log(name);
    }
  }
} finally {
  db.close();
}
