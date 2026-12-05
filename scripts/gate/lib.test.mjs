import { describe, expect, it } from 'vitest';
import { KEY_LIKE_PATTERN, redactUrl, sha256Hex, writeEvidence } from './lib.mjs';

describe('gate lib', () => {
  it('redacts userinfo and query credentials from RPC URLs', () => {
    // Built at runtime so no secret-shaped literal lands in this file.
    const keyedUrl = 'https://user:secret@rpc.example.com/?api_key=k' + '1234567890123456';
    const redacted = redactUrl(keyedUrl);
    expect(redacted).not.toContain('secret');
    expect(redacted).not.toContain('k1234567890123456');
    expect(redacted).toContain('rpc.example.com');
    expect(redacted).toContain('https://');
  });

  it('masks a path-embedded credential in RPC URLs', () => {
    // Path-keyed endpoints carry the access token as the final path segment.
    // Built at runtime so no credential-shaped literal lands in this file.
    const token = '0f1e2d3c'.repeat(4);
    const redacted = redactUrl(`https://ep.solana-mainnet.quiknode.pro/${token}/`);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain('/[REDACTED]/');
    expect(redacted).toContain('quiknode.pro');
  });

  it('spares benign final path segments from redaction', () => {
    expect(redactUrl('https://api.mainnet-beta.solana.com/v1/health')).toContain('/v1/health');
    expect(redactUrl('https://cdn.example.com/runs/graph.json')).toContain('/runs/graph.json');
  });

  it('writeEvidence refuses a payload containing a key-shaped string', () => {
    // Key-shaped strings are built at runtime so no secret-shaped literal lands in this file.
    const jwt = 'eyJ' + 'b'.repeat(24);
    expect(() => writeEvidence('nope', { authorization: `Bearer ${jwt}` })).toThrow(/key-like/);
    // Short value: only the header-name guard can reject this payload.
    expect(() => writeEvidence('nope', { headers: { 'x-cg-pro-api-key': 'short' } })).toThrow(
      /x-cg-pro-api-key/,
    );
  });

  it('key-like pattern reaches separated value forms and spares benign text', () => {
    // Runtime-built: no secret-shaped literal lands in this file.
    expect(KEY_LIKE_PATTERN.test('api_key=' + 'k'.repeat(17))).toBe(true);
    expect(KEY_LIKE_PATTERN.test('"apiKey":"' + 'a'.repeat(20) + '"')).toBe(true);
    expect(KEY_LIKE_PATTERN.test('x-cg-pro-api-key: ' + 'CG-' + 'a'.repeat(20))).toBe(true);
    expect(KEY_LIKE_PATTERN.test('the x-cg-pro-api-key header carries the credential')).toBe(false);
    expect(KEY_LIKE_PATTERN.test('https://rpc.example.com/?api_key=')).toBe(false);
    // writeEvidence applies the same widened pattern to payloads.
    expect(() => writeEvidence('nope', { url: 'https://h.test/?api_key=' + 'k'.repeat(17) })).toThrow(
      /key-like/,
    );
  });

  it('sha256Hex hashes raw bytes', () => {
    expect(sha256Hex(new TextEncoder().encode('x'))).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    );
  });
});
