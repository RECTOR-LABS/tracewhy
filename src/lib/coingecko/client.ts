/**
 * CoinGecko acquisition transport (Task 24, SPEC-BE §13/§18).
 *
 * - One allowlisted base (`CG_HOST`); the API key travels only in the
 *   `x-cg-pro-api-key` header — query-string auth is never constructed.
 * - Every call, success or failure, resolves to a full `Acquisition` record
 *   (§15): call id, endpoint template, sanitized params, request start/end,
 *   status, attempts, `Retry-After`, raw + canonical SHA-256, byte count.
 *   `schema_version` stays `null` here; Task 25's endpoint registry fills it.
 *   `run_id` stays empty here; Task 25's `recordAcquisition` binds it from its
 *   own `runId` input at persist time — the client is not run-scoped.
 * - Retries are bounded: 429 backs off honoring `Retry-After` (at most 3
 *   attempts) and otherwise rides the same backoff ladder as 5xx — exponential
 *   with full jitter, 1 s base doubling per attempt; 5xx gets exactly 2
 *   attempts; other 4xx are not retried. The
 *   error reason is the §15 missing-data code on the record; the schema has no
 *   free-text detail field, so the distinguishing status/byte evidence lives
 *   in `http_status` / hashes.
 * - §18 caps: 5 MB response bodies and JSON depth 32. Violations, malformed
 *   JSON, timeouts and transport errors all resolve to a `PROVIDER_ERROR`
 *   acquisition — the transport never throws on provider trouble. Caller
 *   contract violations (a path that would leave `CG_HOST`) throw before any
 *   acquisition exists, so a local bug can never masquerade as a provider
 *   failure downstream.
 *
 * The client does not persist; Task 25's `recordAcquisition` does.
 */

import type { Acquisition } from '../entities';
import { canonicalHash, rawHash } from '../canonical';
import type { Clock } from '../scheduler/clock';

export const CG_HOST = 'pro-api.coingecko.com';

const CG_BASE = `https://${CG_HOST}/api/v3`;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_JSON_DEPTH = 32;
const RATE_LIMIT_MAX_ATTEMPTS = 3;
const SERVER_ERROR_MAX_ATTEMPTS = 2;
const RETRY_LADDER_BASE_MS = 1_000;
const REDACTED = '[REDACTED]';

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Backoff seam: production sleeps for real, tests record the requested delay. */
export type SleepLike = (ms: number) => Promise<void>;

export interface CgClientOptions {
  apiKey: string;
  fetchImpl?: FetchLike;
  clock?: Clock;
  timeoutMs?: number;
  sleep?: SleepLike;
}

/** A read 2xx body: exact bytes plus the parsed form. */
export interface CgCallBody {
  bytes: Uint8Array;
  parsed: unknown;
}

/**
 * One completed call. The acquisition is the §15 record; `body` carries the
 * raw bytes + parsed JSON for schema validation (Task 25) and content-addressed
 * persistence — a provider failure keeps no body, so `body` is `null` there.
 */
export interface CgCall {
  acquisition: Acquisition;
  body: CgCallBody | null;
}

export interface CgClient {
  request(path: string, params?: Record<string, string | number | boolean | null>): Promise<CgCall>;
}

interface BodyRead {
  bytes?: Uint8Array;
  exceeded?: { responseBytes?: number };
}

/** Promise.withResolvers() is outside the repo's pinned `lib: ["ES2023"]`. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Full jitter over the exponential ladder: uniform on [0, baseMs]. */
function fullJitter(baseMs: number): number {
  return Math.round(Math.random() * baseMs);
}

function resolveRetryAfterMs(headerValue: string | null, now: Date): number | null {
  const trimmed = headerValue?.trim();
  if (!trimmed) return null;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds)) {
    return Math.max(0, Math.round(seconds) * 1000);
  }
  const at = Date.parse(trimmed);
  if (!Number.isNaN(at)) {
    return Math.max(0, at - now.getTime());
  }
  return null;
}

/**
 * Deepest object/array nesting. Visits every node — a visited depth never
 * bounds an independent sibling subtree — and descends only while the depth
 * is within the cap: once a container sits beyond `MAX_JSON_DEPTH` the
 * verdict is settled, so recursion stays bounded for adversarial bodies.
 */
function jsonDepth(value: unknown): number {
  let maxDepth = 0;
  const walk = (node: unknown, depth: number): void => {
    const isContainer = Array.isArray(node) || (node !== null && typeof node === 'object');
    if (!isContainer) return;
    maxDepth = Math.max(maxDepth, depth);
    if (depth > MAX_JSON_DEPTH) return; // beyond the cap the verdict is settled
    const children: unknown[] = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
    for (const child of children) walk(child, depth + 1);
  };
  walk(value, 1);
  return maxDepth;
}

/** Reads the body incrementally so an oversized body is never fully buffered. */
async function readBodyCapped(response: Response): Promise<BodyRead> {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isInteger(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { exceeded: {} };
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > MAX_BODY_BYTES) {
      return { exceeded: { responseBytes: buffer.byteLength } };
    }
    return { bytes: buffer };
  }
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      seen += value.byteLength;
      if (seen <= MAX_BODY_BYTES) chunks.push(value);
    }
    if (seen > MAX_BODY_BYTES) {
      await reader.cancel().catch(() => {});
      return { exceeded: { responseBytes: MAX_BODY_BYTES } };
    }
  }
  const bytes = new Uint8Array(seen);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

