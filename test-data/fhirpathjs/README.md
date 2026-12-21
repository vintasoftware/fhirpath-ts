# fhirpath.js / fhirpath-py test corpus

Vendored reference-implementation test cases, converted from YAML to JSON by
`scripts/convert-fhirpathjs-tests.ts` (groups flattened with
`groupPath`/`inheritedDisable` markers, keys sorted, Prettier-formatted).

The pinned upstream repositories, release tag, commits, and extra file list are
recorded in [`../upstream.json`](../upstream.json), which the converter and
`.github/workflows/drift-watch.yml` both read:

| File | Source | Pinned in |
| --- | --- | --- |
| `cases.json` | [HL7/fhirpath.js](https://github.com/HL7/fhirpath.js) `test/cases/*.yaml` | `upstream.json` (`fhirpathJs`) |
| `cases-py-extras.json` | [beda-software/fhirpath-py](https://github.com/beda-software/fhirpath-py) `tests/cases/` (files listed in `fhirpathPy.files`) | `upstream.json` (`fhirpathPy`) |
| `resources/*.json` | fhirpath.js `test/resources/r4/` (the fixtures the r4/model-less cases reference) | `upstream.json` (`fhirpathJs`) |

To regenerate from the pinned commits:

```bash
node scripts/convert-fhirpathjs-tests.ts
```

Pass `--latest` to convert from upstream `master` branches (what the drift-watch
workflow runs), or `--fhirpathjs-dir <path> --fhirpathpy-dir <path>` to convert
from local checkouts offline.

`LICENSE.md` is the fhirpath.js license (NLM/Health Samurai, BSD-style) and covers
`cases.json` and the fixtures. `LICENSE-fhirpath-py.md` is the fhirpath-py MIT
license (beda.software) and covers `cases-py-extras.json`.

## How the harness runs them (`src/fhirpathjs.test.ts`)

- `fhir-r4.yaml` and `fhir-r5.yaml` are left out: those files copy the official
  suites, which `official.test.ts` runs directly with their modes and
  predicates. A hygiene test checks that every copied case is in the vendored
  official suites.
- Cases with `model: r5/stu3/dstu2`, the `%factory` cases listed in
  `MODEL_DIFFERENCES` (FHIR R5 adds that API; R4 has none), and the STU3
  `htmlchecks()` lowercase alias are skipped as a **different FHIR version or
  model** (this package ships the R4 model).
- Other cases disabled upstream run; the ones whose expected result is wrong
  are quirk families like any other divergence.
- Cases that need a feature the README defers are skipped as **deferred
  features**, listed in `DEFERRED_FEATURES`. Every family list in
  `quirk-manifest.ts` uses the same key forms and hygiene checks.
- Cases listed in `QUIRK_FAMILIES` are skipped as **intentional divergences**:
  each family documents the reference-implementation behavior we do not inherit
  and the spec/official-suite evidence for our reading. The hygiene tests fail if
  a manifest key shields no runnable case, if a shielded case starts passing, or
  if the manifest grows past a small fraction of the corpus. A key written as
  `file@model||expression` matches only cases run with that model (`none` for
  model-free cases); `file#desc||expression` matches one of several cases with
  the same expression.
- Everything else must pass.

Note that [octofhir/fhirpath-rs](https://github.com/octofhir/fhirpath-rs)
(`50b2aa46d`) was reviewed too: its corpus is a regrouped copy of the official
`fhir-test-cases` R5 suite (already run at 100% by `official.test.ts`) plus a few
custom cases ported into `src/reference-crosschecks.test.ts`.
