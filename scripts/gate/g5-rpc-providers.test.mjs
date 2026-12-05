// Covers the G5 gate's contract (scripts/gate/g5-rpc-providers.mjs): both
// providers are probed with exactly the five required read-only methods at
// `finalized`, evidence lands before exit, exit 0 requires all five methods to
// succeed on both providers, the per-provider latency table is recorded, no
// URL ever reaches the evidence, and a provider that misses a method fails the
// gate while the other provider is still probed. The gate is spawned against
// local canned JSON-RPC servers with a throwaway working directory — no live
// provider is contacted, and the real evidence under evidence/day-1/ is never
// touched.
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { FORBIDDEN_METHODS, PROBES, assertMethodAllowed } from './g5-rpc-providers.mjs';

const scriptPath = fileURLToPath(new URL('./g5-rpc-providers.mjs', import.meta.url));

// Shape-valid results for one method call each, in the wire forms the five
// validators accept. getSignaturesForAddress returns a bare array; the other
// four return { context, value } envelopes.
const VALID_RESULTS = {
  getSlot: 1234,
  getMultipleAccounts: {
    context: { slot: 1234 },
    value: [
      { data: ['AAAA', 'base64'], owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', space: 904 },
      { data: ['AAAA', 'base64'], owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', space: 82 },
    ],
  },
  getAccountInfo: {
    context: { slot: 1234 },
    value: { data: ['AAAA', 'base64'], owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', space: 904 },
  },
  getTokenSupply: { context: { slot: 1234 }, value: { amount: '1234567', decimals: 6 } },
  getSignaturesForAddress: [
    { signature: 'x'.repeat(88), slot: 1230, err: null, blockTime: 1764000000 },
  ],
};

/** Local JSON-RPC server answering every POST with canned per-method results. */
function startRpcServer(responses) {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const { method } = JSON.parse(body);
      const canned = responses[method];
      if (canned && canned.rpcError !== undefined) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: canned.rpcError }));
        return;
      }
      if (canned && canned.httpError !== undefined) {
        response.writeHead(canned.httpError.status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(canned.httpError.body));
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: canned ?? null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, responses }));
  });
}

