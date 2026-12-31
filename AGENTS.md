# Working in this repository

This file records maintenance decisions that are easy to break. User-facing
behavior belongs in the documentation:

- [README.md](README.md): features, suggested use, short recipes, and important
  limits.
- [API reference](docs/api.md): engine methods, options, custom functions, DTOs,
  Bundles, and caching.
- [Static checking](docs/static-checking.md): inference, ESLint, CLI, and analyzer
  behavior.
- [Precompiled DTOs](docs/precompiled-dtos.md): the build plugin, what compiles,
  and how a compiled column differs from the engine.
- [Conformance](docs/conformance.md): suites, skips, fuzzing, and coverage.
- [Mutation testing](docs/mutation-testing.md): commands, and what to do with a
  change to the source that no test notices.
- [Engine comparison](docs/engine-comparison.md): comparison and architecture.
- [Demo README](demo/README.md): playground development and deployment.

Keep this file focused on implementation constraints. Add a rule after a real
design decision, not for ordinary code conventions.

## Expression-site walkers

There are two source walkers because their callers receive different ASTs:

- `src/eslint/index.ts` walks ESLint's ESTree.
- `src/sites/index.ts` walks the TypeScript AST for the CLI, demo, and other
  source tools.

`createSiteFinder(typescript)` receives TypeScript from its caller. The
`fhirpath-ts/sites` entry point imports TypeScript types only. This keeps
TypeScript out of runtime dependencies and lets Monaco use the compiler already
inside its worker.

TypeScript 7 has another compiler API, so two modules give the rest of the code
one shape for both. Keep every version difference in them:

- `src/sites/compiler.ts` gives the walker syntax and types. The walker is
  written against the types of TypeScript 5, so there is one walker for both.
- `src/cli/installed-typescript.ts` loads the project's `typescript` for the CLI,
  `ts-loader.mjs`, and the build plugin's worker. It tells the versions apart by
  what they export.

Types that `fhirpath-ts/sites` publishes go in `src/sites/typescript-api.ts` and
name no type of `typescript`: `TS.Program` is an error in a declaration that
TypeScript 7 reads without `skipLibCheck`. The `typescript-7` project of
`vitest.config.ts` runs the tests that read source again on TypeScript 7; add a
test file that reads source to its `include`.

Do not add a third walker unless a real consumer cannot supply either supported
AST.

Keep decisions shared between the walkers in
`src/analyzer/expression-policy.ts`: call names, expression argument positions,
receiver checks, tag checks, DTO roots, site context, and expression shapes. A
walker should only translate its AST into that shared policy.

Do not make the CLI call the ESLint rule. The CLI must work in projects that do
not use ESLint, and it must keep analyzer warning severities such as
`regex-backtracking`.

`src/analyzer/expression-policy.test.ts` runs one corpus through both walkers and
compares positions, context, and analyzer diagnostics. Add every new source shape
to that corpus.

The analyzer package stays independent of both compilers. Runtime tools such as
an expression editor can call `analyzeExpression`, `analyzeDto`, and
`analyzeSite` without loading TypeScript.

## Type-level inference

`src/typed/parser.ts` is the only type-level parser. It consumes generated
parser, function, and R4 model metadata. Keep the runtime parser, analyzer
signatures, and model maps as the sources of truth; do not add handwritten
copies.

Keep inference bounded by `src/typed/inference-limits.ts`. Returning `unknown[]`
is safe; returning a type narrower than `analyzeExpressionDetailed()` is not,
with one exception: a string literal union where the analyzer says
`System.String`. The literal carrier (`LiteralCarrier` in `src/typed/parser.ts`)
may reach a result only through paths that return a subset of their input; a
rule that computes a new value rebuilds the state without it. The precision
ratchet accepts any literal union there, so it cannot tell wrong literal text
from right, and `src/typed/operators.test.ts` guards the texts instead. The
required checks below cover generated drift, corpus soundness, and compiler
cost. A helper that means "nothing to read" returns a sentinel such as
`undefined`, not `never`: `never` distributes through later conditionals and
erases the whole result (`HostBodySource` did this for host functions without a
body or result type).

The generated `R4Elements` map is type-only. It carries `codes`, the code set
of a required binding, next to `t` and `a`; `NavigateCore` attaches it as the
literal carrier and `PublicResult` returns it. The interfaces also enumerate
extensible bindings and `Reference.type` (a superset of medplum's
enumerations, for assignability), but those admit other codes, so they get no
`codes` and infer `string`. The runtime tables and `R4TypeOf['code']` stay
`string`. The generated interfaces require elements with FHIR minimum
cardinality 1 (`docs/adr/0003`); every input site (`FhirpathInput`, the
declared-root forms, declared host values, required-column leaves) goes through
`InputOf`, the one lenient rule: elements optional, codes kept, a code set that
names resources widened to `string`, the root pinned by `LenientResource`.

An arithmetic result is typed from the kinds of each pair of operand types, as
the evaluator reads each pair of items. `ARITHMETIC_PAIR_RULES` in
`src/analyzer/operator-rules.ts` is the one table of results. The kinds come
from `itemKindOfTypeName` (`SYSTEM_VALUE_KINDS` and `FHIR_QUANTITY_TYPE_NAMES`,
so `Age` is a Quantity). The precompiler reads that function, the analyzer's
operator and input checks read it through `commonItemKind`, and
`checkArithmetic` asks the table (`hasArithmeticResult`), so a check cannot
disagree with the result rule.
`valueKindOfTypeName` stays for type compatibility, where `Age` is `Complex`
until the model says it overlaps `Quantity`. The type layer reads the table,
the kinds, and `FHIR_PRIMITIVE_TO_SYSTEM` through the generated
`CompactArithmeticRules`, `CompactValueKinds`, `CompactQuantityTypeName`, and
`CompactPrimitiveSystems`, so `pnpm generate:type-metadata` is the only way a
rule changes there. Every rule that asks whether a type is a number or a
Quantity (`KindOfType`: the arithmetic pairs, unary signs, and the
number-or-Quantity functions) reads those kinds. One rule stays
written twice, because a type cannot call `widerKind`: `NumericKindOf` and
`WiderNumericKind` in `src/typed/parser.ts`. A pair with no entry makes the
whole result unknown: a type narrower than the evaluator builds gives a false
`always-empty` or `unknown-element`. The matrix in
`src/analyzer/analyze.test.ts` runs every operand shape through every operator
against `evaluateTyped()`; add an operand shape there when a rule changes.

