import { getViteConfig } from 'astro/config';
import { defineConfig } from 'vitest/config';

// The Astro vite plugin is required so component tests can compile `.astro`
// imports through the container API (renderToString); the plugin also carries
// the Tailwind pipeline the class strings resolve against in builds.
export default defineConfig(
  await getViteConfig({
    test: {
      environment: 'node',
      projects: [
        {
          test: {
            name: 'unit',
            environment: 'node',
            include: [
              'scripts/**/*.test.mjs',
              'src/**/*.test.{ts,tsx}',
              '!src/components/index/**',
              'tests/**/*.test.ts',
              '!tests/http/**',
              // Task 55: tests/a11y runs under the Playwright runner, not vitest.
              '!tests/a11y/**',
            ],
          },
        },
        {
          // Task 54: React island components render through @testing-library/react
          // in a DOM environment; everything else stays node.
          test: {
            name: 'island',
            environment: 'jsdom',
            include: ['src/components/index/**/*.test.{ts,tsx}'],
          },
        },
        {
          test: {
            name: 'http',
            environment: 'node',
            include: ['tests/http/*.test.ts'],
            globalSetup: ['tests/http/harness.ts'],
            // One live server + one shared file database: test files must not
            // interleave writes (SQLITE_BUSY, runs-index pollution).
            fileParallelism: false,
          },
        },
      ],
    },
  }),
);
