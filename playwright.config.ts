import { defineConfig } from '@playwright/test';

/**
 * Task 55 — Playwright config for the browser-level accessibility suite
 * (`tests/a11y/axe.test.ts`). Builds the standalone Node server exactly like
 * the Task 41 HTTP harness (`ASTRO_TEST=1 pnpm build:test`, adapter
 * `@astrojs/node` standalone) and boots it on port 4323 against a dedicated
 * throwaway file database the axe suite migrates and seeds itself. No
 * external network: the served app's CSP pins `connect-src 'none'` and the
 * fixture data is local only.
 */
export default defineConfig({
  testDir: 'tests/a11y',
  globalSetup: './tests/a11y/global-setup.ts',
  workers: 1,
  retries: 0,
  use: {
    baseURL: 'http://127.0.0.1:4323',
    headless: true,
  },
  webServer: {
    command: 'pnpm build:test && node dist/server/entry.mjs',
    // Playwright boots the webServer BEFORE globalSetup runs, so the probe
    // must hit a route that renders 2xx on an empty database — the static
    // attribution reference. globalSetup seeds the database right after.
    url: 'http://127.0.0.1:4323/docs/attribution',
    timeout: 180_000,
    reuseExistingServer: false,
    env: {
      ASTRO_TEST: '1',
      HOST: '127.0.0.1',
      PORT: '4323',
      TURSO_DATABASE_URL: `file:${process.cwd()}/.tracewhy-axe.db`,
      TELEGRAM_BOT_TOKEN: '',
      TELEGRAM_CHAT_ID: '',
    },
  },
});
