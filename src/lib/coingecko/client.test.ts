import { afterEach, describe, expect, it, vi } from 'vitest';

import { AcquisitionSchema } from '../entities';
import { canonicalHash, rawHash } from '../canonical';
import { FakeClock } from '../scheduler/clock';
import { CG_HOST, createCgClient, type CgClient, type FetchLike } from './client';

const KEY = 'CG-fake-secret-abcdef0123456789';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const TICK = '2026-12-05T00:00:00.000Z';

interface ScriptedCall {
  url: string;
  init?: RequestInit;
}

function scriptedFetch(script: Array<Response | Error>): {
  fetchImpl: FetchLike;
  calls: ScriptedCall[];
} {
  const calls: ScriptedCall[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = script.shift();
    if (!next) throw new Error('scripted fetch queue exhausted');
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

function recordingSleep(): { requested: number[]; sleep: (ms: number) => Promise<void> } {
  const requested: number[] = [];
  return {
    requested,
    sleep: async (ms: number) => {
      requested.push(ms);
    },
  };
}

function makeClient(script: Array<Response | Error>): {
  client: CgClient;
  calls: ScriptedCall[];
  sleeps: number[];
} {
  const { fetchImpl, calls } = scriptedFetch(script);
  const sleepCtl = recordingSleep();
  const client = createCgClient({
    apiKey: KEY,
    fetchImpl,
    clock: new FakeClock(TICK),
    sleep: sleepCtl.sleep,
  });
  return { client, calls, sleeps: sleepCtl.requested };
}

const bytesOf = (value: unknown): Uint8Array<ArrayBuffer> =>
  new TextEncoder().encode(JSON.stringify(value));

const jsonResponse = (value: unknown, headers: Record<string, string> = {}): Response =>
  new Response(bytesOf(value), { status: 200, headers });

const statusResponse = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(bytesOf({ error: `status ${status}` }), { status, headers });

const rateLimited = (retryAfter: string): Response =>
  new Response(bytesOf({ status: 429 }), { status: 429, headers: { 'retry-after': retryAfter } });

describe('createCgClient', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it('records a full acquisition for a successful call', async () => {
    const payload = { data: { id: 'jupiter-exchange-solana', price_usd: '1.02' } };
    const body = bytesOf(payload);
    const { client, calls } = makeClient([jsonResponse(payload)]);

    const { acquisition: acq } = await client.request('/coins/markets', { vs_currency: 'usd' });

    expect(acq.endpoint_template).toBe('/coins/markets');
    expect(acq.attempts).toBe(1);
    expect(acq.http_status).toBe(200);
    expect(acq.raw_sha256).toBe(rawHash(body));
    expect(acq.canonical_sha256).toBe(canonicalHash(payload));
    expect(acq.response_bytes).toBe(body.byteLength);
    expect(acq.schema_version).toBeNull();
    expect(acq.data_as_of).toBeNull();
    expect(acq.run_id).toBe('');
    expect(acq.missing_reason).toBeUndefined();
    expect(acq.call_id).toMatch(UUID_RE);
    expect(acq.request_started_at).toBe(TICK);
    expect(acq.request_completed_at).toBe(TICK);
    expect(acq.created_at).toBe(TICK);
    expect(AcquisitionSchema.safeParse(acq).success).toBe(true);

    expect(calls).toHaveLength(1);
    const url = new URL(calls[0]!.url);
    expect(url.host).toBe(CG_HOST);
    expect(url.pathname).toBe('/api/v3/coins/markets');
    expect(url.searchParams.get('vs_currency')).toBe('usd');
    const headers = (calls[0]!.init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-cg-pro-api-key']).toBe(KEY);
  });

  it('hashes canonically stable across key order while the raw hash follows the bytes', async () => {
    const first = (await makeClient([new Response(bytesOf({ zeta: 1, alpha: 2 }))]).client.request('/global')).acquisition;
    const second = (await makeClient([new Response(bytesOf({ alpha: 2, zeta: 1 }))]).client.request('/global')).acquisition;
    expect(first.canonical_sha256).toBe(second.canonical_sha256);
    expect(first.raw_sha256).not.toBe(second.raw_sha256);
  });

  it('retries a 429 honoring Retry-After and records the eventual success', async () => {
    const payload = { data: { market_cap_change_24h_usd: 1.5 } };
    const { client, calls, sleeps } = makeClient([rateLimited('1'), jsonResponse(payload)]);

    const { acquisition: acq } = await client.request('/global');

    expect(acq.attempts).toBe(2);
    expect(acq.http_status).toBe(200);
    expect(acq.retry_after_seconds).toBe(1);
    expect(acq.missing_reason).toBeUndefined();
    expect(acq.canonical_sha256).toBe(canonicalHash(payload));
    expect(sleeps).toEqual([1000]);
    expect(calls).toHaveLength(2);
  });

  it('records PROVIDER_ERROR without throwing on a sustained 429', async () => {
    const { client, calls, sleeps } = makeClient([rateLimited('1'), rateLimited('1'), rateLimited('1')]);

    const { acquisition: acq } = await client.request('/global');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.attempts).toBe(3);
    expect(acq.http_status).toBe(429);
    expect(acq.retry_after_seconds).toBe(1);
    expect(acq.canonical_sha256).toBeUndefined();
    expect(sleeps).toEqual([1000, 1000]);
    expect(calls).toHaveLength(3);
    expect(AcquisitionSchema.safeParse(acq).success).toBe(true);
  });

  it('does not retry 401 or 403', async () => {
    for (const status of [401, 403]) {
      const { client, calls, sleeps } = makeClient([statusResponse(status)]);
      const { acquisition: acq } = await client.request('/coins/markets');
      expect(acq.missing_reason).toBe('PROVIDER_ERROR');
      expect(acq.http_status).toBe(status);
      expect(acq.attempts).toBe(1);
      expect(sleeps).toEqual([]);
      expect(calls).toHaveLength(1);
    }
  });

  it('retries 500 and 503 exactly once with full-jitter backoff', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    for (const status of [500, 503]) {
      const { client, calls, sleeps } = makeClient([statusResponse(status), statusResponse(status)]);
      const { acquisition: acq } = await client.request('/coins/markets');
      expect(acq.missing_reason).toBe('PROVIDER_ERROR');
      expect(acq.http_status).toBe(status);
      expect(acq.attempts).toBe(2);
      // round(0.5 * 1000 * 2 ** (attempts - 1)) — pins the doubling, not just bounds.
      expect(sleeps).toEqual([500]);
      expect(calls).toHaveLength(2);
    }
  });

  it('backs off on the jittered exponential ladder when a 429 carries no Retry-After', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const noHeader = (): Response =>
      new Response(bytesOf({ status: 429 }), { status: 429 });
    const { client, calls, sleeps } = makeClient([noHeader(), noHeader(), noHeader()]);

    const { acquisition: acq } = await client.request('/global');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.attempts).toBe(3);
    expect(acq.retry_after_seconds).toBeUndefined();
    // round(0.5 * 1000 * 2 ** (attempts - 1)) for attempts 1 and 2 — pins the doubling.
    expect(sleeps).toEqual([500, 1000]);
    expect(calls).toHaveLength(3);
  });

  it('detects nesting beyond the cap in a later sibling subtree', async () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 40; i += 1) {
      deep = { nested: deep };
    }
    const body = bytesOf([{}, deep]);
    const { client } = makeClient([new Response(body)]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.raw_sha256).toBe(rawHash(body));
    expect(acq.canonical_sha256).toBeUndefined();
  });

  it('records malformed JSON as PROVIDER_ERROR with the raw hash', async () => {
    const body = new TextEncoder().encode('<html>not json</html>');
    const { client } = makeClient([new Response(body)]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.http_status).toBe(200);
    expect(acq.raw_sha256).toBe(rawHash(body));
    expect(acq.canonical_sha256).toBeUndefined();
    expect(acq.response_bytes).toBe(body.byteLength);
    expect(acq.attempts).toBe(1);
  });

  it('records a timeout as PROVIDER_ERROR', async () => {
    const { client } = makeClient([new DOMException('The operation was aborted due to timeout', 'TimeoutError')]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.http_status).toBeUndefined();
    expect(acq.attempts).toBe(1);
    expect(acq.raw_sha256).toBeUndefined();
  });

  it('rejects a body beyond the 5 MB cap as PROVIDER_ERROR', async () => {
    const oversized = new Uint8Array(MAX_BODY_BYTES + 1);
    const { client } = makeClient([new Response(oversized)]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.attempts).toBe(1);
    expect(acq.response_bytes).toBe(MAX_BODY_BYTES);
    expect(acq.raw_sha256).toBeUndefined();
    expect(acq.canonical_sha256).toBeUndefined();
  });

  it('rejects JSON nesting beyond the depth cap as PROVIDER_ERROR', async () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i < 33; i += 1) {
      deep = { nested: deep };
    }
    const body = bytesOf(deep);
    const { client } = makeClient([new Response(body)]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.raw_sha256).toBe(rawHash(body));
    expect(acq.canonical_sha256).toBeUndefined();
  });

  it('never fetches a non-allowlist URL', async () => {
    const { client, calls } = makeClient([]);

    await expect(client.request('https://evil.example.com/v3/coins')).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
    await expect(client.request('coins/markets')).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(0);
  });

  it('never lets the API key appear in any recorded field or query string', async () => {
    const { client, calls } = makeClient([jsonResponse({ ok: 1 })]);
    const { acquisition: acq } = await client.request('/coins/markets', { vs_currency: 'usd' });

    const headers = (calls[0]!.init?.headers ?? {}) as Record<string, string>;
    expect(headers['x-cg-pro-api-key']).toBe(KEY);
    expect(calls[0]!.url).not.toContain(KEY);
    expect(new URL(calls[0]!.url).searchParams.get('api_key')).toBeNull();
    expect(JSON.stringify(acq)).not.toContain(KEY);

    const rejected = makeClient([new Error(`request to ${KEY} failed`)]);
    const failed = (await rejected.client.request('/coins/markets')).acquisition;
    expect(JSON.stringify(failed)).not.toContain(KEY);

    const paramLeak = makeClient([jsonResponse({ ok: 1 })]);
    const leaked = (await paramLeak.client.request('/coins/markets', { cursor: `page-${KEY}` })).acquisition;
    expect(JSON.stringify(leaked)).not.toContain(KEY);
    expect(leaked.sanitized_params.cursor).toBe('[REDACTED]');
  });

  it('records PROVIDER_ERROR when the body stream errors after headers arrive', async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      },
    });
    const { client } = makeClient([new Response(stream, { status: 200 })]);

    const { acquisition: acq } = await client.request('/coins/markets');

    expect(acq.missing_reason).toBe('PROVIDER_ERROR');
    expect(acq.http_status).toBe(200);
    expect(acq.attempts).toBe(1);
    expect(acq.raw_sha256).toBeUndefined();
    expect(acq.canonical_sha256).toBeUndefined();
    expect(AcquisitionSchema.safeParse(acq).success).toBe(true);
  });

  it('merges path-embedded query parameters with caller params', async () => {
    const { client, calls } = makeClient([jsonResponse({ ok: 1 })]);

    await client.request('/onchain/networks/solana/pools/pool-1/ohlcv/minute?aggregate=15&limit=99', {
      currency: 'usd',
      limit: 98,
    });

    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get('aggregate')).toBe('15');
    expect(url.searchParams.get('limit')).toBe('98');
    expect(url.searchParams.get('currency')).toBe('usd');
  });

  it('serializes scalar params, drops nulls from the query, and keeps them in the record', async () => {
    const { client, calls } = makeClient([jsonResponse({ ok: 1 })]);

    const { acquisition: acq } = await client.request('/onchain/networks/solana/pools/pool-1/trades/range', {
      from: '2026-12-05T00:00:00Z',
      to: '2026-12-05T00:05:00Z',
      per_page: 300,
      include_anomalous: true,
      cursor: null,
    });

    const url = new URL(calls[0]!.url);
    expect(url.searchParams.get('per_page')).toBe('300');
    expect(url.searchParams.get('include_anomalous')).toBe('true');
    expect(url.searchParams.get('cursor')).toBeNull();
    expect(acq.sanitized_params).toEqual({
      from: '2026-12-05T00:00:00Z',
      to: '2026-12-05T00:05:00Z',
      per_page: 300,
      include_anomalous: true,
      cursor: null,
    });
  });
});
