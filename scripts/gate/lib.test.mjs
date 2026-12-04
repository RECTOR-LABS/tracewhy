import { describe, expect, it } from 'vitest';
import { redactUrl, sha256Hex, writeEvidence } from './lib.mjs';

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

  it('writeEvidence refuses a payload containing a key-shaped string', () => {
    // Key-shaped strings are built at runtime so no secret-shaped literal lands in this file.
    const jwt = 'eyJ' + 'b'.repeat(24);
    expect(() => writeEvidence('nope', { authorization: `Bearer ${jwt}` })).toThrow(/key-like/);
    // Short value: only the header-name guard can reject this payload.
    expect(() => writeEvidence('nope', { headers: { 'x-cg-pro-api-key': 'short' } })).toThrow(
      /x-cg-pro-api-key/,
    );
  });

  it('sha256Hex hashes raw bytes', () => {
    expect(sha256Hex(new TextEncoder().encode('x'))).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    );
  });
});
