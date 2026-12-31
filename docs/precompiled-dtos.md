# Precompiled DTOs

A DTO or view column is a FHIRPath expression, so a browser bundle that
projects DTOs carries the parser, the evaluator, and the R4 model: about 84 KiB
compressed. The `fhirpath-ts/vite` plugin removes that cost from a production
build. It compiles every column to JavaScript while the bundle is built, and
points the DTO modules at a runtime of about 5 KiB compressed. The classes, the
`from()` calls, and the projected rows stay the same.

Compiled columns also run faster. A column navigates plain JSON directly, with
the types the analyzer inferred, so projecting a row takes a fraction of the
engine's time.

## Setup

Add the plugin to the Vite config:

```ts
import { precompileDtos } from 'fhirpath-ts/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [precompileDtos()],
})
```

By default `dtos` matches `'**/*.dto.ts'`, matching
[`fhirpath-check`](static-checking.md#dto-discovery). Pass `dtos` when views,
factories, or the engine live in other modules:

```ts
precompileDtos({ dtos: ['src/**/*.dto.ts', 'src/views/**/*.ts'] })
```

The patterns must match:

- the module that calls `new FhirPathEngine()`, or that imports `r4`;
- every module that declares a DTO or view class the application projects, and
  the bases and registered DTOs those classes use;
- the module of a factory function that returns such classes.

Every matched module reads the internal runtime in place of the engine, whether
or not it declares a class. That runtime throws on code that needs the engine:

- a class outside `dtos` that extends a precompiled engine's `defineDto()` or
  `defineView()`, or a precompiled class, has no compiled columns and throws
  when it projects;
- an evaluating method, such as `evaluate()`, and `project()` with columns throw
  on a precompiled engine
  ([What a compiled module can use](#what-a-compiled-module-can-use));
- `from()` and `project()` throw on an option other than `env` and `onRowError`,
  and on an `env` key `%context`, `%resource`, or `%rootResource` that the class
  does not declare in `callerEnv`, or a built-in constant such as `%loinc`;
- a matched module throws when it loads if the engine of one of its classes is
  constructed outside `dtos`.

These errors are found before production in two ways, for the code that runs:

- The development server runs the compiled columns in the browser, so the code
  throws there as it does in production. [`dev: false`](#setup) turns this off.
- [`tests: true`](#setup) runs them under Vitest. Set it in CI, where it also
  checks the compiled columns against the project's own DTO tests.

Each class must be exported from a matched module where it has a name at the
top level: a class declaration or a variable. A class that a factory function
returns is compiled under the variable the module assigns it to. A module that
assigns an imported class to a variable of its own, as in
`export const LegacyRow = PatientRow`, carries a second copy of that class's
compiled columns; re-export the class with `export { PatientRow as LegacyRow }
from` to avoid the copy.

The plugin follows the Rollup plugin interface, so Rolldown and Rollup accept
it too.

The plugin imports the matched modules in a separate Node process, as the
[`fhirpath-check` DTO scan](static-checking.md#dto-discovery) does, honoring
`tsconfig.json` `paths` and Vite's `resolve.alias`. The project needs `typescript`
installed, in a version that [`fhirpath-check`](static-checking.md#cli) can use. Vite's `import.meta.env` does not exist in that process, so a matched
module, or one it imports, that reads it as it loads fails the build with
`Cannot read properties of undefined`. Read it inside a function or a getter,
which runs in the browser, or in a module that no matched module imports.

| Option | Default | Meaning |
| --- | --- | --- |
| `dtos` | `'**/*.dto.ts'` | Glob pattern or patterns of the engine, DTO, and view modules, relative to `cwd`. |
| `cwd` | the build's working directory | The directory the patterns are relative to. |
| `onUnsupported` | `'error'` | `'error'` fails the build and names each column that cannot be compiled. `'interpret'` warns and leaves every DTO module on the engine. |
| `tests` | `false` | Also compile under Vitest, so a test suite runs the columns a production build ships. |
| `dev` | `true` | Whether the development server compiles too, so the browser runs the columns a production build ships. `false` keeps the engine. |

The development server compiles the DTO modules when it starts, and restarts when
one of them, or a module they import, changes, as it does for the Vite config. If
they do not compile, a server that is starting stops with the error, and a
running one prints it. A DTO module is never served with columns compiled from an
older version of a file: the browser shows an error that names the file.
Development differs from production in three places:

- Server rendering keeps the engine, so only code that runs in the browser throws.
- Code behind `import.meta.env.DEV` is not in a production build, but throws in
  development when it evaluates on a matched module's engine.
- Vite applies this plugin to a web worker's modules in development, and in a
  build only when `worker.plugins` lists it. A worker that evaluates on a matched
  module's engine throws in development and runs in production.

Give such development code or worker an engine from a module outside `dtos`, or
set `dev: false`. Set it also when the project turns off `server.hmr`, which turns
off these restarts, or when a tool rewrites a file that a DTO module imports after
each server start, which would restart the server again.

## What a compiled module can use

In a matched module, the plugin redirects imports from `fhirpath-ts` and
`fhirpath-ts/r4` to its internal precompiled runtime. That runtime has what DTO
modules use:

- `new FhirPathEngine(options)`, `r4`, and `r4Model`;
- `engine.register()`, `engine.defineDto()`, and `engine.defineView()`;
- a class's `from()`, with the `env` and `onRowError` options;
- `engine.project(input, Class, options)` for a DTO or view class;
- [`parseFhirJson()`](api.md#reading-fhir-json-text). A compiled column reads
  the number text it keeps, as the engine does: a decimal written as `1.50`
  prints as `1.50`, and digits a JavaScript number does not hold count in a
  comparison. A server build that leaves `fhirpath-ts` external has a second copy
  of this function and of the error classes, which the compiled columns do not
  share; bundle the package there with `ssr: { noExternal: ['fhirpath-ts'] }`.

Every other engine method, such as `evaluate()` or `first()`, throws a
`FhirPathTypeError` that names the method. Keep code that evaluates expressions
directly in a module the patterns do not match, with its own engine import.
That module then carries the engine into the bundle, so the saving applies to
an application whose browser code reaches FHIRPath only through DTOs.

## What compiles

The compiler translates an expression only when the analyzer's types prove the
JavaScript gives the engine's result. It covers:

- navigation, choice elements, `ofType()`, indexers, and `extension(url)`;
- `where`, `select`, `exists`, `all`, `empty`, `count`, `first`, `last`, `tail`,
  `skip`, `take`, `single`, `distinct`, `combine`, `union`, `not`, `iif`, and
  `defineVariable`;
- `=`, `!=`, `and`, `or`, `xor`, `implies`, `|`, `in`, `contains`, `&`, string
  `+`, and `<`, `>`, `<=`, `>=` between strings or between numbers;
- `lower`, `upper`, `trim`, `length`, `startsWith`, `endsWith`, `contains`,
  `substring`, `join`, `toString()` of a string, Boolean, number, or FHIR
  temporal element, and `toQuantity()` / `convertsToQuantity()` (with `.value`
  and `.unit` on the resulting `System.Quantity`; the UCUM tables are
  tree-shaken out when no column calls them);
- `$this`, `$index`, `%context`, `%resource`, `%rootResource`, `%rowIndex`,
  `%rowTotal`, `%ucum`, `%sct`, `%loinc`, the `vs-` and `ext-` names, and the
  class's `env`, `vars`, and `callerEnv`;
- native host functions of the engine, and columns of registered DTOs. A
  function that declares an input type, as every registered column does,
  compiles on a focus that can hold only that type; narrow a choice element
  with `ofType()` first, as in `value.ofType(Quantity).text()`. A column
  compiles on its DTO's root type and the types FHIR derives from it;
- every column option: `collection`, `default`, `as`, `type`, `enum`,
  `choices`, and `required`.

A date, dateTime, time, or Quantity passes through navigation, filters, host
functions, and results as its JSON value. So do the types FHIR derives from
Quantity, such as Age, Duration, and SimpleQuantity. `toString()` compiles on
FHIR temporal elements, and `toQuantity()` / `convertsToQuantity()` compile on
Quantities and convertible primitives. A `System.Quantity` that `toQuantity()`
builds reaches a row, or a native host function, as `{ value, unit }`.

The compiler refuses:

- comparison, arithmetic, `distinct()`, and unions of temporals or Quantities,
  and date, time, and quantity literals. A union that `first()` reads, as in
  `(a | b).first()`, compares nothing and compiles. Any other step after such a
  union is refused, even one that is always empty, such as `ofType(string)`;
- a value of unknown type where the type changes the answer, as in a
  comparison or a string function. A native host function without a
  `signature.result`, and a `callerEnv` name without a type, give one;
- arithmetic on numbers, and a decimal where FHIRPath takes an Integer, such as
  the count of `take()` or an index;
- a number literal that JavaScript writes in another way, such as `7.0`, `0.50`,
  or `1e3`. Write `value >= 7` for `value >= 7.0`: the comparison is the same;
- `combine()` with `preserveOrder`: the engine always keeps the order, so leave
  the argument out;
- `is`, `as`, regular expression functions, and any other function not listed
  above.

A type stands for its subtypes too. A column of a DTO rooted at `Element` is
called on strings, dates, decimals, and Quantities, and only the data says
which. The compiler refuses what would read how such a value is held: `id`,
`extension`, and `extension(url)`, which a primitive keeps in its `_name`
sibling, and comparison, `distinct()`, a union, and `toString()`. Root the DTO
at the type its callers hold, such as `Quantity` or `HumanName`, and these
compile. `ofType(string)` and `ofType(integer)` compile on a choice element,
whose JSON key names the type. On another `string` or `integer` value they are
refused: the engine does not keep a `code` or a `positiveInt` there.

An element is read from a value of one type, which stands for the types FHIR
derives from it: `extension.value.ofType(Quantity).unit` also reads an Age. A
build refuses `value.unit` on an
Observation, whose `value` may be a Quantity, a string, or another type, and
`$this.combine(contained).name`. Select the type first with `ofType()`, as in
`value.ofType(Quantity).unit` and `$this.combine(contained).ofType(Patient).name`.
In a build, `ofType()` selects from a mix right after a choice element, or among
resources: write `value.ofType(Quantity).first()`, not
`value.first().ofType(Quantity)`. For any other mix, read the element on each
side: `name.period.combine(telecom.period)` in place of
`name.combine(telecom).period`. A build also refuses any element of a primitive,
such as `birthDate.value`.

The engine also runs a column on another type of the same kind: a column of a
`string` DTO on a `uri`, one of an `integer` DTO on a decimal, and either on
what a function computes, which is a System value. A compiled column is built
for the DTO's root type, so a build refuses those calls. Root the DTO at the
type the call holds.

A call to a DTO column with a `{ type }` or `{ enum }` option compiles from the
types of the column's expression, as the checker reads the call. A build refuses
the call when the checker cannot infer the expression.

An `env` value has the type that `callerEnv` or the engine's `envTypes` declares,
as on the engine, and a `callerEnv` value that does not fit throws the engine's
error. A build refuses a class whose `callerEnv` declares a date, date-time,
time, `System.Long`, or `System.Quantity`, whose values the runtime does not
check, or several object types, which an object does not tell apart. It also
refuses a column that reads an engine `env` value declared as one of the last
two.

The engine runs a called column with the caller's `%context`, `%resource`,
`%rootResource`, and env, and a compiled column is built for its own class. So a
build refuses a call to:

- a column of another DTO that reads `%context`, `%resource`, `%rootResource`, or
  a `callerEnv` name, or that calls `defineVariable()`, in its own expression or
  in a column it calls;
- a name that a column shares with another function of the engine, such as a
  `label` on both `CodeableConcept` and `Coding`. Give each column a name of its
  own.

A column may read its DTO's own `env`, and a class may call its own columns
that read the context. A view's columns are not functions, so a view may give a
column the name of a function it calls. To pass a value of the caller to a
column, call the column on that value, or read it in the calling class's own
expression.

An empty focus runs the first of a function's `overloads`. Where they declare
different result types, and the focus may be empty, a build refuses a step that
needs one of the types, such as `upper()`. The row of a view and the item of a
lambda, as in `select(size().upper())`, are never empty. A DTO's own row may be,
because a call can run the column on an empty focus. Give the overloads one
result type, or convert the result, as in `size().toString()`.

A build does not override a built-in name. It refuses a class whose own `env` or
`callerEnv` binds a constant (`ucum`, `sct`, `loinc`, or a `vs-` or `ext-` name),
and one whose `env`, or its engine's, binds `rowIndex` or `rowTotal`. The engine
reads such a value in a called column. Give it another name. A constant may be
set in the engine's `env`, which every class of that engine reads.

The engine throws at a call to a column that is already running. So a build
refuses a call to a column that calls itself, directly or through other columns,
even where a base case would end the recursion.

A called column starts with no variables, so a build refuses a call to a column
that reads its DTO's `vars`, also from the DTO's own columns and vars. The
engine reports the variable as undefined there, or reads a value of that name
from the caller's env.

A build refuses every class of an engine that declares `vars`, because the
engine evaluates them on each caller's root. Declare the var in the classes that
read it.

A refused column fails the build with its class, field, and the reason. What
`fhirpath-check` reports on a class comes first, and the compiler's own refusals
once the class has no such error:

```text
fhirpath-ts precompile: 1 expression(s) cannot be compiled:
  PatientRow.age (src/patient.dto.ts): the compiler does not translate today()
Rewrite them, or set onUnsupported: 'interpret' to keep the engine in the bundle.
```

Move that logic to a getter or a native host function, or set
`onUnsupported: 'interpret'`. DTO classes share engines, so the modules compile
together or not at all: one refused column leaves every module on the engine.

## Differences from the engine

A compiled column gives the engine's result for data that follows the model's
types. These cases differ:

- A build fails on an expression the strict checker rejects, such as an
  unknown element. The engine reports those only under `strict: true`.
- A typed `env` value, such as an `evaluateTyped()` result, is refused with
  a `FhirPathTypeError` that names the variable. Pass JSON.
- A value that does not match its element's type, such as the text `"2"` in an
  integer element, is read as it is. The engine types it first, so its result
  for such data can differ, or it can throw.
- `-0` in the engine's `env`, declared as a decimal, stays `-0`. The engine
  reads a decimal zero.
- A number that an array holds directly is read as the JavaScript number,
  where the array is an `env` value or what a native host function returns.
  The engine reads the text that `parseFhirJson()` kept for it. A number in an
  object of such an array reads the same on both.
- A decimal too large for a JavaScript number, such as `1e999`, parses to
  `Infinity`. The engine gives that value no type: its `toString()` is empty
  and it equals nothing. A compiled column reads it as the number.
- A view on an abstract type such as `Resource` projects a subject whose
  `resourceType` the model does not define, and a `callerEnv` name declared as
  such a type takes that value. The engine refuses both.
- An item of a `Resource` element, such as `contained`, may have no
  `resourceType`, or one the model does not define. A compiled column reads it
  as a `Resource`. The engine reads it as untyped JSON: `contained.id` gives its
  id, but `ofType()` keeps neither it nor an element read from it, as in
  `contained.ofType(Resource)` or `contained.meta.ofType(Meta)`, and the choice
  element in `contained.meta.extension.value` is empty.
- A native host function must return what its `signature.result` declares,
  because the compiler reads the declared type.
- `from()` supports `env` and `onRowError` only; passing any other evaluation
  option (such as `strict`, `now`, `trace`, `vars`, or `functions`) throws a
  `FhirPathTypeError` naming the option.
- Passing `%context`, `%resource`, or `%rootResource` in per-call `env` throws a
  `FhirPathTypeError`, unless the class declares it in `callerEnv`. So does a
  built-in constant (`%ucum`, `%sct`, `%loinc`, a `vs-` or `ext-` name).

## How it works

For each exported class, the plugin's worker analyzes every `vars` expression
and column with the options `analyzeDto()` gives it, compiles it, and returns
the source to append to each module that binds the class. For a view with the
column
`family = this.column("name.where(use = 'official').first().family")`:

```js
import {
  defineCompiled as $fp_defineCompiled,
  equal as $fp_equal,
  first as $fp_first,
  json as $fp_json,
  nav as $fp_nav,
  primitives as $fp_primitives,
  where as $fp_where,
} from 'virtual:fhirpath-ts/precompiled'

$fp_defineCompiled(PatientRow, $ => {
  const E = $.e, F = $.f, C = {
    family: (a, c) =>
      $fp_primitives(
        $fp_first(
          $fp_json,
          $fp_where($fp_json, $fp_nav(a, 'name'), (x1, i2) => $fp_equal($fp_primitives(x1, 'use'), () => ['official']))
        ),
        'family'
      ),
  }
  return { root: { resource: true, only: [] }, vars: [], columns: C }
})
```

`a` is the subject as a collection, and `c` holds the row's variables. `E` and
`F` are the engine's `env` values and functions, read when the class first
projects. Every value is an array, and a function or an operator is a call to a
helper, which runs its arguments when the engine would. `$fp_nav` reads a
complex element, and `$fp_primitives` a primitive one, which may have only its
`_name` sibling. A helper that takes
`$fp_json` is the engine's own function: `$fp_json` tells it how to read JSON
values. A bundler drops the helpers no column imports. A class with a `base` holds
the columns it inherits too.