A type with subtypes that lacks an element stands for the subtypes that have it,
once another focus type has the element: `subject` on `Account | Resource` may
be an ActivityDefinition's CodeableConcept. The analyzer reads all of them
(`typesHolding`), and the type layer gives up (`SubtypeOnlyElement`), because
listing subtypes would cost instantiations. Such a type may not be in the data,
so an element is a collection only when every input type that has it repeats it;
when only some do, its cardinality is unknown. The precompiler refuses an
element of such a mix ([Precompiled DTOs](#precompiled-dtos)).

Normalize host declaration names through `src/typed/context-maps.ts`. Per-call
declarations override engine defaults, matching runtime option merging. A DTO is
the exception: in `project()` and `from()` the engine's declaration of a name
wins over the call's, and a value that does not fit it throws, because the
columns were typed when the class was defined
(`DtoDefinition.columnEnvTypes`).
Infer literal `env` values before applying `envTypes`; explicit declarations
remain the override for widened values and Reference targets.

`Tokenize` collapses each instance selector, `Type { ... }`, into one `selector`
token, typed `unknown[]`, so the rest of the expression stays typed. Do not
type it as the named interface: the interfaces list the codes of required
bindings and require min-1 elements, and the runtime checks neither in a built
value. The code sets would add about 23 KB to the runtime model for a
trial-use feature, and no peer engine checks them. Keep selector detection in
the tokenizer: a `ParseOperand` branch for a name before `{` cost about 4k API
surface instantiations even for expressions without selectors.

An engine method infers `Expr` from its expression argument only. A parameter
typed from `Expr` is an inference site too: `FhirpathInput` reads a literal
`resourceType` back into `Expr`. Type such an input as its own type parameter
constrained by `EngineInput<Expr>`, or wrap the whole type as
`NoInfer<EngineInput<Expr>>`, which inference skips. `EngineInput<NoInfer<Expr>>`
is also correct but still walks `FhirpathInput`'s branches, about 4% of the API
surface budget. `NoInfer` is why the `typescript` peer range starts at 5.4.
Every engine method types its input this way, `test()`, `evaluateTyped()`, and
`filter()` included. `filter()` takes its whole input as one `Input` type
parameter, as `evaluate()` does; an item type parameter constrained by
`FilterItem` costs about 9k API surface instantiations.

A compiled expression with a declared root types an engine call as
`engine.compile(expression, type)` does: `EngineCallInput` and
`EngineCallResult` over the one `RootedInput`. Engine methods read the root
from the type-only `declaredRoot` member, not from `CompiledExpression`'s type
arguments: TypeScript 5.4 compares the `Root` argument contravariantly, so a
union of rooted expressions would be refused there. Compute the input as
`InputOf<Root>` rather than reading `TInput`, whose inference keeps one
candidate for a union of expressions. Keep the `Root` test inside
`RootedInput`'s argument, as in
`RootedInput<Root extends FhirTypeName ? InputOf<Root> : never>`; a conditional
on `Root` around `RootedInput<InputOf<Root>>` costs about 9k API surface
instantiations with any union. Construct a
`CompiledExpression` from a wide `FhirTypeName` with explicit type arguments:
inferring `Root` from the constructor's `Root & FhirTypeName` doubles check
time without moving the instantiation count. A declared root has one runtime
effect: strict evaluation roots its analysis there, as the static checkers do,
while the data still gives the cardinality.

`evaluate()`, `first()`, `test()`, and `evaluateTyped()` read a Bundle as one
resource, as FHIRPath does; `EngineInputRoot` and
`inputRoot` give it the `Bundle` root. The per-resource methods (`filter`,
`project`, `checkConstraints`, DTO `from()`) read it as its entries through
`toSubjects`, so their roots (`ProjectionInputRoot`, `inputRoot` for an
`inputEach` call) stay opaque for a Bundle. Do not bring back an
expression-dependent reading: it needed an ambiguity error for expressions
that start at a Bundle element, and each method drifted to its own rule.

## Monaco worker integration

`demo/src/playground/ts.custom.worker.ts` adds expression-site extraction to
Monaco's TypeScript worker. The side-effect import starts Monaco's protocol and
sets `globalThis.ts`. The custom channel handles only messages with
`fhirpathSites`; Monaco handles messages with `vsWorker`.

The playground `lint()` call is asynchronous. Request IDs and model versions
discard old replies. `analyzeSite` runs on the main thread after the worker
returns the sites.

After a Monaco upgrade, confirm these details:

- `globalThis.ts` still contains the compiler;
- Monaco still ignores messages without `vsWorker` in both directions;
- `MonacoEnvironment.getWorker` still allows the application to create and keep
  the worker handle.
- `tsWorkerHandle` still waits for Monaco's worker accessor before the playground
  posts to the worker. The worker bootstrap reads Monaco's first messages by
  position, so an earlier `fhirpathSites` message is taken for one of them and
  the TypeScript worker starts without its compiler options and extra libs.

## `fhirpath-check`

The CLI has two separate passes:

1. the TypeScript walker finds source literals;
2. `src/cli/dto-check.ts` imports DTO modules through `src/cli/ts-loader.mjs` and
   calls `analyzeDto` on each exported DTO, which uses the engine the DTO was
   defined on.

The first pass has only source information and avoids claims it cannot prove. The
second pass can be complete because it loads the DTOs and engines.

DTO discovery uses the conventions documented in
[Static checking](docs/static-checking.md#dto-discovery). Keep these implementation
details:

- Exported classes are the only DTOs a module loader can enumerate.
- Each DTO is checked against its own engine. Checking it against a merged
  context of every engine would accept names its engine does not bind.
- The source pass still merges the declarations of the engines the imports
  construct. That recording uses a closable `recordEngines()` session around the
  imports; an always-on recording mode would retain every engine and its
  environment.
- Do not add `fhirpath.config.ts`; the checker obtains its inputs from module
  discovery and DTO declarations.

## Source analysis and loaded DTO analysis

`analyzeSite` is the only function that turns a source site into diagnostics. It
applies the source-only limits described in
[Static checking](docs/static-checking.md#source-only-limits). Keep the ESLint
rule, CLI source pass, and editor on this function so they agree.

A source site's input type may come from the call's input argument
(`CallSitePolicy.inputArg`). Only the TypeScript walker with a program can read
it, so the parity corpus does not cover it; `src/sites/sites.test.ts` does.
`inputRoot` in `src/analyzer/expression-policy.ts` must give the root that
`EngineInputRoot` infers, or give none. A path from an untyped root is an
`unchecked-navigation` warning under `reportUnchecked`, never an error.

The CLI builds a TypeScript program only for a file that needs one
(`needsTypes`), because the program doubles the time of a clean run. So
`readsUntypedInput` must be true for every site where the input's type changes
what is reported, or a finding depends on what else the file holds. There are
two exceptions, to keep clean runs fast. A path that starts at a type name, such
as `Patient.name`, loads nothing, so a finding on it depends on the rest of the
file: `Patient.name` on a typed Condition is an error only with the types, and
`Resource.birthDate` on a typed Patient only without them. A host function called
on anything but the input loads nothing either, because the engines load later
and its signature and body are unknown here: `Patient.name.owner() > 1`, where
`owner()` returns `%resource`, is an error only with the types. An operator or a
function on an untyped input gets no `unchecked-navigation`, which is about
paths: `count()` is quiet.

`analyzeDto` is the loaded counterpart. It has the class, model, functions, and
environment, so it should perform the full check. Source analysis must avoid
false positives; loaded DTO analysis must not omit checks that its context can
perform.

## Type tests

`typeMatches` in `src/engine/type-matching.ts` answers `is`, `as`, `as()`, and
`ofType()`, for the evaluator, the precompiler, and the analyzer's guards. None
matches the System twin of a FHIR primitive. `ofType()` and `as` match a name
that System primitives share, such as `string` or `integer`, exactly:
`gender.ofType(string)` is empty while `gender is string` is true. This follows
FHIR's R4 page rather than FHIRPath 3.0.0 (`docs/conformance.md`); do not make
them match subtypes of those names.

`scripts/generate-r4-model.ts` types an element whose definition has a System
type code by its `structuredefinition-fhir-type` extension, so `id` is a
`FHIR.string`. Only a primitive's own `value` keeps the System type.

## Diagnostic codes

`report()` takes an `AnalyzerCheckCode`, so a new code goes into
`ANALYZER_CHECK_CODES` in `src/analyzer/diagnostic-codes.ts`. Add a code
to `DATA_INDEPENDENT_ERROR_CODES` only with a case in `diagnostic-codes.test.ts`
showing that the part it marks throws or is empty with and without the data it
reads; hosts refuse expressions on that set alone. An element that only a
subtype of an abstract input type has is `subtype-element`, never
`unknown-element`, because the data may hold that subtype; the analyzer finds
those subtypes through `ModelProvider.subtypesOf()`.

## DTO function dispatch

The public behavior is documented in [DTOs](docs/api.md#dtos). These functions
hold the shared implementation rules:

- `unsatisfiedInput` in `src/values/type-compat.ts` decides whether a focus can
  call a typed function. Both runtime dispatch and the analyzer use it.
- `typesOverlap` decides whether two same-name declarations can be distinguished
  during DTO registration.
- `typesOfSameKind` lists the types `typesOverlap` admits by value kind alone.
  `columnInputTypes` roots a column body's analysis on them, and
  `expressionBodyInput` types a called body from the focus types dispatch
  admits, so the checker does not call an `ofType()` empty that the engine fills.
  Do not narrow a supertype focus to the root, even for one item: dispatch also
  admits other types, as an `Age` column runs on a Quantity, and the narrowed
  type refused valid calls. Without it, the checker misses some mistakes on a
  call over `contained.first()`.
  Strict evaluation keeps a body's errors, so it reports the body on the declared
  input and uses the focus only to type the call: a `Resource` column may have a
  branch for each resource type.
  Both rules go type by type. The engine asks only that one item fit, so in a
  mixed collection a body may also see an item of another kind.
  The type layer follows neither the focus nor the caller: it types a call from
  the declaration's result (`HostSignatureResult` in `src/typed/parser.ts`). So
  `Bundle.entry.resource.firstContact().name` infers the Patient column's
  `HumanName[]` and may return an element of another resource, and a column
  that reads `%resource` is typed as if it read its own class's resource.
  `docs/api.md` tells callers to name the type before the call.
- `overlaid` in `src/engine/context.ts` lays a DTO column's own functions over
  its caller's while its body runs. `bodyContext`, the analyzer's
  `walkExpressionFunction`, and `certainRecursion` all call it, so a function
  name in a body means the same declaration to each. Report a finding about the
  call itself with the caller's table back in place.
- `resolveByInput` chooses the first registered declaration that accepts the
  focus.
- `mergedDeclaration` in `src/analyzer/analyze.ts` widens source declarations
  when the source cannot choose one safely.

Do not copy the type compatibility rule into the analyzer or evaluator. They
must differ only in reporting: runtime code throws, while the analyzer returns
an `input-type` diagnostic.

`typesOverlap` must ask the model even when value kinds differ.
`FHIR.SimpleQuantity` is `Complex`, while `FHIR.Quantity` is `Quantity`, but the
model says that they overlap.

A call to a DTO column yields what the column's body yields. A column's `type` or
`enum` is a claim about the row's value, checked by value kind, so the analyzer
reads it at a call only when it cannot infer the body, and `columnSignature`
widens it to that kind. The source pass does not infer the body, so
`columnFunctionDeclaration` leaves the claim out: `type: 'string'` on `value`
passes the check, and a call to it may yield a Quantity. Do not have it read the
column's path instead: a view column may share its name with the registered
column it calls (`sex = this.column('sex()')`), and the file shows only one of
them when the DTO is imported. The type layer has only the field's type, which `ColumnFunction` maps to every FHIR type of that TypeScript
form; `ClaimedColumn` marks a field whose claim does not cover the inferred
expression, and carries the expression's type to the call. Mark only those
fields: a marker on every claimed column changes field types for nothing.

Built-in functions must not set `input.types`. Specification functions accept a
wide range of inputs. `src/analyzer/signatures.test.ts` checks this rule.

DTO environment values are applied in two paths: projection options and
expression-defined function calls. Both must give the DTO's own value priority
over caller values. A column can be reached through both paths during one
projection, so different precedence would give one declaration two answers.

DTO `vars` win over per-call vars for the same reason, and because
`DtoContext` infers column types from the DTO's own bindings. Keep the runtime
precedence in `dtoCallOptions` and the type-level merge in `DtoContext` equal.
The vars of a row bind in one fixed order: the engine's, the call's, the DTO's.
That order works because `baseDefinition` refuses a DTO name that the engine's
`vars` bind. If a DTO var could replace an engine var, another engine var could
read it before the DTO var it reads is bound, and the order would have to
follow the expressions. A call's var may still replace an engine var, in its
place, as `sourceSiteVariables` reads it.

DTO `vars` remain projection-only. A variable is evaluated against a row; a
registered function call has a focus but no row.

A called DTO column starts with no variables (`ownVariables`, set where a
column carries its function table). At a call, the analyzer reports a name
the column reads that the call leaves unbound when the column's class or the
caller has it: a variable of either, which does not reach the column, a
`callerEnv` name the caller must supply, or `%rowIndex`/`%rowTotal`
(`PROJECT_ROW_VARIABLES`), which a call outside a projection must pass in its
env. Every var declaration
(`VAR_DECLARATION` in `src/analyzer/declarations.ts`: a DTO's, the engine's,
or a call's `vars`/`varTypes`) is hidden inside a called column's body, as the
runtime hides it; the CLI's source pass marks the engine's and the call's
`vars`/`varTypes` the same way (`sourceSiteVariables`). An expression function
a column body calls runs with the column's variables, so its reads count as
the column's. `COLUMN_NAMES` carries the class's bare var names (its own
`vars`, its engine's `vars` and `varTypes`) and `callerEnv` names for the
message. Any other unbound name the column reads is reported on the
class, not at each call. Variables resolve before env, so a
caller's `vars` or `defineVariable()` would otherwise hide the DTO's own env
value that the column's type was inferred from, and give one declaration two
answers. Engine-level expression functions keep seeing the caller's variables,
except the names their own `env` binds (`HostExpressionFunction.envNames`), for
the same reason. So the outermost call to one reports every name it reads that
the caller leaves unbound, as a direct read is reported.

A declaration without a value (`varTypes`, `envTypes`) is a promise that the
calls bind the name. Static checks accept it. Strict evaluation sees the call, so
`evaluationVariables` leaves the name out in its `runtime` form.

The `env` a function body lays over its caller's (`bodyContext`) is an
environment, not a variable. The analyzer lays it in `bodyEnv` with the same
`overlaid`, apart from the defineVariable() scope, so a column called from that
body still reads it while its own scope starts empty.

`src/api/dto-called-column-names.test.ts` holds these rules as a table: each
kind of name against each way a column runs, compared with the runtime, strict
evaluation, `analyzeDto`, `analyzeExpression`, and the CLI's source pass. When
a binding rule changes, add a kind or a route there.
`src/api/function-names.test.ts` holds the rules of engine functions.

A called body also takes `%context`, `%resource`, and `%rootResource` from its
caller. An element that the caller's value lacks reads as empty in the body. The
static checkers say nothing about it: whether the call can still give a value,
as `coalesce(%context.coding.code, text)` does, depends on the whole body, the
declaration that the focus selects, and the caller. Strict evaluation throws on
every such read. A called body's diagnostics other than an unbound name stay
dropped, because the column's class reports them.

## Recursion

The evaluator, the analyzer, and the precompiler identify a running function by
its declaration, never by its name: a `Patient` column `label` may call a
`HumanName` column `label`. The evaluator reads the declaration from
`HostExpressionFunction.declaration`, because each function table converts its
declarations anew. `snapshotFunctions` keeps a declaration an engine already
copied, so a derived engine and a column's own table hold the same one.

The analyzer reports `recursive-call` only for a call that throws whatever the
data. `certainRecursion` in `src/analyzer/recursion.ts` decides it from the
declarations alone, whatever result type they declare. It leaves out what the
evaluator may skip (function arguments, the right operand of a logic operator,
and an instance selector's elements) and does not follow an overloaded name from
a body, because the focus selects the declaration. The reported call itself must
select the first declaration of its name, which an empty focus runs too. The
checker accepts recursion in the parts left out, and a build refuses it.

## Instance selectors

`resolveInstanceType` and `acceptingElementType` in
`src/engine/instance-selector.ts` decide the built type and which element type
takes a value (and so a choice element's JSON key). `valuePatternMessage` and
`missingRequiredElements` decide which values and omissions to report. The
evaluator and the analyzer both call them, so a static diagnostic and a
runtime error always describe the same rule.

`BackboneElement { ... }` builds a backbone element only when it is written
directly as an element's value: both walkers pass that element's declared types
to `resolveInstanceType`. A missing required element is a warning, never a
runtime error, because the spec lets a selector build a partial value.

## Writing to an element

`toFhirJson` in `src/fhir/fhir-json.ts` writes host results into a resource.
It lets a string fill a temporal or string-like element when the format fits,
and a date fill `string`, which instance selectors refuse: a selector follows
FHIRPath's implicit conversions (`acceptingElementType`). Keep the pieces both
writers need shared: `matchesValuePattern` for value patterns, `toFhirQuantity`
for the UCUM form of a Quantity, and `choiceElementOfKey` for the choice-key
split `jsonElement` and the analyzer's choice-key hint read. Refusals name
types only ([Error messages](#error-messages)).

## Element ancestry

`childValue` in `src/fhir/element-origin.ts` records the parent, element name,
and array index of each value navigation reads. `resolve()`, `weight()`, and
`pathname()` read it through `elementOrigin` and `ancestors`.

- Record it on every read: navigation, `children()`/`descendants()`,
  `extension()`, primitive `id`/`extension`, and the resources `resolve()`
  returns. `evaluateTyped()` results passed back through `vars` must still
  resolve their contained references and find their questionnaire item, and
  an evaluation cannot tell whether its results will be reused that way.
- Keep it in the private `#origin` field. A `WeakMap` entry per child made
  navigation 2–6× slower, and a public `TypedValue` field would change what
  `evaluateTyped()` results deep-equal and serialize to.
- Stamp each wrapper once, where it is built; a second stamp on the same
  object throws.

## JSON number text

`parseFhirJson()` records the text of each number whose text a JavaScript
number drops (`1.50`), keyed by the object or array that holds it and its key
there (`src/values/json-numbers.ts`). The parsed JSON stays plain, so host code
still reads numbers. Read a JSON number through `jsonValue(holder, key)` or
`toTypedChild(holder, key)`, never as `holder[key]` handed to `toTypedValue`
or `Decimal.fromNumber`: the number alone cannot find its text. Navigation,
model navigation, Quantity coercion, `weight()` scores, input and `env`
arrays (`toCollection`), and x-fhir-query read it this way.

A `JSON.parse` reviver makes parsing several times slower even when it does
nothing, so `parseFhirJson()` runs it only when `NUMBER_TEXT_TO_KEEP` finds a
number to record. The scan may match inside a string, which only costs the
reviver, but it must match every number the reviver records. Keep the scan
free of backtracking over whitespace (the `\k<space>` step): indented JSON
puts runs of spaces after every delimiter. The property test in
`src/api/parse-fhir-json.test.ts` checks this, and fails when any branch of the
pattern is removed; keep that true when changing the pattern.

## Equality of complex values

`src/values/json-equality.ts` holds the walk that `=` (`jsonEquals`) and `~`
(`deepEquivalent` in `src/engine/operators/equality.ts`) make over a complex
value: `sameChildren` for an object's child elements, `sameItems` for an
array, `sameSidecars` for the `_field` siblings. Keep both operators on those
functions, so they cannot disagree on which properties are children.
`jsonEqualityKey` gives equal values one key, because `EqualityIndex`
deduplicates by it; a rule added to `jsonEquals` goes into the key too.

`=` between calendar years or months and other durations is not transitive
(`1 year` equals `12 months` and `365 days`), so one key cannot stand for a
duration. `quantityEqualityKeys` gives it a key for each way that
`compareQuantities` compares it; change the two together. A scan in place of the
keys made `distinct()` of 8,000 ages take 12 seconds.

Input and `env` values are built by host code, which can hold what JSON
cannot. A property that holds `undefined` is no child, as `JSON.stringify`
writes it, and a hole in an array is an `undefined` item. A property that
holds `null` stays a child, as in fhirpath.js, although navigation reads
nothing from it. Compare an object's keys as a set and an array by index:
`Object.keys(a).every(...)` and `a.every(...)` read only what the left side
holds, so the answer depends on the side. Keep `sameChildren` free of a set
and of filtered key arrays: it runs for every pair of objects `=` and `~`
compare, and a compiled `distinct()` compares each object with every one it
kept (`distinct` in `src/precompiled/helpers.ts`).

`src/engine/operators/equality-properties.test.ts` holds the laws: one answer
from either side, a value equal to its other spellings, `|` keeping one item
exactly when `=` is true, collection `~` against the pairings of its items, and
`toString()` round trips. When an equality rule changes, add a literal to its
`ITEMS` or a spelling to `respelled`. Keep the 1,000 runs of the `jsonEquals`
laws: at 100, one run in three misses a comparison that skips array holes.

## Typed element contexts

Typed values are evaluation input (`docs/adr/0004`). Keep these rules
together:

- The `#origin` stamp is also the brand: `isTypedValue` tells a typed value
  from JSON of the same shape (`Identifier` has `type` and `value`). A `null`
  stamp marks a value with no parent. `brandTyped` stamps what
  `evaluateTyped()` returns that navigation did not stamp, so computed results
  and the root are input too. Never detect typed input by shape.
- `contextResources` in `src/engine/context.ts` is the one place that derives
  `%resource`, `%rootResource`, and the `pathname()` anchors. `resolve()` and
  `weight()` read the same `owningResource` and `rootResourceOf` helpers.
  A JSON resource keeps all three at the root. JSON of an element has no
  `%resource` or `%rootResource`, so reading one throws `noOwningResource`, on
  the engine and in the precompiled `callerEnv` helper. `resourceType` alone
  decides, with or without a model and under a declared root, which evaluation
  does not test.
- The declared root checks typed input (`assertDeclaredRoot`) and never
  converts JSON. A root other than a resource refuses JSON, as
  `DeclaredRootInput` does in the types, because the analyzer and the type
  layer type `%resource` from the root's path. A resource root refuses a
  contained resource, because they type `%rootResource` as the root. These
  checks are cheaper than a flag in the type state.
- `envCollection` is the one place where a declaration (`envTypes`, `callerEnv`,
  a function's `envTypes`) meets an env value: the engine's tables, a DTO's
  `columnEnv`, a projection's per-call names, and strict evaluation all call it.
  `jsonAsType` in `src/fhir/declared-type.ts` types the value for it and for
  `toTyped()`. The precompiled runtime shares its rules through
  `src/values/declared-value.ts`, which must stay free of the model and of
  `Decimal`. What an item keeps depends on `elementOrigin`, not on the brand: an
  evaluation brands the values it returns, and an engine's env table shares them
  with later calls.
- A body's declaration types what the body reads, its own values and its
  caller's (`declaredTable`), because the checkers and TypeScript infer the body
  from it. They do not type `%context`, `%resource`, or `%rootResource` that the
  evaluation binds (`EvaluationContext.seeded`), only a host's value of that
  name. `walkExpressionFunction` lays a column's declarations the same way,
  except for a name that neither the class nor the caller binds, which stays
  undefined.
- `DtoDefinition.columnEnvTypes` holds every declaration a column's type was
  inferred from: the engine's, and `callerEnv` over them. A DTO's own `env` value
  has none and hides the engine's, because the checkers type the column from that
  value. A call's `envTypes` never replace one of them.
- `typedOrJsonCollection` reads both the input and each `env` value: typed
  values by brand, JSON wrapped. Mixed typed and JSON values are refused there
  once, for the input (`inputCollection`) and for `env` (`envCollection`).
  Strict evaluation reads `%resource` and `%rootResource` from
  `contextResources`, never from a second derivation.
- `%context` apart from the input is an `env` value, as in fhirpath.js and the
  other engines that allow it (`docs/adr/0005`); there is no `context` option.
  `%resource` and `%rootResource` follow the input unless `env` sets them. The
  type layer types an `env` override of the three from the `env` value
  (`ExternalState`), and a typed `env` value as unknown, since its type is not
  static.
- `RESERVED_VARIABLE_NAMES` lists the names `vars` and `defineVariable()` can
  never take; `isReservedVariableName` adds the names `env` binds. The
  analyzer's `variable-override` check reads the same set.
- The analyzer (`resourceState`) and the type layer (`ResourceVariableState`)
  type `%resource` for a backbone root as its path's resource, and
  `%rootResource` as unknown for any non-resource root. Strict evaluation passes
  the runtime owner types through `AnalyzerRoot.resources`.
- `filter()`, `project()`, `checkConstraints()`, and DTO `from()` take JSON
  only.
- A DTO or view on an element projects such JSON, so both names are unavailable
  there (`projected`, which `resourceState` reads) unless something declares
  them, for `analyzeDto` and the precompiler. Do not type them as the element: a
  call from a class on the resource gives a column the resource, and one name
  would have two types. The TypeScript types keep the owning resource's type, as
  `ResourceVariableState` gives it, and leave the error to the checkers.
  `analyzeSite` leaves the two names, and every other name but the row's
  variables, unchecked on a DTO site (`openNames`): the source does not show what
  the engine's `env` or a base binds, and `callerEnv` may declare a resource other
  than the root's. Do not type them there: it needs class facts in both walkers
  and still gives a false error.

## SDC scoring and the Smart Forms adapter

`weight()` resolves a bare `code` through `ModelProvider.boundCodeSystem()`,
which the R4 model reads from the generated `s` index into
`src/r4/generated/code-systems-data.ts`. The generator records a binding only
when it is required and resolves to exactly one code system; it never derives
a system from a ValueSet URL. Keep the weight rules in one place,
`src/fhir/weights.ts`: a listing that names the Coding's version wins, an
unversioned or `*` listing stands in for any version, and a Coding without a
version takes only a weight the listings agree on. A conflict throws; it must
not pick the first match. ValueSet listings, contained CodeSystems, and the
Medplum provider's CodeSystem fallback all go through it, and the module has
no side effects so the `fhirpath-ts/medplum` entry can import it. Scoring
errors name the CodeSystem, ValueSet, or element, never the code or version
being scored ([Error messages](#error-messages)).

A sync evaluation that needs a terminology service throws
`FhirPathAsyncRequiredError`; a sync `resolve()` of an external reference
returns empty. Keep every "needs evaluateAsync()" site on
`missingTerminology` in `src/engine/context.ts`, which throws that class only
for a sync evaluation, and never retry inside the engine. A host that wants a
Promise only when a service is needed, as fhirpath.js's `async: true` gives,
uses `syncWhenPossible`: its first pass already runs in async mode, so an
external `resolve()` and a terminology call both take the async path, and
`resolveSuspensions` returns the first pass's result as it is. The Smart Forms
adapter uses it rather than a retry.

`dogfood/sdc/smart-forms-fhirpath.ts` is the only fhirpath.js compatibility
surface. It implements the call shapes Smart Forms uses and nothing else; a
build alias redirects the import. Medplum transport stays in
`src/terminology/medplum.ts`, behind the `MedplumClientLike` interface, so the
core never imports a Medplum package. Typed results are recognized by
identity, never by shape. The adapter's services answer each terminology
request once (`cachedTerminology`) and send a failed one again: Smart Forms
re-runs every calculated expression on each answer change and awaits them in
turn, so without it each change repeats the requests. The core provider
caches only CodeSystem searches, for its own lifetime; a server that must see
terminology edits creates a provider per request or session, and answer
caching stays with the host that knows its session.

## x-fhir-query

`src/api/x-fhir-query.ts` is the one place that turns typed results into
search forms. A type with no search form is refused by name, never written as
text or JSON (`docs/adr/0006`): the query becomes a URL that leaves the host.
Every part read from a value goes through `text()`, which applies FHIR search
escaping; the `|` and `,` the code adds between parts are the only unescaped
separators, plus a canonical's `|version`. Keep `compileXFhirQuery()`'s parts separate: hosts such as sdc-extractor-ts
evaluate each embedded expression themselves, with their own focus, analysis,
and error reports, and call only `substitute()`. The file adapts Medplum code;
keep its attribution header and its "Changes:" line current.

## Analyzer variables from evaluation values

`evaluationVariables` in `src/analyzer/declarations.ts` derives analyzer
variables from `env`, `envTypes`, `vars`, and `varTypes`. Strict evaluation and
the public `AnalyzeOptions` fields both call it, so a host that analyzes with
its evaluation options gets the declarations strict evaluation would check.
It declares a typed value from its type alone, so a host can analyze before
data exists with objects typed from `{}`; a typed `env` value is still
recognized by its brand, never its shape. Strict evaluation keeps the exact
runtime types (`runtime`), and reports a `vars` expression's errors; the public
analyzer reports only the analyzed expression's.

## Error messages

An engine error message may name types, functions, variables, elements,
counts, and expression text, and form identifiers such as a CodeSystem URL or
a linkId. It must not repeat a value read from the evaluated data: a code, a
version, a string, or a free-text Quantity unit. Hosts such as
sdc-extractor-ts forward these messages through `safeErrorMessage()`, and
`docs/api.md` promises this. A
value that must reach the caller goes on a non-enumerable property, as
`ProjectionRowError.subject` does.

## Criteria booleans

A `this.criteria()` column registers a function with `criteria: true`. The evaluator applies
`criteriaBoolean` to its body so projection and function calls return the same
single boolean.

FHIRPath singleton evaluation returns empty for an empty collection. FHIR
constraint use adds the rule that empty has not satisfied the constraint, so the
criteria result becomes `false`.

Keep that `false` conversion in criteria handling. Do not move it into
`booleanSingleton`: three-valued `and`, `or`, `xor`, and `implies` require
`undefined` for empty input. `where`, `exists`, `all`, and `iif` keep their own
single-item tests for the same reason.

The input-type check is required for criteria functions. A criteria body called
on the wrong focus would otherwise return a plausible `false` instead of an
empty result.

## Engine-bound DTOs

A DTO or view is defined on an engine (`engine.defineDto()` /
`engine.defineView()`), and `register()` returns a derived engine. Keep these
rules together; each protects the types:

- `register()` never mutates. TypeScript fixes a value's type where it is
  declared, so only a new engine can carry the new functions in its type. There
  is no `with()`: a derived engine that could redefine an env name or the model
  would break the types of DTOs defined on its parent.
- A DTO projects on its engine or an engine derived from it (`derivesFrom`), and
  `register()` accepts only DTOs of that lineage.
- A column body reads what its definition fixed: `DtoDefinition.columnEnv` (the
  defining engine's env with the DTO's own env over it) and `columnFunctionTable`
  (the defining engine's functions with a registered DTO's own columns added
  through `declaredWith`, as `register()` adds them). `withDtos`, projection,
  and `analyzeDto` all read that one table, so a same-name column of another
  DTO stays an overload everywhere. The
  registered function carries both as overlays, and `dtoCallOptions` applies
  both over the caller's options, so per-call values never change what a
  column's type was inferred from. The declarations follow the values:
  a declaration of a name (the engine's `envTypes` and `varTypes`, a call's, or
  the caller's `variables`) never types a value or var the DTO binds, and a
  caller's never types a name the engine's `env` binds or its `envTypes`
  declares. `contextOf` and `forEachDtoExpression` apply this for the checker,
  and so for a build, and `columnEnvTypes` and `mergedForDto` for an evaluation;
  `analyzeSite` cannot see what a class binds, so on a DTO site it types the row
  variables only. The function table rides under the internal
  `COLUMN_FUNCTIONS` symbol, not a public field, because the type layer does not
  model per-function tables. `defineDto()` / `defineView()` refuse a
  `callerEnv` name the engine's env binds. Engine `vars` stay out of the column
  context (`EngineColumnContext`): a column reads them only on its class's
  rows, because a call to it binds no variable.
- `DtoFunctions` types registered columns from the class's field types. That is
  sound only because `assertRegistrable` rejects views, getters, and plain fields,
  and `dtoDefinition` rejects `as`/`choices` on DTO columns: a registered
  function returns the expression result, not the projected value.
- The projection input type is structural (`DtoInput`): the root's
  `resourceType` plus the paths of the class's required columns, never the
  generated resource interface (see `docs/adr/0001`). `required` is type-only:
  the input type proves presence, the `column()` return type drops `undefined`,
  the recorded column spec never carries the option, `BundleInput` refuses a
  Bundle for a class with a required column (the one input whose entries the
  types cannot see), and the
  runtime reads the column as any other, so projection and function-call parity
  is untouched. The field type carries the path through the optional-symbol
  `RequiredColumn` marker; that is the only channel from a field to the class's
  input type, so keep the marker optional (a plain value must still assign to
  the field) and read it only through `DtoInput`.
- `from()` and the DTO form of `project()` are one signature over
  `DtoProjectionInput`, whose return type `DtoProjection` follows the runtime
  rule (a Bundle or an array gives rows, one subject gives a row), so the two
  cannot disagree. The single-subject member excludes a Bundle (`NotBundle`):
  a `Resource` root names Bundle among its subtypes and a datatype root accepts
  any object, while the runtime unwraps a Bundle wherever it appears. Keep the
  DTO overload count low: TypeScript details every overload's error only up to
  three, which is what lets the `BundleInput` refusal text reach the caller.
- `typedJson` in `src/fhir/model-navigation.ts` types JSON the host says is of a
  type, for `toTyped()` and for a projection's subject: a resource keeps the type
  it states, and other JSON takes the root type, as the compiled columns read it.
  A projection does not brand the value, so `%resource` reads it as JSON input: a
  resource is its own, and an element has none.
- `subjectMatchesDto` rejects a non-object or a missing `resourceType` only
  when the engine's model says the root is a resource. Without a model it
  compares a present `resourceType` and nothing else. A `resourceType` that
  derives from the root in the model passes, so a `Resource` DTO projects any
  resource.
- A `base` (`docs/adr/0002`) is real class inheritance: `createDtoBase` extends
  the base class, so the base's field initializers run under the subclass's
  collection and its methods and getters are inherited; `baseDefinition` adds
  the base's env, vars, and caller environment to the subclass's own and
  refuses a name the base already binds, because the inherited columns' types
  came from the base's binding while the runtime would read the subclass's.
  Projection and registration run every column on the subclass root; analysis
  and strict projection check a column inherited unchanged on the root it was
  written for (`DtoDefinition.columnRoots`, found from the collection order: the
  base's markers come first), and `vars` on the subclass root. `base` sits in `DtoBaseOptions`, outside `DtoOptions`,
  and `defineDto()`/`defineView()` have a base overload and a plain one: a
  function forwarding generic `DtoOptions` must resolve to a base class with
  statically known members, which a conditional over an unresolved type
  parameter is not. The base's context and kind travel under a type-only
  symbol-keyed static on the class the engine returns, because instance-side
  members would become row keys and a named static would read as a value.
- A field's TypeScript type maps back to the union of every FHIR type with that
  TypeScript form (`TypeNamesOf`). Naming one type would let `ofType()` infer
  empty where the runtime returns a value. For an object the form is its element
  names, so a Quantity field is also an Age. Do not compare object types by
  assignability alone: their elements are optional, so a HumanName passes as
  `Element` too, and a path after the call has no type (`SubtypeOnlyElement`).
  A `type` covers an expression only when the expression's type also has the
  claimed type's element names (`MarkedColumn`), so `type: 'HumanName'` on a
  Period is marked and its call is a Period. So is `type: 'CodeableConcept'` on
  a choice that may hold a Reference, and `type: 'Quantity'` on a computed
  `System.Quantity`.
  A written field type is read as written, and so is each element read from it:
  the field's type does not show whether it was written or inferred. TypeScript
  accepts a Period where the field says `HumanName`. An element that only the
  Period has then infers `unknown[]`, and one that only a HumanName has is empty
  in the data. A choice element can be typed wrong: its JSON key names the type,
  so TypeScript does not compare `valueQuantity` of an Extension with `value` of
  a Quantity. With `extension('x').first()` in a field written as `Quantity`,
  `value` infers `number[]` and the engine returns the extension's value. The
  type layer infers no empty result from a type test on an object type's name.
  A member no FHIR type represents makes the whole result undeclared; dropping
  it would narrow the call.
- Registered functions live in the engine's options type (`RegisteredOptions`),
  not in a second engine type parameter: measuring that parameter's variance
  taxed every engine call. Type aliases in `dto.ts` take the model maps as type
  parameters, because a concrete map in an alias body is resolved whenever the
  file is checked.

## DTO column collection

A column is a field initialized with `this.column()` or `this.criteria()`,
protected methods of `DtoBase`. The field's type comes from the method's return
type, which reads the class's `fhirType` and context from the generic base the
engine returns: the engine's context, then the DTO's `env`, `vars`, and
`callerEnv`. Keep those in the `defineDto()`/`defineView()` options: that is the
only place the column types can see them.

`dtoDefinition` constructs the class once. While `collecting` holds the class,
each column call returns a `ColumnMarker`, and the columns are the own
properties that hold one. At any other time the methods return `undefined`, so
projected rows start empty. The previous marker must already sit in a public
field when the next column is declared, and the last one at the end of
construction; that is how a column in a private field or a nested value is
reported.

`collecting` is keyed by class because collection is re-entrant: a field
initializer may construct an engine that reads another DTO definition.
`src/api/dto.test.ts` covers this case.

`column`, `criteria`, and the type-only `dtoKind` stay protected, so rows do not
expose them. The cost: an exported class extending a class returned by a user
function needs that function's return type written out when declarations are
emitted (TS4094). `ViewBaseClass<Engine, Root, Options, Fields>` exists for that
annotation; the dogfood factories use it. Keep `RequiredConstraint` exported from
`dto.ts`: without a name for it, declaration emit expands it until `tsc` runs out
of memory, before it can report TS4094. Do not export `RequiredColumnResult`: a
required field's declaration would then name it, and no entry point has it.
`pnpm check:package` compiles both cases.

The walkers read a column only in a class `dtoClassesOf` proves to be a DTO:
extending `<engine>.defineDto/defineView(...)` whose receiver is not another
package's import, directly, through a base class, or through a factory function
of the same file. The TypeScript walker also accepts a class whose `this.column`
resolves to the package's `DtoBase`. This keeps an unrelated class's own
`column()` method out of the analyzer.

## Precompiled DTOs

`src/precompile` runs in the build and may import the analyzer and the engine.
`src/precompiled` is what the bundle runs. It is resolved internally by
`fhirpath-ts/vite` via `virtual:fhirpath-ts/precompiled` (never exported as a
public package subpath). It imports only `errors.ts`, `api/bundle.ts`,
`api/column-shape.ts`, `api/rows.ts`, `api/parse-fhir-json.ts`,
`engine/built-in-constants.ts`, `fhir/element-origin.ts` (for
`isTypedValue` and the `%resource` rule), `values/json-equality.ts` (the one rule for `=` between complex
values, shared with the evaluator), `values/shared-functions.ts`, and, tree-shaken into their own helpers,
`values/json-numbers.ts`, `values/decimal.ts`, `values/quantity.ts`,
`values/ucum.ts`, `values/numeric.ts`, `values/declared-value.ts`, and `values/typed-value.ts`; an import of
the parser, the evaluator, the analyzer, or a model puts them back into every
precompiled bundle.
`src/precompile/vite.test.ts` builds a project with Vite and fails when the
engine is in the output.

- The compiler emits JavaScript only for what the analyzer's per-node states
  (`analyzeAstStates`) prove equal to the engine on JSON input. Anything else
  throws `Unsupported`. Do not add a rule that guesses a type or falls back at
  run time: a wrong column would differ from the engine only in a production
  build.
- Every compiled sub-expression is an array, and every built-in but `ofType()` and
  `defineVariable()` is a call to one helper in `src/precompiled`: a function to
  the helper of its name, an operator to the one `OPERATORS` names. The helper takes its arguments, and an
  operator's right operand, as functions, and runs them where the engine does.
  So the order of evaluation and of errors is written once, in the helper. Do
  not emit a shorter form for a special case, or evaluate an argument in the
  emitted code: `exists()`, `all()`, and `contains` each differed from the engine
  when the compiler wrote part of the rule.
- Most helpers are the interpreter's own functions, in
  `src/values/shared-functions.ts`. Each takes a `Representation`, which reads and
  builds the runtime's items: `typedItems` in the interpreter, `json` in a build.
  `src/values/shared-rules.ts` says what each one takes, and both the interpreter's
  registration and the compiler read it. Put a function there when it reads its
  items only through a `Representation`. One that reads a type or navigates, such as
  `=`, `toString()`, or `extension()`, stays written twice, with its rule in
  `src/precompile/expression.ts`. Look a shared function up once, as the module
  loads: a key read from the module namespace at each evaluation made the
  interpreter 15% slower.
- An entry of `FUNCTIONS` or `OPERATORS` in `src/precompile/expression.ts` says how
  the helper reads its input and arguments
  (`READINGS`), and a value compiles there only when every kind it may have is
  in that reading. A value the helper only passes on needs no reading.
- An element is read only from a focus that one static type covers, itself and
  its subtypes (`identifier` in `src/precompile/expression.ts`; `choiceOfType`
  takes a single type). They write the element under the same JSON keys. Do not read one from a mix of types: a type
  may stand for resources that only the data names, store another element under
  the same key, or have elements the model does not give, and rules that
  compared the keys of each type returned rows the engine does not.
- `%context`, `%resource`, and `%rootResource` read the projecting call's `env`
  first, which the runtime accepts only for a class that declares the name in
  `callerEnv`, because the build checked that class against the declared type.
- A date, dateTime, time, and Quantity stay their JSON values. They pass
  through, and every operation that would compare or compute with one is
  refused, because the engine does that with its own classes (precision,
  UCUM). Three reads run the engine's own code instead: `toString()` on a
  temporal prints its text, and `toQuantity()` and `convertsToQuantity()`
  build a `System.Quantity` with `src/precompiled/quantity.ts`, whose `.value`
  and `.unit` a column may read. A `System.Quantity` reaches a row as
  `{ value, unit }`, and a native function receives it so (`plain`). The compiler
  asks `isFhirQuantityType` which types are quantities, as the engine does:
  Age, Duration, and SimpleQuantity are `Complex` to `valueKindOfTypeName`,
  and compared as JSON they would differ from the engine.
  Passing the text through is equal to the engine only while the engine
  returns a temporal as its text was written: `zeroOffsets` in
  `src/values/datetime.ts` keeps a `+00:00` or `-00:00` offset out of
  `Temporal`'s public API, preserved via `rebuildTemporal`.
- A primitive that has only its `_name` sibling is an `Absent` item
  (`primitives` in `src/precompiled/helpers.ts`), because the engine counts it,
  and `exists()` is true of it. A helper that reads a value reads it as empty,
  `same` compares its children, and `plain` leaves it out of a row and of what a
  native function receives. It says whether the element is a Boolean, since
  any other item is true where a Boolean is expected. A row that has the element
  does not look for the sibling, unless the element repeats: keep that lookup out
  of the path of a value.
- A decimal element is read as the engine reads it (`decimals` in
  `src/precompiled/helpers.ts`): the `Decimal` of the text `parseFhirJson()`
  kept, or else the JavaScript number, which equals the engine's `Decimal` of
  it. Neither is negative zero (`unsigned`), and `rowReader` reads the subject
  of a DTO rooted at `decimal` through the same function, because the engine
  types that subject as a decimal. A number in a helper is therefore a
  JavaScript number or a `Decimal`, and a helper that reads one handles both
  (`compareDecimals`, `decimalOf`). `plain` turns a kept decimal back into its
  number where the engine unwraps one: in `rowReader`, for every column, and in
  what a native host function receives. A call to a column still gets the
  decimals. Do not track which columns can hold one to leave `Decimal` out of a
  bundle: it saves about 1 KiB in an application with no decimal, and that
  tracking had to be right at every rule. The compiler keeps a
  decimal apart from an Integer (`Kind`): a count or a position refuses a
  decimal, because the engine throws on one. `docs/precompiled-dtos.md` lists
  the decimals that still differ.
- The build compiles every matched module or none (`precompileDtoModules`).
  Classes share engines and call each other's columns, so a build cannot run
  some on the engine and some on the runtime. The plugin points every matched
  module at the runtime, also one that binds no class, such as a module that
  only constructs the engine or holds a factory: a class defined on the real
  engine cannot take compiled columns.
- A class is attached in every matched module that binds it, and the matched
  files are read in sorted order. An application may import the module that
  declares a class and not one that binds it again, and a file system lists a
  directory in its own order; neither may change what a bundle holds.
- `DtoCompiler` reads a class through `forEachDtoExpression`, as `analyzeDto`
  does, and resolves a host call with `columnFunctionTable` and
  `unsatisfiedInput`, the functions the engine dispatches with. Keep the
  compiler on those; a second reading of a DTO would drift from the checker.
- A static type read from the model or the data stands for itself and its
  subtypes: a column of a DTO rooted at `Element` is called on strings,
  decimals, and Quantities, and one rooted at `string` on a `code`. Every rule
  that reads what a value is in JSON reads `Unit.possible(types)`: its kind
  (`kindsOf`), whether its `id` and `extension` sit in a `_name` sibling
  (`primitive`), what `ofType()` keeps, and which host declaration fits. A rule that reads
  `state.types` alone states why a subtype cannot change its answer.
- The engine checks a host function's declared input type against the items,
  and throws when none fits. The compiler has only the static types, so a call
  compiles when each type the focus may hold fits the declaration alone.
  Otherwise a criteria column would answer `false` where the engine throws.
- That check (`typesOverlap`) also admits another type of the same value kind:
  a `string` column runs on a `uri`, an `integer` column on a decimal, and
  either on a System value. A column's body is compiled for its root's
  possible types only, so `host()` compiles a call to a column when the focus
  holds nothing outside them. The subtype rule above is true of a compiled
  body only because of this check. A native function has no compiled body and
  keeps the engine's check alone.
- The build refuses what `fhirpath-check` reports: `compileClass` runs
  `analyzeDto()` and stops at its errors. Then the compiler reads every class, its
  own and each class it calls, through one analysis (`DtoCompiler.analyze` in
  `src/precompile/dto.ts`) on the class's root type alone, because `host()` refuses a
  call on another type of its kind. A native function's declared result stays a
  documented difference.
- The engine types an env value by its declaration, so the compiler reads the
  checker's type for `%name`. The build cannot see a caller's value: it writes
  what fits each `callerEnv` declaration (`declaredCallerEnv`), and the runtime
  checks the call's env once, before the first row (`declaredEnv`), as the
  engine does. A
  declaration that only the engine's parsers can check refuses the class.
- `host()` compiles a call to a column only when the column does not depend on
  its caller. The engine runs a called column with the caller's `%context`,
  `%resource`, `%rootResource`, and env, and the body was compiled for its own
  class's. So a column of another class may read none of these, a `callerEnv`
  name or a var of its DTO included, and may not call `defineVariable()`, itself
  or in a column it calls. The checker refuses a call to a column that reads a
  var only where the caller's env does not bind that name. Do not compare the
  caller's types with the column's to accept more calls: that needs a proof for
  each name, through every column of the chain.
  `columnsRun` reads the columns of one class only, because the called class
  must compile too, and it passes the same test for the columns it calls.
- A name with more than one declaration, one of them a column, is refused, also
  in the class that has the column: the engine picks the declaration by the
  focus and runs the first one on an empty focus. Overloads of a native
  function compile.
- The engine lets env override a built-in constant, and the specification does
  not say which value wins. Compiled code writes the constant, so a build refuses
  a class whose own `env` or `callerEnv` binds one, and the runtime refuses it in
  per-call env. The engine's env may bind one, because every class of the engine
  reads it (`columnEnv`); the dogfood app does so. A row binds `%rowIndex` and
  `%rowTotal` over env, but a called column reads its own env first, so a build
  refuses a class whose `columnEnv` has either name.
- The engine refuses a call to a running declaration
  (`activeExpressionFunctions`), so `host()` refuses a call to a column that
  calls the current one. Only columns of one class can form such a cycle: an
  engine registers a DTO that is already defined.
- `defineDto()`/`defineView()` refuse a `vars` name that a row's env holds,
  as the engine refuses that var on every row. A per-call `env` name is known
  only at run time: the runtime throws the engine's message on each row for
  one that names a var (`rowReader`), and compiled `defineVariable()` for
  one it binds (`definable`). A name the calling class's own `env` binds
  refuses the call at build time.
- A refusal for an error of the checker's analysis says "the checker
  reports". A type the compiler needs goes into the analyzer for every
  caller, never into `analyzeAstStates` alone: the
  signature table types `extension()` as `FHIR.Extension`, as the runtime
  does. Its cardinality stays unset, because only the extension's definition
  says how many items a URL selects, so the compiled code counts at run time.
- A rule whose result does not depend on the focus still emits the focus, as
  `(focus, result)`: it may throw, as `single()` does, or bind a
  `defineVariable()` name. An `ofType()` that no type matches does so through
  `nothing` in `src/precompile/expression.ts`, and `.$this` and `.$index` in the
  rule for a dot.
- A criteria of `exists()` or `all()` runs on every item, as in the engine,
  where an item after the deciding one can still throw.
  Only the Boolean reading of a result stops once the answer is known.
- The runtime reads JSON only. It refuses a typed `env` value by name
  (`collections` in `src/precompiled/runtime.ts`): read as JSON, its wrapper
  would give empty where the engine gives the element.
- A compiled class holds every column and var it has, inherited ones included,
  because an inherited column runs with the env, engine, and columns of the class
  that projects it. Its base must still be in a matched module: a base on the real
  engine declares no columns for the runtime to find.
- `projectInput` and `subjectCheck` in `src/api/rows.ts` take a projection through
  its subjects for the engine and for the runtime: which subjects there are, when
  each is checked, and what `onRowError` receives. `columnShaper` in
  `src/api/column-shape.ts` shapes a column's values for both.
- The helpers in `src/precompiled/helpers.ts` are separate exported functions
  with no module-scope effects, and the directory is outside `sideEffects`, so
  a bundler drops the ones no column calls.
- Generated source holds expression text only as `JSON.stringify` output. An
  element name passes an identifier check (`property`), and a class name is
  an identifier TypeScript parsed from the module's own top-level statements
  (`ownExports` in `src/precompile/modules.ts`), which is the scope the
  appended source runs in. A class's `name` is not that: classes a factory
  makes share one, and it is not in the module's scope. Env values,
  functions, and data are read at run time through `$.e`, `$.f`, and the
  context, never written into the source.
- The plugin finds the module of an id by the file it names (`appendixOf`), never
  by comparing paths as text. Windows spells one path in several ways, and Vite's
  may not be Node's: `/` for `\`, `c:` for `C:`, `RUNNER~1` for `runneradmin`. A
  module it does not find stays on the engine, and the build says nothing. CI
  does not run on Windows: `src/precompile/vite-windows.test.ts` runs the plugin
  on such paths, and a change here is worth one run of `vite.test.ts` there.
- What the runtime refuses is found by running it, never by reading source. A
  source check cannot tell which code the bundler drops or which value a name
  holds, so it fails builds that run. Do not load the compiled modules in the build
  either: Node is not the browser, so its errors are not the bundle's. A module
  that throws as it loads says why on the first page that loads it.
- On the development server the plugin compiles once for each start and lets Vite
  restart the server (`configFileDependencies`). Do not recompile inside a
  running server: one change can alter the columns of several modules, in each
  environment, and every file event would have to be judged. Server rendering
  keeps the engine there, because Vite loads an installed package for it with
  Node, without asking the plugin.
- A restart can be off, fail, or merge with one that has already read the files,
  so `transform` refuses to append columns when a file the compile read has other
  text now. Compare the text, not only the time: a plugin that generates code may
  write the same text on every start. For the same reason `configResolved` runs
  after the other plugins' own.
- A Vite server that compiles excludes the package from pre-bundling. A
  pre-bundled engine entry holds its own copy of the modules it shares with the
  runtime, so the number text `parseFhirJson()` keeps and `instanceof` on the
  error classes would not cross between them.
- `src/precompile/precompile.test.ts` declares each class on the engine and on
  the runtime and compares the rows. Add every new compiler rule to its corpus,
  and every refusal to its refusal table.
- `src/precompile/drift.test.ts` compares the two on every element of the
  types R4 resources hold and on every reference corpus expression that
  compiles. It holds no expected values, so fix the rule it names rather than
  the test.
- `src/precompile/differential-fuzz.test.ts` generates classes and resources
  (`src/testing/precompile`) and holds the compiler to "refused, or equal to
  the engine", errors included. Add a new expression shape to `Writer.step`
  and the data it reads to `resources.ts`. Every class that compiles projects
  subjects of its root type, a datatype DTO included, so `subjectsArb` is typed
  by `Root`: a root added to the generators needs subjects. A class the
  compiler refuses passes, so each property also fails when too few classes
  compile. A run in CI is 700 programs, which misses a rare case: after
  changing `host()`, a coverage check, or a decimal or Quantity rule, run it
  once with `RUNS` at 10,000 or more. The timeout follows `RUNS`.

## Evaluation caches

Evaluation keeps work across calls, keyed by object identity of snapshotted
records. Engine defaults and a DTO's env are copied and frozen when the engine
is constructed and the class defined (`snapshotEnv`, `snapshotFunctions`,
`snapshotRecord` in `src/api/compile.ts`). The copy is shallow: records, env
arrays (`copyEnv` in `src/values/json-numbers.ts`, which the precompiled
runtime also copies its defaults with, at the same moments), and function
declarations with their signatures; an object inside an env value is read as
it is. Per-call options are never cached and are read afresh on every call.
Each cache rests on one rule:

- `FhirPathEngine` snapshots and freezes its `defaults` (`env`, `envTypes`,
  `vars`, `functions`, plus each custom function's `signature`, local `env`, and
  `overloads`; internal DTO `columnFunction`s, found by their
  `COLUMN_FUNCTIONS` key, keep their identity for `columnOrigin`). `ContextFactory` caches derived `env`,
  `functions`, and `vars` tables only for records marked fixed; per-call records
  (including a per-call expression function's `env`) are converted afresh on
  every call. `envTable` keeps the table of a fixed `env` record with the
  fixed declarations and the model that typed it, and builds it again when either
  differs. `engine defaults` in `src/api/engine.test.ts` pins this.
- `merged()` copies a call's `env` and `envTypes` as the defaults are copied, so
  the items of one `filter()` share a table. `envCollection` keeps the collection
  of an array `copyEnv` made (`isCopiedArray`), so a call that adds a name does
  not convert a large default again. Never key it by a caller's own array, frozen
  or not: its objects can change, and the next call may be about another patient.
  `brandTyped` returns a new array for the same reason.
- `planFixedColumns` in `src/api/project.ts` plans every column of a DTO once
  and reuses it across projections. `columnShaper` in `src/api/column-shape.ts`
  copies `choices` and `enum` when it plans a column, so both runtimes copy
  them at a class's first projection. Registering a class, naming it as a
  `base`, or calling its columns from another class does not plan it: the
  precompiled runtime links a called class's compiled columns (`linked`)
  apart from planning it (`planOf`).
- `dtoEnv` in `src/api/dto.ts` reuses `envTable(columnEnv, ...)` (which already
  layers the DTO's own env over the engine's) and layers any free per-call `env`
  keys under it, so projected rows and registered function calls always read the
  exact same table. `src/api/dto-env.test.ts` pins this.
- `scopeFor` in `src/engine/context.ts` gives an operand or argument its own
  defineVariable() scope only when `definesVariables` finds a
  `defineVariable()` call under it. A function that writes `context.variables`
  must be counted there as well. The scoping cases in
  `src/functions/functions-advanced.test.ts` pin this.

## Values the specification fixes

`src/spec-examples.test.ts` runs every example of the FHIRPath text. When a change
alters one of its results, follow the text, or record what the engine gives
(`engine`) with a `reason` that names the evidence: an official suite case, or
prose that contradicts the example. Quantity and calendar rules in particular
come from this table, not from the case that failed last.

A primitive without a value (`_birthDate` alone) is an item whose `value` is
undefined. A function that reads a value takes it through `valuedSingleton`, not
`singleton`. `src/functions/absent-value.test.ts` runs every registered function
on one, so a new function that throws or answers there fails until it is
listed.

## Upstream test corpora and drift watch

`test-data/upstream.json` is the one machine-readable record of the targeted
FHIRPath specification version, the upstream repositories, the pinned
`HL7/fhirpath.js` and `beda-software/fhirpath-py` commits, and the
`fhirpath-py` extra file list. Both converters
(`scripts/convert-official-tests.ts`, `scripts/convert-fhirpathjs-tests.ts`),
`scripts/check-upstream-drift.ts`, and `.github/workflows/drift-watch.yml` read
it; do not duplicate commit hashes or the targeted spec version in scripts or
workflow YAML. `scripts/test-corpus-utils.ts` stays Node-builtin-only so the
release and spec drift-watch jobs run without `pnpm install`.

## Pull requests

The description of every pull request starts with these two sections:

- **Production code.** List each changed file that the package ships (`files` in
  `package.json`), with what changes and what a user can notice. Write "None" when
  only tests, documentation, or scripts change. The title of a pull request that
  changes production code does not start with `test:` or `docs:`.
- **Open questions.** List each behavior that a maintainer has to decide, with the
  text of the specification, the answer of fhirpath.js, and the answer of this
  engine. A behavior is open when these disagree, or when neither the
  specification nor the documentation here settles it. Write "None" when there is
  none. Read the specification and run fhirpath.js; do not answer from memory:

  ```bash
  pnpm exec fhirpath -m r4 -r '{"resourceType":"Patient"}' -e '$this is Patient'
  ```

## Required checks

Run the checks that match the change:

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

After a change to the engine, the analyzer, or the compiler, also run
`pnpm mutate:changed`. It lists the changes to the new lines that no test
notices. Handle each one as [Mutation testing](docs/mutation-testing.md#handling-a-survivor)
says; the expected answer of a new test comes from the specification, never from
this engine's output.

`scripts/type-perf-budget.json` sets the type-instantiation budget. Explain any
budget increase in the same change.

`generate:*` commands rewrite generated sources; their `check:*` variants report
drift. Precision and type-performance ratchets accept new baselines only with
`--update`; review the measurements first.

The demo has its own typecheck. Files under `demo/src/monaco/*.d.ts` are
generated; run `npm run generate:dts` in `demo/` after a public API change.

`pnpm build` and `pnpm check:package` catch problems that `pnpm typecheck` misses.
The build uses `nodenext` resolution, which matches how Node reads published
output. The root config uses bundler resolution. `check:package` resolves every
entry point's types and executes the installed tarball and CLI as a consumer. An
import that exists only as a `devDependency` passes typecheck and fails here. See
[RELEASING.md](RELEASING.md) for what the published tarball contains and why
`sideEffects` is an allowlist rather than `false`.

A type that an exported DTO, engine, or expression infers must be exported by an
entry point, or a consumer with `declaration: true` fails with TS2742. The R4
entry and `src/api/engine.ts` each import a type through the other entry point,
so that a consumer of only one of them loads the names of both. `check:package`
emits declarations from `declarations.ts` (R4 entry only) and
`declarations-root.ts` (root entry only) in `scripts/package-check-fixtures`, each
as its own program; add an export there when a new kind of value can be exported.
`src/r4/generated/type-maps.ts` is public through `fhirpath-ts/r4`. Types that
only inference reads belong in `element-tables.ts`.

The checked-in `main`, `types`, `exports`, and `bin` fields point at `src` so
repository self-references never load a second copy from `dist`.
`publishConfig` mirrors those entry-point keys with paths under `dist`; pnpm
rewrites them into the tarball manifest. Keep the key-parity assertion in
`scripts/check-package.ts`, and pack with pnpm rather than npm. npm does not apply
these overrides.
