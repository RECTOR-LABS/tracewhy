/**
 * Task 55 — CSP, hash-fidelity asset scan and the §18 security scan.
 *
 * Against the live harness server and the built bundle:
 * - every emitted client asset is free of data-plane browser APIs
 *   (`fetch(`, `XMLHttpRequest`, `WebSocket`, `EventSource`) — the FE never
 *   talks to the network (SPEC-FE §3);
 * - the permalink and print pages render zero `<script>`, zero `<style>`,
 *   zero `style=` (the zero-JS register, end to end over real routes);
 * - island pages carry the middleware-assigned CSP register: a hash-pinned
 *   `script-src` (the island bootstrap is the only inline script) and
 *   exactly ONE `style-src` segment containing `'unsafe-inline'` — the
 *   middleware replaced Astro's generated hash-bearing style segment, never
 *   duplicated it;
 * - §18 no-transaction-capable-method check: no `sendTransaction`,
 *   `requestAirdrop`, or keypair import/call appears in `src/` or in any
 *   emitted asset (comments and gate denylists do not count — the scan
 *   matches call/import shapes, not prose).
 */

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeAll, afterAll, describe, expect, it } from 'vitest';

import { migrate, openDb } from '../../src/lib/db/client';
import { fetchPage, harnessDbUrl } from './harness';
import { task55SeedMoveBundle } from './task55-fixtures';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLIENT_DIR = join(ROOT, 'dist', 'client');

const DATA_PLANE_TOKENS = ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource'] as const;

const TRANSACTION_SHAPES = [
  /\.sendTransaction\s*\(/,
  /\.requestAirdrop\s*\(/,
  /new\s+Keypair\b/,
  /Keypair\s*\.\s*(?:generate|fromSecretKey|fromSeed)\s*\(/,
  /import\s*\{[^}]*\bKeypair\b[^}]*\}\s*from/,
] as const;

// §18 covers string-literal JSON-RPC dispatch too — this codebase calls the
// RPC via quoted method names (e.g. 'getAccountInfo' in
// src/lib/solana/verifier.ts), so a transaction-capable method could appear
// as a bare token, not a call shape.
const TRANSACTION_TOKENS = ['sendTransaction', 'requestAirdrop', 'Keypair'] as const;

/**
 * Strips block and line comments so prose like the §18 statement in
 * src/lib/solana/verifier.ts ("no `requestAirdrop`, no `sendTransaction`")
 * does not false-positive the bare-token scan. `//` guarded against `:` so
 * `https://` URLs survive. Honest limitation: the guard inspects only the
 * single character before `//`, so the strip can over-delete past a string
 * literal's closing quote and hide a later token (even a live call) on the
 * same line. This is a heuristic tripwire, not a parser.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\\])\/\/[^\n]*/g, '$1');
}

// Own fixture (id prefix 0c…, older than every other suite): the suite must
// stay green however the http project orders test files.
const RUN_CSP = '0c000000-0000-4000-8000-0000000000a1';

async function emittedAssets(): Promise<string[]> {
  const names: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(js|mjs|css)$/.test(entry.name)) names.push(path);
    }
  }
  await walk(join(CLIENT_DIR, '_astro'));
  return names;
}

let closeDb: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const db = await openDb({ url: harnessDbUrl() });
  closeDb = async () => {
    await db.close();
  };
  await migrate(db);
  await task55SeedMoveBundle(db, RUN_CSP);
});

afterAll(async () => {
  await closeDb?.();
});

describe('emitted client assets (Task 55)', () => {
  it('contains no data-plane browser API token in any emitted asset', async () => {
    const assets = await emittedAssets();
    expect(assets.length).toBeGreaterThan(0);
    for (const path of assets) {
      const source = await readFile(path, 'utf8');
      for (const token of DATA_PLANE_TOKENS) {
        expect(source, `${path} contains ${token}`).not.toContain(token);
      }
    }
  });

  it('contains no transaction-capable shape or token in any emitted asset (§18)', async () => {
    for (const path of await emittedAssets()) {
      const source = await readFile(path, 'utf8');
      for (const shape of TRANSACTION_SHAPES) {
        expect(source, `${path} matches ${String(shape)}`).not.toMatch(shape);
      }
      // Minified bundles carry no comments: bare tokens are live references.
      for (const token of TRANSACTION_TOKENS) {
        expect(source, `${path} contains ${token}`).not.toContain(token);
      }
    }
  });

  it('inlines no fonts as data: URLs — font-src self must suffice', async () => {
    for (const path of await emittedAssets()) {
      const source = await readFile(path, 'utf8');
      expect(source, `${path} embeds a data: font (Vite asset inlining)`).not.toContain('data:font');
    }
  });
});

