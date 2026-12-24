# FHIRPath 3.0.0 examples

`fhirpath-3.0.0.json` holds the examples of the
[FHIRPath 3.0.0 specification](https://hl7.org/fhirpath/STU3/): its code blocks,
the `toString()` table, and the truth tables of the Boolean operators.
`src/spec-examples.test.ts` runs them. Update the file by hand when the package
targets another version of the specification.

Each example names the `section` it comes from. The text writes most results as a
comment, and `result` holds them as FHIRPath, one expression per item:
`"result": ["36 'cm2'"]`. A result must have the same type and unit, and be
equal. The other fields are:

- `input`: a key of `inputs`, for an example that reads data. The specification
  gives no data, so the inputs are written for these examples.
- `env`: values for a name the text leaves open, as `A` in `A.union(B)`, which is
  written `%A.union(%B)` here.
- `error`: the text says that the evaluation signals an error.
- `anyOrder`: the text leaves the order of the items open.
- `rounded`: the text rounds the value, so `~` compares it.
- `engine` and `reason`: what this engine gives instead of `result`, and why. The
  test fails when the engine starts to give `result`.

An example without `result` or `error` states no result, and only has to parse.
Two examples have a typing error in the text, and are corrected here:
`1 'in_i'.comparable(1 'cm')` needs brackets around the unit, and
`5 'm',convertsToQuantity('kg')` a dot.