export function createCgClient(options: CgClientOptions): CgClient {
  const {
    apiKey,
    fetchImpl = fetch,
    clock,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sleep = delay,
  } = options;
  const now = (): Date => (clock ? clock.now() : new Date());

  const redact = (text: string): string => (apiKey === '' ? text : text.split(apiKey).join(REDACTED));

  const buildUrl = (path: string, params: Record<string, string | number | boolean | null>): URL => {
    if (!path.startsWith('/')) {
      throw new TypeError(`CoinGecko path must start with '/': ${redact(path)}`);
    }
    const url = new URL(`${CG_BASE}${path}`);
    if (url.host !== CG_HOST) {
      throw new TypeError(`CoinGecko host allowlist violation: ${url.host}`);
    }
    // Registry paths carry §13 query fragments verbatim (e.g. the OHLCV
    // aggregate/include_empty/limit pin), so seed from the path and let the
    // caller's params override same-named entries.
    const search = new URLSearchParams(url.search);
    for (const [name, value] of Object.entries(params)) {
      if (value === null) continue;
      search.set(name, redact(String(value)));
    }
    url.search = search.toString();
    return url;
  };

  const sanitizedParams = (params: Record<string, string | number | boolean | null>): Acquisition['sanitized_params'] => {
    const sanitized: Acquisition['sanitized_params'] = {};
    for (const [name, value] of Object.entries(params)) {
      sanitized[name] = typeof value === 'string' && value.includes(apiKey) ? REDACTED : value;
    }
    return sanitized;
  };

  const makeInit = (): RequestInit => ({
    headers: { 'x-cg-pro-api-key': apiKey, accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });

  return {
    async request(path, params = {}) {
      const sanitized_params = sanitizedParams(params);
      const startedAt = now().toISOString();
      let attempts = 0;
      let retryAfterSeconds: number | undefined;

      const record = (fields: Partial<Acquisition> = {}): Acquisition => {
        const completedAt = now().toISOString();
        return {
          call_id: crypto.randomUUID(),
          run_id: '',
          endpoint_template: path,
          sanitized_params,
          request_started_at: startedAt,
          attempts,
          data_as_of: null,
          schema_version: null,
          truncated: false,
          request_completed_at: completedAt,
          created_at: completedAt,
          ...fields,
        };
      };

      const url = buildUrl(path, params);
      const makeFailure = (httpStatus: number | undefined, extra: Partial<Acquisition>): CgCall =>
        ({ acquisition: record({ http_status: httpStatus, missing_reason: 'PROVIDER_ERROR', ...extra }), body: null });

      for (;;) {
        attempts += 1;
        let response: Response;
        try {
          response = await fetchImpl(url.toString(), makeInit());
        } catch {
          return makeFailure(undefined, {});
        }

        const status = response.status;
        if (status >= 200 && status < 300) {
          // A body can error after headers arrive (e.g. the abort signal fires
          // mid-stream): that is still a provider failure and must still record.
          let read: BodyRead;
          try {
            read = await readBodyCapped(response);
          } catch {
            return makeFailure(status, {});
          }
          if (read.exceeded) {
            return makeFailure(status, { response_bytes: read.exceeded.responseBytes });
          }
          const bytes = read.bytes!;
          const bodyHashes = { raw_sha256: rawHash(bytes), response_bytes: bytes.byteLength };
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder().decode(bytes));
          } catch {
            return makeFailure(status, bodyHashes);
          }
          if (jsonDepth(parsed) > MAX_JSON_DEPTH) {
            return makeFailure(status, bodyHashes);
          }
          let canonical: string;
          try {
            canonical = canonicalHash(parsed);
          } catch {
            return makeFailure(status, bodyHashes);
          }
          return {
            acquisition: record({
              http_status: status,
              retry_after_seconds: retryAfterSeconds,
              ...bodyHashes,
              canonical_sha256: canonical,
            }),
            body: { bytes, parsed },
          };
        }

        if (status === 429) {
          const retryAfterMs = resolveRetryAfterMs(response.headers.get('retry-after'), now());
          if (retryAfterMs !== null) retryAfterSeconds = Math.round(retryAfterMs / 1000);
          if (attempts < RATE_LIMIT_MAX_ATTEMPTS) {
            // Retry-After, when usable, supersedes the jittered ladder.
            await sleep(retryAfterMs ?? fullJitter(RETRY_LADDER_BASE_MS * 2 ** (attempts - 1)));
            continue;
          }
          return makeFailure(status, { retry_after_seconds: retryAfterSeconds });
        }

        if (status >= 500 && status <= 599 && attempts < SERVER_ERROR_MAX_ATTEMPTS) {
          await sleep(fullJitter(RETRY_LADDER_BASE_MS * 2 ** (attempts - 1)));
          continue;
        }

        return makeFailure(status, {});
      }
    },
  };
}
