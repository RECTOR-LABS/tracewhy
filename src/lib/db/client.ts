/**
 * Durable-state data layer (Task 20).
 *
 * - `openDb` — opens the libsql client from explicit options or the
 *   `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` environment. The import site of
 *   record: the client entry is chosen by URL scheme at runtime — the node
 *   entry for `file:` databases (vitest, the migrate CLI, the bin CLI) and the
 *   web entry otherwise (production requests are always `https://`, so Astro
 *   ships the web entry per the conventions; it refuses `file:` URLs).
 * - `openPublicDb` + `publicQuery` — the serving-scope path (SPEC-BE §18):
 *   Turso platform tokens are DB-scoped, so the restriction to the published
 *   views/tables is enforced in the data layer against the allowlist
 *   `['_migrations', 'public_artifacts', 'runs', 'publications']`.
 * - `migrate` — applies `migrations/*.sql` in name order, idempotent via the
 *   `_migrations` ledger (one committed transaction per migration).
 */

import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Client, InValue, ResultSet } from '@libsql/client';

export type DbClient = Client;

export interface OpenDbOptions {
  url?: string;
  authToken?: string;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

const PUBLIC_TABLES: Record<string, true> = {
  _migrations: true,
  public_artifacts: true,
  runs: true,
  publications: true,
};

/**
 * Statement-level allowlist assertion. Serving statements are code-authored
 * constants and data travels as bound parameters; this scanner is the visible
 * data-layer guard over those constants, not a hostile-SQL parser.
 *
 * String literals are stripped first (a literal may contain `--` or `/*`),
 * then comments. References are read after FROM / JOIN / INTO / UPDATE —
 * including comma-separated lists (`FROM runs, deliveries`), quoted
 * identifiers with no separating space (`FROM"artifacts"`), and excluding the
 * upsert's `DO UPDATE`.
 */
const TABLE_KEYWORD = /(?<!do\s+)\b(?:from|into|join|update)(?![A-Za-z0-9_])/gi;
const TABLE_NAME = /\s*(?:"([^"]*)"|`([^`]*)`|\[([^\]]*)\]|([A-Za-z_][A-Za-z0-9_]*))/y;
const COMMA = /\s*,/y;

function assertServingSql(sql: string): void {
  const stripped = sql
    .replace(/'(?:[^']|'')*'/g, ' ')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ');
  for (const match of stripped.matchAll(TABLE_KEYWORD)) {
    let cursor = match.index + match[0].length;
    for (;;) {
      TABLE_NAME.lastIndex = cursor;
      const name = TABLE_NAME.exec(stripped);
      if (!name) break;
      const table = (name[1] ?? name[2] ?? name[3] ?? name[4])!.toLowerCase();
      if (!PUBLIC_TABLES[table]) {
        throw new Error(
          `publicQuery refuses statements referencing table "${table}" outside the serving allowlist`,
        );
      }
      COMMA.lastIndex = TABLE_NAME.lastIndex;
      if (!COMMA.exec(stripped)) break;
      cursor = COMMA.lastIndex;
    }
  }
}

export async function openDb(opts?: OpenDbOptions): Promise<DbClient> {
  const url = opts?.url ?? process.env.TURSO_DATABASE_URL;
  if (url === undefined || url === '') {
    throw new Error('openDb: no database URL — pass opts.url or set TURSO_DATABASE_URL');
  }
  const authToken = opts?.authToken ?? process.env.TURSO_AUTH_TOKEN;
  // Static imports cannot express this: the client entry is genuinely
  // runtime-selected by URL scheme. The node entry carries native bindings for
  // file: databases; the web entry serves https:// in production and refuses
  // file: URLs — importing it statically would ship both into every bundle.
  const mod = url.startsWith('file:')
    ? await import('@libsql/client')
    : await import('@libsql/client/web');
  return mod.createClient({ url, authToken });
}

/**
 * Serving-scoped connection (SPEC-BE §18). Statements run through it must go
 * via `publicQuery`, the data-layer enforcement of the published views/tables.
 */
export function openPublicDb(opts?: OpenDbOptions): Promise<DbClient> {
  return openDb(opts);
}

export async function publicQuery(
  db: DbClient,
  sql: string,
  args: InValue[] = [],
): Promise<ResultSet> {
  assertServingSql(sql);
  return db.execute(sql, args);
}

export async function migrate(db: DbClient): Promise<void> {
  await db.execute(
    'CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)',
  );
  const applied = await db.execute('SELECT name FROM _migrations');
  const appliedNames = new Set(applied.rows.map((row) => String(row.name)));

  const files = (await readdir(MIGRATIONS_DIR))
    .filter((name) => name.endsWith('.sql'))
    .sort();

  for (const file of files) {
    if (appliedNames.has(file)) continue;
    const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
    const tx = await db.transaction();
    try {
      await tx.executeMultiple(sql);
      await tx.execute({
        sql: "INSERT INTO _migrations (name, applied_at) VALUES (?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
        args: [file],
      });
      await tx.commit();
    } catch (error) {
      if (!tx.closed) {
        await tx.rollback();
      }
      throw error;
    }
  }
}
