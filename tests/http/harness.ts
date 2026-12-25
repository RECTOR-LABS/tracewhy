/**
 * Task 41 — HTTP test harness.
 *
 * Builds the Astro app with the standalone Node adapter
 * (`ASTRO_TEST=1 pnpm build:test`), boots `dist/server/entry.mjs` on port
 * 4321 with a throwaway `file:` Turso database, and waits for readiness.
 * Wired as the vitest `globalSetup` of the `http` project so every
 * `tests/http/*.test.ts` runs against one shared live server; `previewUrl`
 * and `fetchPage` are the request helpers tests import.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const PREVIEW_PORT = 4321;

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function previewUrl(path: string): string {
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `http://127.0.0.1:${PREVIEW_PORT}${suffix}`;
}

export async function fetchPage(path: string, init?: RequestInit): Promise<Response> {
  return fetch(previewUrl(path), { redirect: 'manual', cache: 'no-store', ...init });
}

const HARNESS_DB_URL_ENV = 'TRACEWHY_HARNESS_DB_URL';

/**
 * The harness server's throwaway file database, exposed so test files can
 * seed fixtures through a second libsql connection — the harness process and
 * the test workers do not share module state, but the environment carries
 * over to every worker spawned after globalSetup.
 */
export function harnessDbUrl(): string {
  const url = process.env[HARNESS_DB_URL_ENV];
  if (url === undefined || url === '') {
    throw new Error('harnessDbUrl: the http harness has not started');
  }
  return url;
}

export interface SchedulerTestEnv {
  /** Bearer secret the tick/lag-refresh routes require (harness test value). */
  cronSecret: string;
  /** Bearer secret the manual-tick route requires (harness test value). */
  tickTriggerSecret: string;
  /** Directory the tick routes read recorded fixtures from (TICK_FIXTURE_DIR seam). */
  fixtureDir: string;
}

/**
 * The harness server's scheduler seam, set before the server spawned so the
 * routes see fixed test secrets and the fixture directory. Tests rewrite the
 * fixture files per request; the routes themselves stay untouched. Carried
 * through `process.env` (module state does not cross vitest worker
 * processes) — the same channel the server env snapshot reads.
 */
export function schedulerTestEnv(): SchedulerTestEnv {
  const cronSecret = process.env['CRON_SECRET'];
  const tickTriggerSecret = process.env['TICK_TRIGGER_SECRET'];
  const fixtureDir = process.env['TICK_FIXTURE_DIR'];
  if (!cronSecret || !tickTriggerSecret || !fixtureDir) {
    throw new Error('schedulerTestEnv: the http harness has not started');
  }
  // §22 (Task 44): the delivery lane must be off in the harness — the server
  // is spawned without the Telegram pair, and this worker env is expected not
  // to carry it either (count-only; a value is never displayed).
  const laneEnvNames = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'].filter(
    (name) => (process.env[name] ?? '').length > 0,
  );
  if (laneEnvNames.length > 0) {
    throw new Error(
      `schedulerTestEnv: the delivery lane env is set (${laneEnvNames.join(', ')}); the harness must run without it`,
    );
  }
  return { cronSecret, tickTriggerSecret, fixtureDir };
}

async function buildTestBundle(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<{ code: number; output: string }>();
  const child = spawn('pnpm', ['build:test'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.on('error', (error) => resolve({ code: -1, output: `${output}\n${String(error)}` }));
  child.on('exit', (code) => resolve({ code: code ?? -1, output }));
  const outcome = await promise;
  if (outcome.code !== 0) {
    throw new Error(`build:test failed with exit code ${outcome.code}:\n${outcome.output.slice(-4000)}`);
  }
}

async function waitForReady(server: ChildProcess): Promise<void> {
  let exitCode: number | null = null;
  server.once('exit', (code) => {
    exitCode = code ?? -1;
  });
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (exitCode !== null) {
      throw new Error(`preview server exited early with code ${exitCode}`);
    }
    try {
      await fetch(previewUrl('/'), { redirect: 'manual' });
      return;
    } catch {
      // connection refused until the server binds — keep polling
    }
    if (Date.now() > deadline) {
      throw new Error('preview server did not become ready within 30s');
    }
    await delay(250);
  }
}

async function startServer(): Promise<{ server: ChildProcess; dir: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'tracewhy-http-'));
  const dbFile = join(dir, 'harness.db');
  process.env[HARNESS_DB_URL_ENV] = `file:${dbFile}`;
  const server = spawn('node', ['dist/server/entry.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PREVIEW_PORT),
      TURSO_DATABASE_URL: `file:${dbFile}`,
      // The delivery lane is off in the harness (§22, Task 44): the tick
      // route's post-response `waitUntil` work must never post live, even
      // when the invoking shell carries the real Telegram pair. The lane
      // reads these names and treats an empty value as unconfigured.
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
      // Parked API gate (2026-12-25) is default-on; the harness exercises
      // the real /api handlers, so disable it for the test server.
      API_PARKED: '0',
    },
    stdio: 'ignore',
  });
  await waitForReady(server);
  return { server, dir };
}

async function stopServer(started: { server: ChildProcess; dir: string }): Promise<void> {
  const { server, dir } = started;
  if (server.exitCode === null) {
    server.kill('SIGTERM');
    const { promise: exited, resolve } = Promise.withResolvers<void>();
    const force = setTimeout(() => {
      server.kill('SIGKILL');
      resolve();
    }, 3_000);
    server.once('exit', () => {
      clearTimeout(force);
      resolve();
    });
    await exited;
  }
  await rm(dir, { recursive: true, force: true });
}

export default async function globalSetup(): Promise<() => Promise<void>> {
  await buildTestBundle();
  // Task 43 scheduler seam: fixed test secrets plus a TICK_FIXTURE_DIR the
  // routes build fixture-backed deps from (no network). Test files rewrite
  // the recorded fixtures per request; production never sets these vars.
  const fixtureDir = await mkdtemp(join(tmpdir(), 'tracewhy-tick-fixtures-'));
  const scheduler: SchedulerTestEnv = {
    cronSecret: 'test-cron-secret',
    tickTriggerSecret: 'test-tick-trigger-secret',
    fixtureDir,
  };
  process.env['CRON_SECRET'] = scheduler.cronSecret;
  process.env['TICK_TRIGGER_SECRET'] = scheduler.tickTriggerSecret;
  process.env['TICK_FIXTURE_DIR'] = scheduler.fixtureDir;
  const started = await startServer();
  return () => {
    void rm(fixtureDir, { recursive: true, force: true });
    return stopServer(started);
  };
}
