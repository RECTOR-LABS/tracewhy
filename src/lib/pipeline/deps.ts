/**
 * Pipeline dependency assembly (Task 36; SPEC-BE §4, §13, §14, §16).
 *
 * `buildPipelineDeps` wires the §4 assembly: the CoinGecko transport, the
 * Solana verifier pair and the narration adapter, the frozen target config,
 * the database and the liquidity-prior lookup. Secrets are read only from the
 * backend environment; an absent dependency yields `null` and the stage
 * machine fails closed (`cg: null` → `DEPENDENCY_UNAVAILABLE`,
 * `verifier: null` → `RPC_UNVERIFIED`, `narrator: null` → FALLBACK).
 *
 * Test seam (`TICK_FIXTURE_DIR`, Task 43's tick route passes it through):
 * with a fixture directory the cg/verifier/narrator facades replay recorded
 * responses through the real transports and make no network calls. Fixture
 * files (all optional; a missing file makes every request of that facade
 * throw a loud fixture miss):
 *
 * - `cg.json` — `{ "responses": [{ "path": "<path+query>", "status": 200,
 *   "body": {...} }] }`; a request whose path misses every entry throws.
 * - `rpc.json` — `{ "responses": { "<method>": [ { "result": ... } |
 *   { "status": 500 } | { "error": "..." } ] } }`; one queued entry pops per
 *   call, primary before fallback replays the same queue entries.
 * - `narration.json` — `{ "responses": [{ "status": 200, "body": {...} }] }`;
 *   sequential chat-completions bodies for the narration adapter.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { canonicalJson } from '../canonical';
import type { ChainEvidence, PriorReserves } from '../entities';
import { createCgClient, type CgClient, type FetchLike, type SleepLike } from '../coingecko/client';
import { createNarrator, type Narrator } from '../narration/llm';
import {
  NARRATOR_COST_CAP_USD,
  NARRATOR_MODEL,
  NARRATOR_PROVIDER,
} from '../narration/config';
import { createVerifier, type Verifier } from '../solana/verifier';
import { openDb, type DbClient } from '../db/client';
import { SystemClock, type Clock } from '../scheduler/clock';
import { loadTargetConfig, type TargetConfig, type TargetProfile } from '../../config/target';

export type { FetchLike, SleepLike };

export const CG_FIXTURE_FILE = 'cg.json';
export const RPC_FIXTURE_FILE = 'rpc.json';
export const NARRATION_FIXTURE_FILE = 'narration.json';

export interface PipelineDeps {
  db: DbClient;
  clock: Clock;
  config: TargetConfig;
  cg: CgClient | null;
  verifier: Verifier | null;
  narrator: Narrator | null;
  liquidityPriorLookup(db: DbClient, config: TargetConfig): Promise<PriorReserves | null>;
}

export interface BuildPipelineDepsOptions {
  fetchImpl?: FetchLike;
  clock?: Clock;
  db?: DbClient;
  fixtureDir?: string;
  /**
   * Target profile the deps carry — the pipeline rejects a run whose row
   * targets a different config hash (Task 43: the demo manual route builds
   * demo-profile deps so demo runs drive the demo config; production ticks
   * keep the default).
   */
  profile?: TargetProfile;
}

interface CgFixtureEntry {
  path: string;
  status?: number;
  body?: unknown;
}

interface RpcFixtureEntry {
  result?: unknown;
  status?: number;
  error?: string;
}

interface NarrationFixtureEntry {
  status?: number;
  body?: unknown;
}

function readJsonFixture(dir: string, file: string): unknown {
  const path = join(dir, file);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, 'utf8')) as unknown;
}

function fixtureMiss(facade: string, request: string): Error {
  return new Error(`fixture miss (${facade}): no recorded response for ${request}`);
}

