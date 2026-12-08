/**
 * Task 41 — the HTTP test harness contract.
 *
 * The harness builds the Astro app with the standalone Node adapter
 * (`ASTRO_TEST=1`), boots `dist/server/entry.mjs` on a fixed loopback port
 * with a throwaway `file:` database, and asserts the CSP register matrix:
 * the island register on `/` keeps Astro's hash-pinned `script-src` while the
 * middleware replaces the generated hash-bearing `style-src` segment with
 * `'unsafe-inline'`, and every non-island path (artifact routes included,
 * even before they exist as matched routes) carries the full strict policy.
 */
import { describe, expect, it } from 'vitest';

import { fetchPage } from './harness';

function directives(csp: string): string[] {
  return csp
    .split(';')
    .map((directive) => directive.trim())
    .filter(Boolean);
}

describe('http harness', () => {
  it('serves the island register CSP on /', async () => {
    const response = await fetchPage('/');
    // Task 54: `/` redirects to the canonical `/runs/` island page.
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/runs/');

    const csp = response.headers.get('content-security-policy');
    expect(csp, 'island responses must carry a content-security-policy header').toBeTruthy();
    const segments = directives(csp as string);

    // The middleware owns the island style policy: exactly one style-src,
    // 'unsafe-inline', and none of Astro's generated hashes.
    const styleSegments = segments.filter((segment) => segment.startsWith('style-src'));
    expect(styleSegments).toHaveLength(1);
    expect(styleSegments[0]).toContain("'unsafe-inline'");
    expect(styleSegments[0]).not.toMatch(/'sha\d+-/);

    // The 302 has no rendered page to hash, so the fallback policy pins
    // script-src 'self' (hydration chunks); a rendered island body carries
    // the generated hash segments instead (asserted on /runs/ in the
    // Task 54 preview tests).
    const scriptSegment = segments.find((segment) => segment.startsWith('script-src'));
    expect(scriptSegment).toBeDefined();
    expect(scriptSegment).toContain("'self'");

    expect(segments.some((segment) => segment.startsWith("connect-src 'none'"))).toBe(true);
  });

  it('serves the strict permalink register CSP on artifact paths', async () => {
    const response = await fetchPage('/runs/x.json');

    const csp = response.headers.get('content-security-policy');
    expect(csp, 'artifact responses must carry a content-security-policy header').toBeTruthy();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("img-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain('unsafe-inline');
    expect(csp).not.toMatch(/'sha\d+-/);
  });
});
