# Changelog

Notable changes per release. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
semver — pre-1.0, a breaking change bumps the minor.

See [RELEASING.md](RELEASING.md) for how a version gets cut and published.

## Unreleased

### Changed

- **Breaking:** `is` and `is()` throw a `FhirPathRuntimeError` for a type name that
  does not exist, such as `Patient is Foo` or `active is FHIR.Boolean`, as `as`,
  `as()`, and `ofType()` do, also on an empty input. They answered `false`, which
  hid a misspelled name, or `true` for a System value when only the case differed,
  as in `'a' is STRING`. See
  [Deviations from the specification](docs/conformance.md#deviations-from-the-specification).
- **Breaking:** without a model, every type test throws for a `System` name that
  does not exist, such as `1 is System.Banana` or `ofType(System.string)`. They
  answered `false` or empty. No other name is refused without a model.
- **Breaking:** `descendants()` returns every descendant node, as fhirpath.js,
  HAPI, and Firely do. It left out a node that was equal to one nearer to the
  input, so `descendants().ofType(Coding).code` could miss an answer that repeats
  another one, and `descendants().count()` can now be larger. For distinct nodes,
  add `.distinct()`.
  [Deviations from the specification](docs/conformance.md#deviations-from-the-specification)
  quotes the text.
- **Breaking:** `r4Model.listElements()` returns a frozen list, and
  `ModelProvider.listElements` returns `readonly string[]`. Copy the list before
  you sort or change it. A custom model that freezes its lists gets the faster
  `children()` and `descendants()`; its `getElement` answers for those names must
  then stay the same.
- **Breaking:** a call on an empty focus is empty when several declarations share
  the name: columns of several DTOs, also one that they inherit from a `base`, or
  the `overloads` of a function. It ran the first one, for any type of focus. With a
  `total` of `count()` on Patient and of `status` on Observation,
  `contained.ofType(Observation).total()` gave `0` without an Observation. A
  criteria column `known` on both gives empty there, where it gave `false`. A name
  with one declaration still runs it. To keep the old value, give each column a name
  of its own, or write what an empty focus gives:
  `contained.ofType(Patient).exists(known())` is `false` there. The TypeScript types
  already described the call this way, and a precompiled build could give another
  value than the engine.
- Evaluation is faster: 1.5 times on average over the expressions of the test
  suites, and more for `children()`, `descendants()`, `repeat()`, `distinct()`
  on objects and Quantities, unit conversion, Integer arithmetic, and `|` between
  numbers or between eight or more operands. Removing duplicates among 10 or more
  Decimals, or among 10 to about 30 large objects that differ only deep inside,
  takes longer: up to about 1.5 times as long at 10 items, and less with more
  items. `benchmarks/fhirpath-js` compares the speed with fhirpath.js.

### Fixed

- The static checkers and strict evaluation report `unknown-type` for a System
  type name qualified with the model's namespace, such as `FHIR.Boolean` or
  `FHIR.String`. They read it as the System type, while the engine throws.
- `new FhirPathEngine()` copies its `varTypes`, as it copies its other defaults. A
  change to that record after construction no longer changes what strict
  evaluation reports.
- Arithmetic on an `integer` element whose JSON holds a fraction, such as
  `"valueInteger": 1.5`, throws `FhirPathTypeError`. It threw a `SyntaxError`
  whose message repeated the value.

### Security

- Engine error messages no longer repeat an argument that an expression reads from
  the data. `'x'.encode(Patient.name.family)` threw "encode() does not support the
  format 'Doe'", and now throws "encode() does not support the format". A message
  still quotes an argument that the expression writes as a literal, as in
  `'x'.encode('rot13')`. This applies to `encode()`, `decode()`, `escape()`,
  `unescape()`, `toDate()`, `toDateTime()`, `convertsToDate()`,
  `convertsToDateTime()`, `duration()`, `difference()`, `conformsTo()`,
  `defineVariable()`, `matches()`, `matchesFull()`, and `replaceMatches()`.

## 0.9.0 - 2026-12-29

This release adds TypeScript 7 support, and the checkers find mistakes they
missed before. `fhirpath-check` also reads an input's type where an expression
uses the input only through a function or an operator, so a run that passed on
0.8.0 may report errors, also without `--strict`. An argument of a custom
function is read as the engine reads it, so expressions that were refused by
mistake pass. One change is breaking, for types only: `TypeScriptApi` from
`fhirpath-ts/sites`.

### Added

- TypeScript 7 support. The optional `typescript` peer range is `>=5.4.0 <8.0.0`
  (was `<7.0.0`), so npm installs the package in a project on TypeScript 7.
  `fhirpath-check`, `precompileDtos()`, and `fhirpath-ts/sites` read source with
  the compiler API of TypeScript 7.1 and later. TypeScript 7.0 has no stable
  compiler API: type inference works there, and the CLI and the plugin stop with
  an error that names the versions they can use. For `createSiteFinder()` and
  `createSiteScanner()` on TypeScript 7.1, see
  [Shared expression-site rules](docs/static-checking.md#shared-expression-site-rules)
  ([#154](https://github.com/vintasoftware/fhirpath-ts/issues/154)).

### Changed

- **Breaking (types):** `TypeScriptApi` from `fhirpath-ts/sites` describes the
  TypeScript that a caller passes to `createSiteFinder()`, from either compiler.
  It was `typeof ts`, so code that calls the compiler through a value of this
  type should use `typeof ts` itself.

### Fixed

- `reportUnchecked`, which `fhirpath-check` turns on, reports
  `unchecked-navigation` wherever a path reads the items of an untyped input or
  variable. It missed a path after `first()`, an indexer, or a union, and one
  inside a function argument, as in `%items.where(name.exists())`. It also missed
  a path from a variable that starts at a type name, as in
  `%items.where(Patient.name.exists())`. A `--strict` run may fail on the new
  warnings. Declaring the type resolves them. A variable that holds plain objects
  has no FHIR type to declare, so read it in TypeScript instead (#153).
- `fhirpath-check` reads an input argument's type for a relative path after a
  function that keeps the items, or inside a function argument. It found no
  problem in `fp.first('first().nope', patient)` with a typed Patient, and reports
  `unknown-element`. A run without `--strict` may fail on errors it missed
  before (#153).
- `fhirpath-check` also reads that type for an operator or a function on the
  input, such as `$this > 1` or `first().toString()`. It reported these only when
  something else in the file needed TypeScript's types. A run without `--strict`
  may fail on errors it missed before. On a typed Patient, `ofType(Observation).nope`
  is now an `always-empty` warning in place of an error on `nope` (#211).
- The checkers read an argument of a function on `$this`, as the engine does, also
  when they have no `signature` for it: a custom function that declares none, one
  in a call's own `functions` option, an engine function called in a DTO column
  under ESLint or `--no-import`, `subsumes()`, and the `%terminologies`
  functions. They read it on the function's input, so `name.near(birthDate)` on a
  Patient was an `unknown-element`, strict evaluation threw, and a mistake such
  as `name.near(family)` was not reported (#214).
- `fhirpath-check` reads the types of a file that starts with a byte order mark,
  and reports the columns that an editor shows on its first line.
- `createSiteFinder()` and `createSiteScanner()` with a program read syntax only
  in text that differs from the program's file, such as an unsaved edit. They
  asked the program's checker about nodes it does not have, which could throw.

## 0.8.0 - 2026-12-25

This release adds `precompileDtos()`, a Vite plugin that compiles DTO and view
columns to JavaScript, so a browser bundle leaves out the engine and the R4
model. Evaluation and projection take about a third of the time. Quantities and
durations compare, convert, and multiply by the rules of FHIRPath 3.0.0 and
UCUM, and a declaration in `envTypes` or `callerEnv` types the value it names.
Many changes are breaking: see the entries marked in **Changed** and **Fixed**.
The largest are that an `env` value must fit its declaration, engine defaults
are frozen, a DTO column called as a function no longer reads its caller's
variables, `%resource` throws on JSON of an element, an unqualified type name
resolves in the model first, and `=` on complex values compares the `id` and
`extension` of the primitives inside them.

### Added

- `fhirpath-ts/vite` exports `precompileDtos()`, a build plugin that compiles
  DTO and view columns to JavaScript. Matched modules (defaulting to
  `'**/*.dto.ts'`, like `fhirpath-check`) are redirected to an internal runtime
  of about 5 KiB compressed (plus ~3 KiB when a column calls `toQuantity()`),
  leaving out the parser, the evaluator, and the R4 model (about 84 KiB). A
  column the compiler does not translate fails the build;
  `onUnsupported: 'interpret'` keeps the engine. A call to another DTO's column
  compiles when the column does not depend on its caller: it reads no
  `%context`, `%resource`, `%rootResource`, `callerEnv` name, or var, calls no
  `defineVariable()`, and shares its name with no other function. An element is
  read from a value of one type: write `value.ofType(Quantity).unit`, not
  `value.unit`, on an Observation. An index may be any Integer expression, as in
  `name[telecom.count()]`, and a native function may take the Quantity that
  `toQuantity()` builds. A union of dates or Quantities compiles only where
  `first()` reads it. A string function or a comparison needs a value of known
  type, so declare the type of a `callerEnv` name it reads. A build does
  not override a built-in name: it refuses a class whose `env` or `callerEnv`
  binds a constant such as `loinc`, and an `env` with `rowIndex` or `rowTotal`;
  set a constant in the engine's `env` instead. The
  development server runs the compiled columns in the browser too, so code that
  needs the engine throws there as it does in production; `dev: false` turns
  this off. `tests: true` runs them under Vitest. See [Precompiled DTOs](docs/precompiled-dtos.md).

- `fhirpath-check` and the analyzer functions warn where a Quantity is compared
  with a plain number (`quantity-unit`): `Observation.value > 100` is empty for
  `140 'mg/dL'`, and `7.2 '%'` reads as 0.072. The ESLint rule reports errors
  only, so it does not show this warning.

- `analyzeDto()` and `analyzeEngineDtos()` take `vars` and `varTypes`, the vars a
  projection passes. The class's rows read them, and a column called as a function
  does not, so a call to a column that reads one is reported.

- `fhirpath-check` expands a glob that the shell passes on, as the quoted
  `"src/**/*.ts"` of the documentation. It failed with `ENOENT`.

### Changed

- **Breaking:** calendar durations compare by the FHIRPath 3.0.0 factors: a year is
  365 days and a month is 30 days. `1 year = 365 days` and `400 days < 2 years` are
  true; both were empty, so a filter on an age recorded in days dropped it.
- A FHIR Quantity with the UCUM code `a` or `mo` compares with that code as well as
  with calendar years and months, and one with the code `wk` compares with them too:
  `onset > 18 'a'` and `onset < 2 years` were empty for ages of `40 'a'` and `30 'wk'`.
- **Breaking:** `as: 'Date'` reads a date without a time as midnight in the host's
  timezone, not in UTC. In the Americas, `1990-03-15` gave a `Date` on March 14. A
  day the calendar lacks, such as `2023-02-29`, is empty.
- **Breaking:** `~` compares two CodeableConcepts without a coding, and two Codings
  without a code, by all their children. `code ~ code` was false for a concept with
  only `text`, and any two Codings without a code and with one system were equivalent.
- `sum()`, `avg()`, `min()`, and `max()` accept Integers, Longs, and Decimals
  together, as `+` does. They threw.
- A dateTime with a timezone compares with one without when no timezone could change
  the answer: `now() > @2020-01-01T00:00:00` is true. It was empty.
- `lowBoundary()` and `highBoundary()` accept a FHIR Quantity. They threw.
- More UCUM units convert: bytes and bits, `eq`, `osm`, `U`, `kat`, `cal`, `J`, `W`,
  `bar`, `m[H2O]`, the US volumes, and the femto prefix.
- **Breaking:** `toQuantity(unit)` and `convertsToQuantity(unit)` convert years
  and months between the calendar and UCUM systems, per FHIRPath 3.0.0
  ("Time-valued unit conversions"): `(1 year).toQuantity('a')` is `1 'a'`,
  `(1 'mo').toQuantity('month')` is `1 month`, and `(182.5 days).toQuantity('a')`
  is `0.5 'a'`. The first two were empty, and the third gave `0.4997 'a'`.
- **Breaking:** the static checkers report a function that an expression function's
  body calls and nothing declares, as they report an unbound `%name` there. The
  call threw when it ran.
- Evaluation and DTO projection are faster. With the R4 model, `evaluate()`
  takes about a third of the time, and projecting a row of a DTO or view
  between a quarter and a third.
- **Breaking:** Engine defaults (the `env`, `vars`, and `functions` records,
  each array in `env`, and each function declaration with its signature and
  overloads) are copied and frozen when the engine is constructed, and a DTO's
  `env` when the class is defined, so evaluation can reuse compiled tables
  without drift. A DTO's `choices` and `enum` tables are copied when the class
  first projects, on the engine and in a precompiled build. Changing those
  objects afterward has no effect; an object inside
  an env value is still read as it is. `engine.defaults` is typed read-only,
  and a write through it throws a `TypeError`. Per-call options (`env`, `vars`, `functions`, and per-call
  expression function `env`) are still read afresh on every call. To change a
  default, build a new engine or pass options per call.
- **Breaking:** projecting a DTO or view with `strict: true` checks its columns
  and the `vars` it runs with on the declared type, as `analyzeDto()` checks its
  columns, where it used the type of the data. A `Resource` DTO can read
  `Patient.name.first().family | Medication.code.text`, which threw
  `unknown-element`. It now refuses an element that only a subtype has: write
  `Patient.name` or `ofType(Patient).name` instead of `name` on a `Resource`
  DTO. The same holds for the body of an expression function a column calls,
  which `analyzeDto()` does not report: call it as `Patient.f()`, declare its
  input type, or start its body with `Patient`. On a datatype, primitive, or
  backbone root, whose JSON names no type, it now applies every rule, such as
  `unknown-element`, `operand-type`, and `singleton-required`. `%resource` and
  `%rootResource` keep the type of the data.
- **Breaking:** the analyzer and the TypeScript inference type what
  `extension(url)` returns as `Extension` items, as `extension.where(url = ...)`
  already was. `fhirpath-check`, the ESLint rule, `analyzeExpression()`,
  `analyzeDto()`, and strict evaluation now report an element that Extension
  does not define after the call: `extension(url).valueString` is an
  `unknown-element` error, and `extension(url).value.ofType(string)` reads the
  value. A literal expression infers `Extension[]`, or the type of the path
  after the call, where it inferred `unknown[]`. The number of items a URL
  selects stays unknown to the checker.
- **Breaking:** a call to a registered DTO column has the type of the column's
  expression, in the analyzer and in TypeScript. The column's `type` or `enum`
  is a claim about the row's value: `analyzeDto()` still checks it against the
  expression, and it types a call only when the checker cannot infer the
  expression. It then stands for its value kind, so `type: 'string'` may be any
  string type. Results do not change, but strict evaluation runs the analyzer, so
  it now throws on the new errors below. With
  `sex = this.column('gender', { enum: [...] })`, `sex()` is a `code`:
  `sex().ofType(code)` returns the value and passes, and
  `sex().ofType(System.String)`, always empty, is now reported. The checkers may
  report new errors on a call to a column with a `type` or `enum`: a call
  returns every value of the expression, so `given().upper()` over
  `this.column('name.given', { type: 'string' })` is a
  `singleton-required` error, and a call to a column with
  `type: 'Medication'` on `contained` is a `Resource`, which needs `ofType()`
  before an element of Medication. TypeScript infers `FhirResource[]` for that
  call where it inferred `Medication[]`, and the DTO field's type is the claimed
  type marked with `ClaimedColumn`, which still assigns to it. A subclass that
  redeclares such a column over an expression of another type needs the field's
  type written out, or TypeScript reports TS2416. The source pass of
  `fhirpath-check` and the ESLint rule no longer read a `type` or `enum` at a
  call, whose result is unknown to them.
- **Breaking:** the engine applies `envTypes` and `callerEnv` declarations to
  the values it binds, as the checkers and TypeScript already read them. JSON
  takes the declared type, as `toTyped()` gives it. With `who` declared as
  `HumanName`, `rate: 2` as `System.Decimal`, and `kind` as `code`,
  `%who.ofType(HumanName).family` and `%kind.ofType(code)` return their values,
  where they were empty, and `%rate.ofType(System.Integer)` is empty, where it
  returned `2`. A value that does not fit its declaration throws a
  `FhirPathTypeError`: a string declared as `HumanName`, an object declared as
  `System.String`, a resource of another type, an object without a
  `resourceType` declared as a resource, an object declared as one of several
  object types, or several items without `collection: true`. A function's
  `envTypes` and a DTO's `callerEnv` also type what a body reads from its
  caller's env. An engine default that does not fit throws when the engine
  is constructed, and an `env` value of a projection throws before the first row:
  `onRowError` does not receive it, nor the error of an `env` value that mixes
  typed values and JSON, which it received for each row. To migrate, correct the declaration or the value; a string
  declared as `string` is now a `FHIR.string`, so write `ofType(string)` for
  `ofType(System.String)`, or declare `System.String`. Per-call `envTypes` and
  `varTypes` now merge with the engine's by name, as documented, where they
  replaced them. In `project()` and `from()` of a DTO or view, the engine's and
  the class's declarations of a name win over the call's `envTypes`, because the
  columns were typed from them. `toTyped()` also refuses a value that is not of the type, such
  as a string typed as `HumanName` or `date`
  ([#173](https://github.com/vintasoftware/fhirpath-ts/issues/173)). See
  [Type context declarations](docs/api.md#type-context-declarations).
- **Breaking:** `defineDto()` and `defineView()` refuse a `vars` name that is
  an environment value of every row: a name of the DTO's `env` or
  `callerEnv`, a name the engine's `env` binds, `%rowIndex`, `%rowTotal`, or a
  built-in such as `%resource`. Projecting such a class threw on every row, or
  for a `callerEnv` name on every row of a call that passed it.
- **Breaking:** a DTO column called as a function no longer sees its caller's
  variables. A view's `vars` or a `defineVariable()` of the same name hid the
  DTO's own `env` value, or the caller's `env` value, from the column, and a
  name only a variable bound was read from it. This includes the DTO's own
  `vars` when another of its columns, or one of its vars, calls the column: a
  call to a column that reads a var now reports the variable as undefined at
  runtime and in `analyzeDto()` / `fhirpath-check`, as [DTOs](docs/api.md#dtos)
  states for a call from elsewhere. `analyzeDto()` / `fhirpath-check` also
  report, at the call, a `callerEnv` name of the called column that the
  caller does not supply: declare it in the calling class's `callerEnv` or
  `env`, or pass it in the call's `env`. They report a called column that reads
  the engine's `vars`, which a call does not bind either, and one that reads
  `%rowIndex` or `%rowTotal` when an expression calls it outside a projection;
  strict evaluation reports the same before it evaluates.
- **Breaking:** with a model, an unqualified type name resolves in the model
  first, for a System value too, as the FHIRPath specification and the
  official suites say. `1 is integer`, `'a' is string`, `(4 'mg') is Quantity`,
  and `'a'.ofType(string)` are false or empty, because FHIR's `integer`,
  `string`, and `Quantity` are not System types. A name the model does not
  define reaches the System namespace: `1 is Integer` and `'a' is String` stay
  true. Without a model, names match as before.
- **Breaking:** the result of date or time arithmetic is a System type:
  `(Patient.birthDate + 1 day) is Date` is true, and `is date` is false. It
  kept the operand's FHIR type. The analyzer and the TypeScript inference type
  an arithmetic result as the evaluator builds it, for each pair of operand
  types: `birthDate + 1 day` is a `System.Date`, `'a' + 'b'` a `System.String`,
  `1 + 1.5` a `System.Decimal`, and `n * 2 'mg'` or `age / 2` a
  `System.Quantity`, `Age` and the other Quantity types included. They took the
  left operand's type. The analyzer types a unary `-` on a FHIR number as its
  System twin. A pair of operand types with no such result, such as a choice
  element that is a boolean for some items, or an operand of unknown type, makes
  the result unknown. `2 'd' + Patient.birthDate` passes the checker as date
  arithmetic, as it runs.
- **Breaking:** with a model, `ofType()`, `as()`, and the `as` operator throw on
  a type name that neither the model nor System defines. `ofType()` and `as()`
  returned empty for an unknown `FHIR.` name such as `FHIR.Boolean`, and the
  `as` operator returned empty for any unknown name, such as `active as Bogus`.
- **Breaking:** a calendar duration computed from other values takes the
  calendar word for its new value: `1 day + 1 day` has unit `days`, and
  `1 year + 6 months` has unit `months`. This holds for `+`, `-`,
  multiplication and division by a number, `sum()`, `avg()`, `round()`,
  `floor()`, `ceiling()`, `truncate()`, and `lowBoundary()`/`highBoundary()`.
  They kept an operand's word.
- **Breaking:** `=` and `!=` on complex values compare the `id` and `extension`
  of the primitives inside them, which JSON keeps in a `_field` sibling, as
  FHIRPath's rule that equality compares all child elements says. `~` compares
  their extensions and ignores their ids. Two names that differ only by an
  extension on `family` are no longer equal, and `distinct()`, `isDistinct()`,
  `|`, `union()`, `intersect()`, `exclude()`, `in`, `contains`, `subsetOf()`,
  `supersetOf()`, `repeat()`, `descendants()`, and precompiled DTO columns keep
  them apart. A bare primitive still compares by its value.
- **Breaking:** dividing a calendar duration by another calendar duration or by
  any quantity with a dimension, or dividing any value by a calendar duration,
  now returns empty per FHIRPath 3.0.0 ("/ (division)"). Expressions such as
  `1 year / 6 months`, `3 minutes / 1 's'`, and `1 'kg' / 3 months` returned a
  ratio or composed quantity and now return `[]`. Scaling a calendar duration by
  a dimensionless quantity (`1 year / 2` → `0.5 years`) is unchanged.
- **Breaking:** adding or subtracting UCUM `'a'` or `'mo'` with a calendar
  duration (`1 'a' + 1 second`, `1 'a' - 1 second`, `1 'mo' + 1 day`) now
  returns empty per FHIRPath 3.0.0 ("+ (addition)"), which requires explicit
  conversion for quantity addition with month or year units. UCUM-to-UCUM
  addition (`1 'a' + 6 'mo'`) and calendar-to-UCUM day/time addition
  (`1 day + 1 'd'`) are unchanged.
- **Breaking:** `=` and `!=` on two value-less FHIR primitives (elements with
  only `_field` children such as `id` or `extension`, e.g. a data-absent-reason
  on `_birthDate`) now compare their child elements recursively, so
  `birthDate = birthDate` is `true` and `birthDate != birthDate` is `false`.
  Deduplication and membership (`distinct()`, `isDistinct()`, `|`, `union()`,
  `intersect()`, `exclude()`, `in`, `contains`, `subsetOf()`, `supersetOf()`,
  `repeat()`, `descendants()`) agree with `=`, so `(birthDate | birthDate).count()`
  is `1`. A value-less primitive still never equals a valued item
  (`gender = 'male'` is `false`), and `~` is unchanged.
- **Breaking:** `as()` and the `as` operator no longer match a FHIR primitive
  to its System twin, as the official suites and fhirpath.js have it, and as
  `ofType()` and `is` already did. `Observation.value.as(System.String)`,
  `Patient.birthDate.as(Date)`, and `Patient.active as System.Boolean` returned
  the FHIR value and are empty. `as(string)` and `as(FHIR.string)` still return
  it, and a System value such as `'a'.as(String)` still matches. The analyzer
  reports `always-empty` for the System twin of a FHIR primitive, and the
  TypeScript inference types such a call `unknown[]` where it inferred
  `string[]`.
- **Breaking:** the R4 model types an element `id`, a resource `id`, and
  `Extension.url` with the FHIR type their definitions declare: `id` is a
  `string` and `Extension.url` a `uri`. They were `System.String`.
  `Patient.id is string`, `Patient.id as string`, and
  `Patient.id.ofType(string)` match as in 0.7.0. `Patient.id is System.String`
  and `Patient.id is String` are false, `Patient.id.ofType(System.String)` is
  empty, and `Patient.id.type()` is `FHIR.string`. `Extension.url` matches
  `uri` and not `string`, because FHIR derives `uri` from `Element`. An instance
  selector checks these elements against their FHIR type: it refuses a `url` with
  a space and an empty `id`, and it writes `_url` when the url has extensions.
  Navigation returns the same values, and the analyzer and the TypeScript
  inference agree.
- **Breaking:** `from()` and `project()` read the subject of a DTO or view whose
  root is not a resource, such as `HumanName`, `Quantity`, or
  `Observation.component`, as that type, as a DTO column called from another
  view already did. Choice elements resolve:
  `value.ofType(Quantity).value` on an `Observation.component` view was empty
  for a component with a `valueQuantity`. Type tests use the FHIR types:
  `$this.ofType(HumanName)` and `value.ofType(decimal)` match, where they were
  empty, and `family.ofType(System.String)` is empty, where it returned the
  name. A path that starts with the root's type name, such as `HumanName.family`,
  matches too, so the checker no longer reports `datatype-root` for a DTO or view
  column, nor does strict evaluation, which has the typed value. `strict: true` checks these columns
  against the root type
  ([#160](https://github.com/vintasoftware/fhirpath-ts/issues/160),
  [#172](https://github.com/vintasoftware/fhirpath-ts/issues/172)).
- **Breaking:** reading `%resource` or `%rootResource` throws when the input is
  JSON without a `resourceType`, such as a component or a `HumanName`, as it
  already did on a typed value with no owning resource. FHIR defines
  `%resource` as the resource that contains the node, and JSON of an element
  does not say which one that is. Both were the element itself, while the TypeScript types and the checker read them as the owning
  resource, so in a view on `Observation.component`, `%resource.status` was
  typed as the Observation's status and always empty. `analyzeDto()`, the import
  pass of `fhirpath-check`, and a precompiled build now report either name in a
  DTO or view on an element as an `unknown-variable` error. To migrate,
  read the element directly (`code.text` for `%resource.code.text`), or declare
  the resource with `callerEnv: { resource: { type: 'Observation' } }` and pass
  it in the call's `env: { resource }`. A DTO column that only classes on the
  resource call declares it too, and those classes need no `env`
  ([#185](https://github.com/vintasoftware/fhirpath-ts/issues/185)).
- **Breaking:** `defineDto()` and `defineView()` refuse a name of the engine's
  `vars` in the class's `env`, `vars`, or `callerEnv`. A DTO var replaced an
  engine var of its name, which could change what another engine var gave. A DTO
  `env` name made every row throw, and a `callerEnv` name every row of a call
  that passed it. Rename one of the two. The
  vars of a row now bind in one order: the engine's, the call's, then the DTO's.
  So a DTO var can read a var that the call passes, and a call's var no longer
  reads a DTO's.
- An element read from a mix that includes `Resource`, such as
  `(Account | Account.contained).subject`, has every type a contained resource
  may give it. The checker reported `unknown-element` or `always-empty` on a path
  that returns values, such as `$this.combine(contained).subject.text`. The
  TypeScript inference gives `unknown[]` there, where it named the Account's
  type only.
- **Breaking (types):** a call to a registered DTO column that holds a datatype
  is typed as the FHIR types with the column's element names. With
  `officialName = this.column("name.where(use = 'official').first()")`,
  `officialName()` infers `HumanName[]`. It inferred a union of every FHIR type
  that TypeScript finds assignable to and from a `HumanName`, 213 of them. So
  `officialName().code`, an element that a HumanName lacks, had the `code` of
  the other types; it infers `unknown[]`. `officialName().family` is `string[]`
  as before. A field type written on the column is read the same way. So one
  that names another datatype than the column holds, which TypeScript accepts,
  gives a path after the call the written type's elements. A `type` covers an
  expression only when the expression's type also has the claimed type's element
  names. So `type: 'HumanName'` on a Period is marked with `ClaimedColumn`, and
  its call is a `Period[]`. `type: 'CodeableConcept'` on a `medication` that may
  hold a Reference is marked too, and its call is
  `(CodeableConcept | Reference)[]`.

- **Breaking:** a name in an expression function's own `env` always reads that
  value in the function's body, and TypeScript and the checkers type it so. A
  caller's `vars` or `defineVariable()` of the same name hid it, so one function had
  a result of another type for another caller. Rename the `env` entry to read the
  variable.
- **Breaking:** `analyzeExpression()`, `analyzeDto()`, and `fhirpath-check` report
  a name that an engine's expression function reads and its caller does not bind, at
  the call. The evaluation throws there: `Undefined environment variable`. Declare
  the name, or pass it.
- The string functions, such as `lower()` and `matches()`, give empty for a
  primitive that has only an id or extensions, whatever its type, as `+` does. They
  threw for one that is not a string. `join()` skips such an item, and
  `substring()` reads such a length as no length.
- **Breaking:** strict evaluation reports a name that `varTypes` or `envTypes`
  declares and nothing binds. The evaluation threw on it after the check passed.

### Fixed

- **Breaking:** `*` and `/` between quantities compose units as UCUM does.
  `10 'm/s' * 10 's'` is `100 'm'`, `5 'mg/kg' * 70 'kg'` is `350 'mg'`, and
  `12 'cm' * 3 'cm'` has the unit `cm2`. The units were joined as text, `m/s.s`,
  and read with everything after a `/` as the denominator, so the first equaled
  `100 'm/s2'` and the second compared with nothing. A unit written as `mg/kg.d`
  is now `(mg/kg).d`, as UCUM reads it from left to right.
- A primitive without a value, such as a `_birthDate` that holds a
  data-absent-reason, no longer makes a function throw a `TypeError` or read as
  `false`. `birthDate.toDateTime()`, `birthDate.lowBoundary()`,
  `birthDate.precision()`, and `active.toInteger()` are empty, the `convertsTo`
  functions are `false`, and `allFalse()` and `anyFalse()` no longer count it as
  `false`.
- `analyzeDto()` and `analyzeEngineDtos()` check a column with the engine's
  function when their `functions` option declares one of the same name. That is
  the function the column runs with; the option used to replace it.
- `analyzeDto()` and `analyzeEngineDtos()` check a column with the value the
  engine's `env` binds when their `variables` option declares the same name, as
  the column runs with that value. The option replaced it, so a valid column
  could be reported and a wrong one accepted. A name in the engine's `envTypes`
  also keeps its declaration, and the option still sets the type of any other
  name. Projecting a DTO or view with `strict: true` follows the same rule: a
  call's `envTypes` no longer changes the type of such a name or of a value that
  the DTO's `env` binds, nor does the engine's `envTypes` for a value of the
  DTO's `env`. The engine's
  or a call's `varTypes` no longer changes the type of a var the DTO binds, and
  a call's declarations add to the engine's by name instead of replacing them.
- A precompiled build types a var of a DTO from its expression when the engine's
  `envTypes` has the same name. `%sex.ofType(code)` on a var `sex: 'gender'` was
  empty where the engine gives the code.
- The source pass of `fhirpath-check` and the ESLint rule no longer check a DTO
  column's `%name` with a declaration from an engine or from the rule's
  `variables`, nor `%context`, `%resource`, `%rootResource`, or a constant such as
  `%loinc` with its built-in type, because the class may bind the name itself. A
  valid column could be reported. `analyzeDto()` and the CLI import pass check
  these names.
- `toQuantity()` and `convertsToQuantity()` convert between calendar
  year/month units and day/time calendar words using the FHIRPath 3.0.0
  conversion table (`1 year = 365 days`, `1 month = 30 days`):
  `(1 year).toQuantity('seconds')` returns `31536000 seconds` and
  `(30 days).toQuantity('month')` returns `1 month`, where they returned empty.
  Same-family `year`/`month` conversions still use `1 year = 12 months`.
- The analyzer reads `Age`, `Duration`, `Count`, `Distance`, `SimpleQuantity`,
  and `MoneyQuantity` as Quantities in operators and in `min()`, `max()`, and
  the number-or-Quantity functions, as the evaluator does.
  `Condition.onset.ofType(Age) > 10 years` and `age.min()` no longer report
  `operand-type`, and `age div 2` and `age + 'x'`, which throw, now do.
- UCUM's powers of ten (`10*3`, `10^-3`) are units. `1 '10*3' + 1` is
  `1001 '1'`, and `1 '10*3/L' + 1 '/mL'` is `2 '10*3/L'`; both were empty.
- Adding a number to an annotated quantity keeps the annotation:
  `1 + 2 '{tablets}'` is `3 '{tablets}'`, not `3 '1'`.
- A FHIR `positiveInt` or `unsignedInt` is accepted where a function expects an
  Integer, such as `substring()`'s start.
- `htmlChecks()` rejects block and structural elements inside a `<p>`, as the
  FHIR narrative rules say.
- The analyzer and strict evaluation let a number meet a Quantity in `+`, `-`,
  comparisons, and equality, as the evaluator does (an Integer or Decimal
  converts to a Quantity). `5 '%' + 1` and `1 '1' = 1` threw an `operand-type`
  or `equality-incompatible` error in strict mode, and `1 + 1 'mg'` was typed
  as the number. It is typed `System.Quantity`.
- `distinct()`, `isDistinct()`, `|`, and the other functions that compare items
  by equality tell apart two string or boolean elements that hold different
  objects, as `=` does. They counted them as one item. Such elements are not
  valid FHIR, but input is not validated.

- A path through a choice element and then an element its types share, such
  as `extension.value.id`, infers one array type (`string[]`). It inferred a
  union with one equal member per choice type.

- Multi-item collection equality (`=`, `!=`) returns `false` (or `true`) when
  any item pair is `false`, even after an empty pair (FHIRPath 3.0.0 `= (Equals)`).
- Decimal equivalence (`~`, `!~`) ignores trailing zeroes in determining
  precision (including numbers inside complex values), quantity equivalence
  converts to the least granular unit before comparing (converting into the
  less precise operand's unit on equal-granularity offset pairs such as
  `K`/`Cel` and `[degR]`/`[degF]`), and multi-item `~` uses bipartite matching
  so comparisons stay order-independent even when item equivalence is
  non-transitive (e.g., `(2 | 1.6) ~ (2.0 | 1.5)`).
- `round()` with an empty precision argument (`1.5.round({})`) returns empty
  per FHIRPath 3.0.0 empty-propagation rules instead of throwing a type error.
- UCUM units `Hz` (prefixable) and `[degR]` are recognized, and unit factors
  are represented as exact rational fractions so inverse units such as `/min`,
  `/h`, and `/d` convert, and compare and deduplicate exactly, against `/s` and
  `Hz` (e.g., `60 '/min' = 1 'Hz'`, `3600 '/h' = 1 'Hz'`,
  `(60 '/min' | 1 'Hz').count() = 1`).
- A FHIR Quantity with a non-string `code` is no longer coerced as a valid
  quantity from its `unit` text.
- A dateTime or instant written with a `+00:00` or `-00:00` offset keeps that
  text. `evaluate()`, `toString()`, and DTO columns returned it with `Z`
  ([#161](https://github.com/vintasoftware/fhirpath-ts/issues/161)). The value
  compares as before.
- `=`, `~`, and the functions that deduplicate with them compare a value built
  by host code the same way from either side. An object with a property that
  holds `undefined` compares as if the property were absent, as
  `JSON.stringify` writes it, so `{ gender: undefined }` equals `{}`; it equaled
  `{ active: true }` on the left of `=` and not on the right. An array with a
  hole compares the hole as an `undefined` item; the hole was skipped on the
  left only. See
  [Equality and primitive extensions](docs/conformance.md#equality-and-primitive-extensions).
- A project with `declaration: true` can export a DTO, a view, a view with a
  `base`, a registered engine, a compiled expression, or a result without a type
  annotation. Each failed with TS2742 ("cannot be named without a reference
  to"). `fhirpath-ts/r4` exports the R4 interfaces, such as `HumanName`, that
  these declarations name, and `fhirpath-ts` exports `BaseFields`,
  `LenientResource`, `MergeContextMaps`, and `MergeFhirpathTypeContexts`
  ([#159](https://github.com/vintasoftware/fhirpath-ts/issues/159)).
- Unary `-` and `+` convert a FHIR `Quantity`, and its subtypes such as `Age`,
  as the binary operators do: `-Observation.value` gives `-185 'kg'`, where it
  threw. The analyzer and the TypeScript inference type the result as a
  `System.Quantity`
  ([#178](https://github.com/vintasoftware/fhirpath-ts/issues/178)).
- `SubstanceSpecification.code`, a backbone element, is no longer read as a
  FHIR `code`. `=`, `~`, and `distinct()` compare it by its children, where `=`
  was false and `~` threw a `TypeError`, and the analyzer reports string
  functions on it
  ([#170](https://github.com/vintasoftware/fhirpath-ts/issues/170)).
- **Breaking:** a function with a declared input type checks a backbone element
  by the element's full type name, such as `Patient.contact`, and a call that no
  declaration accepts throws, as on other types. It accepted any backbone
  element: a column of an `Observation` DTO ran on `Observation.component`, and
  of two same-name columns for `HumanName` and `Patient.contact`,
  `contact.label()` ran the one registered first.
- The analyzer and strict evaluation accept a resource type name that filters
  an abstract focus, and check the rest of the path on that type:
  `contained.where(Medication.code.exists())` and
  `Bundle.entry.resource.select(Patient.name)` reported `unknown-element`
  ([#152](https://github.com/vintasoftware/fhirpath-ts/issues/152)).
- A registered DTO column may call a column of the same name on another type,
  such as a `Patient` DTO's `label` that reads `name.label()`. Called as a
  function, it threw "calls itself"
  ([#174](https://github.com/vintasoftware/fhirpath-ts/issues/174)). A
  function that does call itself, directly or through others, still throws.
- A precompiled column throws where the engine does when the step that throws
  comes before an `ofType()` that no item can match, or before `.$this` or
  `.$index`. On a Patient with two family names,
  `name.family.single().ofType(integer)` returned empty.
- `analyzeDto()`, `fhirpath-check`, the other analyzer entry points, and strict
  evaluation report a call to an expression-defined function or DTO column that
  always calls itself, with the new code `recursive-call`
  ([#175](https://github.com/vintasoftware/fhirpath-ts/issues/175)). The checker
  accepted such a call, which throws on every row. It still accepts recursion
  it cannot prove, such as one inside `iif()`
  ([limits](docs/static-checking.md#public-analyzer)).
- The analyzer warns `always-empty` for `ofType()`, `as()`, and `as` with a FHIR
  primitive that the focus only specializes: `Patient.gender.ofType(string)` is
  empty, because `gender` is a `code`
  ([why](docs/conformance.md#deviations-from-the-specification)). TypeScript infers
  `unknown[]` for it, where it inferred `string[]`.
- `tsc` with `declaration: true` no longer runs out of memory on an exported
  function that returns a class extending a DTO or view base. It reports TS4094,
  which a return type fixes: `ViewBaseClass` for a view
  ([example](docs/api.md#inheritance-and-shared-columns)), `DtoBaseClass` for a
  DTO.

- Strict evaluation, `analyzeExpression()`, and `fhirpath-check` check a called
  DTO column's body with the functions the column runs: those of the engine its
  class was defined on. A per-call function of the same name, or in
  `fhirpath-check` one of another engine, took their place, so a valid call could
  be refused and a wrong one accepted. `fhirpath-check` may now report a call it
  used to pass ([#188](https://github.com/vintasoftware/fhirpath-ts/issues/188)).
- The checkers no longer warn `always-empty` for `ofType()` in a DTO column body
  on a type the engine runs the column on. A column of an `integer` DTO also runs
  on a decimal, and one of a `string` DTO on a `uri` or a computed string, so
  `$this.ofType(decimal)` and `$this.ofType(uri)` pass there
  ([#171](https://github.com/vintasoftware/fhirpath-ts/issues/171)). A column body
  is analyzed as any type of its root's value kind, and a call to the column
  from the type it is called on. A message about such a root reads
  `FHIR.string or another String type`.

## 0.7.0 - 2026-12-18

`parseFhirJson()` reads FHIR JSON decimals as written, and a FHIR `Quantity`
converts, prints, and compares as FHIR defines it. One fix is breaking: a
Quantity with a `comparator` no longer reads as its bare value, so using it in
a comparison or arithmetic throws.

### Added

- `parseFhirJson(text)` parses FHIR JSON as `JSON.parse` does and keeps the
  text of each number, so a decimal reads as written: `1.50` keeps its
  precision, `toString()` gives `'1.50'`, the boundaries are `1.495` and
  `1.505`, and a Quantity goes into an x-fhir-query as `1.50|...`. The result
  is the same plain JSON. See
  [Reading FHIR JSON text](docs/api.md#reading-fhir-json-text).

### Fixed

- **Breaking:** a FHIR `Quantity` with a `comparator`, such as `<5 'mg'`, no
  longer reads as its bare value: `Observation.value = 5 'mg'` was true. FHIR
  marks `comparator` as a modifier, so using the Quantity in a comparison,
  arithmetic, a math or aggregate function, `toQuantity()`, `toString()`, or
  their `convertsTo` forms throws `FhirPathRuntimeError`, whatever its
  `system`; fhirpath.js throws only for one with a UCUM code. Its elements
  still read, and `distinct()`, `union()`, `in`, the other membership
  functions, and the answer matching of `weight()` compare it by its JSON, a
  deliberate difference from the `=` FHIRPath defines them through, so tree
  walks such as `descendants()` work on data that holds one. An x-fhir-query
  refuses it, where it wrote the value without the comparator.
- With a model, a decimal element holding a value that no Decimal can hold,
  such as the `Infinity` that `JSON.parse` reads for `1e999`, `NaN`, or text,
  no longer crashes with a raw `TypeError` such as
  `left.value.add is not a function`. It reads as an opaque value, as such a
  number already does without a model: arithmetic and comparison throw
  `FhirPathTypeError`, `= 1` is false, and `is decimal` is false.
- `toString()` and `convertsToString()` convert a FHIR `Quantity`, and its
  subtypes such as `Age`, as they convert a System Quantity: with a model,
  `Observation.value.toString()` on a `valueQuantity` gives `1.5 'kg'`, where
  it gave empty. A UCUM time code that FHIR's FHIRPath page maps to a
  calendar unit (`a`, `mo`, `d`, `h`, `min`, `s`; "Use of FHIR Quantity")
  reads as a calendar duration and prints as one, as `(4 days).toString()`
  does in FHIRPath 3.0.0: a Quantity of 4 with code `d` gives `4 days`, and
  one of 1 with code `a` gives `1 year`, so the text reads back as the same
  duration. The static analyzer already accepted `toString()` on a Quantity.
- A FHIR Quantity with UCUM code `wk` or `ms` stays a UCUM quantity, as FHIR's
  map has neither code: it prints as `4 'wk'`, arithmetic results keep the
  UCUM unit, and multiplying it by a quantity with a unit gives a UCUM result,
  such as `8 'wk.g'`, where it gave empty. It read as the calendar duration
  `4 weeks`; its value and comparisons do not change.
- `toString()` writes a calendar duration's word for its value, singular only
  for 1 and -1: `(1 day + 1 day).toString()` gives `2 days`,
  `(4 days / 4).toString()` gives `1 day`, and `(1 day - 2 days).toString()`
  gives `-1 day`, where they gave `2 day`, `1 days`, and `-1 days`. An arithmetic result kept the word of an operand, so a FHIR
  Quantity of 4 with code `d` times 2 printed `8 day`.
- Date and time arithmetic whose result lies past the JavaScript `Date` range,
  such as `@2020-01-01 + 100000000 days`, is empty, as any result outside the
  years 0001 to 9999 already was. It threw
  `Date/time arithmetic produced an invalid value`.

## 0.6.1 - 2026-11-06

The source checkers (ESLint rule, `fhirpath-check`, playground) read the
options of analyzer calls and the `functions` option of engine calls, so names
declared there are no longer reported as unknown. See **Changed** for the
cases where a lint run can report more.

### Fixed

- The ESLint rule, the `fhirpath-check` source pass, and the playground read
  the literal `variables`, `env`, `envTypes`, `vars`, and `varTypes` options
  of `analyzeExpression()` calls, so a name declared there is no longer
  reported as `unknown-variable` (#148). They also check
  `analyzeExpressionDetailed()` calls the same way.
- The same checkers read the `functions` option of analyzer and engine calls:
  a function named there is no longer reported as `unknown-function`, and
  options that may hold functions the source cannot name, such as a
  `functions` variable or a spread, report no unknown function and do not
  apply the engine's function declarations.

### Changed

- An `analyzeExpression()` call with an `inputType` option now reports an
  undeclared `%variable` from source, as the call does at runtime. Before,
  the `inputType` silenced it. Literals in `analyzeExpressionDetailed()`
  calls are now checked, so a lint run can report more.

## 0.6.0 - 2026-11-05

This release adds what SDC hosts such as sdc-extractor-ts and Smart Forms
needed to write themselves: x-fhir-query substitution, analysis with the `env`
and `vars` an expression is evaluated with, `safeErrorMessage()` for errors
caught around an evaluation, and asynchronous evaluation on an engine
(`r4.evaluateTypedAsync()`). It adds API only; see **Changed** for the
one case where existing analyzer calls report more.

### Added

- x-fhir-query: `compileXFhirQuery(query)` parses the FHIRPath expressions
  embedded in `{{ }}` of a FHIR search string. Its `substitute(results)` puts
  each expression's typed results into the query as their search forms
  (`system|code` for a Coding, a comma list for several results, each value
  search-escaped and percent-encoded), and `evaluate()` and `evaluateAsync()`
  evaluate them on an input first; `evaluateAsync()` rejects with the first
  failure in query order. `r4.evaluateXFhirQuery(query, input, options)` does
  it in one call. A result with no search form throws a `FhirPathTypeError`
  that names its type only. See [x-fhir-query](docs/api.md#x-fhir-query) and
  [ADR 0006](docs/adr/0006-x-fhir-query-refuses-values-without-a-search-form.md).
- The analyzer takes the `env`, `envTypes`, `vars`, and `varTypes` an
  expression is evaluated with, and declares each variable from them: a typed
  value from its type, never its content, JSON from its `resourceType`, and a
  `vars` expression from its inferred result. Explicit `variables` still win.
  Strict evaluation derives its variables the same way. See
  [Public analyzer](docs/static-checking.md#public-analyzer).
- `safeErrorMessage(error)` gives an error's message when it is a
  `FhirPathError`, whose messages never repeat data values, and only the
  error's name otherwise. See
  [What throws errors](docs/api.md#what-throws-errors-and-what-doesnt).
- `FhirPathSyntaxError` takes `ErrorOptions` as its third argument, for a
  `cause`.
- `engine.evaluateTypedAsync(expression, input, options)`, such as
  `r4.evaluateTypedAsync()`: `evaluateTyped()` with terminology and reference
  services, on the engine's model and defaults, so a host no longer compiles
  the expression and passes `model` itself. See
  [Asynchronous services](docs/api.md#asynchronous-services).

### Changed

- An analyzer call that passed `env` or `vars` through a spread of evaluation
  options had them ignored; they now declare their variables, so navigation
  from those variables is checked and can report `unknown-element`.
  `analyzeDto()` and `analyzeEngineDtos()` do not take them: a DTO's `env` and
  `vars` come from its engine.

## 0.5.0 - 2026-11-04

This release brings the FHIRPath 3.0.0 additions (instance selectors,
`repeatAll()`, `duration()` and `difference()`, formatted date parsing,
`pathname()`) and the 3.0.0 math, sort, and equality rules; asynchronous
terminology and reference resolution, with Medplum providers; SDC scoring and
typed element contexts; and typed engine inputs for declared roots. Many
changes are breaking: see **Changed**. The largest are that `evaluate()` reads
a Bundle as one resource, a primitive with only extensions gives no item,
Integer overflow is empty, and the `typescript` peer starts at 5.4.

### Added

- FHIRPath 3.0.0 functions and arguments:
  - `matches()`, `matchesFull()`, and `replaceMatches()` take an optional
    `flags` argument: `i` ignores case and `m` makes `^` and `$` match at line
    breaks. Any other flag is an error, which the analyzer reports for a
    literal ([#111](https://github.com/vintasoftware/fhirpath-ts/issues/111)).
    A custom `EvaluateOptions.regex` engine now also receives the `i` and `m`
    flags.
  - `repeatAll(projection)` is `repeat()` without the duplicate check. It
    fails after 10,000 items, as `repeat()` does, so a projection that keeps
    returning a value, such as `'abc'.repeatAll(replace('a', 'A'))`, stops
    with an error ([#112](https://github.com/vintasoftware/fhirpath-ts/issues/112)).
  - `duration(value, precision)` counts whole calendar periods and
    `difference(value, precision)` counts period boundaries (weeks start on
    Sunday) between two Dates, DateTimes, or Times. A precision the operand
    types do not allow, such as `'hour'` between two Dates, is an error, which
    the analyzer reports for a literal
    ([#113](https://github.com/vintasoftware/fhirpath-ts/issues/113)).
  - `toDate()`, `toDateTime()`, `convertsToDate()`, and `convertsToDateTime()`
    take an optional `format` for a String input, such as
    `'01/15/2025'.toDate('MM/dd/yyyy')`. Every code the spec requires is
    supported, plus `yy`, `M`, `d`, `h`, `H`, `m`, `s`, English month names
    (`MMM`, `MMMM`), and `z` for an IANA time zone id such as
    `America/Los_Angeles`, which takes the zone's offset at that date and
    time. A format the conversion cannot use is an error
    ([#114](https://github.com/vintasoftware/fhirpath-ts/issues/114)).
  - `pathname([short])` returns the path of each input item inside the input
    resource, such as `Observation.component[0].code[0].coding[0]`. Computed
    values have no path
    ([#115](https://github.com/vintasoftware/fhirpath-ts/issues/115)).
  - Instance selectors build FHIR values:
    `Coding { system: 'http://loinc.org', code: '8480-6' }`, and `Period {:}`
    for a value with no elements. The model checks the type, element names,
    value types, and whether an element repeats, at runtime and in the static
    checkers, and each primitive value against its FHIR type's pattern (a
    literal one statically). `ModelProvider.valuePattern()` supplies the
    patterns. A choice element takes the key of its value's type, so
    `Observation { value: 5 'mg' }` sets `valueQuantity`. Type inference
    gives a selector `unknown[]`, since the runtime does not check a built
    value's codes against their required bindings, and the rest of the
    expression stays typed
    ([#116](https://github.com/vintasoftware/fhirpath-ts/issues/116)).
  - `BackboneElement { ... }` (or `Element { ... }`) written as the value of a
    backbone element builds it, as in
    `Observation { component: BackboneElement { code: CodeableConcept { text: 'x' } } }`
    ([#132](https://github.com/vintasoftware/fhirpath-ts/issues/132)).
  - The static checkers warn (`missing-element`) for a required element a
    selector leaves out; the runtime builds the partial value, as the spec
    allows. `ElementInfo.isRequired` marks those elements
    ([#124](https://github.com/vintasoftware/fhirpath-ts/issues/124)).
  - `combine(other, preserveOrder)` and `encode('ascii')`. `combine()` keeps
    its sources' order with or without `preserveOrder`, as `union()` does
    ([#117](https://github.com/vintasoftware/fhirpath-ts/issues/117)).
  - `sort()` keys take an `asc` or `desc` qualifier, as in
    `Patient.name.sort(family desc, given.first())`. `asc` and `desc` stay
    ordinary element names elsewhere. The `-key` form still sorts descending
    ([#127](https://github.com/vintasoftware/fhirpath-ts/issues/127)).
- Asynchronous services
  ([Asynchronous services](docs/api.md#asynchronous-services)):
  - `evaluateAsync()`, and `evaluateAsync()` and `evaluateTypedAsync()` on
    `compile()`, take `AsyncEvaluateOptions`: `EvaluateOptions` plus
    `terminology` and `resolver`. Engine methods and sync calls stay
    synchronous, and a sync call given either option throws.
  - `options.terminology`, a `TerminologyProvider`, serves `memberOf()`,
    `subsumes()`, `subsumedBy()`, `%terminologies`, and `weight()` lookups.
    Answers are cached per evaluation, and independent requests start
    together. A function that needs a provider under `evaluate()` throws
    `FhirPathAsyncRequiredError`.
  - `options.resolver`, a `ReferenceResolver`, lets `resolve()` read external
    references. Contained and Bundle references resolve locally first, and
    the resolver receives the reference with the server base of the resource
    that holds it; see [External references](docs/api.md#external-references).
  - `fhirpath-ts/medplum`: `medplumTerminology(client)` and
    `medplumResolver(client)` over an authenticated `MedplumClient`, and
    `fhirClient(baseUrl, headers)` for the same shape over `fetch`. The
    resolver sends only a literal `Type/id` read on the client's own base;
    see [Medplum](docs/api.md#medplum).
- The SDC `weight()` scores questionnaire answers with a model. It reads
  `itemWeight` and R4 `ordinalValue` extensions on an answer or its value,
  then the matching `answerOption` in `%questionnaire`, then the item's
  `answerValueSet` (contained, or expanded through the terminology provider),
  then the Coding's CodeSystem (contained, or through `$lookup`), so
  `item.answer.value.weight().sum()` totals a QuestionnaireResponse. A listing
  that names the Coding's version wins; a Coding without a version takes only
  a weight its listings agree on. A bare `code` element scores through the
  CodeSystem of its required binding. A lookup that cannot be answered throws,
  so a total is never silently lowered. `ordinal()` is the same function; see
  [Score questionnaire answers](README.md#score-questionnaire-answers).
- `project()` and DTO `from()` take `onRowError` for an array or a Bundle. It
  receives a `ProjectionRowError` (row `index`, `total`, `column`, `cause`,
  and a non-enumerable `subject`) and returns `'skip'` to drop the row or
  `'stop'` to throw; see [Row errors](docs/api.md#row-errors)
  ([#42](https://github.com/vintasoftware/fhirpath-ts/issues/42)).
- UCUM special units
  ([#8](https://github.com/vintasoftware/fhirpath-ts/issues/8)): Celsius,
  Fahrenheit, and Réaumur convert with their offsets
  (`23 'Cel' = 73.4 '[degF]'`), and the 22 special units take prefixes as
  UCUM allows (`dB`, `mCel`).
  `N`, `Pa`, and `m[Hg]` are defined, so `mm[Hg]` converts to `kPa`.
- `engine.compile(expression, type)` declares the type a relative expression
  runs against, as the package-root `compile(expression, type)` does. The input
  must be that type or an array of it, the result is inferred against it, and
  the static checkers analyze the expression against it
  ([#79](https://github.com/vintasoftware/fhirpath-ts/issues/79)).
- `new CompiledExpression(expression, type)` declares the type for engine
  methods, strict evaluation, and the static checkers. Its own `evaluate()`
  does not check the input, so prefer `compile(expression, type)`.
  `CompiledExpression.inputType` holds the declared type, and the static
  checkers analyze `new CompiledExpression('...')` calls.
- Typed element contexts
  ([#119](https://github.com/vintasoftware/fhirpath-ts/issues/119)):
  - `evaluate()`, `first()`, `test()`, `evaluateTyped()`, and their compiled
    and async forms take `evaluateTyped()` results as input and run at those
    elements. `%resource` is the nearest resource in the input's ancestry, so a
    Bundle entry's resource; `%rootResource` is the container of a contained
    one. An `env` value still overrides both.
  - `engine.toTyped(value, type, { in: resource })` types a JSON value found
    inside its resource, keeping its ancestry. Without `in`, the value has no
    owning resource and `%resource` throws when read.
  - A declared root (`compile(expression, type)`) checks typed input against
    its type.
  - `fhirpath-ts/sdc`: `sdcScope(engine, questionnaire)` gives SDC's
    `%questionnaire` and `%qitem` for a context, and walks a
    QuestionnaireResponse's item contexts in SDC order.
- APIs that SDC hosts such as template extraction need:
  - `env` binds typed values as they are, so they keep their types and
    ancestry. `env: { context: item }` sets `%context` apart from the input,
    where `$this` and relative paths start, as fhirpath.js's environment
    variables do. `%resource` and `%rootResource` still follow the input
    unless `env` sets them; see
    [`%context` apart from the input](docs/api.md#context-apart-from-the-input).
  - `syncWhenPossible: true` on `evaluateAsync()` and `evaluateTypedAsync()`
    returns the result itself when no service answered any part of the
    evaluation, and a Promise when one did, an external `resolve()` included,
    as fhirpath.js's `async: true` does.
  - `RESERVED_VARIABLE_NAMES` lists the names `vars` and `defineVariable()`
    cannot take.
  - The analyzer's `inputType` takes several types, for an input of one of
    them: an element on any one of them is enough.
  - `fhirpath-ts/analyzer` exports `ANALYZER_CHECK_CODES`, the
    `AnalyzerCheckCode` type, and `DATA_INDEPENDENT_ERROR_CODES`: the codes
    of errors that are wrong whatever the data, such as an unknown element or
    a wrong argument count, for a host that refuses only expressions that
    cannot work on any data; see
    [Diagnostic codes](docs/static-checking.md#diagnostic-codes).
  - `ModelProvider.subtypesOf()`, optional, lists the types that derive from
    a type; the R4 model has it.
  - `engine.toFhirJson(value, type)` writes a typed value as the FHIR JSON of
    an element of `type`, the reverse of `toTyped()`: it checks the type, the
    format and calendar day, and integer ranges, gives a FHIRPath Quantity a
    UCUM code, copies complex values, and throws a `FhirPathTypeError` that
    names types only. `engine.jsonElement(type, key)` finds the element a JSON
    property is, `effectiveDateTime` included; see
    [`toFhirJson()` and `jsonElement()`](docs/api.md#tofhirjson-and-jsonelement).
- The analyzer reads type guards. In `A implies B`, `A and B`, and
  `iif(A, B, ...)`, it checks `B` on the focus types for which `A` is true; in
  `A or B` and `iif(A, ..., B)`, on the types for which `A` is false. `A` is a
  type test on the focus (`$this is T`, `$this.is(T)`, `is(T)`), its `not()`,
  or an `and`/`or` of such tests, and it answers as the runtime `is` does, so
  a FHIR `string` is not a `System.String`. See
  [Public analyzer](docs/static-checking.md#public-analyzer).

### Changed

- **Breaking:** `evaluate()`, `first()`, `project()`, their async forms, and
  custom function `input` and arguments give no item for a FHIR primitive with
  only an `id` or extensions, such as `_birthDate` without `birthDate`. They
  gave `undefined`, which the inferred result types did not allow and which
  looked like a missing element after `JSON.stringify` or a truthiness test.
  `count()` and `hasValue()` still see the element, and `evaluateTyped()`
  returns it ([#26](https://github.com/vintasoftware/fhirpath-ts/issues/26)).
- **Breaking:** a declared root other than a resource, such as
  `compile('given', 'HumanName')` or `compile(expr, 'QuestionnaireResponse.item')`,
  takes typed values only, in TypeScript and, on an engine with a model, at runtime. Type JSON with
  `toTyped(value, type, { in: resource })`. JSON there has no owning resource,
  and it read a choice element such as `answer.value` as empty.
- With a declared backbone root such as `QuestionnaireResponse.item`, the type
  layer and analyzer type `%resource` as the resource the path starts with and
  `%rootResource` as unknown, matching the typed-input runtime. A datatype root
  types neither. They were typed as the root itself.
- `pathname()` paths start at `%rootResource`, as the FHIRPath STU text defines
  them. This changes nothing for JSON input.

- **Breaking:** `sort()` puts an empty key before every value, as FHIRPath
  3.0.0 says, so it comes first ascending and last descending. It came last
  ascending. `$index` inside a `sort()` key is an error even inside another
  iteration function, which the analyzer reports, and the analyzer requires
  each key to be a single value ([#127](https://github.com/vintasoftware/fhirpath-ts/issues/127)).
- **Breaking:** the optional `typescript` peer range is `>=5.4.0 <7.0.0`
  (was `>=5.0.0`). The published declarations use `NoInfer`, which TypeScript
  5.4 added, and TypeScript 5.0 already failed to check them with
  `skipLibCheck: false`. `pnpm check:package` now type-checks a consumer and
  runs the CLI with TypeScript 5.4 as well as the lockfile version.
- **Breaking:** `evaluate()`, `first()`, `test()`, and `evaluateTyped()` read a
  Bundle as one resource, as FHIRPath does. Before, they ran an expression
  against the Bundle's entry resources unless it started at `Bundle`, and threw
  an ambiguity error when it started at a Bundle element such as `type` or
  `entry`. Read the entries with a path, as in
  `r4.evaluate('Bundle.entry.resource.ofType(Patient).name', searchset)` for
  `r4.evaluate('Patient.name', searchset)`, or pass the entry resources as an
  array. A Bundle passed with an expression that starts at another resource
  type is now a compile error. `filter()`, `project()`, `checkConstraints()`,
  and DTO `from()` still read a Bundle as its entries. The stateless
  `evaluate()` and `compile().evaluate()` already read a Bundle as one
  resource, so both forms now agree.
- **Breaking:** `test()`, `evaluateTyped()`, and `filter()` type their input
  as `evaluate()` does, and so do `test()` and `evaluateTyped()` of
  `engine.compile(expression)` and `evaluateTyped()` of `compile(expression)`.
  Before, they took any input. `filter()` checks each array item and returns
  the item type. `r4.filter(resources, 'Patient.active')` with
  `resources: (Patient | Condition)[]` now fails to compile.
- **Breaking:** engine methods type a compiled expression's declared type,
  which they ignored before. An expression from `compile(expression, type)`,
  `fhirpath(expression, type)`, `new CompiledExpression(expression, type)`, or
  the `expression` of `engine.compile(expression, type)` takes that type or an
  array of it in `evaluate()`, `first()`, `test()`, and `evaluateTyped()`, and
  an array of it or a Bundle whose entries are that type in `filter()`.
  `evaluate()` and `first()` infer the result against it.
  `r4.evaluate(compile('clinicalStatus', 'Condition'), patient)` and
  `r4.test(patient, compile('clinicalStatus.exists()', 'Condition'))` now fail
  to compile, as does an `unknown` input. Parsed JSON typed `any` still
  passes.
- **Breaking:** strict evaluation analyzes a compiled expression that declares
  its type against that type, as `fhirpath-check` and the ESLint rule do. The
  input still gives the cardinality.
  `r4.evaluate(compile('givenn', 'HumanName'), name, { strict: true })` returned
  `[]` and now throws `FhirPathTypeError`. The declared type is not checked
  against the data; see
  [Type name or declared root](docs/api.md#type-name-or-declared-root).
- `fhirpath-check` checks a relative expression in an engine call against the
  input argument's `resourceType`: `fp.first('clinicalStatus', condition)`
  with `condition: Condition` is checked against `Condition`, and a Bundle
  passed to `evaluate()`, `first()`, or `test()` against `Bundle`. A path the
  CLI cannot type is reported as `[warning:unchecked-navigation]`, so
  `--strict` fails on it
  ([#78](https://github.com/vintasoftware/fhirpath-ts/issues/78)).
- `fhirpath-check` reads the root of `analyzeExpression(expr, { inputType })`
  from its literal `inputType` option.
- `fhirpath-check` leaves out a method call that TypeScript resolves only to
  another package or to the default library, such as
  `page.evaluate('document.title')`.
- A backslash that starts no escape in a string literal or delimited
  identifier is dropped, as FHIRPath 3.0.0 says: `'\p'` is `'p'` and
  `'\u005'` is `'u005'`. These were syntax errors. A literal that ends in
  `\'` with no later quote, such as `'\'`, ends there
  ([#129](https://github.com/vintasoftware/fhirpath-ts/issues/129)).
- **Breaking:** `comparable()` is true exactly when `=` and `<` on the two quantities give
  an answer, as FHIRPath 3.0.0 defines it: `1 year.comparable(1 'a')` and
  `1 year.comparable(1 second)` are false. An operand that is not a Quantity
  or a number gives empty instead of an error, and the analyzer accepts
  `1.comparable(2)`
  ([#125](https://github.com/vintasoftware/fhirpath-ts/issues/125)).
- **Breaking:** `=` on complex values compares element `id`s, since equality compares every
  child element. `~` still ignores them. Two Codings that differ only in their
  `id` are no longer `=`, so `distinct()`, `|`, `union()`, `intersect()`,
  `exclude()`, and `repeat()` keep both. `weight()` matches a non-Coding
  answer, such as a `valueReference`, to an answer option by `=`, so an `id`
  that differs stops the match
  ([#131](https://github.com/vintasoftware/fhirpath-ts/issues/131)).
- **Breaking:** math follows FHIRPath 3.0.0
  ([#134](https://github.com/vintasoftware/fhirpath-ts/issues/134)):
  - Integer (32-bit) and Long (64-bit) arithmetic that overflows is empty, as
    is negating the smallest value. `2147483647 + 1` returned the Long
    `2147483648`; write `2147483647L + 1` for a Long result. A minus sign
    directly before a number literal is part of the literal, so
    `-2147483648` is an Integer; `-(2147483648)` negates the Long. `ceiling()`, `floor()`, `truncate()`, and
    `abs()` results outside the Integer range are empty too.
    Without a model, a whole JSON number outside the Integer range, such as
    `3000000000`, reads as a Decimal, and `'3000000000'.toInteger()` is
    empty.
  - `power()` always returns a Decimal: `2.power(3)` is `8` as a Decimal.
  - `log()` is an error for an input or a base of zero or less, which
    returned empty or `0`.
  - `sum()`, `min()`, `max()`, and `avg()` are an error unless every item has
    the same type, counting a FHIR primitive as its System type and any FHIR
    Quantity, such as `Age`, as a Quantity. `(1 | 2.0).sum()` returned `3.0`.
  - `min()` and `max()` return the smallest or largest item itself, with its
    type and unit: `(1 'm' | 50 'cm').max()` is `1 'm'`, which was `100 'cm'`.
    When two items have no order, such as dates of different precision, the
    result is empty, as `<` is.

- **Breaking:** `terminologies` is a reserved variable name without a
  terminology provider too: `vars` and `defineVariable()` refuse it.
- **Breaking:** string functions count Unicode characters, as FHIRPath 3.0.0
  says: `length()`, `indexOf()`, `lastIndexOf()`, `substring()`, `toChars()`,
  and `replace('', ...)` count `'🔥'` as one character, which was two. An
  unpaired surrogate escape such as `'\uD800'` is a syntax error. String
  indexing (`'a🔥b'[0]`) is unchanged.
- **Breaking:** a Date plus or minus an hour, minute, second, or millisecond
  quantity is an error, as FHIRPath 3.0.0 says: `@1973-12-25 + 1 hour` and
  `Patient.birthDate + 1 hour` throw.
- **Breaking:** quantity `+`, `-`, `*`, `/`, and `sum()` give empty for UCUM
  special units: temperatures (`1 'Cel' + 1 'Cel'`) and the non-ratio units
  such as the bel, neper, and pH. `K` stays a ratio unit. Because units are
  UCUM codes, `kB` is a kilobel; write data sizes as `kBy`.
- `~` on quantities rounds to the less precise operand in either order:
  `4040 'mg' ~ 4 'g'` is true, as `4 'g' ~ 4040 'mg'` was.
- A UCUM annotation is unity when it is its own term (`{tablet}`,
  `mg/{tablet}`) and is dropped after a symbol (`mg{dose}`), so
  `(5 'mg/{tablet}').toQuantity('mg')` converts.
- `repeat()` fails after 10,000 items, so a projection that never stops
  returning new values, such as `1.repeat($this + 1)`, ends with an error.
  Deduplication in `repeat()`, `distinct()`, `|`, `union()`, and the other set
  functions is indexed: collecting 10,000 items took 13.7 s and now takes
  under 70 ms.
- `as` (operator and function) also matches a FHIR primitive that has a value
  and converts to the requested System type, as the R4 FHIRPath page allows:
  `Observation.value.as(System.String)` returns a FHIR `string`. `is()` and
  `ofType()` still compare FHIR types.
- Engine error messages no longer repeat values read from the data, such as a
  code, a version, a string, or a free-text unit, so a host can log or forward
  them; see
  [What throws errors](docs/api.md#what-throws-errors-and-what-doesnt).
- An element that only a subtype of the input type has, such as `name` on
  `Bundle.entry.resource`, is a `subtype-element` error with an `ofType()`
  hint, not `unknown-element`: the data may hold such a subtype.
- **Breaking (types):** `AnalyzerDiagnostic.code` is an
  `AnalyzerCheckCode`, not a `string`.
- `and`, `or`, `implies`, and `xor` skip the right operand when the left one
  decides the result: `false and x`, `true or x`, `false implies x`, and
  `{} xor x`. A right operand that would fail, such as the `substring()` in
  `$this is Observation implies $this.substring(1).exists()` on a Patient, no
  longer throws, and a `trace()` in it no longer logs. Results do not change
  otherwise.
- **Breaking:** the analyzer reports `operand-type` for `toString()` on a
  value that never converts to a string, such as a `Period` or a
  `HumanName`. Strict evaluation, the ESLint rule, and `fhirpath-check` now
  refuse `Patient.name.first().toString()`, which returns empty.
- **Breaking (types):** `evaluateAsync()` and `evaluateTypedAsync()` given
  options typed as `AsyncEvaluateOptions`, which may set `syncWhenPossible`,
  return the result or a Promise of it. Options without `syncWhenPossible`, or
  typed `PromisedAsyncOptions`, still give a Promise.

### Fixed

- The analyzer's `datatype-root` message said a path such as
  `HumanName.family` always evaluates to empty. It is empty on JSON input
  only; typed `HumanName` input matches it.
- Type inference typed `%context`, `%resource`, and `%rootResource` from the
  input when `env` replaced them, so `%context.name` on a Patient input with a
  Questionnaire in `env.context` inferred `HumanName[]`. It now types them from
  the `env` value.
- Strict evaluation and the analyzer read a typed `vars` value of a backbone
  type, such as `FHIR.QuestionnaireResponse.item`, as that type. They read it
  as untyped.
- Type inference gives an integer literal of ten or more digits, such as
  `2147483648`, `unknown[]` instead of `number[]`. The runtime reads one
  outside the 32-bit Integer range as a Long (`bigint`) or a Decimal.
- Arithmetic operators, unary minus, the math functions, and `sum()`,
  `avg()`, `min()`, and `max()` give empty for a primitive that has
  extensions and no value, as the comparison operators do. Most of them threw
  a raw `TypeError`.
- `as(Quantity)` and `ofType(Quantity)` return FHIR subtypes of Quantity,
  such as an `Age`, as `is(Quantity)` accepts them. They returned empty
  ([#130](https://github.com/vintasoftware/fhirpath-ts/issues/130)).
- `ceiling()`, `floor()`, `round()`, and `truncate()` accept a Quantity and
  keep its unit, as FHIRPath 3.0.0 allows: `(1.5 'mg').ceiling()` is `2 'mg'`
  ([#134](https://github.com/vintasoftware/fhirpath-ts/issues/134)). The
  analyzer and type-level inference type these functions and `avg()` as a
  Quantity for a Quantity input; `avg()` of quantities was typed as a Decimal.
- `min()` and `max()` accept Date, DateTime, Time, and String items, compared
  as the comparison operators compare
  ([#128](https://github.com/vintasoftware/fhirpath-ts/issues/128)). The
  analyzer and type-level inference type the result as the input item, and
  the analyzer reports a Boolean or complex input, which the runtime
  rejects.

- The analyzer no longer reads a lowercase root identifier as a FHIR primitive
  type when the input type is unknown. `code.coding` reported `Element 'coding'
  is not defined on FHIR.code`; the runtime reads `code` as an element.
- `fhirpath-check` no longer reports a compiled expression passed to an engine
  method as skipped. Its `compile()` call is the site that is checked or
  reported ([#79](https://github.com/vintasoftware/fhirpath-ts/issues/79)).
- `engine.evaluate()` and `engine.first()` with a `{ type }` option type the
  input from the expression, as they do without it.
  `r4.evaluate(compile('clinicalStatus.coding.first().code', 'Condition'), condition, { type: 'code' })`
  failed to compile, and a resource-rooted expression such as `'Patient.name'`
  accepted an input of another resource type.
- `skip()` and `take()` return empty for an empty count, such as `skip({})`,
  as `substring()` does for an empty argument. They threw a type error.
- A millisecond quantity added to a time rounds to whole milliseconds, half
  away from zero: `@T12:00:00.000 + 0.5 'ms'` gave the malformed
  `12:00:00.0.5`.
- `unescape('html')` decodes decimal and hexadecimal references such as
  `&#65;` and `&#x42;`.
- `resolve()` resolves a contained reference inside a Bundle entry against that
  entry's resource; it returned empty. A reference from a contained resource
  reaches its siblings and its container, and a resource that `resolve()`
  returns resolves its own references the same way.

## 0.4.0 - 2026-10-07

This release types what a DTO projects. `engine.project(input, Dto)` and the
new `Dto.from(input)` accept only the DTO's input, so the wrong resource type
is a compile error again
([#88](https://github.com/vintasoftware/fhirpath-ts/issues/88)); `required`
columns, `base` DTOs, code and string-literal unions in inference, and
generated interfaces that keep FHIR's required elements come with it. Three
changes are breaking: the DTO input type, the runtime rejection of a
non-resource for a resource root, and the required elements in the generated
interfaces. See [Inputs](docs/api.md#inputs) and
[Medplum types](docs/api.md#medplum-types).

### Added

- Inference returns the code union of a required binding: `Observation.status`
  infers `('registered' | 'preliminary' | ...)[]` instead of `string[]`, in
  engine calls, DTO columns, and declared environment values. An extensible
  binding such as `Reference.type` keeps inferring `string`. Runtime data is
  unchanged.
- Type inference keeps string literal text: `'a' | 'b'`, `iif(c, 'a', 'b')`,
  `combine()`, `union()`, and `coalesce()` over literals infer the literal
  union. A column such as `iif(..., 'asNeeded', 'continuous')` no longer needs
  an `enum` option to type its values.
- The type-level scanner budget rises from 64 tokens and 256 source characters
  to 128 and 512.
- `Dto.from(input, options?)`: a static on every DTO and view class that
  projects on the defining engine, typed like `engine.project()`.
- `base` option for `defineDto()` and `defineView()`: a DTO on a model base type
  such as `Resource` whose columns, `env`, `vars`, and `callerEnv` the class
  inherits (`defineDto('Condition', { base: ResourceDto })`). A DTO takes a DTO
  as base, a view a DTO or a view, and a subclass cannot rebind a name its base
  binds. A DTO on `Resource` or `DomainResource` projects any resource of that
  type, at compile time and at runtime.
- `required: true` column option for DTO and view columns on a path of singular
  element names. The input type gains the path as a required property and the
  field type drops `undefined`. There is no runtime check, and a class with a
  required column refuses a Bundle input, since an entry cannot prove the path;
  read the entries with `ofType()` and narrow them.
- `narrativeSanitizer` option and `domPurifySanitizer()` adapter. With a
  sanitizer set, `htmlChecks()` also returns `false` for a narrative the
  sanitizer would change. DOMPurify is not a dependency; pass your own instance.

### Security

- Fixed `htmlChecks()` accepting `javascript:` links written with numeric
  references that lack a `;`, such as `&#106avascript:`. A browser decodes these
  forms, so the link ran a script.
- Fixed `htmlChecks()` accepting narratives with active content hidden in a
  comment or CDATA section that an HTML parser ends early, such as
  `<!--><script>…</script>-->` or `<![CDATA[><script>…</script>]]>`. Rendered
  as HTML, the script was a live element.

### Changed

- **Breaking:** the generated R4 interfaces require the elements FHIR marks as
  required (minimum cardinality 1) and enumerate every required or extensible
  code binding the bundled definitions can, a superset of what
  `@medplum/fhirtypes` enumerates, so a datatype result such as an `Extension`,
  `Address`, or `Quantity` is assignable to the Medplum type without a cast. A
  value constructed by hand as a generated type now needs its required
  elements. Inputs stay lenient: `FhirpathInput`, the declared-root forms of
  `compile()` and `fhirpath()`, and declared host values are the
  `resourceType` pin plus the resource with every element optional, so
  `r4.evaluate('Observation.status', { resourceType: 'Observation' })` keeps
  compiling. A misspelled property or code is still rejected; a code set that
  names resources, such as `Reference.type`, accepts any string, so a Medplum
  resource is still accepted.
- **Breaking:** `engine.project(input, Dto)` types its input. A DTO or view on a
  resource type accepts `{ resourceType: '<root>' }`, an array of such values,
  or a Bundle; a datatype root accepts any object. An `unknown` input or a
  widened `resourceType: string` is a compile error, so the wrong resource type
  no longer compiles ([#88](https://github.com/vintasoftware/fhirpath-ts/issues/88)).
  `DtoInput<typeof Dto>` names the accepted input.
- **Breaking:** projecting a DTO on a resource root throws `FhirPathTypeError`
  for a value that is not an object or has no `resourceType`. Previously such a
  value projected into a row of defaults.
- The documented recipe for a mixed search Bundle is
  `r4.evaluate('Bundle.entry.resource.ofType(Patient)', bundle)`, which infers
  `Patient[]`; `filter()` on a Bundle returns `unknown[]`, which `project()` no
  longer accepts.
- The README no longer describes a `true` `htmlChecks()` result as free of
  active content. `htmlChecks()` checks the FHIR narrative rules, which are not
  an HTML sanitizer; sanitize narrative before rendering it as HTML.
- `htmlChecks()` requires well-formed XHTML. It now rejects an unclosed `<br>`,
  uppercase element names, attributes without a value or without whitespace
  between them, duplicate attributes, a bare `&`, characters XML does not allow,
  and an `xmlns` other than the XHTML namespace.
- `htmlChecks()` returns `false` for a narrative without non-whitespace text or
  an image, as FHIR invariant `txt-2` requires. `txt-2` uses `htmlChecks()` as
  its expression in R4 and R5.
- `htmlChecks()` checks a string, including a model subtype of `string` such as
  `markdown` or `code`, as the content of a narrative `div`, as the current FHIR
  build specifies (FHIR-56303); an `xhtml` element is still checked
  as the whole `div`. Without a model, `text.div` is a string, so it is now
  checked as `div` content instead of as the whole `div`. It returns an empty
  collection for other item types and for collections, instead of `false` or an
  error. The analyzer no longer reports `singleton-required` for it.

### Fixed

- Fixed `replaceMatches()` to substitute PCRE-style group references such as
  `${day}` and `${1}`, as in the specification's example. A custom `regex`
  engine receives them rewritten to `$<day>` and `$01`.
- `fhirpath-check` no longer crashes with `Cannot read properties of undefined
  (reading 'flags')` on a file with a tuple-typed binding, such as
  `['a', 'b'] as const`.
- `fhirpath-check --dtos` imports the modules an absolute glob pattern matches.
  It joined every match onto the working directory, so none were found.

## 0.3.0 - 2026-09-26

This release replaces the DTO API. DTOs from 0.2.x need to be rewritten; see
[DTOs](docs/api.md#dtos) for the new API.

### Changed

- **Breaking:** DTO columns are class fields initialized with `this.column()` or
  `this.criteria()` instead of decorated properties. Each field's type is
  inferred from its expression, the class `fhirType`, and the DTO's `env`,
  `vars`, and `callerEnv`. A declared field type is checked against the
  inferred type.
- **Breaking:** DTOs and views are defined on an engine with
  `engine.defineDto()` and `engine.defineView()`. `defineDto()` is for DTOs meant
  for registration (columns and methods only). `defineView()` is for projected
  rows, which may also hold getters, plain fields, and `as`/`choices`
  conversions.
- **Breaking:** `engine.register(...dtos)` returns a new engine and leaves the
  original unchanged. Registered columns are typed expression functions in
  engine calls and in the columns of DTOs and views defined on the new engine.
  `register()` accepts only DTOs defined on that engine or on an engine it was
  derived from.
- **Breaking:** DTO `env` moves into the `defineDto()`/`defineView()` options.
  A name in both `env` and `callerEnv`, or a `callerEnv` name the engine's env
  binds, is rejected.
- **Breaking:** DTO `vars` win over per-call vars, matching `env`.
- Column bodies see the engine's env and typed host functions, and always call
  the functions their types were inferred from, whatever per-call options are
  passed.
- `analyzeDto()` and `fhirpath-check` check each DTO against its own engine
  instead of against the merged context of every discovered engine.
- The ESLint rule and the TypeScript site walker read columns in classes that
  extend `<engine>.defineDto/defineView(...)`, including through same-file base
  classes, factory functions, imported engines, and engines derived with
  `register()`.
- DTOs no longer use decorators, so they compile with any TypeScript or
  JavaScript toolchain.

### Added

- Added the `DtoBaseClass`, `ViewBaseClass`, `DtoColumnOptions`, `DtoContext`,
  `DtoFunctions`, `DtoKind`, `RegisteredDtoClass`, `RegisteredOptions`, and
  `EngineDtoContext` types.

### Removed

- **Breaking:** Removed the standalone `defineDto()`, `column`, and `criteria`
  exports; `static env`; the `resourceDtos` engine option; and the `DtoEnv`,
  `DtoInstance`, and `ColumnTypeMismatch` types.

### Fixed

- Fixed type inference returning `never` for an expression that calls a host
  function with no body or result type; it now returns `unknown[]`.
- Fixed `analyzeDto()` reporting false errors when a DTO's env or vars shared a
  name with a typed engine variable.

## 0.2.3 - 2026-09-21

### Fixed

- Fixed ordering comparisons involving FHIR primitives without values to return
  an empty collection.
- Fixed `join()` on an empty collection to return an empty collection.

### Changed

- Updated the official R5 conformance suite with tests for primitives without
  values and restored the passing R4 `testIif6` case under strict mode.
- Updated the official R4 and R5 suites with `split()` and `join()` edge cases.

## 0.2.2 - 2026-08-22

### Added

- Added collection-order inference to analyzer results and custom function
  declarations. Strict analysis now rejects position-dependent operations on
  collections known to be unordered.

### Changed

- Expanded `fhirpath-check` source analysis to resolve imported, aliased, and
  re-exported engines; carry environment and variable context into expressions;
  and report dynamic expressions or unloaded DTOs that could not be checked.
- Made `fhirpath-check` use the nearest `tsconfig.json` for each selected source
  file, so packages with different path mappings can be checked together.
- Updated GitHub Actions to their current Node 24-based major versions.

### Fixed

- Fixed false checker diagnostics around computed keys, object spreads, dynamic
  options, variable precedence, aliased DTO exports, and partial TypeScript
  configurations.
- Fixed loaded analysis combining engines backed by different model providers;
  the checker now reports the incompatible configuration instead of using the
  wrong model.

## 0.2.1 - 2026-08-18

### Changed

- Shipped the bundled R4 model as compact strings decoded on demand. An element
  identical to the nearest ancestor's is stored once instead of in every type
  that inherits it. The minified `fhirpath-ts/r4` bundle went from 427 KB to
  287 KB, its import from 31 ms to 11 ms, and 200k element lookups from 47 ms
  to 27 ms.
- Sorted the result of `listElements`, so its order no longer depends on which
  type in the inheritance chain declares each element.

## 0.2.0 - 2026-08-17

### Added

- Added opt-in strict evaluation through engine defaults or per-call options.
  Strict mode runs the analyzer with the runtime model, functions, environment,
  variables, and input types before evaluating an expression.
- Replaced path-segment type inference with a bounded type-level parser covering
  literals, operators, built-in functions, lambda scope, variables, reference
  targets, and declared host context. Greater inference coverage achieved.
- Added `envTypes` and `varTypes` declarations plus public inference helper types
  for engine, compiled-expression, and projection APIs.

### Changed

- Reduced the published package by excluding generated inference verification
  artifacts while retaining the metadata required by consumers.
- Expanded the documentation for evaluation errors, lenient and strict
  navigation, DTO import behavior, DTO file naming, and type-inference limits.

### Fixed

- Fixed inference for aggregate initializers, wrapped Bundle projections,
  compiled custom-function bodies, reusable option objects, and environment
  values.
- Fixed loaded DTO analysis so unregistered DTOs receive the complete merged
  environment and variable context from discovered engines.

## 0.1.0

First published release.
