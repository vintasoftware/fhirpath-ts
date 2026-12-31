/**
 * How many cases a generated test runs: `usual`, or the environment variable
 * `FUZZ_RUNS` for a longer run. The weekly fuzz workflow runs every test that
 * calls this.
 */
export function fuzzRuns(usual: number): number {
  return Number(process.env['FUZZ_RUNS']) || usual
}
