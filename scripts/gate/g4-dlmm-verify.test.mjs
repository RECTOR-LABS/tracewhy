// Covers the G4 gate's malformed-response contract (scripts/gate/
// g4-dlmm-verify.mjs): a shape-drifted getMultipleAccounts row must end the
// gate with written evidence and exit 1 — never an unhandled crash before
// evidence lands. The gate is spawned against a local canned JSON-RPC server
// with a throwaway working directory, so no live provider is contacted and
// the real evidence/fixtures under evidence/day-1/ and tests/fixtures/ are
// never touched.
import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptPath = fileURLToPath(new URL('./g4-dlmm-verify.mjs', import.meta.url));

/** Local JSON-RPC server answering every POST with canned per-method results. */
function startRpcServer(responses) {
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const { method } = JSON.parse(body);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: responses[method] ?? null }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** Runs the gate script in `cwd` against `port`; resolves exit code + stderr. */
function runGate(cwd, port) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath], {
      cwd,
      env: { ...process.env, SOLANA_RPC_PRIMARY_URL: `http://127.0.0.1:${port}` },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

describe('g4 gate malformed-row contract', () => {
  it('writes evidence and exits 1 when a core account row is shape-drifted', async () => {
    const { server, port } = await startRpcServer({
      getSlot: 100,
      getMultipleAccounts: {
        context: { slot: 100 },
        value: [
          // Malformed pool row: data[0] is not the base64 string the wire
          // contract promises. The other two rows are shape-valid.
          { data: [123, 'base64'], owner: 'LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo', space: 904 },
          { data: ['AAAA', 'base64'], owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', space: 82 },
          { data: ['AAAA', 'base64'], owner: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', space: 82 },
        ],
      },
    });
    try {
      const cwd = mkdtempSync(path.join(tmpdir(), 'g4-gate-test-'));
      const { code, stderr } = await runGate(cwd, port);
      expect(code).toBe(1);
      // The documented contract: evidence first, exit 1 — not a bare throw.
      expect(stderr).not.toMatch(/TypeError|UnhandledPromiseRejection/);
      expect(stderr).toMatch(/core accounts are null or malformed/);
      const evidencePath = path.join(cwd, 'evidence', 'day-1', 'g4-dlmm-verify.json');
      expect(existsSync(evidencePath)).toBe(true);
      const evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
      expect(evidence.gate).toBe('G4');
      expect(evidence.response_shape.pool_malformed).toBe(true);
      expect(evidence.response_shape.malformed_row_keys).toContain('data');
      // The crash-path assertion (pool_space_matches_data_length) is never
      // reached, and no fixtures are written on a failed run.
      expect(existsSync(path.join(cwd, 'tests', 'fixtures', 'solana'))).toBe(false);
    } finally {
      server.close();
    }
  });
});
