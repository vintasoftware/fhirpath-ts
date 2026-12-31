# Working in this repository

[README.md](README.md) links the documentation of behavior, and
[CONTEXT.md](CONTEXT.md) defines the terms.

Add a rule here only when no check, code comment, or documentation page can hold
it: it spans several files, or it guides a decision before the code is open.
Prefer a check whose message says what to write instead, as the library's own
rules in `eslint.config.ts` do.

## Parts to change together

- **Expression-site walkers.** There are two, because their callers hold different
  ASTs: ESTree in `src/eslint` and TypeScript in `src/sites`. A new tool uses the
  walker for the AST it already has. A new source shape goes into both walkers and
  into the corpus of `src/analyzer/expression-policy.test.ts`, the only test that
  compares them.
- **Type-level inference.** `src/typed` reads its rules from the runtime tables
  through generated metadata. Change the table and run
  `pnpm generate:type-metadata`. A rule copied into `src/typed` drifts.
- **Names that a column or function body can read.** Add each new kind of name, or
  way to run a body, to `src/api/dto-called-column-names.test.ts` (DTO columns) or
  `src/api/function-names.test.ts` (engine functions). The tables notice a changed
  rule, and not a missing one.

## Error messages

Hosts log engine error messages, so a message must not repeat a value read from the
data. It may name types, functions, variables, elements, counts, expression text,
and form identifiers such as a CodeSystem URL or a linkId. An argument may come from
the data. A value that the caller needs goes on a non-enumerable property, as
`ProjectionRowError.subject` does.
`src/functions/error-messages.test.ts` checks the functions and the operators, and
no other message.

## Choosing a behavior

1. Follow the [FHIRPath 3.0.0 text](https://hl7.org/fhirpath/STU3/en/index.html)
   and the [FHIR R4 FHIRPath page](https://hl7.org/fhir/R4/fhirpath.html). To search
   the 3.0.0 text, download its
   [Markdown source](https://raw.githubusercontent.com/HL7/FHIRPath/STU3/input/pages/index.md).
2. Where they are silent or contradict each other, run fhirpath.js and do what it
   does.
3. Differ from either one only when that gives a more correct answer, a better API,
   or a measured speedup. Record the difference, its reason, and what fhirpath.js
   does in `docs/conformance.md`.

An upstream test that contradicts the text is skipped, with the section it
contradicts. When a change alters a result in `src/spec-examples.test.ts`, set
`engine` only with a `reason` that names an official suite case, or prose that
contradicts the example. Do not change a Quantity or calendar rule to satisfy one
failing case.

## Precompiled DTOs

- Text from an expression, a name, or a declaration enters generated source only
  through `JSON.stringify`, or after a check that it is an identifier or a number.
  Env values, functions, and data are read at run time (`$.e`, `$.f`, the context).
- To find what the runtime refuses, run the code: on the development server, or
  with `tests: true`. A check of the source cannot tell what the bundler drops, and
  a build that loads the compiled modules runs them in Node, not in the browser.

## Pull requests

The description of every pull request starts with these two sections:

- **Production code.** List each changed file that the package ships (`files` in
  `package.json`), with what changes and what a user can notice. Write "None" when
  only tests, documentation, or scripts change. The title of a pull request that
  changes production code does not start with `test:` or `docs:`.
- **Open questions.** List each behavior that a maintainer has to decide, because
  the sources of [Choosing a behavior](#choosing-a-behavior) and this engine
  disagree, or none of them settles it. Give the text of the specification, the
  answer of fhirpath.js, and the answer of this engine. Write "None" when there is
  none. To run fhirpath.js:

  ```bash
  pnpm exec fhirpath -m r4 -r '{"resourceType":"Patient"}' -e '$this is Patient'
  ```

## Required checks

Run the checks of [README.md](README.md#development) that match the change. After a
change to `host()` in `src/precompile/dto.ts`, to which types a compiler rule
accepts, or to how `src/precompile` or `src/precompiled` reads a decimal or a
Quantity, also run `src/precompile/differential-fuzz.test.ts` once with
`FUZZ_RUNS=10000`.
