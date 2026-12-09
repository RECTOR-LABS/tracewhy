/**
 * Task 55 — browser-level accessibility and CSP-hydration suite
 * (SPEC-FE §3/§8, SPEC-UIUX §5). Runs under the Playwright runner against
 * the standalone Node server (playwright.config.ts) over a self-seeded
 * fixture database:
 *
 * - axe-core scans every fixture view (runs index island, permalink, print,
 *   failure, quiet, replay, demo, docs/attribution, fail-closed) with zero
 *   serious/critical violations;
 * - the REPLAY banner is a `role="note"` region (announced);
 * - citation chips are keyboard-reachable (`<details>/<summary>` disclosures);
 * - the same views are re-scanned under `colorScheme: 'dark'` — dark is the
 *   shipped `:root` theme (tokens.css pins AA on both registers), so the
 *   register users actually see is scanned, not only Playwright's light
 *   default;
 * - the island command menu opens and filters under the served CSP —
 *   hydration completes with zero CSP violations in the console;
 * - all three self-hosted fonts load on both registers (`document.fonts.check`
 *   for Inter, Space Grotesk, Geist Mono — `font-src 'self'` suffices).
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { test, expect, type Page } from '@playwright/test';

import { RUN_ARTIFACTLESS, RUN_DEMO, RUN_FAILURE, RUN_MOVE, RUN_QUIET, RUN_REPLAY } from './global-setup';

let axeSource: string;

test.beforeAll(async () => {
  axeSource = await readFile(
    fileURLToPath(new URL('../../node_modules/axe-core/axe.min.js', import.meta.url)),
    'utf8',
  );
});

interface AxeResults {
  violations: Array<{ id: string; impact: string | null; nodes: unknown[] }>;
}

/** Navigates, injects axe-core, and returns the wcag2a/wcag2aa scan result. */
async function scan(page: Page, path: string): Promise<AxeResults> {
  await page.goto(path, { waitUntil: 'load' });
  await page.addScriptTag({ content: axeSource });
  // axe.min.js defines the browser global `axe`; the named cast records the
  // shape the injected script provides (its axe.d.ts types the module form,
  // not the global). The scan itself must run in the page.
  return page.evaluate(() => {
    const axe = (globalThis as unknown as {
      axe: { run: (context: Document, options: unknown) => Promise<AxeResults> };
    }).axe;
    return axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
    });
  });
}

test.describe('axe matrix over fixture views (Task 55)', () => {
  // The served CSP correctly blocks inline scripts — that is the product
  // working. The scanner itself is the one legitimate inline script, so the
  // axe views bypass CSP; the hydration/CSP tests below keep it enforced.
  test.use({ bypassCSP: true });

  const views: Array<[string, string]> = [
    ['runs index island', '/runs/'],
    ['permalink (fresh move)', `/runs/${RUN_MOVE}/`],
    ['print view', `/runs/${RUN_MOVE}/print`],
    ['permalink (failure)', `/runs/${RUN_FAILURE}/`],
    ['permalink (quiet)', `/runs/${RUN_QUIET}/`],
    ['permalink (replay)', `/runs/${RUN_REPLAY}/`],
    ['permalink (demo)', `/runs/${RUN_DEMO}/`],
    ['attribution reference', '/docs/attribution'],
    ['fail-closed (503)', `/runs/${RUN_ARTIFACTLESS}/`],
    ['fail-closed (503, print)', `/runs/${RUN_ARTIFACTLESS}/print`],
  ];

  for (const [name, path] of views) {
    test(`zero serious/critical axe violations: ${name}`, async ({ page }) => {
      const result = await scan(page, path);
      const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious, JSON.stringify(serious.map((v) => ({ id: v.id, impact: v.impact })))).toEqual([]);
    });
  }
});