/** CoinGecko facade transport: exact recorded path+query matches only. */
function cgFixtureFetch(dir: string): FetchLike {
  const script = readJsonFixture(dir, CG_FIXTURE_FILE) as { responses?: CgFixtureEntry[] } | undefined;
  const responses = script?.responses ?? [];
  return async (url) => {
    const marker = '/api/v3';
    const index = url.indexOf(marker);
    const path = index === -1 ? url : url.slice(index + marker.length);
    const entry = responses.find((candidate) => candidate.path === path);
    if (entry === undefined) throw fixtureMiss('cg', path);
    const status = entry.status ?? 200;
    const body = entry.body === undefined ? '{}' : canonicalJson(entry.body);
    return new Response(body, { status });
  };
}

/** RPC facade transport: one queued recorded entry per method, in order. */
function rpcFixtureFetch(dir: string): FetchLike {
  const script = readJsonFixture(dir, RPC_FIXTURE_FILE) as
    | { responses?: Record<string, RpcFixtureEntry[]> }
    | undefined;
  const queues = script?.responses ?? {};
  const cursor = new Map<string, number>();
  return async (_url, init) => {
    const request = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as {
      id?: unknown;
      method?: string;
    };
    const method = request.method ?? '';
    const queue = queues[method] ?? [];
    const at = cursor.get(method) ?? 0;
    cursor.set(method, at + 1);
    const entry = queue[at];
    if (entry === undefined) throw fixtureMiss('rpc', `${method} #${at + 1}`);
    if (entry.error !== undefined) {
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id ?? null, error: { message: entry.error } }), {
        status: 200,
      });
    }
    if (entry.status !== undefined && entry.status !== 200) {
      return new Response('fixture rpc outage', { status: entry.status });
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id ?? null, result: entry.result ?? null }), {
      status: 200,
    });
  };
}

/** Narration facade transport: sequential recorded chat-completion bodies. */
function narrationFixtureFetch(dir: string): FetchLike {
  const script = readJsonFixture(dir, NARRATION_FIXTURE_FILE) as
    | { responses?: NarrationFixtureEntry[] }
    | undefined;
  const responses = script?.responses ?? [];
  let at = 0;
  return async () => {
    const entry = responses[at];
    at += 1;
    if (entry === undefined) throw fixtureMiss('narration', `response #${at}`);
    const status = entry.status ?? 200;
    const body = entry.body === undefined ? '{}' : JSON.stringify(entry.body);
    return new Response(body, { status });
  };
}

/**
 * The liquidity-prior supply (FR-15, §12.4): the latest succeeded
 * `CONTEXT_SUFFICIENT` run's accepted reserve evidence, read from its
 * content-addressed graph bytes. A present row certifies computeLiquidityPrior's
 * condition 2 clause (sufficient verdict + accepted reserve evidence); the
 * one-hour window and direction/materiality guards stay in the graph module.
 */
export async function defaultLiquidityPriorLookup(db: DbClient): Promise<PriorReserves | null> {
  const recent = await db.execute({
    sql: `SELECT run_id, graph_hash, completed_at, updated_at
          FROM runs
          WHERE lifecycle = 'SUCCEEDED' AND sufficiency_verdict = 'CONTEXT_SUFFICIENT'
            AND graph_hash IS NOT NULL
          ORDER BY COALESCE(completed_at, updated_at) DESC, run_id DESC
          LIMIT 1`,
    args: [],
  });
  const row = recent.rows[0];
  if (row === undefined) return null;
  const graphHash = String(row.graph_hash);
  const stored = await db.execute({
    sql: 'SELECT bytes FROM artifacts WHERE sha256 = ?',
    args: [graphHash],
  });
  const bytes = stored.rows[0]?.bytes;
  if (bytes === undefined || bytes === null || typeof bytes !== 'object') return null;
  const raw = bytes instanceof Uint8Array ? bytes : bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : null;
  if (raw === null) return null;
  let graph: { chainFacts?: ChainEvidence[] };
  try {
    graph = JSON.parse(new TextDecoder().decode(raw)) as { chainFacts?: ChainEvidence[] };
  } catch {
    return null;
  }
  const verified = new Map(
    (graph.chainFacts ?? [])
      .filter((fact) => fact.verification_status === 'VERIFIED')
      .map((fact) => [fact.chain_fact_id, fact]),
  );
  const pool = verified.get('chain_pool_account');
  const reserveX = verified.get('chain_reserve_x');
  const reserveY = verified.get('chain_reserve_y');
  const jupMint = verified.get('chain_jup_mint');
  if (pool === undefined || reserveX === undefined || reserveY === undefined || jupMint === undefined) return null;
  const jupSide = pool.decoded_fields['jup_side'];
  if (jupSide !== 'token_x' && jupSide !== 'token_y') return null;
  const jupReserve = jupSide === 'token_x' ? reserveX : reserveY;
  const solReserve = jupSide === 'token_x' ? reserveY : reserveX;
  const jupRaw = jupReserve.decoded_fields['amount'];
  const solRaw = solReserve.decoded_fields['amount'];
  const jupDecimals = jupMint.decoded_fields['decimals'];
  if (typeof jupRaw !== 'string' || typeof solRaw !== 'string' || typeof jupDecimals !== 'number') return null;
  const acceptedAt = row.completed_at ?? row.updated_at;
  if (typeof acceptedAt !== 'string') return null;
  return {
    runId: String(row.run_id),
    acceptedAt: new Date(acceptedAt),
    rawJup: jupRaw,
    rawSol: solRaw,
  };
}

