import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import simpleImportSort from 'eslint-plugin-simple-import-sort'
import globals from 'globals'
import tseslint from 'typescript-eslint'

import fhirpath from './src/eslint/index.ts'

/** A package that code may import types from, and nothing else. */
const PACKAGES = { regex: '^(?!\\.|node:)', allowTypeImports: true }
const NO_DEPENDENCIES = {
  ...PACKAGES,
  message:
    'The library has no runtime dependencies, so import only types from a package. A caller passes in what it needs, as `createSiteFinder(typescript)` does, and the CLI loads the TypeScript of the project in src/cli/installed-typescript.ts.',
}

/**
 * Flat ESLint config. This repo dogfoods its own `fhirpath/no-invalid-expressions`
 * rule — the spec §11 analyzer runs as a real lint rule over the library source,
 * so `pnpm lint` (locally, on pre-commit, and in CI) statically checks every
 * literal FHIRPath expression alongside the ordinary JS/TS rules. Formatting is
 * owned by Prettier; `eslint-config-prettier` (last) disables any stylistic rule
 * that would fight it.
 * See: https://hl7.org/fhirpath/STU3/en/index.html#type-safety-and-strict-evaluation
 */
export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      'reports/**',
      '.stryker-tmp/**',
      'src/r4/generated/**',
      'demo/src/monaco/**',
      'test-data/**',
      '.claude/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // Node is the default runtime (library, CLIs, scripts, benchmarks); the demo
  // is a browser app.
  { languageOptions: { globals: globals.node } },
  { files: ['demo/src/**/*.ts'], languageOptions: { globals: { ...globals.browser, ...globals.node } } },
  {
    plugins: { 'simple-import-sort': simpleImportSort },
    rules: {
      // Sort imports and exports.
      'simple-import-sort/imports': 'warn',
      'simple-import-sort/exports': 'warn',
      // Project correctness and style rules.
      'no-debugger': 'error',
      'no-console': 'warn',
      curly: ['error', 'all'],
      'prefer-template': 'warn',
      'no-param-reassign': 'warn',
      'prefer-exponentiation-operator': 'warn',
      'one-var': ['warn', 'never'],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // TS-native repo (imports resolve `.ts`): inline type imports are not enforced.
      '@typescript-eslint/consistent-type-imports': 'off',
    },
  },
  // Dogfood: run the analyzer over the library's own source, the demo, and the
  // real-usage mappers — including their DTO column fields.
  // `localImports` treats the repo's relative imports of its API as the real
  // FHIRPath API (not foreign), so those call sites are actually checked. Test
  // files are excluded because they deliberately hold malformed expressions as
  // fixtures.
  {
    files: ['src/**/*.ts', 'demo/src/**/*.ts', 'dogfood/**/*.ts'],
    ignores: ['**/*.test.ts'],
    plugins: { fhirpath },
    rules: { 'fhirpath/no-invalid-expressions': ['error', { localImports: true }] },
  },
  // The library's own rules. Each message says what to write instead.
  {
    files: ['src/**/*.ts'],
    ignores: ['**/*.test.ts', 'src/testing/**'],
    rules: {
      '@typescript-eslint/no-restricted-imports': ['error', { patterns: [NO_DEPENDENCIES] }],
      'no-restricted-syntax': [
        'error',
        {
          // `holder[key]` or `holder.key` as the argument, also under `as number` or `!`.
          selector:
            "CallExpression:matches([callee.name=/^(toTypedValue|numericWeight)$/], [callee.property.name='fromNumber']) > :matches(MemberExpression, [expression.type='MemberExpression']).arguments",
          message:
            'Read a JSON value with toTypedChild(holder, key) or jsonValue(holder, key). The number alone cannot find the text that parseFhirJson() kept for it, so 1.50 would read as 1.5.',
        },
      ],
    },
  },
  {
    files: ['src/cli/**/*.ts'],
    ignores: ['**/*.test.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            NO_DEPENDENCIES,
            {
              group: ['**/eslint/**'],
              message:
                'Share code through src/analyzer/expression-policy.ts. The CLI runs in projects without ESLint and keeps warning severities, which the ESLint rule drops.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['scripts/check-upstream-drift.ts', 'scripts/test-corpus-utils.ts'],
    rules: {
      '@typescript-eslint/no-restricted-imports': [
        'error',
        {
          patterns: [
            { ...PACKAGES, message: 'Use Node built-ins: the drift-watch workflow runs this without `pnpm install`.' },
          ],
        },
      ],
    },
  },
  // CLIs, codegen scripts and benchmarks report through the console.
  {
    files: ['src/cli/**/*.ts', 'scripts/**', 'demo/scripts/**', 'benchmarks/**'],
    rules: { 'no-console': 'off' },
  },
  prettier
)
