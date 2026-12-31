import { describe, expect, expectTypeOf, it } from 'vitest'

import { analyzeExpression } from '../analyzer/analyze.ts'
import { FhirPathRuntimeError, FhirPathSyntaxError, ProjectionRowError } from '../errors.ts'
import type { Bundle, Condition, Observation, Patient } from '../r4/generated/type-maps.ts'
import { r4, r4Model } from '../r4/index.ts'
import type { TerminologyProvider } from '../terminology/provider.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { type AnyExpression, compile, CompiledExpression, type SingleCustomFunction } from './compile.ts'
import { BoundExpression, FhirPathEngine, recordEngines } from './engine.ts'
import type { Projection } from './project.ts'
import { fhirpath } from './tagged.ts'

const patient: Patient = {
  resourceType: 'Patient',
  id: 'example',
  active: true,
  birthDate: '1974-12-25',
  name: [
    { use: 'official', family: 'Chalmers', given: ['Peter', 'James'] },
    { use: 'usual', given: ['Jim'] },
  ],
  contact: [{ name: { family: 'du Marché' }, telecom: [{ system: 'phone', value: '555-0101' }] }],
}

const observation: Observation = {
  resourceType: 'Observation',
  status: 'final',
  code: { text: 'Weight' },
  valueQuantity: { value: 72.5, unit: 'kg' },
}

const otherPatient: Patient = { resourceType: 'Patient', id: 'other', birthDate: '1994-06-01', gender: 'female' }

// One entry deliberately has no resource (e.g. a transaction-response entry).
const searchset: Bundle = {
  resourceType: 'Bundle',
  type: 'searchset',
  entry: [{ resource: patient }, { fullUrl: 'urn:no-resource' }, { resource: otherPatient }],
}

describe('FhirPathEngine.evaluate', () => {
  it('compiles and evaluates in one call, typed, with the bound model', () => {
    const given = r4.evaluate('Patient.name.given', patient)
    expectTypeOf(given).toEqualTypeOf<string[]>()
    expect(given).toEqual(['Peter', 'James', 'Jim'])

    // Choice-stem navigation proves the model is actually applied.
    expect(r4.evaluate('Observation.value', observation)).toEqual([{ value: 72.5, unit: 'kg' }])
  })

  it('accepts a CompiledExpression', () => {
    expect(r4.evaluate(compile('Patient.name.family'), patient)).toEqual(['Chalmers'])
  })

  it('types a compiled expression with a declared root against that root', () => {
    const condition: Condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/example' },
      clinicalStatus: { coding: [{ code: 'active' }] },
    }
    const status = compile('clinicalStatus.coding.first().code', 'Condition')
    // The result infers on the declared root even for parsed JSON, as status.evaluate() does.
    const parsed = JSON.parse(JSON.stringify(condition)) as ReturnType<typeof JSON.parse>
    const fromParsed = r4.evaluate(status, parsed)
    expectTypeOf(fromParsed).toEqualTypeOf<string[]>()
    expect(fromParsed).toEqual(['active'])
    const first = r4.first(fhirpath('clinicalStatus.coding.first().code', 'Condition'), [condition])
    expectTypeOf(first).toEqualTypeOf<string | undefined>()
    expect(first).toBe('active')
    const bound = r4.compile('clinicalStatus.coding.first().code', 'Condition')
    expect(r4.evaluate(bound.expression, condition, { type: 'code' })).toEqual(['active'])
    expect(bound.evaluate([condition])).toEqual(['active'])

    // The input must be the declared type or an array of it, as for bound.evaluate().
    // @ts-expect-error a Patient is not the declared Condition
    void (() => r4.evaluate(status, patient))
    // @ts-expect-error a Patient is not the declared Condition, with `type` too
    void (() => r4.first(status, [patient], { type: 'code' }))
    // @ts-expect-error the root declared through engine.compile() holds for its expression too
    void (() => r4.evaluate(bound.expression, patient))
    // @ts-expect-error an unknown input is not a Condition
    void (() => r4.evaluate(status, parsed as unknown))
    // @ts-expect-error a Bundle is one resource, not the declared Condition
    void (() => r4.evaluate(status, searchset))
    // @ts-expect-error a Bundle is one resource, whatever its entries
    void (() => bound.evaluate({ resourceType: 'Bundle', entry: [{ resource: condition }] }))

    // The constructor's second argument declares the root as compile() does.
    const constructed = new CompiledExpression('clinicalStatus.coding.first().code', 'Condition')
    expect(r4.evaluate(constructed, condition)).toEqual(['active'])
    // @ts-expect-error a Patient is not the constructor's declared Condition
    void (() => r4.evaluate(constructed, patient))

    // A union of rooted expressions takes an input of any of their roots, as a table keyed by resourceType needs.
    const ids = { Patient: compile('id', 'Patient'), Condition: compile('id', 'Condition') }
    const resources: (Patient | Condition)[] = [patient, condition]
    expect(resources.map(resource => r4.first(ids[resource.resourceType], resource))).toEqual(['example', undefined])
    const either = resources.length > 1 ? fhirpath('id', 'Patient') : fhirpath('id', 'Condition')
    expectTypeOf(r4.first(either, patient)).toEqualTypeOf<string | undefined>()
  })

  it('types the input of test, evaluateTyped, and filter as evaluate types it', () => {
    const condition: Condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/example' },
      clinicalStatus: { coding: [{ code: 'active' }] },
    }
    const conditions = { resourceType: 'Bundle' as const, entry: [{ resource: condition }] }
    const active = compile("clinicalStatus.coding.code = 'active'", 'Condition')
    expect(r4.test(condition, active)).toBe(true)
    expect(r4.evaluateTyped(active, [condition]).map(item => item.value)).toEqual([true])
    expect(active.evaluateTyped(condition).map(item => item.value)).toEqual([true])
    const kept = r4.filter([condition], active)
    expectTypeOf(kept).toEqualTypeOf<Condition[]>()
    expect(kept).toEqual([condition])
    expect(r4.filter(conditions, active)).toEqual([condition])

    // A declared root holds for every engine method.
    // @ts-expect-error a Patient is not the declared Condition
    void (() => r4.test(patient, active))
    // @ts-expect-error a Patient is not the declared Condition
    void (() => r4.evaluateTyped(active, patient))
    // @ts-expect-error each item must be the declared Condition
    void (() => r4.filter([patient], active))
    // @ts-expect-error a Bundle's entries must be the declared Condition
    void (() => r4.filter(searchset, active))
    // @ts-expect-error the expression's own evaluateTyped() takes the input its evaluate() takes
    void (() => active.evaluateTyped(patient))

    // An expression that starts at a resource type takes that type, one filter() item at a time.
    // @ts-expect-error a Patient expression does not accept a Condition
    expect(r4.test(condition, 'Patient.active')).toBe(false)
    // @ts-expect-error a Patient expression does not accept a Condition
    expect(r4.evaluateTyped('Patient.active', condition)).toEqual([])
    // @ts-expect-error a Patient expression does not accept a Condition item
    expect(r4.filter([condition], 'Patient.active')).toEqual([])
    // @ts-expect-error a Patient expression does not accept a Condition
    expect(r4.compile('Patient.active').test(condition)).toBe(false)
    // @ts-expect-error a Patient expression does not accept a Condition
    expect(compile('Patient.active').evaluateTyped(condition)).toEqual([])
    // Without a declared root, any Bundle passes, as for evaluate(): its entry types are unknown.
    expect(r4.filter(searchset, 'Patient.active')).toEqual([patient])
  })

  it('binds env defaults and lets per-call options override them', () => {
    const engine = new FhirPathEngine({ model: r4Model, env: { threshold: 5 } })
    expect(engine.evaluate('%threshold + 1')).toEqual([6])
    expect(engine.evaluate('%threshold + 1', undefined, { env: { threshold: 10 } })).toEqual([11])
  })

  it('merges a per-call env per variable instead of replacing the bound one', () => {
    const engine = new FhirPathEngine({ model: r4Model, env: { threshold: 5 } })
    // The bound variable stays visible next to the per-call addition…
    expect(engine.evaluate('%threshold + %bonus', undefined, { env: { bonus: 2 } })).toEqual([7])
    // …the per-call value wins on the same name…
    expect(engine.evaluate('%threshold', undefined, { env: { threshold: 9, bonus: 2 } })).toEqual([9])
    // …in either spelling — `%name` and `name` are one variable, so a bound
    // `'%threshold'` key cannot shadow the per-call override via insertion order…
    const spelled = new FhirPathEngine({ model: r4Model, env: { threshold: 5, '%threshold': 6 } })
    expect(spelled.evaluate('%threshold', undefined, { env: { threshold: 9 } })).toEqual([9])
    // …a call can blank a bound variable by passing undefined…
    expect(engine.evaluate('%threshold.empty()', undefined, { env: { threshold: undefined } })).toEqual([true])
    // …and the bound defaults are untouched afterwards.
    expect(engine.evaluate('%threshold')).toEqual([5])
  })

  it('merges per-call custom functions per name instead of replacing the bound set', () => {
    const double = { minArity: 0, maxArity: 0, fn: (input: unknown[]) => input.map(v => (v as number) * 2) }
    const triple = { minArity: 0, maxArity: 0, fn: (input: unknown[]) => input.map(v => (v as number) * 3) }
    const engine = new FhirPathEngine({ model: r4Model, functions: { double } })
    // The bound function stays callable next to the per-call addition…
    expect(engine.evaluate('2.double() + 2.triple()', undefined, { functions: { triple } })).toEqual([10])
    // …the per-call record wins on the same name…
    expect(engine.evaluate('2.double()', undefined, { functions: { double: triple } })).toEqual([6])
    // …and the bound defaults are untouched afterwards.
    expect(engine.evaluate('2.double()')).toEqual([4])
  })

  it('gives plain values no item for a primitive with only extensions', () => {
    // FHIR JSON aligns `given` and `_given` with null entries, which the generated interfaces leave out.
    const masked = {
      resourceType: 'Patient',
      _birthDate: { extension: [{ url: 'http://example.org/data-absent-reason', valueCode: 'masked' }] },
      name: [{ given: ['A', null, 'C'], _given: [null, { extension: [{ url: 'http://x' }] }, null] }],
    } as unknown as Patient
    expect(r4.evaluate('Patient.birthDate', masked)).toEqual([])
    expect(r4.first('Patient.birthDate', masked)).toBeUndefined()
    expect(r4.evaluate('Patient.name.given', masked)).toEqual(['A', 'C'])
    // The node is still there for FHIRPath and for evaluateTyped().
    expect(r4.evaluate('Patient.birthDate.count()', masked)).toEqual([1])
    expect(r4.evaluate('Patient.birthDate.hasValue()', masked)).toEqual([false])
    expect(r4.evaluate('Patient.birthDate.extension.url', masked)).toEqual(['http://example.org/data-absent-reason'])
    expect(r4.evaluateTyped('Patient.birthDate', masked)).toMatchObject([{ type: 'FHIR.date', value: undefined }])
    expect(
      r4.project(masked, {
        birthDate: { path: 'Patient.birthDate', default: 'unknown' },
        given: { path: 'Patient.name.given', collection: true },
      })
    ).toEqual({ birthDate: 'unknown', given: ['A', 'C'] })
    const plain = { fn: (input: unknown[]) => input.length }
    expect(r4.evaluate('Patient.name.given.plain()', masked, { functions: { plain } })).toEqual([2])
  })

  it('returns a zero UTC offset as the data writes it', () => {
    const timed: Observation = {
      ...observation,
      effectiveDateTime: '2026-01-15T12:00:00+00:00',
      issued: '2026-01-15T12:00:00.120-00:00',
      meta: { lastUpdated: '2026-01-15T12:00:00.000Z' },
    }
    expect(r4.evaluate('Observation.effective', timed)).toEqual(['2026-01-15T12:00:00+00:00'])
    expect(r4.evaluate('Observation.issued', timed)).toEqual(['2026-01-15T12:00:00.120-00:00'])
    expect(r4.evaluate('Observation.meta.lastUpdated', timed)).toEqual(['2026-01-15T12:00:00.000Z'])
    expect(r4.evaluate('Observation.issued.toString()', timed)).toEqual(['2026-01-15T12:00:00.120-00:00'])
    // The spelling is text only: the three name the same instant.
    expect(r4.evaluate('Observation.effective = @2026-01-15T12:00:00Z', timed)).toEqual([true])
    expect(r4.evaluate('(Observation.issued | @2026-01-15T12:00:00.120Z).count()', timed)).toEqual([1])
    // A value computed from one keeps its offset as written, as any other offset is kept.
    expect(r4.evaluate('Observation.effective + 1 day', timed)).toEqual(['2026-01-16T12:00:00+00:00'])
    expect(r4.evaluate('Observation.effective.lowBoundary()', timed)).toEqual(['2026-01-15T12:00:00.000+00:00'])

    class TimedRow extends r4.defineView('Observation') {
      effective = this.column('effective.ofType(dateTime)')
      issued = this.column('issued')
    }
    expect({ ...TimedRow.from(timed) }).toEqual({
      effective: '2026-01-15T12:00:00+00:00',
      issued: '2026-01-15T12:00:00.120-00:00',
    })
  })

  it('keeps engine-only options out of the bound per-call defaults', () => {
    const engine = new FhirPathEngine({ model: r4Model, cacheSize: 10 })
    expect(engine.defaults).toEqual({ model: r4Model })
    expect(engine.evaluate('Patient.name.family', patient)).toEqual(['Chalmers'])
  })

  it('evaluateTyped keeps the internal representation', () => {
    const typed = r4.evaluateTyped('Patient.name.family', patient)
    expect(typed).toHaveLength(1)
    expect(typed[0]?.type).toBe('FHIR.string')
  })
})

