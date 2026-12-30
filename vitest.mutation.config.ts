import { configDefaults, defineConfig } from 'vitest/config'

/**
 * The tests that a mutation run uses. It leaves out the ones that cannot see a
 * changed source or that fail on one Stryker has instrumented: tests that build
 * a bundle and measure it, and tests that run the CLI as a process. The source
 * walkers and the ESLint rule load TypeScript, which is slow for each change.
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'dogfood/**/*.test.ts'],
    exclude: [...configDefaults.exclude, 'src/precompile/vite*.test.ts', 'src/cli/**', 'src/eslint/**', 'src/sites/**'],
    testTimeout: 60_000,
  },
})
