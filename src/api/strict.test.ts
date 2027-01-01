import { describe, expect, it } from 'vitest'

import { analyzeExpression } from '../analyzer/index.ts'
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { Observation, Patient } from '../r4/generated/type-maps.ts'
import { r4, r4Model } from '../r4/index.ts'
import { compile, type EvaluateOptions } from './compile.ts'
import { FhirPathEngine } from './engine.ts'

const patient: Patient = {
  resourceType: 'Patient',
  id: 'p1',
  name: [{ family: 'Ng', given: ['Ada'] }],
}

const observation: Observation = {
  resourceType: 'Observation',
  status: 'final',
  code: {},
  valueQuantity: { value: 72, unit: 'kg' },
}

const lenient = new FhirPathEngine({ model: r4Model })
const strict = new FhirPathEngine({ model: r4Model, strict: true })

function errorMessage(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    expect(error).toBeInstanceOf(FhirPathTypeError)
    return (error as Error).message
  }
  throw new Error('Expected evaluation to throw')
}

describe('strict evaluation', () => {
  it('is opt-in and can be overridden per call', () => {
    expect(lenient.evaluate('Patient.name.active', patient)).toEqual([])
    expect(lenient.evaluate('Observation.valueQuantity', observation)).toEqual([])

    expect(() => strict.evaluate('Patient.name.active', patient)).toThrow(/\[unknown-element\].*active/)
    expect(() => strict.evaluate('Observation.valueQuantity', observation)).toThrow(
      /\[unknown-element\].*choice elements use their stem name/
    )
    expect(() => lenient.evaluate('Patient.name.active', patient, { strict: true })).toThrow(FhirPathTypeError)
    expect(strict.evaluate('Patient.name.active', patient, { strict: false })).toEqual([])
  })

  it('reports every error diagnostic and does not fail on analyzer warnings', () => {
    const message = errorMessage(() => strict.evaluate('Patient.nope | frobnicate()', patient))
    expect(message).toContain('[unknown-element]')
    expect(message).toContain('[unknown-function]')
    expect(strict.evaluate("'aaaa'.matches('(a+)+$')")).toEqual([true])
  })

  it('rejects order-dependent operations on unordered collections', () => {
    expect(() => strict.evaluate('Patient.children().skip(1)', patient)).toThrow(
      /\[order-dependent\].*skip\(\).*no defined order/
    )
    expect(strict.evaluate('Patient.children().ofType(HumanName).sort(family).skip(1)', patient)).toEqual([])
    expect(() =>
      strict.evaluate('%children.skip(1)', patient, {
        vars: { children: 'Patient.children()' },
        varTypes: { children: { type: 'Element', collection: true } },
      })
    ).toThrow(/\[order-dependent\]/)
  })

  it('uses the runtime input types and cardinality for analysis', () => {
    expect(() => strict.evaluate("Patient.name.given + '!'", patient)).toThrow(/\[singleton-required\]/)
    expect(() => strict.evaluate('Patient.name.active', [observation, patient])).toThrow(/\[unknown-element\]/)
    expect(() => strict.evaluate('Patient.nope')).toThrow(/\[unknown-element\]/)

    const custom = { resourceType: 'CustomResource', anything: 'works' }
    expect(strict.evaluate('anything', custom)).toEqual(['works'])
  })

  it('rejects an instance selector over several input items before it runs', () => {
    expect(() => strict.evaluate("Coding { code: 'a' }", [patient, patient])).toThrow(/\[singleton-required\]/)
    expect(strict.evaluate("Coding { code: 'a' }", patient)).toEqual([{ code: 'a' }])
  })

  it('analyzes a compiled expression against its declared input type', () => {
    // A datatype root takes a typed value; the declaration roots the analysis.
    const name = r4.toTyped({ given: ['Ada'] }, 'HumanName')
    expect(() => strict.evaluate(compile('givenn', 'HumanName'), name)).toThrow(/\[unknown-element\]/)
    expect(() => compile('givenn', 'HumanName').evaluate(name, { model: r4Model, strict: true })).toThrow(
      /\[unknown-element\]/
    )
    expect(strict.evaluate(compile('given', 'HumanName'), name)).toEqual(['Ada'])
    expect(strict.evaluate(compile('HumanName.given', 'HumanName'), name)).toEqual(['Ada'])
    // The declaration roots the analysis as it does for the static checkers; it is not checked against the data.
    expect(strict.evaluate(compile('clinicalStatus.exists()', 'Condition'), patient as never)).toEqual([false])
    // Cardinality still comes from the data: an array is a collection.
    const exclaimed = compile("id + '!'", 'Patient')
    expect(strict.evaluate(exclaimed, patient)).toEqual(['p1!'])
    expect(() => strict.evaluate(exclaimed, [patient, patient])).toThrow(/\[singleton-required\]/)
  })

  it('narrows the runtime input types by a type guard', () => {
    expect(strict.evaluate('$this is Observation implies $this.toString().exists()', patient)).toEqual([true])
    // The guarded operand would throw on a Patient; a false left operand skips it.
    expect(strict.evaluate('$this is Observation implies $this.substring(1).exists()', patient)).toEqual([true])
    expect(() => strict.evaluate('$this is Patient implies $this.toString().exists()', patient)).toThrow(
      /\[operand-type\].*toString\(\)/
    )
  })

  it('keeps specification runtime errors in lenient mode', () => {
    expect(() => lenient.evaluate('frobnicate()', patient)).toThrow(FhirPathTypeError)
    expect(() => lenient.evaluate('1.substring()', patient)).toThrow(FhirPathTypeError)
    expect(() => lenient.evaluate('%missing', patient)).toThrow(FhirPathTypeError)
    expect(() => lenient.evaluate('(1 | 2).single()', patient)).toThrow(FhirPathRuntimeError)
  })

  it('checks vars with their declaration order and accepts declared runtime values', () => {
    expect(strict.evaluate('%limit + 1', patient, { env: { limit: 2 } })).toEqual([3])

    const message = errorMessage(() =>
      compile('%broken').evaluate(patient, {
        model: r4Model,
        strict: true,
        vars: { broken: 'Patient.nope' },
      })
    )
    expect(message).toContain('vars.broken:')
    expect(message).toContain('[unknown-element]')

    expect(
      strict.evaluate('%next', patient, {
        vars: {
          value: [{ type: 'System.Integer', value: 2 }],
          next: '%value + 1',
        },
      })
    ).toEqual([3])

    expect(
      strict.evaluate('%label', patient, {
        vars: { label: 'Patient.id' },
        varTypes: { label: { type: 'string' } },
      })
    ).toEqual(['p1'])

    // A type declaration informs analysis but does not invent a runtime value.
    expect(() => strict.evaluate('%declared', patient, { varTypes: { declared: { type: 'string' } } })).toThrow(
      'Undefined environment variable %declared'
    )
  })

  it('checks expression-defined functions and honors function-local environment declarations', () => {
    const message = errorMessage(() =>
      strict.evaluate('broken()', patient, {
        functions: { broken: { expression: 'Patient.nope' } },
      })
    )
    expect(message).toContain('[unknown-element]')

    const signedMessage = errorMessage(() =>
      strict.evaluate('opaque().signedBroken()', undefined, {
        functions: {
          opaque: { minArity: 0, maxArity: 0, fn: () => patient },
          signedBroken: { expression: 'status', signature: { input: { types: ['Patient'] } } },
        },
      })
    )
    expect(signedMessage).toContain("Custom function 'signedBroken': Element 'status' is not defined on FHIR.Patient")

    const canonicalMessage = errorMessage(() =>
      strict.evaluate('opaque().canonicalBroken()', undefined, {
        functions: {
          opaque: { minArity: 0, maxArity: 0, fn: () => patient },
          canonicalBroken: { expression: 'status', signature: { input: { types: ['FHIR.Patient'] } } },
        },
      })
    )
    expect(canonicalMessage).toContain(
      "Custom function 'canonicalBroken': Element 'status' is not defined on FHIR.Patient"
    )

    expect(
      strict.evaluate('label()', patient, {
        functions: {
          label: {
            expression: '%prefix & Patient.id',
            env: { prefix: '#' },
          },
        },
      })
    ).toEqual(['#p1'])

    expect(
      strict.evaluate('Patient.id.passthrough()', patient, {
        functions: {
          passthrough: { minArity: 0, maxArity: 0, fn: input => input },
        },
      })
    ).toEqual(['p1'])
  })

  it('checks the overload body runtime can select without losing statically possible bodies', () => {
    const exactMessage = errorMessage(() =>
      strict.evaluate('broken()', [patient, observation], {
        functions: {
          broken: {
            overloads: [
              { expression: 'nope', signature: { input: { types: ['Patient'] } } },
              { expression: 'nope', signature: { input: { types: ['Observation'] } } },
            ],
          },
        },
      })
    )
    expect(exactMessage).toContain("Custom function 'broken': Element 'nope' is not defined on FHIR.Patient")
    expect(exactMessage).not.toContain('FHIR.Observation')

    const safeFunctions = {
      safe: {
        overloads: [
          { expression: "'ok'", signature: { input: { types: ['Patient'] } } },
          { expression: 'nope', signature: { input: { types: ['Observation'] } } },
        ],
      },
    } as const
    expect(strict.evaluate('safe()', undefined, { functions: safeFunctions })).toEqual([])
    expect(strict.evaluate('safe()', { resourceType: 'CustomResource' }, { functions: safeFunctions })).toEqual(['ok'])

    expect(
      strict.evaluate('%value.safe()', undefined, { env: { value: undefined }, functions: safeFunctions })
    ).toEqual([])
    expect(
      strict.evaluate('%value.safe()', undefined, { env: { value: { opaque: true } }, functions: safeFunctions })
    ).toEqual(['ok'])
    expect(strict.evaluate('%value.safe()', undefined, { vars: { value: [] }, functions: safeFunctions })).toEqual([])
    expect(
      strict.evaluate('%value.safe()', undefined, {
        vars: { value: [{ type: 'FHIR.CustomResource', value: { resourceType: 'CustomResource' } }] },
        functions: safeFunctions,
      })
    ).toEqual(['ok'])

    expect(
      strict.evaluate('fromEnv()', undefined, {
        functions: {
          ...safeFunctions,
          fromEnv: { expression: '%value.safe()', env: { value: undefined } },
        },
      })
    ).toEqual([])

    const declaredOptions: EvaluateOptions = {
      env: { value: observation },
      envTypes: { value: { type: 'Resource' } },
      functions: safeFunctions,
    }
    const declaredMessage = errorMessage(() => strict.evaluate('%value.safe()', undefined, declaredOptions))
    expect(declaredMessage).toContain("Custom function 'safe': Element 'nope' is not defined on FHIR.Observation")

    // Both overloads fit the declared type, and an empty value runs neither.
    expect(strict.evaluate('%value.safe()', undefined, { ...declaredOptions, env: { value: undefined } })).toEqual([])

    const possibleMessage = errorMessage(() =>
      strict.evaluate('opaque().broken()', undefined, {
        functions: {
          opaque: { minArity: 0, maxArity: 0, fn: () => observation },
          broken: {
            overloads: [
              { expression: 'id', signature: { input: { types: ['Patient'] } } },
              { expression: 'nope', signature: { input: { types: ['Observation'] } } },
            ],
          },
        },
      })
    )
    expect(possibleMessage).toContain("Custom function 'broken': Element 'nope' is not defined on FHIR.Observation")
  })

  it('checks a call on an empty value by no overload, whichever is registered first', () => {
    const overloads = [
      { expression: "'text'", signature: { input: { types: ['Patient'] } } },
      { minArity: 1, maxArity: 1, signature: { input: { types: ['Observation'] } }, fn: () => 1 },
    ]
    const env = { value: undefined }
    for (const functions of [{ f: { overloads } }, { f: { overloads: [...overloads].reverse() } }]) {
      for (const expression of ['f() > 5', '%value.f() > 5', '%value.f(1)', '{}.f(1)']) {
        expect(strict.evaluate(expression, undefined, { env, functions })).toEqual([])
      }
      // A declared type still selects one.
      const envTypes = { value: { type: 'Observation' } } as const
      expect(strict.evaluate('%value.f(1)', undefined, { env, envTypes, functions })).toEqual([])
      expect(() => strict.evaluate('%value.f()', undefined, { env, envTypes, functions })).toThrow('[wrong-arity]')
      expect(() => strict.evaluate('%value.f(1, 2)', undefined, { env, functions })).toThrow('[wrong-arity]')
    }
  })

  it('selects an overload by a type name that no item of the input has', () => {
    const functions = {
      label: {
        overloads: [
          { expression: 'name.family', signature: { input: { types: ['Patient'] } } },
          { expression: 'status', signature: { input: { types: ['Observation'] } } },
        ],
      },
    } as const
    const expression = '%value.Patient.label() | %value.Observation.label()'
    const envTypes = { value: { type: 'Resource' } } as const
    expect(strict.evaluate(expression, undefined, { env: { value: patient }, envTypes, functions })).toEqual(['Ng'])
    // One item without a FHIR type leaves the static type of the variable unknown.
    expect(strict.evaluate(expression, undefined, { env: { value: [patient, { a: 1 }] }, functions })).toEqual(['Ng'])
  })

  it('applies through compiled expressions, filters, projections, and constraints', () => {
    expect(() => compile('Patient.nope').evaluate(patient, { model: r4Model, strict: true })).toThrow(
      /\[unknown-element\]/
    )
    expect(() => strict.compile('Patient.nope').evaluate(patient)).toThrow(/\[unknown-element\]/)
    expect(() => strict.filter([patient], 'Patient.nope')).toThrow(/\[unknown-element\]/)
    expect(() => strict.project(patient, { bad: 'Patient.nope' })).toThrow(/\[unknown-element\]/)
    expect(() => strict.project(patient, { bad: { test: 'Patient.nope' } })).toThrow(/\[unknown-element\]/)
    expect(strict.project(patient, { position: '%rowIndex + %rowTotal' })).toEqual({ position: 1 })

    const checked = strict.checkConstraints(patient, [{ key: 'pat-1', expression: 'Patient.nope' }])
    expect(checked.valid).toBe(false)
    expect(checked.issues[0]?.error).toMatch(/\[unknown-element\]/)
  })

  it('reads the primitives of a model whose namespace is not FHIR', () => {
    const model: ModelProvider = {
      namespace: 'CDA',
      resolveType: name => (['Thing', 'string'].includes(name) ? `CDA.${name}` : undefined),
      getElement: (type, name) =>
        type.endsWith('.Thing') && name === 'label'
          ? { types: ['string'], isCollection: false, isChoice: false }
          : undefined,
      isSubtypeOf: (type, base) => type === base,
    }
    const engine = new FhirPathEngine({ model, strict: true })
    const thing = { resourceType: 'Thing', label: 'abc' }
    expect(engine.evaluate('Thing.label.upper()', thing)).toEqual(['ABC'])
    expect(() => engine.evaluate('Thing.upper()', thing)).toThrow('[operand-type]')
  })

  it('can reject model-independent type errors without a model', () => {
    const bareStrict = new FhirPathEngine({ strict: true })
    expect(() => bareStrict.evaluate("1 + 'x'")).toThrow(/\[operand-type\]/)
    expect(
      bareStrict.evaluate("'x'.safe()", undefined, {
        functions: {
          safe: {
            overloads: [
              { expression: "'ok'", signature: { input: { types: ['System.String'] } } },
              { expression: "1 + 'x'", signature: { input: { types: ['System.Integer'] } } },
            ],
          },
        },
      })
    ).toEqual(['ok'])
  })

  it('calls the functions a column body runs, whatever a call names the same', () => {
    const base = new FhirPathEngine({
      model: r4Model,
      functions: { label: { expression: "'engine'" }, viaLabel: { expression: 'label()' } },
    })
    class PatientDto extends base.defineDto('Patient') {
      shout = this.column('label().upper()')
      // The body of a function the column calls reads the column's functions too.
      shoutVia = this.column('viaLabel().upper()')
      nested = this.column('shout().lower()')
      // The function alone gives the column its type.
      tag = this.column('label()')
    }
    const engine = base.register(PatientDto)
    const label = { expression: '1' }
    const cases: [string, unknown[]][] = [
      ['shout()', ['ENGINE']],
      ['shoutVia()', ['ENGINE']],
      ['nested()', ['engine']],
      ['tag().upper()', ['ENGINE']],
      // Outside a column body, the call's own function wins.
      ['label() + 1', [2]],
      ['viaLabel() + 1', [2]],
      ['shout() + (label() + 1).toString()', ['ENGINE2']],
    ]
    for (const [expression, expected] of cases) {
      for (const strict of [false, true]) {
        expect(engine.evaluate(expression, patient, { functions: { label }, strict }), expression).toEqual(expected)
      }
      const functions = { ...engine.defaults.functions, label }
      expect(analyzeExpression(expression, { model: r4Model, inputType: 'Patient', functions }), expression).toEqual([])
    }
    // The body's types reach the caller, so a wrong use of the column is still refused.
    expect(() => engine.evaluate('shout() + 1', patient, { functions: { label } })).toThrow(FhirPathTypeError)
    expect(() => engine.evaluate('shout() + 1', patient, { functions: { label }, strict: true })).toThrow(
      /\[operand-type\]/
    )
  })

  it('recognizes runtime type-name roots outside the FHIR model', () => {
    expect(strict.evaluate('String.length()', 'abc')).toEqual([3])
    expect(strict.evaluate('Integer.toString()', 12)).toEqual(['12'])
    expect(strict.evaluate('CustomResource.anything', { resourceType: 'CustomResource', anything: 'works' })).toEqual([
      'works',
    ])
    expect(
      strict.evaluate('opaque().Integer.toString()', undefined, {
        functions: { opaque: { minArity: 0, maxArity: 0, fn: () => 12 } },
      })
    ).toEqual(['12'])
  })
})
