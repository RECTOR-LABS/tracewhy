// Gate library for Day-1 evidence collection (offline except where a gate step
// is explicitly marked live). Runs from the repository root so evidence lands
// in evidence/day-1/. No runtime (product) code may import this module.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const CG_API_BASE = 'https://pro-api.coingecko.com/api/v3';
const CG_API_KEY_HEADER = 'x-cg-pro-api-key';
const DEFAULT_TIMEOUT_MS = 15_000;
// "bounded 429 retry with Retry-After (max 3)": at most three attempts per call.
const MAX_CG_ATTEMPTS = 3;
const FALLBACK_RETRY_AFTER_MS = 1_000;
const MAX_RETRY_AFTER_MS = 30_000;
// Secret-shaped strings that must never appear in evidence payloads or tracked
// files. Two reach classes: key-ish labels that accept =/:/quote-separated
// values (api_key=…, "apiKey": "CG-…", x-api-key: …) and labels whose value
// must follow directly (eyJ…, sk-…, Bearer <token>, bot<id>:<token>).
const KEY_LIKE_SEPARATED_LABELS = ['api[_-]?key', 'Bearer '];
const KEY_LIKE_DIRECT_LABELS = ['api[_-]?key', 'eyJ', 'sk-', 'Bearer ', 'bot[0-9]{6,}:'];
const KEY_LIKE_SEPARATED_BRANCH =
  String.raw`(?:${KEY_LIKE_SEPARATED_LABELS.join('|')})["']?\s*[:=]\s*["']?`;
const KEY_LIKE_DIRECT_BRANCH = KEY_LIKE_DIRECT_LABELS.join('|');
export const KEY_LIKE_PATTERN = new RegExp(
  `(${KEY_LIKE_SEPARATED_BRANCH}|${KEY_LIKE_DIRECT_BRANCH})[A-Za-z0-9_-]{16,}`,
  'i',
);
const KEY_LIKE_TAIL = String.raw`[A-Za-z0-9_-]{16,}`;

/** Which key-like branch matched `text` (for scan reports; never echoes content). */
export function keyLikeLabel(text) {
  for (const branch of [KEY_LIKE_SEPARATED_BRANCH, ...KEY_LIKE_DIRECT_LABELS]) {
    if (new RegExp(`(${branch})${KEY_LIKE_TAIL}`, 'i').test(text)) return branch;
  }
  return 'unknown';
}
// Query parameter names whose values count as credentials in RPC URLs.
const CREDENTIAL_PARAM_PATTERN = /(api[_-]?key|key|token|secret|password|credential|signature)/i;

// Path-keyed RPC endpoints embed the credential as the final path segment
// (QuickNode-style /<token>/, Ankr-style /<network>/<key>/). Token shape:
// 16+ URL-safe characters with no dot, so version segments (/v1) and file
// names (graph.json) are never masked.
const PATH_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,}$/;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** SHA-256 over exact bytes, hex-encoded. The raw-hash helper gates G4/G5/G11 record. */
export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Header-authenticated GET against the CoinGecko Pro API.
 * Waits out `Retry-After` (seconds; capped at 30 s, 1 s default when absent)
 * and retries on 429 up to `MAX_CG_ATTEMPTS` attempts in total.
 * `baseUrl` overrides the API origin for offline gate tests only; production
 * gate runs never pass it.
 * Returns `{ status, json, rawBytes, attempts }`; network failures and timeouts throw.
 */
export async function cgFetch(coingeckoPath, { apiKey, timeoutMs, baseUrl } = {}) {
  if (!apiKey) throw new Error('cgFetch: apiKey is required');
  const url = `${baseUrl ?? CG_API_BASE}${coingeckoPath}`;
  let attempts = 0;
  for (;;) {
    attempts += 1;
    const response = await fetch(url, {
      headers: { accept: 'application/json', [CG_API_KEY_HEADER]: apiKey },
      signal: AbortSignal.timeout(timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
    const rawBytes = new Uint8Array(await response.arrayBuffer());
    const json = parseJsonBytes(rawBytes);
    if (response.status === 429 && attempts < MAX_CG_ATTEMPTS) {
      const seconds = Number(response.headers.get('retry-after'));
      const waitMs =
        Number.isFinite(seconds) && seconds > 0
          ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS)
          : FALLBACK_RETRY_AFTER_MS;
      await sleep(waitMs);
      continue;
    }
    return { status: response.status, json, rawBytes, attempts };
  }
}

/**
 * JSON-RPC POST to a Solana RPC endpoint.
 * Returns `{ status, json, rawBytes }`; network failures and timeouts throw.
 */
export async function rpcFetch(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  });
  const rawBytes = new Uint8Array(await response.arrayBuffer());
  const json = parseJsonBytes(rawBytes);
  return { status: response.status, json, rawBytes };
}

/**
 * Writes sanitized JSON evidence to evidence/day-1/<name>.json and returns the
 * written path. Refuses (before writing anything) payloads containing key-like
 * strings or the CoinGecko API key header with a value.
 */
export function writeEvidence(name, data) {
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) {
    throw new Error(`writeEvidence: invalid evidence name: ${name}`);
  }
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  if (KEY_LIKE_PATTERN.test(serialized)) {
    throw new Error(
      `writeEvidence: refusing to write ${name}.json — payload contains a key-like string`,
    );
  }
  if (serialized.toLowerCase().includes(CG_API_KEY_HEADER)) {
    throw new Error(
      `writeEvidence: refusing to write ${name}.json — payload embeds an ${CG_API_KEY_HEADER} value`,
    );
  }
  const dir = path.resolve('evidence', 'day-1');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  writeFileSync(file, serialized, 'utf8');
  return file;
}

/**
 * Strips credentials from an RPC URL: userinfo is replaced with a redacted
 * marker, values of credential-shaped query parameters are masked, and a
 * token-shaped final path segment (path-keyed endpoints) is masked. The URL
 * stays a valid URL pointing at the same host for debugging.
 */
export function redactUrl(url) {
  const parsed = new URL(url);
  if (parsed.username || parsed.password) {
    parsed.username = '[REDACTED]';
    parsed.password = '[REDACTED]';
  }
  for (const [param] of new URLSearchParams(parsed.search)) {
    if (CREDENTIAL_PARAM_PATTERN.test(param)) parsed.searchParams.set(param, '[REDACTED]');
  }
  const segments = parsed.pathname.split('/');
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i] === '') continue;
    if (PATH_TOKEN_PATTERN.test(segments[i])) {
      segments[i] = '[REDACTED]';
      parsed.pathname = segments.join('/');
    }
    break;
  }
  return parsed.toString();
}

function parseJsonBytes(rawBytes) {
  try {
    return JSON.parse(new TextDecoder().decode(rawBytes));
  } catch {
    return null;
  }
}
