import { defineConfig } from 'vitest/config'

import { precompileDtos } from './src/precompile/vite.ts'

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    projects: [
      {
        extends: true,
        test: {
          name: 'fhirpath',
          include: ['src/**/*.{test,spec}.{ts,tsx}', 'dogfood/**/*.{test,spec}.{ts,tsx}'],
        },
      },
      {
        // The dogfood mappers again, on the columns a production build ships,
        // as an application's CI runs its DTO tests with `tests: true`.
        extends: true,
        plugins: [precompileDtos({ dtos: 'dogfood/**/*.dto.ts', tests: true })],
        test: {
          name: 'dogfood-precompiled',
          include: ['dogfood/patient-view-mappers.test.ts'],
        },
      },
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
