import { defineConfig } from 'vitest/config'

import { precompileDtos } from './src/precompile/vite.ts'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    // A CI runner is slower than a laptop. A longer fuzz run (`fuzzRuns()`) has no limit.
    testTimeout: process.env.FUZZ_RUNS ? 0 : 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'fhirpath',
          include: ['src/**/*.{test,spec}.{ts,tsx}', 'dogfood/**/*.{test,spec}.{ts,tsx}'],
        },
      },
      // The tests that read TypeScript source again, on TypeScript 7: the alias
      // gives it to the test process, and NODE_OPTIONS to the processes it starts.
      // Add a test that reads source through `src/cli/installed-typescript.ts`, or
      // starts the CLI or a build, which do.
      {
        extends: true,
        resolve: { alias: [{ find: /^typescript(?=$|\/)/, replacement: 'typescript-7-1' }] },
        test: {
          name: 'typescript-7',
          include: [
            'dogfood/patient-view.checks.test.ts',
            'src/analyzer/expression-policy.test.ts',
            'src/api/dto-called-column-names.test.ts',
            'src/cli/*.test.ts',
            'src/precompile/vite.test.ts',
            'src/sites/*.test.ts',
          ],
          env: {
            NODE_OPTIONS: `--import=${new URL('src/testing/typescript-7-loader.mjs', import.meta.url).href}`,
          },
        },
      },
      // The dogfood mappers again, on the columns a production build ships, as an
      // application's CI runs its DTO tests with `tests: true`. The plugin compiles
      // them before any test runs, which a local run of one file should not wait for.
      ...(process.env.CI
        ? [
            {
              extends: true as const,
              plugins: [precompileDtos({ dtos: 'dogfood/**/*.dto.ts', tests: true })],
              test: { name: 'dogfood-precompiled', include: ['dogfood/patient-view-mappers.test.ts'] },
            },
          ]
        : []),
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['node_modules', 'dist', '**/index.ts', '**/types.ts', '**/*.types.ts', '**/src/types/**'],
      reporter: process.env.CI ? ['text', 'json-summary'] : ['text', 'json-summary', 'html'],
      // Locked at the achieved floor; the uncovered remainder is annotated
      // defensive guards and fallback halves (see README, Coverage).
      thresholds: {
        lines: 99,
        functions: 99.5,
        branches: 96,
        statements: 99,
      },
    },
  },
})
