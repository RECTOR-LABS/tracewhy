import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { canonicalHash, canonicalJson, rawHash } from './canonical';

describe('canonicalHash', () => {
  it('is independent of object key insertion order', () => {
    expect(canonicalHash({ b: 2, a: 1 })).toBe(canonicalHash({ a: 1, b: 2 }));
  });

  it('is stable across runs (pinned vector over the RFC 8785 canonical form)', () => {
    const expected = createHash('sha256').update('{"a":1,"b":2}', 'utf8').digest('hex');
    expect(canonicalHash({ b: 2, a: 1 })).toBe(expected);
    expect(canonicalHash({ b: 2, a: 1 })).toBe(canonicalHash({ b: 2, a: 1 }));
  });
});

describe('canonicalJson', () => {
  it('emits the RFC 8785 canonical form: sorted keys, no whitespace', () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  });

  it('serializes numbers per the ECMAScript number-to-string conversion', () => {
    expect(canonicalJson({ n: 1e21 })).toBe('{"n":1e+21}');
  });

  it('rejects input without a canonical form', () => {
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
  });
});

describe('rawHash', () => {
  it('hashes exact received bytes pre-parse', () => {
    expect(rawHash(new TextEncoder().encode('x'))).toBe(
      '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
    );
  });
});
