/**
 * Mutation testing: Stryker changes one token of the source at a time and runs
 * the tests that cover it. A change that no test notices is an untested
 * behavior. `scripts/mutate.ts` chooses the files; docs/mutation-testing.md says
 * what to do with the result.
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
export default {
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  vitest: { configFile: 'vitest.mutation.config.ts' },
  reporters: ['progress-append-only', 'json', 'html'],
  // Each worker is a Node process with the test suite loaded, 1 to 1.5 GB. The default is one for each core.
  concurrency: 4,
  // A constant that a module computes as it loads needs the whole suite for each change.
  ignoreStatic: true,
  // Stryker copies the project, and fails on a symbolic link to a directory, such as a shared skill.
  ignorePatterns: ['.agents', '.claude'],
  timeoutMS: 20_000,
}
