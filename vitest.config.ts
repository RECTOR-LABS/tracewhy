import { defineConfig } from 'vitest/config';

export default defineConfig({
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
            'tests/**/*.test.ts',
            '!tests/http/**',
          ],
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
});
