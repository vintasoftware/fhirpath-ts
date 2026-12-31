import { describe, expect, it } from 'vitest'

import { compile } from '../api/compile.ts'
import { evaluate } from '../api/evaluate.ts'
import { fhirpath } from '../api/tagged.ts'
import { FhirPathError, FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'

const patient = {
  resourceType: 'Patient',
  id: 'example',
  active: true,
  name: [
    { use: 'official', family: 'Chalmers', given: ['Peter', 'James'] },
    { use: 'usual', given: ['Jim'] },
  ],
  birthDate: '1974-12-25',
  deceasedBoolean: false,
  contact: [{ name: { family: 'du Marché' } }],
}

describe('literal evaluation', () => {
  it.each([
    ['true', [true]],
    ['false', [false]],
    ["'abc'", ['abc']],
    ['42', [42]],
    ['3.14', [3.14]],
    ['{}', []],
  ])('%s evaluates to %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('evaluates temporal literals to their literal text', () => {
    expect(evaluate('@2014-01-25')).toEqual(['2014-01-25'])
    expect(evaluate('@2014T')).toEqual(['2014'])
    expect(evaluate('@T14:30')).toEqual(['14:30'])
  })

  it('rejects impossible calendar components at evaluation time', () => {
    expect(() => evaluate('@2014-13-01')).toThrow(FhirPathRuntimeError)
  })

  it('evaluates quantity literals', () => {
    expect(evaluate("4.5 'mg'")).toEqual([{ value: 4.5, unit: 'mg' }])
    expect(evaluate('4 days')).toEqual([{ value: 4, unit: 'days' }])
  })

  it('widens out-of-range integer literals instead of losing precision (literal-path companion to PR #24)', () => {
    expect(evaluate('2147483647')).toEqual([2147483647])
    expect(evaluate('(2147483647).type().name')).toEqual(['Integer'])
    expect(evaluate('2147483648')).toEqual([2147483648n])
    expect(evaluate('(2147483648).type().name')).toEqual(['Long'])
    expect(evaluate('9223372036854775807')).toEqual([9223372036854775807n])
    // Regression: these two distinct Longs used to both collapse to the same
    // imprecise JS double and compare equal.
    expect(evaluate('9223372036854775806 = 9223372036854775807')).toEqual([false])
    expect(evaluate('(99999999999999999999999999999999).type().name')).toEqual(['Decimal'])
  })
})

describe('path navigation', () => {
  it('navigates simple properties', () => {
    expect(evaluate('id', patient)).toEqual(['example'])
    expect(evaluate('active', patient)).toEqual([true])
  })

  it('applies the root type rule: Patient.x on a Patient', () => {
    expect(evaluate('Patient.id', patient)).toEqual(['example'])
  })

  it('a mismatched root type yields empty', () => {
    expect(evaluate('Encounter.id', patient)).toEqual([])
  })

  it('flattens arrays while navigating', () => {
    expect(evaluate('name.given', patient)).toEqual(['Peter', 'James', 'Jim'])
    expect(evaluate('name.family', patient)).toEqual(['Chalmers'])
  })

  it('missing elements yield empty, not errors', () => {
    expect(evaluate('name.suffix', patient)).toEqual([])
    expect(evaluate('telecom.value', patient)).toEqual([])
  })

  it('navigates through single complex elements', () => {
    expect(evaluate('contact.name.family', patient)).toEqual(['du Marché'])
  })

  it('primitives have no children', () => {
    expect(evaluate('id.value', patient)).toEqual([])
  })

  it('indexes into collections', () => {
    expect(evaluate('name.given[0]', patient)).toEqual(['Peter'])
    expect(evaluate('name.given[2]', patient)).toEqual(['Jim'])
    expect(evaluate('name.given[7]', patient)).toEqual([])
    expect(evaluate('name[1].given', patient)).toEqual(['Jim'])
  })

  it('accepts an array as input', () => {
    expect(evaluate('given', patient.name)).toEqual(['Peter', 'James', 'Jim'])
  })

  it('reads own properties only, never the prototype chain', () => {
    expect(evaluate('constructor', patient)).toEqual([])
    expect(evaluate('toString', patient)).toEqual([])
    expect(evaluate('name.constructor', patient)).toEqual([])
    expect(evaluate('hasOwnProperty', patient)).toEqual([])
    // An element that happens to share a prototype member's name still reads.
    expect(evaluate('a.constructor', { a: { constructor: 5 } })).toEqual([5])
  })
})

