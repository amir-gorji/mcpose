import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/__tests__/**/*.test.ts', 'evidence/**/*.test.ts'],
    // The mutation lane leaves these out: see vitest.mutation.config.ts.
    tags: [
      {
        name: 'processes',
        description: 'Starts processes, or needs a process of its own.',
      },
      { name: 'exhaustive', description: 'Tries every case, which is slow.' },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      exclude: ['src/__tests__/**'],
      reporter: ['text-summary'],
      // Ratchet policy: raise-only. Lowering a threshold requires an ADR-level
      // justification. Set to measured coverage rounded down minus 2 points.
      // Measured on 2027-01-01 (#373), the same on Node.js 22.13 and 24:
      // statements 89.38, branches 87.26, functions 89.18, lines 90.13. What
      // only a child process runs counts as not covered.
      thresholds: {
        statements: 87,
        branches: 85,
        functions: 87,
        lines: 88,
      },
    },
  },
});