test.describe('announced banners and keyboard reachability', () => {
  test('the replay banner is a role=note region with its aria-label', async ({ page }) => {
    await page.goto(`/runs/${RUN_REPLAY}/`);
    const banner = page.locator('[data-testid="banner-replay"]');
    await expect(banner).toHaveAttribute('role', 'note');
    await expect(banner).toHaveAttribute('aria-label', 'recorded evidence, not live');
  });

  test('citation chips are keyboard-reachable disclosures', async ({ page }) => {
    await page.goto(`/runs/${RUN_MOVE}/`);
    const chips = page.locator('[data-testid="citation-chip"] summary');
    const count = await chips.count();
    expect(count).toBeGreaterThan(0);
    // Every summary is a native disclosure — focusable and operable by
    // keyboard; verify focus lands on each and Enter toggles it open.
    for (let i = 0; i < count; i += 1) {
      const chip = chips.nth(i);
      await chip.focus();
      await expect(chip).toBeFocused();
      await chip.press('Enter');
      const parent = chip.locator('xpath=..');
      await expect(parent).toHaveJSProperty('open', true);
    }
  });

  test('the config, provenance and acquisition disclosures are keyboard-reachable', async ({ page }) => {
    await page.goto(`/runs/${RUN_MOVE}/`);
    // PRD §7 steps 1 and 8: the judge opens the config and provenance
    // disclosures on camera — each must be a native summary that focus
    // reaches and Enter toggles (same pattern as the citation chips).
    for (const testId of ['config-disclosure', 'provenance-disclosure', 'acquisition-disclosure']) {
      const summary = page.locator(`[data-testid="${testId}"] summary`);
      await summary.focus();
      await expect(summary).toBeFocused();
      await summary.press('Enter');
      const parent = summary.locator('xpath=..');
      await expect(parent).toHaveJSProperty('open', true);
    }
  });
});

test.describe('island hydration under the served CSP', () => {
  test('the command menu opens and filters with zero CSP console violations', async ({ page }) => {
    const cspViolations: string[] = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /Content Security Policy|refused to (apply|execute|load)/i.test(message.text())) {
        cspViolations.push(message.text());
      }
    });
    page.on('pageerror', (error) => {
      if (/Content Security Policy/i.test(String(error))) cspViolations.push(String(error));
    });

    await page.goto('/runs/');
    await expect(page.locator('[data-testid="runs-index-island"]')).toBeVisible();
    await page.locator('[data-testid="command-open"]').click();
    const input = page.locator('input[placeholder="Type a run id"]');
    // A distinctive suffix: every fixture id shares the 0d000000 prefix, so
    // the filter must discriminate on the tail.
    await input.fill(RUN_MOVE.slice(-4));
    const items = page.locator('[data-testid="command-item"]');
    await expect(items.first()).toContainText(RUN_MOVE);
    expect((await items.count())).toBe(1);
    expect(cspViolations, cspViolations.join('\n')).toEqual([]);
  });

  test('all three self-hosted fonts load on both registers', async ({ page }) => {
    const families = ['12px "Inter Variable"', '12px "Space Grotesk"', '12px "Geist Mono"'];
    for (const path of ['/runs/', `/runs/${RUN_MOVE}/`]) {
      await page.goto(path, { waitUntil: 'load' });
      // document.fonts.check alone only reports faces already used by the
      // page; explicitly requesting each face proves the woff2 files fetch
      // and parse under `font-src 'self'` (a blocked font fails the load).
      const loaded = await page.evaluate(
        (list) => Promise.all(list.map(async (font) => ({ font, ok: (await document.fonts.load(font, 'Ax')).length > 0 }))),
        families,
      );
      for (const entry of loaded) {
        expect(entry.ok, `${entry.font} must load on ${path} (font-src 'self')`).toBe(true);
      }
    }
  });
});

test.describe('dark theme scan — the default register', () => {
  // Dark is the shipped default: tokens.css holds the dark values in `:root`
  // and the light palette only applies inside a `prefers-color-scheme: light`
  // media block, which Playwright's default `colorScheme: 'light'` emulation
  // selects. Emulating dark here re-runs the identical zero serious/critical
  // scan against the register users actually see. The view list must mirror
  // the light scan above one-for-one.
  test.use({ bypassCSP: true, colorScheme: 'dark' });

  const views: Array<[string, string]> = [
    ['runs index island', '/runs/'],
    ['permalink (fresh move)', `/runs/${RUN_MOVE}/`],
    ['print view', `/runs/${RUN_MOVE}/print`],
    ['permalink (failure)', `/runs/${RUN_FAILURE}/`],
    ['permalink (quiet)', `/runs/${RUN_QUIET}/`],
    ['permalink (replay)', `/runs/${RUN_REPLAY}/`],
    ['permalink (demo)', `/runs/${RUN_DEMO}/`],
    ['attribution reference', '/docs/attribution'],
    ['fail-closed (503)', `/runs/${RUN_ARTIFACTLESS}/`],
    ['fail-closed (503, print)', `/runs/${RUN_ARTIFACTLESS}/print`],
  ];

  for (const [name, path] of views) {
    test(`zero serious/critical axe violations (dark): ${name}`, async ({ page }) => {
      const result = await scan(page, path);
      const serious = result.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical');
      expect(serious, JSON.stringify(serious.map((v) => ({ id: v.id, impact: v.impact })))).toEqual([]);
    });
  }
});