/** Runs the gate script in `cwd` against both canned ports; resolves exit code + stderr. */
function runGate(cwd, primaryPort, fallbackPort, envOverrides = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      env: {
        ...process.env,
        SOLANA_RPC_PRIMARY_URL: `http://127.0.0.1:${primaryPort}`,
        SOLANA_RPC_FALLBACK_URL: `http://127.0.0.1:${fallbackPort}`,
        ...envOverrides,
      },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('g5 probe table', () => {
  it('covers exactly the five required read-only methods', () => {
    expect(PROBES.map((probe) => probe.method)).toEqual([
      'getSlot',
      'getMultipleAccounts',
      'getAccountInfo',
      'getTokenSupply',
      'getSignaturesForAddress',
    ]);
  });

  it('calls every method at finalized and caps getSignaturesForAddress at 10', () => {
    for (const probe of PROBES) {
      expect(probe.params().at(-1).commitment).toBe('finalized');
    }
    const signaturesProbe = PROBES.find((probe) => probe.method === 'getSignaturesForAddress');
    expect(signaturesProbe.params().at(-1).limit).toBe(10);
  });

  it('guards the runtime-forbidden methods', () => {
    expect(FORBIDDEN_METHODS).toContain('getTokenLargestAccounts');
    for (const method of FORBIDDEN_METHODS) {
      expect(() => assertMethodAllowed(method)).toThrow(/forbidden method/);
    }
    for (const probe of PROBES) {
      expect(() => assertMethodAllowed(probe.method)).not.toThrow();
    }
  });
});

describe('g5 gate evidence contract', () => {
  it('exits 0 and records both providers with latency tables, rate probes and no URLs', async () => {
    const primary = await startRpcServer(VALID_RESULTS);
    const fallback = await startRpcServer(VALID_RESULTS);
    try {
      const cwd = mkdtempSync(path.join(tmpdir(), 'g5-gate-test-'));
      const { code, stderr } = await runGate(cwd, primary.port, fallback.port);
      expect(code).toBe(0);
      expect(stderr).toBe('');

      const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g5-rpc-providers.json');
      expect(existsSync(evidencePath)).toBe(true);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      expect(evidence.gate).toBe('G5');
      expect(evidence.pass).toBe(true);
      expect(evidence.providers.map((provider) => provider.role)).toEqual(['primary', 'fallback']);
      expect(evidence.providers.map((provider) => provider.env_name)).toEqual([
        'SOLANA_RPC_PRIMARY_URL',
        'SOLANA_RPC_FALLBACK_URL',
      ]);
      for (const provider of evidence.providers) {
        expect(Object.keys(provider.latency_table_ms)).toEqual([
          'getSlot',
          'getMultipleAccounts',
          'getAccountInfo',
          'getTokenSupply',
          'getSignaturesForAddress',
        ]);
        for (const latency of Object.values(provider.latency_table_ms)) {
          expect(Number.isFinite(latency)).toBe(true);
        }
        for (const row of Object.values(provider.methods)) {
          expect(row.ok).toBe(true);
        }
        expect(provider.rate_probe.calls).toBe(10);
        expect(provider.rate_probe.failures).toBe(0);
        expect(provider.rate_probe).not.toHaveProperty('skipped');
        expect(provider.rate_probe).not.toHaveProperty('reason');
      }
      expect(evidence.methods_used).not.toContain('getTokenLargestAccounts');
      expect(evidence.token_largest_accounts_used).toBe(false);
      expect(evidence.failed_assertions).toBeUndefined();

      // Step 2: the evidence carries no URLs — role and env name only.
      const serialized = JSON.stringify(evidence);
      expect(serialized).not.toContain('127.0.0.1');
      expect(serialized).not.toMatch(/https?:\/\//);
    } finally {
      primary.server.close();
      fallback.server.close();
    }
  });

  it('probes both providers and exits 1 with evidence when the fallback misses methods', async () => {
    const primary = await startRpcServer(VALID_RESULTS);
    const fallback = await startRpcServer({
      ...VALID_RESULTS,
      getSignaturesForAddress: {
        httpError: {
          status: 403,
          body: {
            jsonrpc: '2.0',
            error: {
              code: -32602,
              message: 'Indexed requests require a personal token.',
            },
          },
        },
      },
    });
    // Credential-bearing endpoint URL in path-token form — the fallback's
    // real placement (path-embedded access token) AND the blind spot under
    // review: a bare path token matches no writeEvidence key-like label, so
    // the payload backstop stays silent and the gate's own redaction is the
    // only defense for provider-controlled error text.
    const fallbackUrl = `http://127.0.0.1:${fallback.port}/tokensecretvalue12345`;
    fallback.responses.getTokenSupply = {
      rpcError: { code: -32000, message: `Method not found for ${fallbackUrl}` },
    };
    fallback.responses.getSignaturesForAddress.httpError.body.error.message += ` Manage ${fallbackUrl}`;
    try {
      const cwd = mkdtempSync(path.join(tmpdir(), 'g5-gate-test-'));
      const { code, stderr } = await runGate(cwd, primary.port, fallback.port, {
        SOLANA_RPC_FALLBACK_URL: fallbackUrl,
      });
      expect(code).toBe(1);
      expect(stderr).not.toMatch(/TypeError|UnhandledPromiseRejection/);
      expect(stderr).toMatch(/gate failed/);

      const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g5-rpc-providers.json');
      expect(existsSync(evidencePath)).toBe(true);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      expect(evidence.pass).toBe(false);
      expect(evidence.failed_assertions).toContain('fallback_all_five_methods_succeed');
      expect(evidence.failed_assertions).not.toContain('primary_all_five_methods_succeed');
      expect(evidence.failed_assertions).not.toContain('reads_work_without_token_largest_accounts');

      // The healthy provider is still fully probed; the failing one skips its
      // rate probe (measured evidence only where the methods work).
      expect(evidence.providers).toHaveLength(2);
      expect(evidence.providers[0].rate_probe.calls).toBe(10);
      const fallbackSupply = evidence.providers[1].methods.getTokenSupply;
      expect(fallbackSupply.ok).toBe(false);
      expect(fallbackSupply.rpc_error).toMatch(/Method not found/);
      // Non-200 responses record the provider's error code and bounded message
      // (URL-stripped), so the evidence carries the reason, not just HTTP 403.
      const fallbackSignatures = evidence.providers[1].methods.getSignaturesForAddress;
      expect(fallbackSignatures.ok).toBe(false);
      expect(fallbackSignatures.http_status).toBe(403);
      expect(fallbackSignatures.reason).toBe('HTTP 403');
      expect(fallbackSignatures.error_code).toBe(-32602);
      expect(fallbackSignatures.error_message).toMatch(/Indexed requests require a personal token/);
      expect(evidence.providers[1].rate_probe.skipped).toBe(true);

      // Redaction invariant: provider-controlled error text never carries the
      // endpoint credential — neither the 200-with-JSON-RPC-error string nor
      // the non-200 message lands un-redacted anywhere in the evidence. Path
      // segments are replaced literally, so the marker stays readable.
      const serialized = JSON.stringify(evidence);
      expect(serialized).not.toContain('tokensecretvalue12345');
      expect(fallbackSupply.rpc_error).toContain('[REDACTED]');
      expect(fallbackSignatures.error_message).toContain('[REDACTED]');
    } finally {
      primary.server.close();
      fallback.server.close();
    }
  });

  it('exits 1 with a hint before any call when a provider URL is unset', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'g5-gate-test-'));
    const { code, stderr } = await runGate(cwd, 1, 1, {
      SOLANA_RPC_PRIMARY_URL: '',
      SOLANA_RPC_FALLBACK_URL: '',
    });
    expect(code).toBe(1);
    expect(stderr).toMatch(/SOLANA_RPC_(PRIMARY|FALLBACK)_URL is not set/);
    expect(existsSync(path.join(cwd, 'evidence', 'day-1', 'g5-rpc-providers.json'))).toBe(false);
  });
});