/**
 * Assembles the §4 dependencies. `fixtureDir` (or the `TICK_FIXTURE_DIR` env
 * seam) builds every facade from recorded responses — no env keys consulted,
 * no network. Production (no fixture seam) reads the four env keys; absent
 * keys produce `null` dependencies the stage machine fails closed on.
 */
export async function buildPipelineDeps(
  env: NodeJS.ProcessEnv,
  opts: BuildPipelineDepsOptions = {},
): Promise<PipelineDeps> {
  const clock = opts.clock ?? new SystemClock();
  const db = opts.db ?? (await openDb());
  const config = loadTargetConfig(opts.profile ?? 'production');
  const fixtureDir = opts.fixtureDir ?? env['TICK_FIXTURE_DIR'];

  if (fixtureDir !== undefined) {
    const cg = createCgClient({ apiKey: '', fetchImpl: cgFixtureFetch(fixtureDir), clock });
    const verifier = createVerifier({
      primaryUrl: 'https://fixture-primary.invalid',
      fallbackUrl: 'https://fixture-fallback.invalid',
      fetchImpl: rpcFixtureFetch(fixtureDir),
      clock,
    });
    const narrator = createNarrator({
      provider: NARRATOR_PROVIDER,
      model: NARRATOR_MODEL,
      apiKey: 'fixture-key',
      costCapUsd: NARRATOR_COST_CAP_USD,
      fetchImpl: narrationFixtureFetch(fixtureDir),
    });
    return { db, clock, config, cg, verifier, narrator, liquidityPriorLookup: defaultLiquidityPriorLookup };
  }

  const cgApiKey = env['COINGECKO_PRO_API_KEY'] ?? '';
  const rpcPrimary = env['SOLANA_RPC_PRIMARY_URL'] ?? '';
  const rpcFallback = env['SOLANA_RPC_FALLBACK_URL'] ?? '';
  const llmApiKey = env['TRACEWHY_LLM_API_KEY'] ?? '';

  const cg = cgApiKey === '' ? null : createCgClient({ apiKey: cgApiKey, clock, fetchImpl: opts.fetchImpl });
  const verifier =
    rpcPrimary === '' || rpcFallback === ''
      ? null
      : createVerifier({ primaryUrl: rpcPrimary, fallbackUrl: rpcFallback, clock, fetchImpl: opts.fetchImpl });
  const narrator =
    llmApiKey === ''
      ? null
      : createNarrator({
          provider: NARRATOR_PROVIDER,
          model: NARRATOR_MODEL,
          apiKey: llmApiKey,
          costCapUsd: NARRATOR_COST_CAP_USD,
          fetchImpl: opts.fetchImpl,
        });
  return { db, clock, config, cg, verifier, narrator, liquidityPriorLookup: defaultLiquidityPriorLookup };
}
