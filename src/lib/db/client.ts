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
 * `maskSqlText` is a single pass tracking string-literal / line-comment /
 * block-comment state, so a literal's `--` cannot open a comment and a
 * comment's apostrophe cannot open a literal; doubled quotes stay escaped and
 * an unterminated literal's tail stays in place (fail-closed). Masked spans
 * keep their offsets. The walk then reads table references after
 * FROM / JOIN / INTO / UPDATE — comma-separated lists included — skipping
 * only a statement-level `DO UPDATE` upsert keyword: a preceding token that
 * merely ends in "do" (e.g. the alias `tdo`) never skips a keyword.
 */
function maskSqlText(sql: string): string {
  const out: string[] = [];
  let state: 'code' | 'literal' | 'line_comment' | 'block_comment' = 'code';
  let i = 0;
  let srcOpen = 0;
  let outOpen = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    const next = sql[i + 1];
    if (state === 'code') {
      if (ch === "'") {
        state = 'literal';
        srcOpen = i;
        outOpen = out.length;
        out.push(ch);
        i += 1;
      } else if (ch === '-' && next === '-') {
        state = 'line_comment';
        i += 2;
      } else if (ch === '/' && next === '*') {
        state = 'block_comment';
        i += 2;
      } else {
        out.push(ch);
        i += 1;
      }
    } else if (state === 'literal') {
      if (ch === "'" && next === "'") {
        out.push(' ', ' ');
        i += 2;
      } else if (ch === "'") {
        state = 'code';
        out.push(ch);
        i += 1;
      } else {
        out.push(' ');
        i += 1;
      }
    } else if (state === 'line_comment') {
      if (ch === '\n' || ch === '\r') {
        state = 'code';
        out.push(ch);
        i += 1;
      } else {
        out.push(' ');
        i += 1;
      }
    } else if (ch === '*' && next === '/') {
      state = 'code';
      out.push('*', '/');
      i += 2;
    } else {
      out.push(ch === '\n' ? '\n' : ' ');
      i += 1;
    }
  }
  if (state === 'literal') {
    // Unterminated literal: restore the original tail so the walk still sees
    // every keyword inside it instead of masking the rest of the statement.
    out.length = outOpen;
    out.push(sql.slice(srcOpen + 1));
  }
  return out.join('');
}

const TABLE_KEYWORD = /\b(?:from|into|join|update)(?![A-Za-z0-9_])/gi;
const TABLE_NAME = /\s*(?:"([^"]*)"|`([^`]*)`|\[([^\]]*)\]|([A-Za-z_][A-Za-z0-9_]*))/y;
const COMMA = /\s*,/y;
const PRECEDING_DO = /\bdo\s+$/i;

function assertServingSql(sql: string): void {
  const masked = maskSqlText(sql);
  for (const match of masked.matchAll(TABLE_KEYWORD)) {
    const keyword = match[0].toLowerCase();
    if (keyword === 'update' && PRECEDING_DO.test(masked.slice(0, match.index))) {
      continue;
    }
    let cursor = match.index + match[0].length;
    for (;;) {
      TABLE_NAME.lastIndex = cursor;
      const name = TABLE_NAME.exec(masked);
      if (!name) break;
      const table = (name[1] ?? name[2] ?? name[3] ?? name[4])!.toLowerCase();
      if (!PUBLIC_TABLES[table]) {
        throw new Error(
          `publicQuery refuses statements referencing table "${table}" outside the serving allowlist`,
        );
      }
      COMMA.lastIndex = TABLE_NAME.lastIndex;
      if (!COMMA.exec(masked)) break;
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