describe('special and environment variables', () => {
  it('$this at the root is the input', () => {
    expect(evaluate('$this', 5)).toEqual([5])
  })

  it('%context is the original input regardless of navigation', () => {
    expect(evaluate('name.given[0]', patient)).toEqual(['Peter'])
    expect(evaluate('%context.id', patient)).toEqual(['example'])
  })

  it('built-in terminology URLs are defined', () => {
    expect(evaluate('%ucum')).toEqual(['http://unitsofmeasure.org'])
    expect(evaluate('%sct')).toEqual(['http://snomed.info/sct'])
    expect(evaluate('%loinc')).toEqual(['http://loinc.org'])
  })

  it('user environment variables resolve with or without the % prefix in keys', () => {
    expect(evaluate('%myVar', undefined, { env: { myVar: 7 } })).toEqual([7])
    expect(evaluate('%myVar', undefined, { env: { '%myVar': 7 } })).toEqual([7])
  })

  it('a defined variable holding nothing is empty', () => {
    expect(evaluate('%nothing', undefined, { env: { nothing: undefined } })).toEqual([])
  })

  it('non-finite numeric variables fail cleanly instead of crashing', () => {
    // NaN/Infinity have no FHIRPath representation; arithmetic against them must
    // raise a FhirPathError, not a raw TypeError from a dropped Decimal.
    expect(() => evaluate('%x + 1', undefined, { env: { x: Number.NaN } })).toThrow(FhirPathError)
    expect(() => evaluate('%x + 1', undefined, { env: { x: Number.POSITIVE_INFINITY } })).toThrow(FhirPathError)
  })

  it('an undefined environment variable is an error', () => {
    expect(() => evaluate('%unknown')).toThrow(FhirPathTypeError)
    expect(() => evaluate('%unknown')).toThrow('Undefined environment variable %unknown')
  })

  it('$index and $total are errors outside their functions', () => {
    expect(() => evaluate('$index', patient)).toThrow('$index is only defined inside iteration functions')
    expect(() => evaluate('$total', patient)).toThrow('$total is only defined inside aggregate()')
  })

  it('System-qualified type names are case-sensitive', () => {
    expect(evaluate("'x' is System.String")).toEqual([true])
    expect(() => evaluate("'x' is System.STRING")).toThrow("unknown type name 'System.STRING'")
    expect(evaluate('1 is System.Integer')).toEqual([true])
    expect(() => evaluate('1 is System.integer')).toThrow("unknown type name 'System.integer'")
  })
})

describe('unknown functions', () => {
  it('are semantic errors', () => {
    expect(() => evaluate('frobnicate()')).toThrow("Unrecognized function 'frobnicate'")
  })
})

describe('public API', () => {
  it('compile() returns a reusable expression exposing the AST and canonical form', () => {
    const expression = compile('name . given')
    expect(expression.ast.kind).toBe('dot')
    expect(expression.toString()).toBe('name.given')
    expect(expression.evaluate(patient)).toEqual(['Peter', 'James', 'Jim'])
    expect(expression.evaluate(patient)).toEqual(['Peter', 'James', 'Jim'])
  })

  it('evaluateTyped keeps type names', () => {
    const typed = compile('name.given').evaluateTyped(patient)
    expect(typed[0]).toEqual({ type: 'System.String', value: 'Peter' })
  })

  it('evaluate() accepts a CompiledExpression', () => {
    const expression = compile('id')
    expect(evaluate(expression, patient)).toEqual(['example'])
  })

  it('the fhirpath tag compiles static templates and rejects interpolation', () => {
    expect(fhirpath`name.given`.evaluate(patient)).toEqual(['Peter', 'James', 'Jim'])
    const inject = 'name'
    expect(() => {
      // eslint-style suppression is unnecessary: the never[] rest makes this a type error too.
      // @ts-expect-error interpolation is rejected at compile time and at runtime
      return fhirpath`${inject}.given`
    }).toThrow(FhirPathError)
  })

  it('repeated evaluate() calls reuse the parse cache', () => {
    expect(evaluate('birthDate', patient)).toEqual(['1974-12-25'])
    expect(evaluate('birthDate', patient)).toEqual(['1974-12-25'])
  })
})