describe('Bundle and array inputs', () => {
  it('treats an array of resources as the root collection', () => {
    expect(r4.evaluate('Patient.name.family', [patient, otherPatient])).toEqual(['Chalmers'])
    expect(r4.evaluate('Patient.id', [patient, observation, otherPatient])).toEqual(['example', 'other'])
  })

  it('treats a Bundle as one resource, as FHIRPath does', () => {
    const count = r4.evaluate('entry.count()', searchset)
    expectTypeOf(count).toEqualTypeOf<number[]>()
    expect(count).toEqual([3])
    expect(r4.test(searchset, "type = 'searchset'")).toBe(true)
    expect(r4.first('total', searchset)).toBeUndefined()
    expect(r4.evaluate('Bundle.entry.count()', [searchset])).toEqual([3])
    // The stateless form reads it the same way.
    expect(compile('entry.count()').evaluate(searchset, { model: r4Model })).toEqual([3])
    // The entries are a path away, with their types.
    const given = r4.evaluate('Bundle.entry.resource.ofType(Patient).name.given', searchset)
    expectTypeOf(given).toEqualTypeOf<string[]>()
    expect(given).toEqual(['Peter', 'James', 'Jim'])
    // @ts-expect-error a Patient expression does not take a Bundle, and finds nothing in one
    expect(r4.evaluate('Patient.id', searchset)).toEqual([])
  })

  it('takes a Bundle for a declared Bundle root and the entries for any other', () => {
    expect(r4.evaluate(compile('entry.count()', 'Bundle'), searchset)).toEqual([3])
    expect(r4.test(searchset, compile('entry.exists()', 'Bundle'))).toBe(true)
    const ids = r4.compile('id', 'Patient')
    expect(ids.evaluate([patient, otherPatient])).toEqual(['example', 'other'])
    // @ts-expect-error a Bundle is not the declared Patient
    void (() => ids.evaluate(searchset))
  })

  it('reads a Bundle as its entries in the per-resource methods, skipping entries without one', () => {
    expect(r4.filter(searchset, 'active')).toEqual([patient])
    expect(r4.project(searchset, { id: 'id' })).toEqual([{ id: 'example' }, { id: 'other' }])
    expect(r4.checkConstraints(searchset, [{ key: 'k', expression: 'id.exists()' }]).valid).toBe(true)
  })

  it('handles a Bundle without entries', () => {
    const empty = { resourceType: 'Bundle', type: 'searchset' } as const
    expect(r4.evaluate('entry.resource', empty)).toEqual([])
    expect(r4.filter(empty, 'active')).toEqual([])
    expect(r4.checkConstraints(empty, [{ key: 'k', expression: 'name.exists()' }]).valid).toBe(true)
  })
})