describe('§18 no-transaction-capable-method scan over src/', () => {
  it('no sendTransaction/requestAirdrop call or keypair import in src/', async () => {
    const files: string[] = [];
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (/\.(ts|tsx|astro|mjs)$/.test(entry.name)) files.push(path);
      }
    }
    await walk(join(ROOT, 'src'));
    expect(files.length).toBeGreaterThan(0);
    for (const path of files) {
      const code = stripComments(await readFile(path, 'utf8'));
      for (const shape of TRANSACTION_SHAPES) {
        expect(code, `${path} matches ${String(shape)}`).not.toMatch(shape);
      }
      // Comment-stripped bare tokens: string-literal JSON-RPC method names
      // count as transaction-capable (verifier.ts dispatches this way).
      for (const token of TRANSACTION_TOKENS) {
        expect(code, `${path} contains ${token}`).not.toContain(token);
      }
    }
  });
});

describe('zero-JS register over real routes', () => {
  it('permalink and print pages render zero script/style tags and style attributes', async () => {
    for (const path of [`/runs/${RUN_CSP}/`, `/runs/${RUN_CSP}/print`, '/docs/attribution']) {
      const response = await fetchPage(path);
      expect(response.status, path).toBe(200);
      const html = await response.text();
      expect(html, `${path} has <script`).not.toMatch(/<script/i);
      expect(html, `${path} has <style`).not.toMatch(/<style/i);
      expect(html, `${path} has style=`).not.toMatch(/style=/i);
    }
  });
});

describe('island CSP register', () => {
  function directives(csp: string): string[] {
    return csp
      .split(';')
      .map((segment) => segment.trim())
      .filter(Boolean);
  }

  it('/ redirects to /runs/ and carries an island-register CSP', async () => {
    const response = await fetchPage('/');
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toContain('/runs');
    const csp = response.headers.get('content-security-policy');
    expect(csp, 'redirect responses carry the register header too').toBeTruthy();
    expect(csp!.split(';').filter((segment) => segment.trim().startsWith('style-src'))).toHaveLength(1);
  });

  it('/runs/ carries a hash-pinned script-src and exactly one style-src with unsafe-inline', async () => {
    for (const path of ['/runs/', '/runs']) {
      const response = await fetchPage(path);
      expect(response.status, path).toBe(200);
      const html = await response.text();
      expect(html).toMatch(/<script/); // the island bootstrap is the only inline script
      const csp = response.headers.get('content-security-policy');
      expect(csp, `${path} must carry a CSP header`).toBeTruthy();
      const segments = directives(csp!);
      const scriptSrc = segments.filter((segment) => segment.startsWith('script-src'));
      expect(scriptSrc).toHaveLength(1);
      // The brief's island register: `script-src 'self' <bootstrap-hash>` —
      // bundled hydration chunks must stay legal alongside the inline hash.
      expect(scriptSrc[0]).toContain("'self'");
      expect(scriptSrc[0]).toMatch(/'sha256-[A-Za-z0-9+/=]{44}'/);
      const styleSrc = segments.filter((segment) => segment.startsWith('style-src'));
      expect(styleSrc, 'exactly one style-src segment — the middleware replaced, never duplicated').toHaveLength(1);
      expect(styleSrc[0]).toContain("'unsafe-inline'");
      expect(styleSrc[0]).toContain("'self'");
      expect(styleSrc[0]).not.toMatch(/'sha256-/);
    }
  });

  it('permalink routes keep the strict register (no unsafe-inline, no inline script)', async () => {
    const response = await fetchPage(`/runs/${RUN_CSP}/`);
    expect(response.status).toBe(200);
    const csp = response.headers.get('content-security-policy');
    expect(csp).toBeTruthy();
    const segments = directives(csp!);
    expect(segments.filter((segment) => segment.startsWith('style-src'))).toEqual(["style-src 'self'"]);
    expect(segments.filter((segment) => segment.startsWith('script-src'))).toEqual(["script-src 'self'"]);
    expect(csp).not.toContain('unsafe-inline');
  });
});
