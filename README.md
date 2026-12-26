# fhirpath-ts

A TypeScript-native [FHIRPath 3.0.0](https://hl7.org/fhirpath/STU3/) engine for
application development. It has zero runtime dependencies and includes:

- typed results for literal expressions in plain TypeScript;
- DTOs that transform FHIR resources into typed application data;
- static checks through TypeScript, ESLint, a CLI linter/analyzer, and a public analyzer API;
- official HL7 conformance tests plus tests from other FHIRPath engines;
- [Medplum](https://www.medplum.com/) compatibility;
- currently focused in FHIR R4, the most commonly used FHIR version.

Check the [playground demo](https://vintasoftware.github.io/fhirpath-ts/) or keep reading!

## Quick start

```ts
import { r4 } from 'fhirpath-ts/r4'

const patient = {
  resourceType: 'Patient',
  active: true,
  name: [{ family: 'Okoro', given: ['Adaeze', 'Mina'] }],
} as const

r4.evaluate('Patient.name.given', patient) // ['Adaeze', 'Mina']
r4.first('Patient.name.family', patient) // 'Okoro'
r4.test(patient, 'Patient.active = true') // true

const family = r4.compile('Patient.name.family')
family.evaluate(patient) // ['Okoro']
```

Engine methods parse on demand and cache by expression text. Build a separate
engine when you need different defaults:

```ts
import { FhirPathEngine } from 'fhirpath-ts'
import { r4Model } from 'fhirpath-ts/r4'

const fp = new FhirPathEngine({
  model: r4Model,
  env: { threshold: 5 },
})
fp.evaluate('%threshold + 1') // number[]; [6]
```

```ts-invalid
const strict = new FhirPathEngine({ model: r4Model, strict: true })
strict.evaluate('Patient.name.givenn', patient) // throws FhirPathTypeError
```

See [API reference](docs/api.md) for all entry points, options, custom functions,
DTO behavior, parse caching, and Medplum type compatibility.

## Suggested usage: DTOs

For application code, prefer a view when several expressions build one row or
view model. The resource type is declared once. Each field's TypeScript type is
inferred from its expression, and getters or methods can handle work that is
clearer in TypeScript.

```ts
import { r4 } from 'fhirpath-ts/r4'

class PatientRow extends r4.defineView('Patient') {
  id = this.column('id', { default: '' }) // string
  family = this.column("name.where(use = 'official').first().family", { default: '' }) // string
  givenNames = this.column('name.given', { collection: true }) // string[]
  active = this.criteria('active = true') // boolean

  get label(): string {
    return this.family || this.id
  }
}

const rows = PatientRow.from([patient])
rows[0] // PatientRow { id: '', family: '', givenNames: ['Adaeze', 'Mina'], active: true }
rows[0]?.label // ''
```

`PatientRow.from()` accepts a `Patient`, an array of them, or a Bundle, and
rejects anything else at compile time. Mark a column `required: true` when the
input must carry its path; the field then has no `undefined` and
`DtoInput<typeof PatientRow>` names what `from()` accepts.

Define DTOs and register them to call their columns from any expression.
`register()` returns a new engine whose types know those functions:

```ts
class CodeableConceptDto extends r4.defineDto('CodeableConcept') {
  displayText = this.column('(text | coding.display.first() | coding.first().code).first()')
}

export const fp = r4.register(CodeableConceptDto)

fp.first('Condition.code.displayText()', condition) // string | undefined

class ProblemRow extends fp.defineView('Condition') {
  name = this.column('code.displayText()', { default: 'Condition' }) // string
}
```

This is useful for shared application vocabulary such as `displayText()` or `isFinal()`.

Keep registered DTOs in one `*.dto.ts` module that exports the final engine.
Views can live anywhere; each imports that engine and extends its `defineView()`.
`fhirpath-check` imports modules matching `**/*.dto.ts` by default and checks each
DTO against its engine. See [Engines and file layout](docs/api.md#engines-and-file-layout)
and [DTO discovery](docs/static-checking.md#dto-discovery).

For a browser bundle, the `fhirpath-ts/vite` plugin compiles DTO and view
columns to JavaScript at build time. The bundle then carries a runtime of about
5 KiB compressed (plus ~3 KiB if a column uses UCUM `toQuantity()`) and leaves
out the engine and the R4 model, about 84 KiB, while projecting rows several
times faster:

```ts
import { precompileDtos } from 'fhirpath-ts/vite'

export default defineConfig({
  plugins: [precompileDtos()],
})
```

By default `precompileDtos()` matches `**/*.dto.ts`, like `fhirpath-check`; pass
`dtos` when views or the engine live in other modules. See
[Precompiled DTOs](docs/precompiled-dtos.md) for what compiles and how a
compiled column differs from the engine.

## Usage recipes

These short examples show the main application APIs. The
[playground demo](https://vintasoftware.github.io/fhirpath-ts/) is the best place to explore expressions
interactively. A test runs every static expression in this section and checks it
with the analyzer.

### Read, test, and filter

```ts
r4.evaluate('Patient.name.given', patient)
r4.first('Patient.name.family', patient)
r4.test(patient, 'birthDate <= today()', { now: new Date('2026-08-04T12:00:00Z') })

const systolic = r4.filter(
  observations,
  "Observation.code.coding.exists(system = %loinc and code = '8480-6')",
  { env: { loinc: 'http://loinc.org' } },
)
const newestFirst = r4.evaluate(
  'Observation.sort((effective.ofType(dateTime) | issued).first() desc)',
  systolic,
)
```

### Check constraints

`checkConstraints()` evaluates constraint expressions. It does not perform full
profile validation such as cardinality, bindings, or slicing.

```ts
const result = r4.checkConstraints(patient, [
  {
    key: 'pat-1',
    severity: 'error',
    human: 'Contact needs a name or telecom',
    expression: 'contact.all(name.exists() or telecom.exists())',
  },
])

result.valid // true
result.issues // []
result.toOperationOutcome() // { resourceType: 'OperationOutcome', issue: [{ severity: 'information', ... }] }
```

### Convert quantities

Known [UCUM](https://ucum.org/ucum) units compare and convert automatically:
the base units with their prefixes, time, volumes, the pressure, energy, and
enzyme units of clinical results (`mm[Hg]` to `kPa`, `kcal` to `kJ`, `U/L` to
`mU/L`), and the common US customary units. An annotation in braces is unity, so `{beats}/min` is `/min`.
Unknown units can still compare with the same unit. A plain number is a
quantity with the unit `1`: `value > 100` is empty for `140 'mg/dL'`, and
`value > 6.5` is false for `7.2 '%'`, which reads as 0.072. `fhirpath-check` and
`analyzeExpression()` warn about both (`quantity-unit`), so write the unit. A result such as `<5 mg`
has a `comparator`, and comparing it throws, so filter those out first, as the
example below does. Celsius, Fahrenheit, and
Réaumur convert to kelvin with their offsets (`23 'Cel' = 73.4 '[degF]'`). They
and the other UCUM special units (the bel and decibel, neper, pH, and others)
are not ratio scales, so they take no arithmetic: `1 'Cel' + 1 'Cel'` is empty.
The non-temperature special units, and prefixed Celsius, compare only with the
same unit. Units are UCUM codes, so `kB`, `MB`, and `GB` are kilo-, mega-, and
gigabels; write data sizes in bytes as `kBy`, `MBy`, and `GBy`.

```ts
r4.filter(observations, "value.ofType(Quantity).where(comparator.empty()) > 140 'mm[Hg]'")
r4.filter(observations, "value.ofType(Quantity).convertsToQuantity('kg')")
r4.first("Observation.value.ofType(Quantity).toQuantity('kg').value", weight)
```

`*` and `/` compose units as UCUM does, so a unit that cancels disappears:
`5 'mg/kg' * 70 'kg'` is `350 'mg'`, and `100 'mg' / 20 'mg/mL'` is `5 'mL'`.
Different units stay apart: `2 'mg/dL' * 3 'L'` is `6 'mg.L/dL'`, which
`toQuantity('mg')` converts. `toQuantity()` also converts between calendar
durations and UCUM time units, a calendar year as 365 days and a UCUM year as
365.25: `(1 year).toQuantity('d')` is `365 'd'`.

A FHIR Quantity with the UCUM system and a time code reads as a calendar
duration, as FHIR's FHIRPath page maps it: a Quantity of 2 with code `a` is
`2 years`. Any other FHIR Quantity's unit is its `code`, else its `unit` text,
else `'1'`, whatever its `system`. A unit UCUM knows converts:
`{ value: 5, unit: 'mg' }` equals `5000 'ug'`. Any other unit compares only
with the same text: two Quantities of `2` with unit `tablets` are equal, and
against a Quantity with no unit `=` is empty and `~` is false. A Quantity with
no unit equals a number: `{ value: 2 }` equals `2`. FHIR's FHIRPath page
converts only a Quantity with a UCUM system and code;
[Deviations from the specification](docs/conformance.md#deviations-from-the-specification)
gives the evidence for the rest.

A FHIR Quantity with a `comparator` is a bound, not an amount: `<5 'mg'` is
some amount below 5 mg. Using one as a quantity, in a comparison, arithmetic,
or a conversion such as `toString()`, throws a `FhirPathRuntimeError`, whatever
its `system`. Its elements still read, and `distinct()`, `union()`, `in`, the
other membership functions, and the answer matching of `weight()` compare it by
its JSON, so tree walks such as `descendants()` work on data that holds one.
FHIRPath defines those functions through `=`, which throws here, so comparing by
JSON is a deliberate difference. fhirpath.js differs as well: it throws only for
such a Quantity with a UCUM code, and throws in `in`, `union()`, and `repeat()`
too. To leave such values out, filter first:
`value.ofType(Quantity).where(comparator.empty())`.

### Map status labels

`choices` converts codes into typed application values. A missing code becomes
empty, so `default` also handles future or unexpected codes.

```ts
const STATUS_CHOICES = [
  { code: 'active', label: 'Active', tone: 'info' },
  { code: 'recurrence', label: 'Recurrence', tone: 'danger' },
  { code: 'resolved', label: 'Resolved', tone: 'neutral' },
] as const

const statusRows = r4.project(conditions, {
  label: {
    path: 'Condition.clinicalStatus.coding.first().code',
    choices: STATUS_CHOICES,
    pick: 'label',
    default: 'Unknown',
  },
  tone: {
    path: 'Condition.clinicalStatus.coding.first().code',
    choices: STATUS_CHOICES,
    pick: 'tone',
    default: 'neutral' as const,
  },
})

statusRows // [{ label: 'Active', tone: 'info' }, ..., { label: 'Unknown', tone: 'neutral' }]
```

### Join related resources

Pass the related resources through `env` and declare their types with
`envTypes`. Use `vars` to find the related item once per row. `%context` is the
resource for the current row. With the types declared, `fhirpath-check`
verifies every path, including the join itself.

```ts
r4.project(
  orders,
  {
    resultDate: {
      path: '(%report.effective.ofType(dateTime) | %report.issued).first()',
      default: null,
    },
    hasResult: { test: '%report.exists()' },
  },
  {
    env: { reports },
    envTypes: { reports: { type: 'DiagnosticReport', collection: true } },
    vars: { report: "%reports.where(basedOn.reference contains 'ServiceRequest/' + %context.id).first()" },
    varTypes: { report: { type: 'DiagnosticReport' } },
  },
)
```

When the join key is not on the resource, join in TypeScript instead and keep
each expression rooted in its own typed resource. Untyped values in `env`
cannot be verified: paths through them are reported as `unchecked-navigation`
warnings. See [Static checking](docs/static-checking.md).

### Follow references in a Bundle

`resolve()` follows contained references and references to another entry of the
Bundle the expression runs on. Fragment references in an entry resolve within
that resource; references from a contained resource can reach its siblings and
container. With `evaluateAsync()`, `options.resolver` handles unresolved external
references. Fragment misses stay local. The resolver receives the reference
unchanged, plus the server base of the resource that holds a relative one when
known, and owns authentication and network requests.

```ts
r4.evaluate(
  'Bundle.entry.resource.ofType(Observation).subject.resolve().name.family',
  searchset,
)
```

### Score questionnaire answers

With the R4 model, the SDC supplement `weight()` reads `itemWeight` and R4
`ordinalValue` extensions from answers and their values. If no embedded weight
exists, it matches the answer to an `answerOption` on the corresponding item
in `%questionnaire`, supplied through `env` or `vars`. For example,
`item.answer.value.weight().sum()` totals the weights of those answers.
`ordinal()`, the SDC name before `weight()`, is the same function.
Repeated answers retain their own item context, including across `evaluateTyped()`
results reused through `vars`. Raw results from `evaluate()` carry no such context.

Without an answer-option weight, `weight()` follows the item's `answerValueSet`,
then the Coding's CodeSystem, as SDC orders them:

- A ValueSet contained in the Questionnaire (`#id`, or a matching url and
  version) is read directly; another one is expanded through
  `options.terminology.expand`. The concept's weight extension, in the expansion
  or in `compose.include.concept`, gives the weight. A listing with the
  Coding's `version` is the concept it names; one without a version, or with
  the `*` wildcard, stands in for any version; one with another version is
  another concept. A Coding without a version takes the weight the listings
  agree on, and conflicting weights are an error rather than a guess.
- A CodeSystem contained in the resource holding the value (or its container) or
  in the Questionnaire, with the Coding's url, gives the concept's weight
  extension or its `itemWeight` property. Nested concepts count. Its `version`
  is selected by the same rules as a value set listing's. Other CodeSystems are
  looked up through `options.terminology.lookup`.
- A bare `code`, such as `Patient.gender`, names its CodeSystem through the
  required binding of the element it was read from, which the R4 model knows
  for a binding over one code system. It then follows the CodeSystem steps. A
  binding over several code systems, such as `Task.intent`, or a code outside
  any element is an error.

Provider lookups need `evaluateAsync()`. An unavailable value set, CodeSystem,
or questionnaire item raises an error, as does a code missing from a complete
contained CodeSystem; a concept found without a weight returns empty. `weight()`
also throws without a model, which it needs to recognize answers and Codings.
A Coding without a `system` names no CodeSystem, so an unweighted one gives
empty. See the [SDC FHIRPath supplements](https://build.fhir.org/ig/HL7/sdc/en/expressions.html#fhirpath-supplements).

### Evaluate at questionnaire items

SDC expressions run at a QuestionnaireResponse item, with `%context` as the
item and `%resource` as the response. `evaluateTyped()` results keep their
type and ancestry, so they can be the input of the next call;
`fhirpath-ts/sdc` walks every item context and gives `%questionnaire` and
`%qitem`:

```ts
import { sdcScope } from 'fhirpath-ts/sdc'

for (const { context, vars } of sdcScope(r4, questionnaire).contexts(response)) {
  r4.evaluate('answer.value', context, { vars })
}
```

`r4.toTyped(item, 'QuestionnaireResponse.item', { in: response })` types a
JSON item found by the host. See
[Element contexts](docs/api.md#element-contexts).

For template extraction, an expression can run on one element while
`%context` stays another: pass the typed `%context` in `env` (see
[`%context` apart from the input](docs/api.md#context-apart-from-the-input)).
`r4.toFhirJson(value, type)` writes a result into a resource as the FHIR JSON
of the element's type, and refuses a value that does not fit (see
[`toFhirJson()` and `jsonElement()`](docs/api.md#tofhirjson-and-jsonelement)).

`r4.evaluateXFhirQuery(query, input)` fills an x-fhir-query, the FHIR search
with FHIRPath in `{{ }}` that extraction contexts, `$populate`, and answer
expressions use. It refuses a result with no search form, such as a
`HumanName`, by its type, so the value never reaches the URL (see
[x-fhir-query](docs/api.md#x-fhir-query)).

### Walk nested structures

`repeat(item)` follows every nested `item` collection and returns the items at
all depths, so this reads each questionnaire item's `linkId`.

```ts
r4.evaluate('Questionnaire.repeat(item).linkId', questionnaire)
```

### Read missing-data reasons

Some profiles, such as the
[International Patient Summary](https://build.fhir.org/ig/HL7/fhir-ips/en/Empty-Sections-and-Missing-Data.html),
require a primitive like `Patient.birthDate` and ask for a
[data-absent-reason](https://hl7.org/fhir/R4/extension-data-absent-reason.html)
extension when the value is unknown or withheld. The JSON then has only
`_birthDate`. `evaluate()` returns no value for that element, but FHIRPath
still sees it, so read the reason from it:

```ts
r4.evaluate('Patient.birthDate', patient) // []
r4.evaluate('Patient.birthDate.exists() and Patient.birthDate.hasValue().not()', patient) // [true]
r4.evaluate(
  "Patient.birthDate.extension('http://hl7.org/fhir/StructureDefinition/data-absent-reason').value",
  patient,
) // ['unknown']
```

### Build values

An instance selector builds one FHIR value from the current item. An element
whose value is empty is left out, and `Period {:}` builds a value with no
elements (`{}` is the empty collection).

```ts
r4.evaluate(
  "Patient.select(Coding { system: 'http://hl7.org/fhir/administrative-gender', code: gender })",
  patient,
)
```

The selector needs at most one item in its focus, so use `select()` to build
one value per item. Unknown element names, values of the wrong type, and
several items for an element that does not repeat throw, and the static checkers
report them. Each primitive value must also match its FHIR type's pattern: a
`code` without leading spaces, a non-empty `string`, a `positiveInt` above zero,
a `dateTime` with seconds and a time zone when it has a time. The static checkers
report a literal that breaks the pattern. A `code` is not checked against its
required binding, so type inference gives a selector `unknown[]`.

Backbone elements have no type name, so `BackboneElement { ... }` written as
the value of one builds it:

```ts
r4.evaluate(
  "Observation { status: 'final', code: CodeableConcept { text: 'BP' }, component: BackboneElement { code: CodeableConcept { text: 'Systolic' }, value: 120 'mm[Hg]' } }",
  patient,
)
```

A selector may leave out an element FHIR requires, such as `Observation {:}`
without `status` and `code`; the static checkers warn (`missing-element`) and
the runtime builds the partial value.

### Deterministic tests and debugging

`now` fixes the evaluation clock. `trace()` sends values to the sink you provide
and does not log by itself.

```ts
r4.test(patient, 'birthDate <= today()', {
  now: new Date('2026-08-04T12:00:00Z'),
})

r4.evaluate("Patient.name.trace('names').given", patient, {
  trace: (name, values) => debugSink(name, values),
})
```

`pathname()` gives the path of each item inside the resource. Paths locate a
problem without carrying patient data, so they suit traces and reports.

```ts
r4.evaluate('Patient.name.where(family.empty()).pathname()', patient)
// ['Patient.name[1]']
```

## Important gotchas

- FHIRPath always evaluates collections. Use `first()` when application code
  expects one optional value.
- Unknown elements evaluate to an empty collection, as they do in other
  engines. Use [static checking](#static-checking), or set `strict: true` on an
  engine or evaluation call, to catch misspellings before data is read.
- Use choice stems such as `Observation.value`, not JSON keys such as
  `valueQuantity`. The analyzer and strict evaluation report the latter as an
  error; lenient evaluation returns an empty collection.
- Function names and arguments are strict: an unknown function, wrong arity or
  type, or undefined `%variable` is an error. See the
  [runtime error table](docs/api.md#what-throws-errors-and-what-doesnt).
- A Bundle is one resource for `evaluate()`, `first()`, `test()`, and
  `evaluateTyped()`, as in FHIRPath: read its entries with
  `Bundle.entry.resource`. `filter()`,
  `project()`, `checkConstraints()`, and DTO `from()` read a Bundle as its entry
  resources.
- An element with only extensions or an `id`, such as a `_gender` that holds a
  data-absent-reason, never equals a valued item (`gender = 'male'` is `false`
  and `gender != 'male'` is `true`), while two value-less elements compare their
  child `id` and `extension` elements (`birthDate = birthDate` is `true`, and
  `distinct()` and `|` deduplicate matching ones). Test `hasValue()` first when
  the reason matters. See [Read missing-data reasons](#read-missing-data-reasons).
- Inside `where()`, the focus is the item being scanned. Use `%context` or a
  `%var` when a join condition needs the outer resource.
- Dates are not strings. Read a part with `birthDate.yearOf()`, drop the time
  with `effective.ofType(dateTime).toDate()`, or convert to text first, as in
  `birthDate.toString().substring(0, 4)`.
- `now()` and `today()` use the host's timezone, also when you pass the `now`
  option. A dateTime with a timezone and one without, such as the literal
  `@2024-05-01T09:00:00`, compare only when they are too far apart for any
  timezone to change the answer; otherwise the result is empty. Write the
  offset, as in `@2024-05-01T09:00:00Z`.
- `env` contains plain host values. `vars` contains FHIRPath expressions evaluated
  against the input and keeps FHIRPath type information.
- `JSON.parse` drops a decimal's trailing zeros, so `1.50` reads as `1.5` with a
  `precision()` of 1. Parse FHIR JSON text with `parseFhirJson()` to read each
  decimal as written; see
  [Reading FHIR JSON text](docs/api.md#reading-fhir-json-text).

## Static checking

Literal expressions use a bounded type-level parser that follows the runtime
grammar and built-in function rules. It infers result and input types without a
compiler plugin:

```ts
const given = r4.compile('Patient.name.given')
given.evaluate(patient) // string[]; the input must be a Patient
```

Type inference stays conservative. Malformed, over-budget, dynamically widened,
or deliberately opaque expressions become `unknown[]` instead of producing an
incorrect type. Literal host values are inferred automatically. Static
`envTypes` and `varTypes` declarations cover ambiguous or widened data; see
[type context declarations](docs/api.md#type-context-declarations).
String literals and the branches of `iif()` keep their text, so
`iif(active, 'open', 'closed')` infers `('open' | 'closed')[]`. The type-level
scanner budget is 128 tokens and 512 visited source characters.
Type inference computes a safe TypeScript type; it does not validate the
expression. ESLint and the CLI run the analyzer to report expression errors.

Static checking has three layers:

1. TypeScript infers literal expressions at compile time.
2. `fhirpath-ts/eslint` checks expression literals while linting.
3. `fhirpath-check` runs the same analyzer without requiring ESLint and can load
   exported DTOs for a complete DTO check.

The CLI imports exported DTOs and records engines constructed by their modules.
This checks runtime context, registered functions, and cross-DTO calls that
TypeScript and source-only ESLint cannot see.

The analyzer is also public for editors, tests, and other tools. It follows
FHIRPath's
[type safety and strict evaluation rules](https://hl7.org/fhirpath/STU3/en/index.html#type-safety-and-strict-evaluation)
and is tested against the official valid and invalid cases.
See [Static checking](docs/static-checking.md) for configuration, supported call
sites, DTO discovery, and cases where source-only checks stay quiet.

## Conformance

The engine passes every non-skipped case in the vendored official R4 and R5
FHIRPath suites. It also runs the fhirpath.js and fhirpath-py corpora. Each skip
has a checked manifest entry with its reason and category: a different FHIR
version or model, an intentional difference, or a deferred feature.

Property tests cover parser round trips, decimal arithmetic, and temporal
comparisons. Generated expressions are also compared with fhirpath.js. A weekly
workflow watches for drift in the upstream official suites
(`FHIR/fhir-test-cases`), fhirpath.js and fhirpath-py test cases, npm
`fhirpath` releases, and published FHIRPath specification releases.

See [Conformance](docs/conformance.md) for counts, skip categories, phase checks,
reference-suite results, and test maintenance. See
[Engine comparison](docs/engine-comparison.md) for the feature and correctness
comparison with other implementations.

## Licensing and attribution

Package code is licensed under Apache-2.0. Third-party material and full license
texts are collected in
[`THIRD-PARTY-NOTICES.md`](./THIRD-PARTY-NOTICES.md).

- The parser structure and the x-fhir-query search forms are adapted from Medplum
  (Apache-2.0).
- Official FHIRPath tests come from FHIR/fhir-test-cases (Apache-2.0 and FHIR CC0
  content).
- Reference tests come from HL7/fhirpath.js (NLM BSD-style) and fhirpath-py (MIT).
- Additional cases come from fhirpath-rs (Apache-2.0) and Medplum.
- R4 model data is generated from HL7 FHIR R4 StructureDefinitions (CC0) in
  `@medplum/definitions`. FHIR® is a registered trademark of HL7.

## Development

```bash
pnpm typecheck
pnpm test
pnpm lint
pnpm check:fhirpath
pnpm check:inference
pnpm check:type-perf
pnpm coverage
pnpm build
pnpm check:package
```

Run the demo separately:

```bash
cd demo
npm install
npm run dev
```

After changing the public API, run `npm run generate:dts` in `demo/` to refresh
the Monaco declarations. See [AGENTS.md](AGENTS.md) for repository decisions that
are easy to break during maintenance.

## Gaps and deferred features

The package currently ships only an R4 model. Evaluation is synchronous by default;
`evaluateAsync()` and `r4.evaluateTypedAsync()` await host-provided terminology
services. Tagged
templates remain untyped because TypeScript does not preserve their literal type
([TypeScript #33304](https://github.com/microsoft/TypeScript/issues/33304)); use
`fhirpath('...')` or `compile('...')` for inference in strings.
Regex evaluation of user-authored expressions needs the security setup below.

These features are deferred and fail with a clear error today:

| Feature | What it needs |
| --- | --- |
| `conformsTo()` beyond base StructureDefinitions | Profile-aware validation |
| `slice()`, `elementDefinition()`, `checkModifiers()` | Profile definitions in the model |
| `%factory` | Demand for the current R5 draft API; [instance selectors](#build-values) already build FHIR values |
| CDA mode | A CDA `ModelProvider` |
| Full UCUM | A full UCUM implementation behind the current interface |
| R5 model package | Generated R5 definitions and types |

`union()`, `|`, and `combine()` keep the order of their sources, where 3.0.0
gives them none; see
[Conformance](docs/conformance.md#deviations-from-the-specification).

## Security guidelines

### Expression trust

Parser depth, tokenization, decimal and UCUM exponents, and property navigation
have limits suitable for untrusted input. `repeat()` and `repeatAll()` fail
after they collect 10,000 items, so a projection that keeps producing values,
such as `1.repeat($this + 1)` or `'abc'.repeatAll(replace('a', 'A'))`, cannot
loop forever. Regular expressions need one extra
step. By default, `matches()`, `matchesFull()`, and `replaceMatches()` use the
host `RegExp`, so a pattern with catastrophic backtracking can block the event
loop.

The analyzer warns about backtracking-prone literal patterns. If users can write
expressions, also provide a linear-time regular expression engine, such as an RE2
binding, through `EvaluateOptions.regex`. Review or sandbox user expressions as
appropriate for the application.

The `fhirpath-ts/vite` plugin turns expressions into JavaScript that the bundle
runs. To read the DTO modules, it imports them during a build and when the
development server starts, which runs their code. Give it only the project's own
DTO modules, never expressions that users write.

### Narrative checking

`htmlChecks()` checks the FHIR narrative rules: well-formed XHTML in one `div`,
only the elements and attributes FHIR allows, no scripts (including
`javascript:` links), and some non-whitespace text or an image. An `xhtml`
element, such as `text.div`, must be a complete narrative `div`. A string,
including `code`, `id`, and `markdown`, is checked as the content of a `div`.
Only a model, such as `r4Model`, types `text.div` as `xhtml`; without one it is
a string and is checked as `div` content. Other items and collections give an
empty result.

The FHIR rules are not an HTML sanitizer, so a `true` result does not mean a
narrative is safe to insert into a page. If your application renders narrative
as HTML, sanitize it before rendering. We strongly recommend also passing a
sanitizer to the engine, so `htmlChecks()` returns `false` for any narrative the
sanitizer would change:

```ts
import createDOMPurify from 'dompurify'
import { domPurifySanitizer, FhirPathEngine } from 'fhirpath-ts'
import { r4Model } from 'fhirpath-ts/r4'

// In a browser, pass `window`. In Node, pass a DOM such as `new JSDOM('').window`.
const DOMPurify = createDOMPurify(window)
const fp = new FhirPathEngine({ model: r4Model, narrativeSanitizer: domPurifySanitizer(DOMPurify) })
```

DOMPurify is not a dependency of this package; install it yourself. Any object
with an `accepts(xhtml)` method works as a `narrativeSanitizer`. The adapter
configures DOMPurify to keep every element, attribute, and comment the FHIR
rules allow. DOMPurify still removes `urn:` links; to keep them, pass a config
with `ALLOWED_URI_REGEXP` as the second argument of `domPurifySanitizer()`. Its
settings override the adapter's defaults one by one.

### PHI and tracing

`trace()` does nothing unless a trace sink is provided. Traced values may contain
patient data. Never send PHI values to console output or production logs; use
record identifiers or element paths from `pathname()` instead.

Engine error messages never repeat a value read from the data, but errors from
host functions and services can. Log `safeErrorMessage(error)`, which keeps an
engine message and reduces any other error to its name (see
[What throws errors](docs/api.md#what-throws-errors-and-what-doesnt)).