describe('FhirPathEngine.first', () => {
  it('returns the first value, typed as a scalar', () => {
    const family = r4.first('Patient.name.family', patient)
    expectTypeOf(family).toEqualTypeOf<string | undefined>()
    expect(family).toBe('Chalmers')
  })

  it('returns undefined on empty', () => {
    expect(r4.first('Patient.deceased', patient)).toBeUndefined()
  })
})

describe('FhirPathEngine.evaluateTypedAsync', () => {
  const VS = 'http://example.org/ValueSet/weights'
  const coded: Observation = {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: 'http://example.org/cs', code: 'w' }] },
  }
  const terminology: TerminologyProvider & { calls: number } = {
    calls: 0,
    async validateVS() {
      this.calls++
      return { resourceType: 'Parameters', parameter: [{ name: 'result', valueBoolean: true }] }
    },
  }

  it("evaluates with a per-call service and the engine's defaults", async () => {
    const engine = new FhirPathEngine({ model: r4Model, env: { vs: VS } })
    const result = await engine.evaluateTypedAsync('code.coding.where(memberOf(%vs))', coded, { terminology })
    expect(result.map(item => [item.type, item.value])).toEqual([
      ['FHIR.Coding', { system: 'http://example.org/cs', code: 'w' }],
    ])
    expect(terminology.calls).toBe(1)
  })

  it('returns the result itself under syncWhenPossible when no service is needed', () => {
    const result = r4.evaluateTypedAsync('status', coded, { syncWhenPossible: true })
    expect(Array.isArray(result) && result.map(item => item.type)).toEqual(['FHIR.code'])
  })

  it('types its result and its input as evaluateTyped() does', () => {
    expectTypeOf(r4.evaluateTypedAsync('status', coded)).toEqualTypeOf<Promise<TypedValue[]>>()
    expectTypeOf(r4.evaluateTypedAsync('status', coded, { syncWhenPossible: true })).toEqualTypeOf<
      TypedValue[] | Promise<TypedValue[]>
    >()
    const rooted = compile('status', 'Observation')
    // @ts-expect-error a Patient is not the declared Observation
    void (() => r4.evaluateTypedAsync(rooted, patient))
  })
})

describe('FhirPathEngine.compile', () => {
  it('returns a bound expression that needs no options', () => {
    const given = r4.compile('Patient.name.given')
    expect(given).toBeInstanceOf(BoundExpression)
    expect(given.source).toBe('Patient.name.given')
    expect(given.toString()).toBe('Patient.name.given')

    const values = given.evaluate(patient)
    expectTypeOf(values).toEqualTypeOf<string[]>()
    expect(values).toEqual(['Peter', 'James', 'Jim'])
    expect(given.first(patient)).toBe('Peter')
    expect(given.evaluateTyped(patient)).toHaveLength(3)
    expect(r4.compile("name.family = 'Chalmers'").test(patient)).toBe(true)
  })

  it('takes the type a relative expression runs against', () => {
    const family = r4.compile('name.family', 'Patient')
    expect(family).toBeInstanceOf(BoundExpression)
    // The declared root types the result even for parsed JSON, whose type names no resource.
    const parsed: unknown = JSON.parse(JSON.stringify(patient))
    const values = family.evaluate(parsed as ReturnType<typeof JSON.parse>)
    expectTypeOf(values).toEqualTypeOf<string[]>()
    expectTypeOf(r4.compile('name.family').evaluate(parsed as ReturnType<typeof JSON.parse>)).not.toEqualTypeOf<
      string[]
    >()
    expect(values).toEqual(['Chalmers'])
    expectTypeOf(family.first(patient)).toEqualTypeOf<string | undefined>()
    expect(family.first(patient)).toBe('Chalmers')
    expect(family.evaluate([patient, otherPatient])).toEqual(['Chalmers'])
    expect(family.evaluateTyped(patient)).toHaveLength(1)
    expect(family.test(patient)).toBe(true)
    // The declared root is the input type, as for the package-root compile().
    // @ts-expect-error an Observation is not the declared Patient
    void (() => family.evaluate(observation))
  })
})

describe('FhirPathEngine.test', () => {
  it('evaluates criteria with invariant semantics', () => {
    expect(r4.test(patient, "name.family = 'Chalmers'")).toBe(true)
    expect(r4.test(patient, "name.family = 'Nobody'")).toBe(false)
    // A single non-boolean item → true (spec "Singleton Evaluation of Collections"); empty → false (the criteria convention).
    expect(r4.test(patient, 'Patient.deceased')).toBe(false)
    expect(r4.test(patient, 'Patient.birthDate')).toBe(true)
  })

  it('rejects multi-item results instead of guessing', () => {
    expect(() => r4.test(patient, 'Patient.name.given')).toThrow(FhirPathRuntimeError)
  })
})

describe('FhirPathEngine.filter', () => {
  it('keeps the items matching the criteria', () => {
    const other: Patient = { resourceType: 'Patient', id: 'other', birthDate: '1994-06-01' }
    const filtered = r4.filter([patient, other], 'birthDate < @1990-01-01')
    expect(filtered).toEqual([patient])
    expectTypeOf(filtered).toEqualTypeOf<Patient[]>()
  })

  it('drops items whose criteria come up empty', () => {
    expect(r4.filter([patient], 'Patient.deceased')).toEqual([])
  })

  it('filters a Bundle by its entry resources', () => {
    expect(r4.filter(searchset, "gender = 'female'")).toEqual([otherPatient])
  })

  it('does not unwrap an item that is itself a Bundle', () => {
    // Unlike test(), per-item criteria see the item raw — no Bundle transparency,
    // no ambiguity throw — so bundles inside an array (or a bundle of bundles)
    // can be filtered by their own elements.
    expect(r4.filter([searchset], "type = 'searchset'")).toEqual([searchset])
  })
})

