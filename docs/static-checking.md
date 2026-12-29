# Static checking

FHIRPath's
[type safety and strict evaluation section](https://hl7.org/fhirpath/STU3/en/index.html#type-safety-and-strict-evaluation)
defines rules for checking expressions. This package applies them before expressions
run through TypeScript inference, an ESLint rule, a CLI, a public analyzer API,
and opt-in strict evaluation.

## Strict evaluation

Set `strict: true` on `FhirPathEngine` or an individual evaluation call to run
the analyzer with the evaluator's model, functions, environment, variables, and
runtime input type. A compiled expression that declares its input type
(`compile(expression, type)`), and the columns of a DTO or view, are analyzed
against the declared type instead, as the CLI and ESLint analyze them; the input
still supplies the cardinality and the types of `%resource` and `%rootResource`. Every error
diagnostic becomes a `FhirPathTypeError` before the expression runs. Analyzer
warnings remain non-fatal.

```ts-invalid
const fp = new FhirPathEngine({ model: r4Model, strict: true })
fp.evaluate('Patient.name.givenn', patient) // FhirPathTypeError: unknown-element
```

This is useful when expressions arrive dynamically and cannot be checked by the
CLI or ESLint. A model is required to validate FHIR members. The default remains
lenient so ordinary navigation keeps FHIRPath's empty-collection behavior.

## The three layers

### TypeScript inference

Literal expressions use a bounded type-level parser that follows the runtime
grammar. They infer result and input types in plain `tsc`; no compiler plugin is
required.

```ts
const names = r4.compile('Patient.name.given')
names.evaluate(patient) // string[]; input must be a Patient
```

The parser covers literals, operators and precedence, paths, built-in functions,
lambda scope, variables, generated Reference targets, and declared host context.
A construct remains `unknown[]` when its result cannot be expressed safely, as an
instance selector does: the expression around it stays typed.

Malformed, dynamically widened, and deliberately opaque expressions also become
`unknown[]`, not TypeScript errors. Use the analyzer to report expression errors.

String literals keep their text through `|`, `iif()`, `combine()`, `union()`, and
`coalesce()`, so `iif(active, 'open', 'closed')` infers `('open' | 'closed')[]`. A
union with a non-literal side, and every string operation, widen to `string`.

The type-level scanner accepts at most 128 emitted tokens and 512 visited source
characters. Crossing either limit returns `unknown[]`; runtime evaluation and
the analyzer still accept the full expression.

Tagged templates are also `unknown[]` because TypeScript does not preserve their
literal types. Use `fhirpath('...')` or `compile('...')` for inference.

### ESLint

The ESLint rule analyzes literal expressions where they are written:

```js
import fhirpathPlugin from 'fhirpath-ts/eslint'

export default [
  {
    plugins: { fhirpath: fhirpathPlugin },
    rules: {
      'fhirpath/no-invalid-expressions': 'error',
    },
  },
]
```

The rule reports the analyzer's errors. Its warnings, such as `quantity-unit` or
possible regular expression backtracking, appear in the CLI and in the analyzer
functions only.

It recognizes:

- `fhirpath`, `compile`, `evaluate`, `evaluateTyped`, `first`,
  `analyzeExpression`, and `analyzeExpressionDetailed` calls, and
  `new CompiledExpression()`;
- `FhirPathEngine` and `r4` methods such as `test`, `filter`, `project`, and
  `checkConstraints`;
- DTO and view `this.column()` and `this.criteria()` fields, and the `vars` of
  `engine.defineDto()` and `engine.defineView()`;
- the `fhirpath` tagged template.

Common method names are checked only on values imported from this package or
created as a `FhirPathEngine`. This avoids reading an unrelated `.filter()` or
`.first()` call as FHIRPath.

By default, the rule trusts imports from `fhirpath-ts` and bare API names. The
options can extend that scope:

- `packages` adds other import-source prefixes that expose this API;
- `localImports: true` includes relative imports, which is useful when a project
  consumes the package from source;
- `variables` declares environment names and optional types;
- `functions` declares functions that are not visible in the current source
  file.

This repository uses the rule on its own source. See `eslint.config.ts` for a
complete configuration.

### CLI

`fhirpath-check` uses the same analyzer without requiring ESLint. Install
TypeScript in the consuming project, because the CLI uses it to read source and
load DTO modules: 5.4 to 6, or 7.1 and later. TypeScript 7.0 has no stable
compiler API, so the CLI stops there with an error that says so. Type inference
works on 7.0.

```sh
pnpm exec fhirpath-check "src/**/*.ts"
```

Quote a glob, so that the command expands it on every shell. It skips
`node_modules`, `dist`, `build`, and `coverage`, and a glob that selects no file is
an error.

The command checks two sources:

1. expression literals found in the selected TypeScript files;
2. exported DTO classes loaded from `*.dto.ts` files.

Use `--no-import` for the source-only pass:

```sh
pnpm exec fhirpath-check --no-import "src/**/*.ts"
```

The CLI asks TypeScript for the resolved receiver type, so an engine imported,
aliased, or re-exported through a local module is recognized as a
`FhirPathEngine`. Each selected source file uses its nearest `tsconfig.json` for
module resolution, including inherited settings and path aliases. One monorepo
command can therefore check packages with different configurations. If a file
cannot be type-resolved, `--local-imports` trusts relative imports.

A relative expression is checked against the type of the value it runs on.
The CLI reads that type from the input argument's `resourceType`, as TypeScript
inference does:

```ts
declare const condition: Condition
declare const observations: Observation[]

r4.first('clinicalStatus.coding.first().code', condition) // checked against Condition
r4.filter(observations, "value.ofType(Quantity) > 140 'mm[Hg]'") // checked against Observation
```

`filter`, `project`, and `checkConstraints` run on each item of an array, so an
array of one resource type also gives the type. A union of resource types, an
array passed to `evaluate` or `first`, a Bundle passed to one of these per-item
methods, a value without a required
`resourceType`, and a `resourceType` the model does not know give no type.
Start the path with the type name (`Condition.clinicalStatus`), or compile the
expression with `compile(expression, 'Condition')`; the two differ at runtime
(see [Type name or declared root](api.md#type-name-or-declared-root)).
`analyzeExpression()` calls use their literal `inputType` option.

As at runtime, only an identifier that starts with an uppercase letter names a
type. `code.coding` starts at the `code` element, not at the `code` primitive
type.

The CLI leaves out a method call that TypeScript resolves only to another
package or to the default library, such as a browser driver's `page.evaluate()`
or the DOM's `document.evaluate()`. A method declared in project source may wrap
this API, so it is still checked.

Calls that look like supported expression sites but cannot be read are reported
as `[warning:skipped]`. This includes dynamic strings, interpolated templates,
and receivers whose engine type cannot be established. A compiled expression
passed to an engine method is checked or reported where it is compiled, so the
CLI does not report the engine call as skipped. The CLI reads only the files it
is given: an expression compiled in a file outside the run, such as another
package, generated code, or a file your glob leaves out, is not checked by that
run. A path that starts from an input of unknown type is reported as
`[warning:unchecked-navigation]`. `--strict` promotes warnings to errors. A
successful run with warnings says `no errors found`, not `no problems found`.

Literal `vars` expressions in `EvaluateOptions` are checked in runtime order.
Each expression sees the call environment and earlier vars; projection vars
also see `%rowIndex` and `%rowTotal`. If a dynamic key or spread makes the order
uncertain, the CLI reports one `[warning:skipped]` for the `vars` object.

Inline `env` and `vars` names are available to expression checks. If dynamic
options may add more names, unresolved variables are reported as
`[warning:unchecked-variable]` instead of errors.

An `analyzeExpression()` or `analyzeExpressionDetailed()` call declares the
names in its literal `variables`, `env`, `envTypes`, `vars`, and `varTypes`
options, as the analyzer does. Its `vars` expressions are not checked, because
the analyzer does not report their diagnostics.

The names in a call's literal `functions` option are declared functions, with
any arity and an unknown result type. They replace the engine's functions of
the same name, as at runtime. If the options may hold functions the source
cannot name, such as a `functions` variable or a spread, they may replace any
engine function, so the call is checked with its own function names only and
an unknown function is not reported.

The command exits with a non-zero status when it reports an error diagnostic.
Warnings, such as possible regular expression backtracking, do not fail the run.

For a pre-commit hook, check only staged source files with `--no-import`. Run
every source file and the DTO import pass in CI, where module initialization is
expected. A staged file may evaluate an expression compiled in a file that is not
staged, and the CI run is where that file is checked. The hook reports a name that
only the engine's options declare, in a file that also constructs that engine; see
[Source-only limits](#source-only-limits).

```json
{
  "lint-staged": {
    "*.ts": ["fhirpath-check --no-import"]
  }
}
```

## DTO discovery

The CLI finds DTOs by convention:

- DTO modules use the `*.dto.ts` suffix by default. Repeat `--dtos "<glob>"` to
  use another location.
- DTO classes must be available through a module export. Direct exports,
  aliases, and exported subclasses are supported.
- Engines do not need to be exported. Each DTO and view carries the engine it
  was defined on, and the checker analyzes it against that engine.
- Views outside `*.dto.ts` modules get the source pass. Add their modules to
  `--dtos`, or check them with `analyzeDto()` in a test, for the loaded check.

Importing a DTO module executes its top-level code, class initialization, and
imported dependencies. Keep selected DTO modules and their
imports free of unexpected side effects, and run the import pass only on trusted
project code. Use `--no-import` when module execution is not appropriate.

The loaded DTO check has the real model, registered functions, and environment
names of the DTO's own engine. It can resolve calls between DTO columns and
compare declared column types with the analyzer result. A registered DTO's own
columns are also callable from its other columns. The project does not need a
`fhirpath.config.ts`.

The checker also records the engines the imported modules construct and merges
their declarations into the source pass, so a misspelled environment variable
is reported when the import pass knows the complete environment. Those engines
must use the same `ModelProvider` instance. If a project uses different models,
check them in separate runs.

Declare per-call environment names or types on the DTO itself:

```ts
export class LabRow extends fp.defineView('ServiceRequest', {
  callerEnv: { reports: { type: 'DiagnosticReport', collection: true } },
  vars: { report: "%reports.where(basedOn.reference contains 'ServiceRequest/' + %context.id).first()" },
}) {
  // columns
}
```

Vars are checked in declaration order, and each var's inferred type carries
into the vars and columns after it. Here `%reports` is declared as a
`DiagnosticReport` collection, so `%report` is inferred as a single
`DiagnosticReport` and every column path through it is checked.

A name-only declaration (`callerEnv: ['reports']`) provides no type. Paths
through such a value cannot be verified, and each one is reported as
`[warning:unchecked-navigation]`.

A DTO class that a matched module does not export is reported as
`[warning:unloaded-dto]`. The import pass cannot load it, so its full check
cannot run. Export the class to enable the full check.

## Source-only limits

Source analysis avoids a diagnostic when the source does not contain enough
information to prove an error.

- The source pass does not read the `env` and `functions` that a file passes to
  `new FhirPathEngine()`. When a call in that file reads one of them, as in
  `engine.evaluate('%limit', patient)`, it reports
  `Undefined environment variable %limit` or `Unrecognized function`, although the
  code is right. The CLI knows these names once a `*.dto.ts` module it imports
  constructs or imports the engine. So construct the engine in such a module, or
  in one that such a module imports, and leave out `--no-import`; or declare the
  names in a call's `env` or `functions`.
- A DTO column may receive a `%name` from its class, a base class, the engine, or
  `project()`, so on a DTO site source-only checks do not report an unknown
  variable, and know the types of `%rowIndex` and `%rowTotal` only. A path from
  any other name is not checked, `%context`, `%resource`, and `%rootResource`
  included. `analyzeDto()` and the CLI import pass check them all.
- A function declared by a DTO in another module is not visible. An unresolved
  function is reported only when its name is close to a column declared in the
  same file.
- A class is read as a DTO when the file shows that it extends
  `<engine>.defineDto(...)` or `<engine>.defineView(...)`: directly, through a
  base class declared in the same file, or through a function of the same file
  that returns such a class. The engine may be imported from the project; only
  another package's import rules the call out. A class extending an imported
  base class is read as a DTO only when TypeScript type information proves it;
  otherwise the CLI reports its columns as skipped and ESLint leaves them alone.
- The result of a call to a DTO column is unknown, because the source pass does
  not infer the called column's expression, and the column's `type` or `enum`
  describes the row's value, not the call's. A call to a `criteria()` column is
  a Boolean. The loaded check types the call from the expression.
- A DTO needs a statically known `fhirType` for element and type checks. A
  string literal in its `defineDto('Type')` or `defineView('Type')` call provides
  that type, directly or through a base class. A class built by a function
  receives syntax checks only, because the caller chooses its type.
- An engine built with `engine.register(...)` in the same file is an engine, so
  its method calls are checked.
- An input type that comes from the input argument needs TypeScript type
  information. The CLI reads it; ESLint does not, and checks such a relative
  path only when it starts with a type name.
- An engine reached through an alias the file does not declare, such as
  `this.engine` or a function parameter, needs TypeScript type information to be
  recognized. The CLI builds a TypeScript program for this. Editors parse one
  file at a time and skip such receivers.

Use `analyzeDto()` in a test or the CLI import pass when full runtime context is
needed.

## Public analyzer

Use `analyzeExpression()` for editors, tests, and services that accept
expressions:

```ts-invalid
import { analyzeExpression } from 'fhirpath-ts/analyzer'
import { r4Model } from 'fhirpath-ts/r4'

const diagnostics = analyzeExpression('name.givenn', {
  model: r4Model,
  inputType: 'Patient',
})
```

`inputType` may list several types, for an input of one of them: an element on
any one of them is enough, and a diagnostic names them all, as in
`Element 'family' is not defined on FHIR.boolean | FHIR.Coding`.

The analyzer checks:

- syntax;
- unknown elements, functions, types, and environment variables;
- elements that only a subtype of the input type has, such as `name` on
  `Bundle.entry.resource`, which needs `ofType()` (`subtype-element`);
- function arity;
- calls to an expression-defined function or DTO column that always calls itself
  (`recursive-call`). Recursion in a function argument, in the right operand of
  `and`, `or`, `xor`, or `implies`, in an instance selector, or through an
  overloaded function is not reported, because the checker cannot prove that
  every input reaches it;
- singleton requirements on inputs, operands, and arguments;
- operand, argument, and function-input types, including `toString()` on a
  value that never converts to a String, such as a `Period`;
- comparisons that cannot match;
- a Quantity compared with a plain number, as in `Observation.value > 100`
  (`quantity-unit`, a warning). The number has the unit `1`, so the comparison is
  empty for `140 'mg/dL'`, and `7.2 '%'` reads as 0.072. An element that may hold a decimal, such as a questionnaire answer, is left out;
- order-dependent operations on collections known to be unordered;
- choice-key misuse such as `Observation.valueQuantity`;
- instance selector literals that do not match their FHIR primitive's pattern,
  and, as a `missing-element` warning, required elements a selector leaves out;
- regular expression literals that may have catastrophic backtracking.

Each fact stays unknown until the analyzer can prove it. For example,
`children()` and `descendants()` have unknown result types and cardinality but a
known undefined order, while an undeclared `%var` also has unknown ordering. The
rejected operations are the ones that select items by position — the indexer,
`first()`, `last()`, `tail()`, `skip()`, and `take()` — and only on a collection
known to be unordered. Functions whose result merely varies with iteration
order, such as `join()` and `aggregate()`, are not rejected. `union()`, `|`,
and `combine()` keep the order of their sources
([Conformance](conformance.md#deviations-from-the-specification)).

A type test on the focus narrows the types the analyzer checks the operand it
guards against. In `A implies B`, `A and B`, and `iif(A, B, ...)`, B runs only
when A is true; in `A or B` and `iif(A, ..., B)`, B runs only when A is false.
This holds because the engine skips the right operand of `and`, `or`, and
`implies` when the left one decides the result
([short-circuiting](api.md#what-throws-errors-and-what-doesnt)). Other engines
may run it, so use `iif()` in an expression that must not fail on them.

A is `$this is T`, `$this.is(T)`, `is(T)`, `A.not()`, or an `and` or `or` of
these. The test answers as `is` does at runtime, so a FHIR `string` is not a
`String`:

```ts-invalid
// A Period is not a dateTime, so toString() runs on a Period: operand-type.
analyzeExpression('$this is dateTime or $this.toString().exists()', {
  model: r4Model,
  inputType: 'Period',
})
```

When the test leaves no type, the guarded operand cannot run on a value, and
the analyzer reports nothing in it:

```ts
analyzeExpression('$this is dateTime implies $this.toString().exists()', {
  model: r4Model,
  inputType: 'Period',
})
```

A test of another value, such as `$this.start is dateTime`, says nothing about
the focus, and `xor` guards neither operand.

Declare host variables and functions so the analyzer can check their use:

```ts
analyzeExpression('%limit < value.count()', {
  model: r4Model,
  inputType: 'Observation',
  variables: {
    limit: { types: ['System.Integer'], single: true },
  },
  functions,
})
```

Set `reportUnchecked: true` to receive warning diagnostics when navigation starts
from an input or a declared variable with no type, also through a function that
keeps the items, as in `first().name` and `%items.where(name.exists())`. A type
name at the start of a path, as in `Patient.name`, gives the input a type. It does
not give a variable one: `%items.where(Patient.name.exists())` is reported,
because it is empty when the items are of another type. The CLI enables this
coverage check. It is opt-in for direct analyzer callers because an untyped
variable may intentionally hold arbitrary non-FHIR objects.

A variable declaration may also set `ordered: false` when the host supplies a
collection with no defined order; the analyzer then rejects positional
operations on it. Omitting `ordered` keeps the ordering unknown.

A host that evaluates with `env` and `vars` can give the analyzer the same
values, and it declares each variable from them. A typed value gives its type
and never its content, so a value typed with `toTyped({}, type)` stands for
an object that does not exist yet. Declare a primitive that does not exist yet
in `envTypes`, which needs no value. JSON with a `resourceType` gives that
resource, and other JSON no type. A typed `vars` collection gives its types and size,
and a `vars` expression the result type the analyzer infers for it; its own
diagnostics are not reported. `envTypes` and `varTypes` win over the values,
and `variables` over both. The analyzer does not check that a value fits its
declaration; the engine throws when it binds one that does not:

```ts
analyzeExpression('answer.value | %qitem.linkId | %context.linkId', {
  model: r4Model,
  inputType: 'QuestionnaireResponse.item',
  env: { context: r4.toTyped({}, 'QuestionnaireResponse.item'), resource: response },
  vars: { qitem: r4.toTyped({}, 'Questionnaire.item') },
})
```

A declaration for `context`, `resource`, or `rootResource` types that variable
apart from the input, as an `env` value sets it at runtime (see
[`%context` apart from the input](api.md#context-apart-from-the-input)):

```ts
analyzeExpression('code | %context.linkId', {
  model: r4Model,
  inputType: ['Coding', 'Quantity'],
  variables: {
    context: { types: ['FHIR.QuestionnaireResponse.item'], single: true },
    resource: { types: ['FHIR.QuestionnaireResponse'], single: true },
  },
})
```

### Diagnostic codes

Each diagnostic has a stable `code`. `ANALYZER_CHECK_CODES` lists them and
`AnalyzerCheckCode` is their type. `DATA_INDEPENDENT_ERROR_CODES` holds the
codes of errors that are wrong whatever the data: `syntax`, `unknown-element`,
`unknown-function`, `unknown-variable`, `unknown-type`, `wrong-arity`,
`variable-override`, `variable-redefined`, `recursive-call`, and
`invalid-value`. The part of the expression they mark throws whenever it runs,
or is always empty. A call to an expression function or a DTO column is marked
`unknown-variable` for an unbound name that its body reads, also where the body
would skip that read for some data, as in a branch of `iif()`. Every other error depends on the data: `singleton-required`
holds when the collection may have more than one item; `operand-type`,
`input-type`, and `invalid-argument` throw only when the values they read are
present; and a `datatype-root` such as `HumanName.family` matches typed input,
though not JSON; a DTO or view column never reports it, because `from()` gives its
subject the root's type. A host that refuses only expressions that cannot work on any data
filters on both:

```ts
const blocking = analyzeExpression(expression, options).filter(
  diagnostic => diagnostic.severity === 'error' && DATA_INDEPENDENT_ERROR_CODES.has(diagnostic.code)
)
```

Strict evaluation refuses every error, data-independent or not.

`analyzeDto()` checks one DTO against the engine it was defined on, or against
explicit analyzer options. `analyzeEngineDtos()` checks all DTOs registered on an
engine. Both read that engine's `env` and `vars`. Declare the names that a
projection passes in its `env` with `variables`, and give the `vars` and `varTypes`
it passes as they are: a row reads them, and a called column does not. A
function in the options adds a name the engine does not have. The engine's
function wins over one of the same name, as it does when the column runs. So do
a value the engine's `env` binds and a declaration in its `envTypes`.

## Shared expression-site rules

The ESLint rule walks ESLint's ESTree. The CLI, playground, and other tools walk
the TypeScript AST through `fhirpath-ts/sites`. TypeScript is supplied by the
caller, so importing the package does not add a runtime TypeScript dependency.

With TypeScript 5.4 to 6, pass the namespace, and a program for a scan that
follows types:

```ts
import { createSiteFinder } from 'fhirpath-ts/sites'
import ts from 'typescript'

const program = ts.createProgram({ rootNames: files, options })
const find = createSiteFinder(ts, program)
```

TypeScript 7.1 and later have the compiler API in two modules and a compiler
process, and the types belong to a project:

```ts
import { createSiteFinder } from 'fhirpath-ts/sites'
import * as ast from 'typescript/ast'
import * as sync from 'typescript/sync'

const api = new sync.API()
const snapshot = api.createSnapshot({ createPrograms: [{ rootFiles: files, compilerOptions }] })
const project = snapshot.getProject(snapshot.operation.createdPrograms[0].id)
const find = createSiteFinder({ ast, sync, api }, project)
```

Call `api.close()` after the last scan. The second argument is optional in both.

Both walkers use the same expression-site policy and send sites through
`analyzeSite()`. A shared test corpus compares their positions, context, and
diagnostics.

## Conformance of the checker

The analyzer runs over the official R4 and R5 suites. Every strict-mode and
semantic-invalid case must report an error. Every valid case must report none.
This checks both error detection and false positives.

See [Conformance](conformance.md) for suite counts and maintenance details.
