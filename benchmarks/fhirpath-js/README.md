# Speed against fhirpath.js

These scripts time fhirpath-ts and the installed `fhirpath` package on the same
expressions and data, and check that both give the same answer.

## In GitHub Actions

`.github/workflows/benchmark.yml` runs on a push to a branch named `*/bench-*`,
and on manual dispatch. The report is in the run's summary. It never fails a
build because of speed.

Each runner times three builds in turns: fhirpath.js, the commit of `main` that
the branch starts from (the base), and the branch. Runners differ in speed, so the report compares builds only within a
runner and gives the median ratio of three runners. A branch without a change to
`src` shows the noise of the measurement.

The report also counts the corpus cases where the branch gives another value,
type, or error than the base, and names the first 20.

## On your machine

Close other programs first: a busy machine changes single results by 2x.

```sh
pnpm build
cd benchmarks/fhirpath-js
node extract.ts
node run.mjs js ../../node_modules/fhirpath results/workload.json results/js.json
node run.mjs ts ../.. results/workload.json results/ts.json
```

`--suites=r4-invariants,r4-search-params` limits a run, and `--quick` takes fewer
samples. `report.mjs` needs the directory layout that its header describes.

## What it measures

| Suite | Content |
| --- | --- |
| `official-r4`, `official-r5` | the official cases that expect a value, on the R4 model |
| `fhirpathjs-corpus` | the test cases of fhirpath.js and fhirpath-py |
| `r4-invariants` | every constraint of the R4 definitions that applies to the example resources |
| `r4-search-params` | the R4 search parameters of the example resources |
| `fhirpathjs-benchmark` | the benchmark that fhirpath.js publishes with its source |
| use cases | filters, projections, Bundles, questionnaire responses, and small expressions on synthetic resources |

A suite's case counts only when both libraries give the same answer. The use
cases are all timed, and the last column of their table says whether the branch
and fhirpath.js agree. fhirpath.js runs with its default options, so it
calculates with floating-point numbers, and a sum of decimals differs in the last
digits; fhirpath-ts is always exact.

`evaluate(string)` favors fhirpath-ts by design: it caches parsed expressions,
and fhirpath.js parses on each call. Compare compiled expressions to compare the
evaluators.