describe('FhirPathEngine.project', () => {
  it('shapes a typed row, scalar by default, collections on request', () => {
    const row = r4.project(patient, {
      id: 'Patient.id',
      family: 'Patient.name.family.first()',
      given: { path: 'Patient.name.given', collection: true },
      deceased: 'Patient.deceased.ofType(boolean)',
    })
    expectTypeOf(row.id).toEqualTypeOf<string | undefined>()
    expectTypeOf(row.given).toEqualTypeOf<string[]>()
    expectTypeOf(row.deceased).toEqualTypeOf<boolean | undefined>()
    expect(row).toEqual({
      id: 'example',
      family: 'Chalmers',
      given: ['Peter', 'James', 'Jim'],
      deceased: undefined,
    })
  })

  it('infers operator-shaped columns without repeating a type', () => {
    const row = r4.project(patient, {
      inferred: "(Patient.name.family + ' ' + Patient.name.given.join(' ')).trim()",
      name: { path: "(Patient.name.family + ' ' + Patient.name.given.join(' ')).trim()" },
      initials: { path: 'Patient.name.given.select(substring(0, 1))', collection: true, type: 'string' },
    })
    expectTypeOf(row.inferred).toEqualTypeOf<string | undefined>()
    expectTypeOf(row.name).toEqualTypeOf<string | undefined>()
    expectTypeOf(row.initials).toEqualTypeOf<string[]>()
    expect(row).toEqual({
      inferred: 'Chalmers Peter James Jim',
      name: 'Chalmers Peter James Jim',
      initials: ['P', 'J', 'J'],
    })
  })

  it('throws when a scalar column yields several values (SQL-on-FHIR column rule)', () => {
    // One resource has no position worth reporting; a batch names the row that
    // broke the rule, so a long export points at the record to look at.
    expect(() => r4.project(patient, { given: 'Patient.name.given' })).toThrow(
      "project(): column 'given' yielded 3 values; append first() or set collection: true"
    )
    expect(() => r4.project([otherPatient, patient], { given: 'Patient.name.given' })).toThrow(
      "project(): column 'given' yielded 3 values in row 1; append first() or set collection: true"
    )
  })

  it('produces one row per resource for arrays and Bundles', () => {
    const fromArray = r4.project([patient, otherPatient], { id: 'Patient.id', born: 'Patient.birthDate' })
    expectTypeOf(fromArray).toEqualTypeOf<Projection<{ id: 'Patient.id'; born: 'Patient.birthDate' }>[]>()
    expect(fromArray).toEqual([
      { id: 'example', born: '1974-12-25' },
      { id: 'other', born: '1994-06-01' },
    ])

    const fromWrappedBundle = r4.project([searchset], { bundleType: 'type' })
    expectTypeOf(fromWrappedBundle).toEqualTypeOf<{ bundleType: Bundle['type'] | undefined }[]>()
    expect(fromWrappedBundle).toEqual([{ bundleType: 'searchset' }])

    // The Bundle overload resolves to concrete typed rows, not just the alias:
    const fromBundle = r4.project(searchset, {
      id: 'Patient.id',
      family: 'Patient.name.family.first()',
      given: { path: 'Patient.name.given', collection: true },
    })
    expectTypeOf(fromBundle).toEqualTypeOf<{ id: string | undefined; family: string | undefined; given: string[] }[]>()
    expect(fromBundle).toEqual([
      { id: 'example', family: 'Chalmers', given: ['Peter', 'James', 'Jim'] },
      { id: 'other', family: undefined, given: [] },
    ])
  })

  it('sets %rowIndex and %rowTotal to the row position, overriding same-named caller env', () => {
    const anonymous: Patient = { resourceType: 'Patient' }
    const rows = r4.project(
      [patient, anonymous],
      {
        key: { path: '(Patient.id | %rowIndex.toString()).first()', type: 'string' },
        pos: '%rowIndex',
        of: '%rowTotal',
      },
      { env: { rowIndex: 99, rowTotal: 99 } }
    )
    expect(rows).toEqual([
      { key: 'example', pos: 0, of: 2 },
      { key: '1', pos: 1, of: 2 },
    ])

    // Both spellings at once cannot spoof either: '%rowIndex' normalizes onto the
    // same key as the row's `index` instead of outliving it in insertion order.
    expect(r4.project([patient, anonymous], { pos: '%rowIndex' }, { env: { rowIndex: 99, '%rowIndex': 98 } })).toEqual([
      { pos: 0 },
      { pos: 1 },
    ])

    // A single resource is row 0 of 1, so the same columns work unchanged.
    expect(r4.project(patient, { pos: '%rowIndex', of: '%rowTotal' })).toEqual({ pos: 0, of: 1 })
  })

  it('compiles every column before rows run, so a malformed column throws even with no rows', () => {
    expect(() => r4.project([], { bad: 'name..family' })).toThrow(FhirPathSyntaxError)
  })

  it("as: 'Date' coerces date-valued columns to JS Dates", () => {
    const dated: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Weight' },
      effectiveDateTime: '2026-01-05T08:30:00Z',
    }
    const row = r4.project(dated, {
      at: { path: 'Observation.effective.ofType(dateTime)', as: 'Date' },
      month: { path: "'2026-01'", as: 'Date' }, // partial date → local start of its period
      missing: { path: 'Observation.issued', as: 'Date' },
      invalid: { path: "'not-a-date'", as: 'Date' },
      all: { path: "(Observation.effective.ofType(dateTime) | 'nope')", collection: true, as: 'Date' },
    })
    expectTypeOf(row.at).toEqualTypeOf<Date | undefined>()
    expectTypeOf(row.all).toEqualTypeOf<Date[]>()
    expect(row.at).toEqual(new Date('2026-01-05T08:30:00Z'))
    expect(row.month).toEqual(new Date(2026, 0, 1))
    expect(row.missing).toBeUndefined()
    expect(row.invalid).toBeUndefined()
    expect(row.all).toEqual([new Date('2026-01-05T08:30:00Z')])
  })

  it.each(['America/Sao_Paulo', 'UTC', 'Asia/Tokyo'])("as: 'Date' keeps the written day in %s", timezone => {
    vi.stubEnv('TZ', timezone)
    try {
      const born = (birthDate: string): Date | undefined =>
        r4.project({ resourceType: 'Patient', birthDate }, { born: { path: 'birthDate', as: 'Date' } }).born
      const fields = (date: Date | undefined): (number | undefined)[] => [
        date?.getFullYear(),
        date?.getMonth(),
        date?.getDate(),
      ]
      expect(fields(born('1990-03-15'))).toEqual([1990, 2, 15])
      // Clocks in Sao Paulo skipped the midnight of this day.
      expect(fields(born('2018-11-04'))).toEqual([2018, 10, 4])
      expect(fields(born('1990'))).toEqual([1990, 0, 1])
      expect(fields(born('0090-03-15'))).toEqual([90, 2, 15])
      expect(born('2023-02-29')).toBeUndefined()
      expect(born('2023-13')).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('applies the scalar-column rule before the Date coercion drops unparseable values', () => {
    expect(() => r4.project(patient, { d: { path: "('nope' | '2020')", as: 'Date' } })).toThrow(
      /column 'd' yielded 2 values/
    )
  })

  it('test columns evaluate as boolean criteria (empty → false), like engine.test()', () => {
    const row = r4.project(patient, {
      isActive: { test: 'Patient.active = true' },
      isDeceased: { test: 'Patient.deceased.ofType(boolean)' }, // empty → false
      hasName: { test: 'Patient.name.exists()' },
    })
    expectTypeOf(row.isActive).toEqualTypeOf<boolean>()
    expect(row).toEqual({ isActive: true, isDeceased: false, hasName: true })
  })

  it('default fills an empty result and substitutes for undefined in the type', () => {
    const row = r4.project(patient, {
      maiden: { path: "Patient.name.where(use = 'maiden').family", default: null },
      family: { path: 'Patient.name.family.first()', default: '' },
      gender: { path: 'Patient.gender', default: 'unknown' as const },
    })
    expectTypeOf(row.maiden).toEqualTypeOf<string | null>()
    expectTypeOf(row.family).toEqualTypeOf<string>()
    expect(row).toEqual({ maiden: null, family: 'Chalmers', gender: 'unknown' })
  })

  it('an as-function maps each value and sets the column type from its return', () => {
    const row = r4.project(patient, {
      shout: { path: 'Patient.name.family.first()', as: value => String(value).toUpperCase() },
      initials: { path: 'Patient.name.given', collection: true, as: value => String(value).charAt(0) },
      // Coercion order: as runs on values, then default fills an empty result.
      nickname: { path: "Patient.name.where(use = 'nickname').given", as: value => String(value), default: '—' },
    })
    expectTypeOf(row.shout).toEqualTypeOf<string | undefined>()
    expectTypeOf(row.initials).toEqualTypeOf<string[]>()
    expectTypeOf(row.nickname).toEqualTypeOf<string>()
    expect(row).toEqual({ shout: 'CHALMERS', initials: ['P', 'J', 'J'], nickname: '—' })
  })

  it('map decodes a value by string key, with default as the fallback for misses', () => {
    type Tone = 'success' | 'neutral'
    const tones: Record<string, Tone> = { final: 'success', amended: 'neutral' }
    const row = r4.project(observation, {
      tone: { path: 'Observation.status', choices: tones, default: 'neutral' as Tone },
      // A miss becomes empty, so default fills it — the retry-with-fallback idiom.
      label: { path: 'Observation.status', choices: { registered: 'Ordered' }, default: 'Result' },
      // Literal maps infer the union of their value types.
      flagged: { path: 'Observation.status', choices: { final: false, preliminary: true } },
    })
    expectTypeOf(row.tone).toEqualTypeOf<Tone>()
    expectTypeOf(row.flagged).toEqualTypeOf<boolean | undefined>()
    expect(row).toEqual({ tone: 'success', label: 'Result', flagged: false })
  })

  it('map matches own keys only and non-primitive values never match', () => {
    const row = r4.project(observation, {
      // 'toString' exists on Object.prototype; hasOwn keeps it a miss.
      proto: { path: "'toString'", choices: { final: 'x' }, default: 'missed' },
      // Non-string primitives key via String(); complex values never match.
      numeric: { path: 'Observation.value.ofType(Quantity).value', choices: { '72.5': 'ok' } },
      complex: { path: 'Observation.code', choices: { '[object Object]': 'never' }, default: 'missed' },
      // In a collection column, misses drop instead of erroring.
      some: { path: "('final' | 'nope')", collection: true, choices: { final: 'kept' } },
    })
    expect(row).toEqual({ proto: 'missed', numeric: 'ok', complex: 'missed', some: ['kept'] })
  })

  it('a column declares at most one of as, map, enum — rejected at compile and plan time', () => {
    // @ts-expect-error -- as and map are mutually exclusive; planning also checks untyped callers
    expect(() => r4.project([], { bad: { path: 'Patient.gender', as: String, choices: { male: 'M' } } })).toThrow(
      "column 'bad' declares more than one of 'as', 'choices', 'enum'"
    )
    // @ts-expect-error -- enum and as are mutually exclusive; planning also checks untyped callers
    expect(() => r4.project([], { bad: { path: 'Patient.gender', enum: ['male'], as: String } })).toThrow(
      "column 'bad' declares more than one of 'as', 'choices', 'enum'"
    )
  })

  it('enum types the column as the union of its strings and checks it at runtime', () => {
    const row = r4.project(observation, {
      status: { path: 'Observation.status', enum: ['final', 'amended'], default: 'final' },
      // A value outside the list becomes empty, so default catches it.
      other: { path: 'Observation.status', enum: ['registered'], default: 'unexpected' },
    })
    expectTypeOf(row.status).toEqualTypeOf<'final' | 'amended'>()
    expectTypeOf(row.other).toEqualTypeOf<'registered' | 'unexpected'>()
    expect(row).toEqual({ status: 'final', other: 'unexpected' })
  })

  it('map accepts a display table: rows keyed by code, pick naming the field', () => {
    type Tone = 'success' | 'info' | 'neutral'
    const statusMeta: { code: string; label: string; tone: Tone }[] = [
      { code: 'final', label: 'Final', tone: 'success' },
      { code: 'registered', label: 'Ordered', tone: 'info' },
      // A duplicate code never shadows an earlier row — first wins, like where().first().
      { code: 'final', label: 'Shadowed', tone: 'neutral' },
    ]
    const row = r4.project(observation, {
      label: { path: 'Observation.status', choices: statusMeta, pick: 'label', default: 'Result' },
      tone: { path: 'Observation.status', choices: statusMeta, pick: 'tone', default: 'neutral' as Tone },
      // No pick: the whole matching row.
      meta: { path: 'Observation.status', choices: statusMeta },
      // A value no row's code matches falls back to default.
      missing: { path: "'cancelled'", choices: statusMeta, pick: 'label', default: 'Result' },
    })
    expectTypeOf(row.label).toEqualTypeOf<string>()
    expectTypeOf(row.tone).toEqualTypeOf<Tone>()
    expectTypeOf(row.meta).toEqualTypeOf<{ code: string; label: string; tone: Tone } | undefined>()
    expect(row).toEqual({
      label: 'Final',
      tone: 'success',
      meta: { code: 'final', label: 'Final', tone: 'success' },
      missing: 'Result',
    })
  })

  it('pick requires the table form of map and a field its rows carry — rejected at compile and plan time', () => {
    // @ts-expect-error -- pick needs the table form of map; planning also checks untyped callers
    expect(() => r4.project([], { bad: { path: 'Patient.gender', choices: { male: 'M' }, pick: 'label' } })).toThrow(
      "column 'bad' has 'pick' without a table 'choices'"
    )
    // @ts-expect-error -- pick without a map; planning also checks untyped callers
    expect(() => r4.project([], { bad: { path: 'Patient.gender', pick: 'label' } })).toThrow(
      "column 'bad' has 'pick' without a table 'choices'"
    )
    expect(() =>
      r4.project([], { bad: { path: 'Patient.gender', choices: [{ code: 'male', label: 'M' }], pick: 'lable' } })
    ).toThrow("column 'bad' picks 'lable', which no row of its table has")
  })
})

describe('project(): onRowError', () => {
  const twoGiven: Patient = { resourceType: 'Patient', id: 'bad', name: [{ given: ['Peter', 'James'] }] }
  const batch = [otherPatient, twoGiven, { resourceType: 'Patient', id: 'third' } satisfies Patient]

  it('skips a failing row, returns the others, and describes the failure', () => {
    const failures: ProjectionRowError[] = []
    const rows = r4.project(
      batch,
      { id: 'Patient.id', given: 'Patient.name.given', total: '%rowTotal' },
      {
        onRowError: error => {
          expectTypeOf(error).toEqualTypeOf<ProjectionRowError>()
          failures.push(error)
          return 'skip'
        },
      }
    )
    expect(rows).toEqual([
      { id: 'other', given: undefined, total: 3 },
      { id: 'third', given: undefined, total: 3 },
    ])
    expect(failures).toHaveLength(1)
    const [failure] = failures
    expect(failure).toBeInstanceOf(ProjectionRowError)
    expect(failure).toMatchObject({ index: 1, total: 3, column: 'given' })
    expect(failure?.message).toBe("project(): row 1 failed in column 'given'")
    // The cause is the error the default path throws, message unchanged.
    expect(failure?.cause).toBeInstanceOf(FhirPathRuntimeError)
    expect((failure?.cause as Error).message).toBe(
      "project(): column 'given' yielded 2 values in row 1; append first() or set collection: true"
    )
    expect(failure?.subject).toBe(twoGiven)
  })

  it('keeps the subject out of enumeration and serialization', () => {
    let failure: ProjectionRowError | undefined
    r4.project(batch, { given: 'Patient.name.given' }, { onRowError: error => ((failure = error), 'skip') })
    expect(Object.keys(failure ?? {})).not.toContain('subject')
    expect(JSON.stringify(failure)).not.toContain('Peter')
  })

  it("'stop' throws the row error, and a throwing callback propagates its own error", () => {
    const columns = { given: 'Patient.name.given' }
    let seen: ProjectionRowError | undefined
    let thrown: unknown
    try {
      r4.project(batch, columns, { onRowError: error => ((seen = error), 'stop') })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(seen)
    expect(thrown).toBeInstanceOf(ProjectionRowError)
    expect((thrown as ProjectionRowError).cause).toBeInstanceOf(FhirPathRuntimeError)
    const own = new Error('dead-letter queue is full')
    expect(() =>
      r4.project(batch, columns, {
        onRowError: () => {
          throw own
        },
      })
    ).toThrow(own)
  })

  it('locates errors raised deep in an expression or by a host conversion', () => {
    const seen: (string | undefined)[] = []
    const shaperError = new Error('shaper failed')
    const rows = r4.project(
      batch,
      {
        id: 'Patient.id',
        greeting: "Patient.name.given & '!'",
        tag: {
          path: 'Patient.id',
          as: (id: unknown) => {
            if (id === 'third') {
              throw shaperError
            }
            return id
          },
        },
      },
      { onRowError: error => (seen.push(`${error.index}:${error.column}`), 'skip') }
    )
    expect(rows).toEqual([{ id: 'other', greeting: '!', tag: 'other' }])
    expect(seen).toEqual(['1:greeting', '2:tag'])
  })

  it('reports a failure before any column with no column name', () => {
    let failure: ProjectionRowError | undefined
    const rows = r4.project(
      [patient],
      { id: 'Patient.id' },
      { env: { loinc: 'x' }, vars: { loinc: "'y'" }, onRowError: error => ((failure = error), 'skip') }
    )
    expect(rows).toEqual([])
    expect(failure?.column).toBeUndefined()
    expect(failure?.message).toBe('project(): row 0 failed')
  })

  it('numbers Bundle rows as %rowIndex does', () => {
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{}, { resource: twoGiven }, { resource: otherPatient }],
    }
    const indexes: number[] = []
    const rows = r4.project(
      bundle,
      { given: 'Patient.name.given', index: '%rowIndex' },
      { onRowError: error => (indexes.push(error.index), 'skip') }
    )
    expect(rows).toEqual([{ given: undefined, index: 1 }])
    expect(indexes).toEqual([0])
  })

  it('accepts onRowError only for an array or a Bundle', () => {
    // @ts-expect-error -- one subject has no other rows to keep; catch its error instead
    r4.project(patient, { id: 'Patient.id' }, { onRowError: () => 'skip' })
    const either = patient as Patient | Patient[]
    // @ts-expect-error -- the input may be one subject, whose skipped row would come back undefined
    r4.project(either, { id: 'Patient.id' }, { onRowError: () => 'skip' })
  })
})

describe('vars: per-call FHIRPath bindings', () => {
  const weighed: Observation = {
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'Weight' },
    valueQuantity: { value: 72.5, unit: 'kg', code: 'kg' },
    effectiveDateTime: '2026-01-05T08:30:00Z',
  }

  it('binds expressions evaluated against the input, before the main expression', () => {
    expect(r4.evaluate('%w', weighed, { vars: { w: 'Observation.value.ofType(Quantity).value' } })).toEqual([72.5])
    // Both spellings name the same variable, like env keys.
    expect(r4.evaluate('%w', weighed, { vars: { '%w': 'Observation.status' } })).toEqual(['final'])
  })

  it('keeps bindings typed: a Quantity var compares by unit where env data cannot', () => {
    const asVar = r4.evaluate("%w > 70000 'g'", weighed, { vars: { w: 'Observation.value.ofType(Quantity)' } })
    expect(asVar).toEqual([true])
    // The same value through env arrives as an untyped object and cannot compare.
    expect(() => r4.evaluate("%w > 70000 'g'", weighed, { env: { w: { value: 72.5, unit: 'kg' } } })).toThrow()
  })

  it('binds in declaration order, so later vars reference earlier ones', () => {
    expect(r4.evaluate('%b', patient, { vars: { a: 'Patient.id', b: "%a & '!'" } })).toEqual(['example!'])
  })

  it('vars see env; a var may not override an environment variable', () => {
    expect(r4.evaluate('%tagged', patient, { env: { tag: 'v1' }, vars: { tagged: "id & '-' & %tag" } })).toEqual([
      'example-v1',
    ])
    expect(() => r4.evaluate('%tag', patient, { env: { tag: 'v1' }, vars: { tag: 'id' } })).toThrow(
      'Cannot override the environment variable %tag with a var'
    )
    expect(() => r4.evaluate('%loinc', patient, { vars: { loinc: "'nope'" } })).toThrow(
      'Cannot override the environment variable %loinc with a var'
    )
  })

  it('defineVariable() cannot rebind a var, matching its own scope rule', () => {
    expect(() => r4.evaluate("defineVariable('w', 1).select(%w)", weighed, { vars: { w: 'status' } })).toThrow(
      'Variable %w is already defined in this scope'
    )
  })

  it('a variable defined inside a var or a column stays there', () => {
    const vars = { inner: "defineVariable('t', status).select(%t)" }
    expect(() => r4.evaluate('%t', weighed, { vars })).toThrow('Undefined environment variable %t')
    expect(() => r4.evaluate('%later', weighed, { vars: { ...vars, later: '%t' } })).toThrow(
      'Undefined environment variable %t'
    )
    expect(() => r4.project(weighed, { inner: "defineVariable('t', status).select(%t)", later: '%t' })).toThrow(
      'Undefined environment variable %t'
    )
    expect(r4.project(weighed, { inner: "defineVariable('t', status).select(%t)", same: '%inner' }, { vars })).toEqual({
      inner: 'final',
      same: 'final',
    })
  })

  it('merges engine-bound vars with per-call vars per name', () => {
    const engine = new FhirPathEngine({ model: r4Model, vars: { kind: 'code.text', status: 'status' } })
    expect(engine.evaluate('%kind & %status', weighed, { vars: { status: "'overridden'" } })).toEqual([
      'Weightoverridden',
    ])
  })

  it('a pre-computed TypedValue[] binds directly, without evaluation', () => {
    const typed = r4.evaluateTyped('Observation.effective.ofType(dateTime)', weighed)
    expect(r4.evaluate('%at < now()', weighed, { vars: { at: typed } })).toEqual([true])
  })

  it('test() and filter() accept vars too', () => {
    expect(r4.test(weighed, "%w > 70 'kg'", { vars: { w: 'value.ofType(Quantity)' } })).toBe(true)
    // Only `weighed` carries a UCUM code; the criteria's var comes up empty for the other.
    expect(
      r4.filter([weighed, observation], "%unit = 'kg'", { vars: { unit: 'value.ofType(Quantity).code' } })
    ).toEqual([weighed])
  })

  it('project() resolves vars once per row, with the row as focus and %rowIndex in scope', () => {
    const rows = r4.project(
      [patient, otherPatient],
      {
        who: { path: '%label', type: 'string' },
        birthYear: { path: '%born.toString().substring(0, 4)', type: 'string' },
      },
      { vars: { label: "id & '@' & %rowIndex.toString()", born: 'Patient.birthDate' } }
    )
    expect(rows).toEqual([
      { who: 'example@0', birthYear: '1974' },
      { who: 'other@1', birthYear: '1994' },
    ])
  })

  it('project() vars express a correlated left join: unmatched rows survive with defaults', () => {
    const orders = [
      { resourceType: 'ServiceRequest', id: 'sr1', status: 'active', intent: 'order' },
      { resourceType: 'ServiceRequest', id: 'sr2', status: 'active', intent: 'order' },
    ]
    const reports = [{ orderId: 'sr1', report: { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final' } }]
    const rows = r4.project(
      orders,
      {
        id: { path: 'ServiceRequest.id', type: 'string' },
        reportStatus: { path: '%report.status', type: 'string', default: 'waiting' },
        reportId: { path: '%report.id', type: 'string', default: null },
      },
      { env: { reports }, vars: { report: '%reports.where(orderId = %context.id).report' } }
    )
    expect(rows).toEqual([
      { id: 'sr1', reportStatus: 'final', reportId: 'dr1' },
      { id: 'sr2', reportStatus: 'waiting', reportId: null },
    ])
  })
})

describe('engine defaults', () => {
  // Engine defaults are snapshotted and frozen at construction; per-call options are read afresh.
  it('snapshots and freezes engine defaults, while per-call records still apply on every call', () => {
    const env: Record<string, unknown> = { site: 'engine', tags: ['a'] }
    const vars = { label: "id & '!'" }
    const engine = new FhirPathEngine({
      model: r4Model,
      env,
      functions: { shout: { expression: "id & '!!'" } },
      vars,
    })
    expect(Object.isFrozen(engine.defaults)).toBe(true)
    expect(Object.isFrozen(engine.defaults.env)).toBe(true)
    expect(Object.isFrozen(engine.defaults.functions)).toBe(true)
    expect(Object.isFrozen(engine.defaults.vars)).toBe(true)
    // Caller-owned input records are never frozen.
    expect(Object.isFrozen(env)).toBe(false)
    expect(Object.isFrozen(vars)).toBe(false)
    expect(() => Object.assign(engine.defaults.env ?? {}, { other: 'x' })).toThrow(TypeError)
    expect(() => Object.assign(engine.defaults.functions ?? {}, { other: { expression: 'id' } })).toThrow(TypeError)
    expect(() => Object.assign(engine.defaults.vars ?? {}, { label: 'id' })).toThrow(TypeError)
    // The types refuse the writes the freeze would throw for.
    expect(() => {
      // @ts-expect-error -- the env record is read-only
      engine.defaults.env!['site'] = 'x'
    }).toThrow(TypeError)
    expect(() => {
      // @ts-expect-error -- the functions record is read-only
      engine.defaults.functions!['other'] = { expression: 'id' }
    }).toThrow(TypeError)
    expect(() => {
      // @ts-expect-error -- the vars record is read-only
      engine.defaults.vars!['label'] = 'id'
    }).toThrow(TypeError)

    // Mutating caller-owned records after construction has no effect on the engine.
    env['site'] = 'changed'
    ;(env['tags'] as string[]).push('b')
    vars.label = "id & '?'"
    expect(engine.evaluate('%site | %tags | shout() | %label', patient)).toEqual([
      'engine',
      'a',
      'example!!',
      'example!',
    ])

    // Per-call options still override and are read anew on every call.
    const callFunctions = { shout: { expression: "id & '1'" } }
    const callFnEnv = { mark: 'm1' }
    const withLocalEnv = { tagged: { expression: "id & ':' & %mark", env: callFnEnv } }
    expect(engine.evaluate('shout()', patient, { functions: callFunctions })).toEqual(['example1'])
    callFunctions.shout = { expression: "id & '2'" }
    expect(engine.evaluate('shout()', patient, { functions: callFunctions })).toEqual(['example2'])
    expect(engine.evaluate('tagged()', patient, { functions: withLocalEnv })).toEqual(['example:m1'])
    callFnEnv.mark = 'm2'
    expect(engine.evaluate('tagged()', patient, { functions: withLocalEnv })).toEqual(['example:m2'])
    expect(engine.evaluate('shout() | %label', patient)).toEqual(['example!!', 'example!'])
  })

  it('snapshots the declared types of variables when the engine is built', () => {
    const varTypes: Record<string, { type: 'Patient' | 'Condition' }> = { who: { type: 'Patient' } }
    const engine = new FhirPathEngine({ model: r4Model, varTypes })
    const options = { env: { raw: patient }, vars: { who: '%raw' }, strict: true } as const
    const before = engine.evaluate('%who.birthDate', undefined, options)
    // A Condition has no birthDate, so strict evaluation would refuse the expression.
    varTypes['who'] = { type: 'Condition' }
    expect(engine.evaluate('%who.birthDate', undefined, options)).toEqual(before)
    expect(Object.isFrozen(engine.defaults.varTypes)).toBe(true)
    expect(Object.isFrozen(varTypes)).toBe(false)
  })

  it('snapshots native functions and their signatures when the engine is built', () => {
    const types = ['Patient']
    const functions = {
      typed: { fn: (): unknown => 'a', signature: { input: { types } } },
      untyped: { fn: (): unknown => 'a' },
    }
    const engine = new FhirPathEngine({ model: r4Model, functions })
    expect(engine.evaluate('typed() | untyped()', patient)).toEqual(['a'])
    // Mutating the caller's declaration after construction has no effect.
    functions.typed.fn = () => 'b'
    functions.untyped.fn = () => 'c'
    types[0] = 'Observation'
    expect(engine.evaluate('typed() | untyped()', patient)).toEqual(['a'])
    expect(Object.isFrozen(engine.defaults.functions?.['typed'])).toBe(true)
    // A declaration the caller froze is copied too: its signature is still the caller's object.
    const frozenTypes = ['Patient']
    const frozen = new FhirPathEngine({
      model: r4Model,
      functions: { tag: Object.freeze({ fn: (): unknown => 'ok', signature: { input: { types: frozenTypes } } }) },
    })
    frozenTypes[0] = 'Observation'
    expect(frozen.evaluate('tag()', patient)).toEqual(['ok'])
  })

  it('snapshots expression functions, local env, signatures, and overload lists when the engine is built', () => {
    const fnEnv = { suffix: '!' }
    const fromText = { expression: 'id & %suffix', env: fnEnv }
    const fromCompiled: { expression: AnyExpression } = { expression: compile("id & '!'") }
    const tag = { expression: "id & '!'", signature: { input: { types: ['Patient'] } } }
    const overloads = [{ expression: "'observation'", signature: { input: { types: ['Observation'] } } }]
    const engine = new FhirPathEngine({
      model: r4Model,
      functions: { fromText, fromCompiled, tag, kind: { overloads } },
    })
    const errors = (expression: string): string[] =>
      analyzeExpression(expression, {
        model: r4Model,
        inputType: 'Patient',
        functions: engine.defaults.functions ?? {},
      }).map(found => found.code)
    const refused = "Function 'kind' expects FHIR.Observation as input, but the focus is FHIR.Patient"

    // Mutating caller-owned objects has no effect before or after the first call.
    fnEnv.suffix = '?'
    fromText.expression = "id & '?'"
    fromCompiled.expression = compile("id & '?'")
    tag.signature.input = { types: ['Observation'] }
    overloads.push({ expression: "'patient'", signature: { input: { types: ['Patient'] } } })
    expect(engine.evaluate('fromText() | fromCompiled() | tag()', patient)).toEqual(['example!'])
    expect(() => engine.evaluate('kind()', patient)).toThrow(refused)
    tag.signature.input.types = ['Condition']
    overloads.length = 0
    expect(engine.evaluate('tag()', patient)).toEqual(['example!'])
    expect(() => engine.evaluate('kind()', patient)).toThrow(refused)

    // The analyzer reads the same snapshotted declaration that evaluation runs.
    expect(errors('tag()')).toEqual([])
    expect(engine.evaluate('tag()', patient, { strict: true })).toEqual(['example!'])
    expect(errors('kind()')).toEqual(['input-type'])

    // Writes through engine.defaults throw where they happen.
    const owned = engine.defaults.functions ?? {}
    expect(() => {
      Object.assign(owned['tag']?.signature?.input ?? {}, { types: ['Observation'] })
    }).toThrow(TypeError)
    expect(() => {
      const kind = owned['kind']
      if (kind !== undefined && 'overloads' in kind) {
        ;(kind.overloads as SingleCustomFunction[]).push({ expression: "'patient'" })
      }
    }).toThrow(TypeError)
  })
})

describe('evaluate/first result type declaration', () => {
  const displayName =
    "(Patient.name.where(use = 'official') | Patient.name).first().select(given.first() & ' ' & family)"

  it('keeps explicit declarations compatible with newly inferred operators', () => {
    const untyped = r4.first(displayName, patient)
    expectTypeOf(untyped).toEqualTypeOf<string | undefined>()

    const name = r4.first(displayName, patient, { type: 'string' })
    expectTypeOf(name).toEqualTypeOf<string | undefined>()
    expect(name).toBe('Peter Chalmers')

    const list = r4.evaluate(displayName, patient, { type: 'string' })
    expectTypeOf(list).toEqualTypeOf<string[]>()
    expect(list).toEqual(['Peter Chalmers'])
  })

  it('keeps literal inference when type is absent, with or without other options', () => {
    const given = r4.first('Patient.name.given', patient, { env: { unused: 1 } })
    expectTypeOf(given).toEqualTypeOf<string | undefined>()
    expect(given).toBe('Peter')
  })

  it('works on bound expressions and composes with other per-call options', () => {
    const bound = r4.compile(displayName)
    const name = bound.first(patient, { env: { unused: 1 }, type: 'string' })
    expectTypeOf(name).toEqualTypeOf<string | undefined>()
    expect(name).toBe('Peter Chalmers')
    expectTypeOf(bound.evaluate(patient, { type: 'string' })).toEqualTypeOf<string[]>()
  })

  it('cannot be bound as an engine default', () => {
    // @ts-expect-error `type` is per-call only; EngineOptions does not carry it
    void new FhirPathEngine({ model: r4Model, type: 'string' })
  })

  it('reads the expression type from the expression argument only, not from the input', () => {
    const condition: Condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/example' },
      clinicalStatus: { coding: [{ code: 'active' }] },
    }
    const rooted = compile('clinicalStatus.coding.first().code', 'Condition')
    const unrooted = compile('clinicalStatus.coding.first().code')

    const rootedList = r4.evaluate(rooted, condition, { type: 'code' })
    expectTypeOf(rootedList).toEqualTypeOf<string[]>()
    expect(rootedList).toEqual(['active'])
    const rootedFirst = r4.first(rooted, [condition], { type: 'code' })
    expectTypeOf(rootedFirst).toEqualTypeOf<string | undefined>()
    expect(rootedFirst).toBe('active')

    const unrootedList = r4.evaluate(unrooted, [condition], { type: 'code' })
    expectTypeOf(unrootedList).toEqualTypeOf<string[]>()
    expect(unrootedList).toEqual(['active'])
    const unrootedFirst = r4.first(unrooted, condition, { type: 'code' })
    expectTypeOf(unrootedFirst).toEqualTypeOf<string | undefined>()
    expect(unrootedFirst).toBe('active')

    expectTypeOf(r4.evaluate('Condition.clinicalStatus.coding.code', condition, { type: 'code' })).toEqualTypeOf<
      string[]
    >()
    expectTypeOf(r4.first('clinicalStatus.coding.code', [condition], { type: 'code' })).toEqualTypeOf<
      string | undefined
    >()

    const bound = r4.compile('clinicalStatus.coding.first().code', 'Condition')
    expectTypeOf(bound.evaluate(condition, { type: 'code' })).toEqualTypeOf<string[]>()
    expectTypeOf(bound.first([condition], { type: 'code' })).toEqualTypeOf<string | undefined>()
    expect(bound.first([condition], { type: 'code' })).toBe('active')
    // @ts-expect-error the declared Condition root does not accept a Patient
    void (() => bound.evaluate(patient, { type: 'code' }))

    // @ts-expect-error a Patient expression does not accept a Condition, with or without `type`
    expect(r4.evaluate('Patient.name.given', condition, { type: 'string' })).toEqual([])
    // @ts-expect-error a Patient expression does not accept a Condition, with or without `type`
    expect(r4.first('Patient.name.given', condition, { type: 'string' })).toBeUndefined()
  })
})

describe('FhirPathEngine.checkConstraints', () => {
  const contactRule = {
    key: 'pat-1',
    severity: 'error',
    human: 'Contact needs a name or telecom',
    expression: 'contact.all(name.exists() or telecom.exists())',
  } as const

  it('passes when every constraint holds', () => {
    const result = r4.checkConstraints(patient, [contactRule])
    expect(result.valid).toBe(true)
    expect(result.issues).toEqual([])
    expect(result.toOperationOutcome()).toEqual({
      resourceType: 'OperationOutcome',
      issue: [{ severity: 'information', code: 'informational', details: { text: 'All constraints passed' } }],
    })
  })

  it('reports failed constraints; warnings do not invalidate', () => {
    const result = r4.checkConstraints(patient, [
      contactRule,
      { key: 'no-jim', human: 'No Jims allowed', expression: "(name.given contains 'Jim').not()" },
      { key: 'w-1', severity: 'warning', human: 'Prefer a gender', expression: 'gender.exists()' },
    ])
    expect(result.valid).toBe(false)
    expect(result.issues.map(issue => [issue.key, issue.severity])).toEqual([
      ['no-jim', 'error'], // severity defaults to error
      ['w-1', 'warning'],
    ])

    const outcome = result.toOperationOutcome()
    expect(outcome.issue).toEqual([
      {
        severity: 'error',
        code: 'invariant',
        details: { text: 'No Jims allowed' },
        diagnostics: "(name.given contains 'Jim').not()",
      },
      {
        severity: 'warning',
        code: 'invariant',
        details: { text: 'Prefer a gender' },
        diagnostics: 'gender.exists()',
      },
    ])

    const warningsOnly = r4.checkConstraints(patient, [
      { key: 'w-1', severity: 'warning', expression: 'gender.exists()' },
    ])
    expect(warningsOnly.valid).toBe(true)
    expect(warningsOnly.issues).toHaveLength(1)
  })

  it('reports a broken expression as a failed issue instead of throwing', () => {
    const result = r4.checkConstraints(patient, [{ key: 'bad', expression: '1 +' }])
    expect(result.valid).toBe(false)
    expect(result.issues[0]?.error).toContain('Unexpected end of expression')
    expect(result.toOperationOutcome().issue[0]?.diagnostics).toContain('1 +')
    expect(result.toOperationOutcome().issue[0]?.details.text).toBe('Constraint bad failed')
  })

  it('checks each resource of a Bundle, reporting entry positions', () => {
    const result = r4.checkConstraints(searchset, [
      { key: 'needs-name', human: 'Patient needs a name', expression: 'name.exists()' },
    ])
    expect(result.valid).toBe(false)
    // otherPatient sits at entry[2]; entry[1] has no resource and is skipped.
    expect(result.issues).toEqual([
      { key: 'needs-name', severity: 'error', human: 'Patient needs a name', expression: 'name.exists()', index: 2 },
    ])
    expect(result.toOperationOutcome().issue[0]?.expression).toEqual(['Bundle.entry[2].resource'])
  })

  it('checks each item of an array, reporting indexes without Bundle paths', () => {
    const result = r4.checkConstraints([patient, otherPatient], [{ key: 'needs-name', expression: 'name.exists()' }])
    expect(result.issues).toEqual([{ key: 'needs-name', severity: 'error', expression: 'name.exists()', index: 1 }])
    expect(result.toOperationOutcome().issue[0]?.expression).toBeUndefined()
  })

  it('validates a Bundle itself when wrapped in an array', () => {
    const result = r4.checkConstraints(
      [searchset],
      [{ key: 'bdl-like', human: 'searchset only', expression: "type = 'searchset'" }]
    )
    expect(result.valid).toBe(true)
  })

  it('captures non-engine errors (e.g. a throwing trace sink) the same way', () => {
    const boom = () => {
      throw new Error('sink exploded')
    }
    const result = r4.checkConstraints(patient, [{ key: 't-1', expression: "name.trace('t').exists()" }], {
      trace: boom,
    })
    expect(result.valid).toBe(false)
    expect(result.issues[0]?.error).toBe('Error: sink exploded')
  })
})

describe('recordEngines', () => {
  it('collects the engines built while a session is open, and nothing outside it', () => {
    const before = new FhirPathEngine({})
    const engines = recordEngines()
    const during = new FhirPathEngine({})
    const recorded = engines()
    const after = new FhirPathEngine({})
    expect(recorded).toEqual([during])
    // Closing stops the collecting: `after` is not retained by anyone.
    expect(engines()).toEqual([during])
    expect(recorded).not.toContain(before)
    expect(recorded).not.toContain(after)
  })

  it('lets a second session take over, and gives each only its own', () => {
    const first = recordEngines()
    const a = new FhirPathEngine({})
    const second = recordEngines()
    const b = new FhirPathEngine({})
    expect(second()).toEqual([b])
    // The first session saw only what was built before the takeover, and closing
    // it now cannot reopen recording.
    expect(first()).toEqual([a])
    const c = new FhirPathEngine({})
    expect(first()).toEqual([a])
    expect(second()).toEqual([b])
    expect(second()).not.toContain(c)
  })
})
