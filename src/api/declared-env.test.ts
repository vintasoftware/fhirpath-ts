import { describe, expect, it } from 'vitest'

import { analyzeDto, analyzeExpressionDetailed } from '../analyzer/index.ts'
import { FhirPathTypeError, type ProjectionRowError } from '../errors.ts'
import { r4, r4Model } from '../r4/index.ts'
import type { FhirpathTypeDeclarations } from '../typed/infer.ts'
import type { TypedValue } from '../values/typed-value.ts'
import type { EvaluateOptions } from './compile.ts'
import { FhirPathEngine } from './engine.ts'
import { evaluate } from './evaluate.ts'
import { parseFhirJson } from './parse-fhir-json.ts'

const patient = { resourceType: 'Patient', id: 'p1' } as const
const observation = { resourceType: 'Observation', status: 'final' } as const

const env = { who: { family: 'Doe' }, rate: 2, kind: 'home' }
const envTypes = {
  who: { type: 'HumanName' },
  rate: { type: 'System.Decimal' },
  kind: { type: 'code' },
} as const

/** Each expression with its result and the type the checker gives it. */
const CASES: [expression: string, result: unknown[], types: string[]][] = [
  ['%who.ofType(HumanName).family', ['Doe'], ['FHIR.string']],
  ['%rate.ofType(System.Integer)', [], []],
  ['%rate.ofType(System.Decimal)', [2], ['System.Decimal']],
  ['%kind.ofType(code)', ['home'], ['FHIR.code']],
]

describe('a declared env value', () => {
  it.each(CASES)('has its declared type on every route: %s', (expression, result, types) => {
    const analysis = analyzeExpressionDetailed(expression, { model: r4Model, env, envTypes })
    expect(analysis.result.types).toEqual(types)

    const engine = new FhirPathEngine({ model: r4Model, env, envTypes })
    const declared = new FhirPathEngine({ model: r4Model, envTypes })
    const read = { expression, env, envTypes }
    expect(engine.evaluate(expression)).toEqual(result)
    expect(engine.evaluate(expression, undefined, { strict: true })).toEqual(result)
    expect(r4.evaluate(expression, undefined, { env, envTypes })).toEqual(result)
    expect(declared.evaluate(expression, undefined, { env })).toEqual(result)
    expect(r4.evaluate('read()', undefined, { functions: { read } })).toEqual(result)
    expect(new FhirPathEngine({ model: r4Model, functions: { read } }).evaluate('read()')).toEqual(result)
    // A body's declaration also types a value that its caller binds.
    const reading = { functions: { read: { expression, envTypes } }, env }
    expect(r4.evaluate('read()', undefined, reading)).toEqual(result)
    expect(r4.evaluate('read()', undefined, { ...reading, strict: true })).toEqual(result)

    const options = { collection: true } as const
    // The expression is not a literal here, so the class is declared without its types.
    class Bound extends engine.defineDto('Patient') {
      read = this.column(expression as string, options)
    }
    class Supplied extends r4.defineView('Patient', { callerEnv: envTypes }) {
      read = this.column(expression as string, options)
    }
    class Named extends declared.defineView('Patient', { callerEnv: ['who', 'rate', 'kind'] }) {
      read = this.column(expression as string, options)
    }
    for (const strict of [false, true]) {
      expect(Bound.from(patient, { strict }).read).toEqual(result)
      expect(Supplied.from(patient, { strict, env }).read).toEqual(result)
      expect(Named.from(patient, { strict, env }).read).toEqual(result)
    }
    expect(engine.register(Bound).evaluate('read()', patient)).toEqual(result)
    class Registered extends r4.defineDto('Patient', { callerEnv: envTypes }) {
      read = this.column(expression as string, options)
    }
    // The caller's own declaration of a name does not change what the column reads.
    const loose = { rate: { type: 'System.Integer' }, kind: { type: 'System.String' } } as const
    for (const passed of [{ env }, { env, envTypes: loose }] as EvaluateOptions[]) {
      expect(r4.register(Registered).evaluate('read()', patient, passed)).toEqual(result)
      expect(r4.register(Registered).evaluate('read()', patient, { ...passed, strict: true })).toEqual(result)
      const { functions } = r4.register(Registered).defaults
      const call = analyzeExpressionDetailed('read()', {
        model: r4Model,
        inputType: 'Patient',
        functions: { ...functions },
        env,
        ...(passed.envTypes !== undefined && { envTypes: passed.envTypes }),
      })
      expect(call.diagnostics).toEqual([])
      expect(call.result.types).toEqual(types)
    }
    expect(
      [Bound, Supplied, Named].flatMap(dto => analyzeDto(dto)).filter(({ severity }) => severity === 'error')
    ).toEqual([])
  })

  it('reads elements by the model, as a value from toTyped()', () => {
    const extension = { url: 'urn:x', valueDate: '2020-01-31' }
    const options = { env: { ext: extension }, envTypes: { ext: { type: 'Extension' } } } as const
    expect(r4.evaluateTyped('%ext.value', undefined, options).map(({ type }) => type)).toEqual(['FHIR.date'])
    expect(r4.evaluateTyped('%ext.value', undefined, { env: { ext: r4.toTyped(extension, 'Extension') } })).toEqual(
      r4.evaluateTyped('%ext.value', undefined, options)
    )
  })

  it.each<[type: string, value: unknown, expression: string, result: unknown[]]>([
    ['date', '2020-01-31', "%x < @2020-02-01 and %x.type().name = 'date'", [true]],
    ['System.DateTime', '2020-01-31T10:00:00Z', '%x.ofType(System.DateTime)', ['2020-01-31T10:00:00Z']],
    ['time', '10:30:00', '%x > @T10:00', [true]],
    ['boolean', true, '%x.ofType(boolean)', [true]],
    ['System.Long', 5, '%x.ofType(System.Long)', [5n]],
    ['System.Quantity', { value: 2, unit: 'days' }, '%x = 48 hours', [true]],
    ['System.Quantity', parseFhirJson('{ "value": 1.50, "unit": "mg" }'), "%x = 1.5 'mg'", [true]],
    ['Quantity', { value: 2, code: 'kg', system: 'http://unitsofmeasure.org' }, "%x = 2000 'g'", [true]],
    ['Resource', patient, '%x.ofType(Patient).id', ['p1']],
    ['Questionnaire.item', { linkId: 'q' }, '%x.linkId', ['q']],
  ])('of type %s', (type, x, expression, result) => {
    const options: EvaluateOptions = { env: { x }, envTypes: { x: { type: type as 'date' } } }
    expect(r4.evaluate(expression, undefined, options)).toEqual(result)
  })

  it('keeps the text of a decimal that parseFhirJson() read, and reads 2.0 as an integer', () => {
    const x = parseFhirJson('[2.0]')
    const read = (type: 'decimal' | 'integer') =>
      r4.evaluate('%x.toString()', undefined, { env: { x }, envTypes: { x: { type } } })
    expect(read('decimal')).toEqual(['2.0'])
    expect(read('integer')).toEqual(['2'])
  })

  it('takes the first declared type that each item fits', () => {
    const types = { x: { type: ['integer', 'decimal', 'code', 'HumanName'], collection: true } } as const
    const x = [1, 1.5, 'home', { family: 'Doe' }]
    expect(r4.evaluateTyped('%x', undefined, { env: { x }, envTypes: types }).map(({ type }) => type)).toEqual([
      'FHIR.integer',
      'FHIR.decimal',
      'FHIR.code',
      'FHIR.HumanName',
    ])
  })

  it.each<[type: string, value: unknown]>([
    ['HumanName', 'Doe'],
    ['HumanName', 1.5],
    ['HumanName', patient],
    ['System.String', { family: 'Doe' }],
    ['code', 1],
    ['integer', 1.5],
    ['System.Decimal', '1.5'],
    ['boolean', 'true'],
    ['date', 'yesterday'],
    ['date', 2020],
    ['System.Quantity', { value: 2 }],
    ['System.Quantity', 'text'],
    ['Patient', observation],
    ['Resource', { id: 'p1' }],
    // An object of a resource type states it.
    ['Patient', { name: [{ family: 'Doe' }] }],
    // An element or resource that is a typed value keeps its own type.
    ['Patient', r4.toTyped(observation, 'Observation')],
    ['System.String', r4.evaluateTyped('status', observation)],
    ['Quantity', r4.evaluateTyped("1 'mg'")],
  ])('that does not fit %s throws on every route', (type, value) => {
    const message = `The env value %x does not fit its declared type ${type}`
    const types = { x: { type } } as FhirpathTypeDeclarations
    const options: EvaluateOptions = { env: { x: value }, envTypes: types }
    // The value is reported whether or not the expression reads it.
    expect(() => r4.evaluate('1', undefined, options)).toThrow(message)
    expect(() => r4.evaluate('1', undefined, { ...options, strict: true })).toThrow(message)
    expect(() => new FhirPathEngine({ model: r4Model, ...options })).toThrow(message)
    const f = { expression: '%x', env: { x: value }, envTypes: types }
    expect(() => r4.evaluate('f()', undefined, { functions: { f } })).toThrow(message)
    expect(() => new FhirPathEngine({ model: r4Model, functions: { f } })).toThrow(message)
    class Row extends r4.defineView('Patient', { callerEnv: types }) {
      id = this.column('id')
    }
    expect(() => Row.from(patient, { env: { x: value } })).toThrow(message)
  })

  it('that does not fit stops a projection before its first row, whatever onRowError answers', () => {
    const types = { who: { type: 'HumanName' } } as const
    class Row extends r4.defineView('Patient', { callerEnv: types }) {
      id = this.column('id')
    }
    class Registered extends r4.defineDto('Patient', { callerEnv: types }) {
      family = this.column('%who.family')
    }
    // The class passes the value on without a type, so only the called column can refuse it.
    class Calling extends r4.register(Registered).defineView('Patient', { callerEnv: ['who'] }) {
      id = this.column('id')
      family = this.column('family()')
    }
    const message = 'The env value %who does not fit its declared type HumanName'
    const seen: string[] = []
    const onRowError = ({ message: text, column }: ProjectionRowError): 'skip' => (
      seen.push(`${column}: ${text}`),
      'skip'
    )
    const misfit: EvaluateOptions = { env: { who: 'Doe' } }
    const projections = [
      (input: object[], options: object) => Row.from(input as never, { ...options, ...misfit } as never),
      (input: object[], options: object) =>
        r4.project(input, { id: 'id' }, { ...options, ...misfit, envTypes: types } as never),
    ]
    for (const project of projections) {
      for (const input of [[], [patient], [patient, observation]]) {
        for (const strict of [false, true]) {
          expect(() => project(input, { strict, onRowError })).toThrow(new FhirPathTypeError(message))
          expect(() => project(input, { strict, onRowError: () => 'stop' })).toThrow(new FhirPathTypeError(message))
        }
      }
      expect(() => project([patient], {})).toThrow(message)
    }
    expect(seen).toEqual([])

    // A row's own errors still go to onRowError.
    expect(Row.from([patient, observation] as never, { env: { who: { family: 'Doe' } }, onRowError })).toEqual([
      { id: 'p1' },
    ])
    expect(Calling.from([patient] as never, { ...misfit, onRowError } as never)).toEqual([])
    expect(seen).toEqual([expect.stringMatching(/^undefined: /), expect.stringMatching(/^family: /)])
  })

  it('refuses several items unless the declaration is a collection, and an unknown type', () => {
    const read = (declaration: object) =>
      r4.evaluate('%x', undefined, { env: { x: ['a', 'b'] }, envTypes: { x: declaration } as FhirpathTypeDeclarations })
    expect(() => read({ type: 'code' })).toThrow(
      "The env value %x holds 2 items, but its declaration allows one; add 'collection: true'"
    )
    expect(read({ type: 'code', collection: true })).toEqual(['a', 'b'])
    for (const type of ['Nope', 'System.Nope']) {
      expect(() => read({ type, collection: true })).toThrow(
        `The env value %x is declared as an unknown type '${type}'`
      )
    }
  })

  it('reads a value the same after an evaluation returned it', () => {
    const functions = { asText: { expression: '%kind', envTypes: { kind: { type: 'System.String' } } } } as const
    const engine = new FhirPathEngine({ model: r4Model, env, envTypes, functions })
    const read = () => engine.evaluateTyped('asText()').map(({ type }) => type)
    expect(read()).toEqual(['System.String'])
    expect(engine.evaluateTyped('%kind').map(({ type }) => type)).toEqual(['FHIR.code'])
    expect(read()).toEqual(['System.String'])
  })

  it("keeps nothing of a caller's array for the next call", () => {
    const types = { codes: { type: 'code', collection: true } } as const
    const engine = new FhirPathEngine({ model: r4Model, env: { codes: ['a'] }, envTypes: types })
    const none = Object.freeze([])
    const doses = Object.freeze([{ value: 1, unit: 'mg' }])
    const read = { env: { none, doses }, envTypes: { doses: { type: 'System.Quantity', collection: true } } } as const
    const evaluate = (expression: string) => engine.evaluateTyped(expression, undefined, read as EvaluateOptions)
    evaluate('%none').push(...r4.evaluateTyped("'one patient'"))
    expect(evaluate('%none')).toEqual([])
    // The host's own copy of the result, not the engine's list.
    evaluate('%codes').length = 0
    engine.evaluateTyped('%codes').length = 0
    expect(engine.evaluate('%codes')).toEqual(['a'])
    expect(engine.evaluate('%codes', undefined, { env: { other: 1 } })).toEqual(['a'])
    expect(evaluate("%doses > 5 'mg'").map(({ value }) => value)).toEqual([false])
    ;(doses[0] as { value: number }).value = 10
    expect(evaluate("%doses > 5 'mg'").map(({ value }) => value)).toEqual([true])
  })

  it('reads an array and a vars record that a caller reuses for another patient afresh', () => {
    class Row extends r4.defineView('Patient', { callerEnv: { codes: { type: 'code', collection: true } } }) {
      seen = this.column('%codes', { collection: true })
    }
    const codes: string[] = []
    const vars: Record<string, TypedValue[]> = {}
    // An engine copies a call's `env` first. These routes read the caller's own objects.
    const routes = [
      () => evaluate('%codes', undefined, { env: { codes } }),
      () => evaluate('%code', undefined, { vars }),
      () => Row.from(patient, { env: { codes } }).seen,
    ]
    for (const read of routes) {
      for (const name of ['first patient', 'second patient']) {
        codes[0] = name
        vars['code'] = r4.evaluateTyped('%name', undefined, { env: { name } })
        expect(read()).toEqual([name])
      }
    }
  })

  it("types a caller's value once for all the calls of a column, in one evaluation and in a projection", () => {
    const codes = Array.from({ length: 2000 }, (_, index) => `code-${index}`)
    class Coded extends r4.defineDto('Observation', { callerEnv: { codes: { type: 'code', collection: true } } }) {
      leading = this.column('%codes.first()')
    }
    const engine = r4.register(Coded)
    // Each read gives the same item, so nothing converted the list again.
    const items = engine.evaluateTyped('(1 | 2 | 3).select(%resource.leading())', observation, {
      env: { codes },
    })
    expect(items).toHaveLength(3)
    expect(items.every(item => item === items[0])).toBe(true)

    // Each row has an env of its own, with its %rowIndex, over the same list.
    class Rows extends engine.defineView('Observation', { callerEnv: ['codes'] }) {
      leading = this.column("leading().trace('read')")
    }
    const read: unknown[] = []
    engine.project([observation, observation, observation], Rows, {
      env: { codes },
      trace: (_name, values) => read.push(...values),
    })
    expect(read).toHaveLength(3)
    expect(new Set(read).size).toBe(1)
  })

  it("does not type the input's %context, %resource, or %rootResource by a body's declaration", () => {
    const declaring = new FhirPathEngine({
      model: r4Model,
      envTypes: { resource: { type: 'QuestionnaireResponse' } },
    })
    class Named extends declaring.defineDto('HumanName') {
      owner = this.column('%resource.id')
    }
    class Supplied extends declaring.defineDto('Patient', { callerEnv: { context: { type: 'Observation' } } }) {
      about = this.column('%context.id')
    }
    const engine = declaring.register(Named, Supplied)
    const input = { ...patient, name: [{ family: 'Doe' }] }
    expect(engine.evaluate('name.owner() | about()', input)).toEqual(['p1'])
    const about = { ...observation, id: 'o1' }
    expect(engine.evaluate('about()', input, { env: { context: about } })).toEqual(['o1'])
    expect(() => engine.evaluate('about()', input, { env: { context: patient } })).toThrow(
      'The env value %context does not fit its declared type Observation'
    )
  })

  it('keeps a typed value of a declared type or a subtype, with its ancestry', () => {
    const [code] = r4.evaluateTyped('status', observation)
    const options = { env: { x: [code] }, envTypes: { x: { type: 'string' } } } as never
    expect(r4.evaluateTyped('%x', undefined, options)[0]).toBe(code)
  })

  it.each([
    ["'home'", 'code'],
    ['name.count()', 'integer'],
    ['name.count()', 'System.Decimal'],
    ['@2020-01-31', 'date'],
    ['@2020-01-31', 'dateTime'],
  ] as const)('types a computed System value as JSON of it: %s as %s', (expression, type) => {
    const x = r4.evaluateTyped(expression, { ...patient, name: [{ family: 'Doe' }] })
    const [typed] = r4.evaluateTyped('%x', undefined, { env: { x }, envTypes: { x: { type } } })
    expect(typed?.type).toBe(type.startsWith('System.') ? type : `FHIR.${type}`)
  })

  // FHIRPath converts a date, dateTime, or time to a String only through toString().
  it.each(['@2020-01-31', '@2020-01-31T10:00:00Z', '@T10:00:00'])(
    'refuses the computed %s declared as a string, and takes its text',
    expression => {
      for (const type of ['string', 'code', 'System.String']) {
        const read = (x: unknown) => r4.evaluate('%x', undefined, { env: { x }, envTypes: { x: { type } } } as never)
        expect(() => read(r4.evaluateTyped(expression))).toThrow(
          `The env value %x does not fit its declared type ${type}`
        )
        const text = r4.evaluate(expression)
        expect(read(text)).toEqual(text)
        expect(read(r4.evaluateTyped(`(${expression}).toString()`))).toEqual(text)
      }
    }
  )

  it('does not guess which of several object types an object is', () => {
    const read = (type: readonly ['Patient' | 'CodeableConcept', 'Reference'], x: object) =>
      r4.evaluate('%x.ofType(Reference).reference', undefined, { env: { x }, envTypes: { x: { type } } } as never)
    const reference = { reference: 'Patient/1' }
    // JSON of a Patient states its type, so this is the Reference.
    expect(read(['Patient', 'Reference'], reference)).toEqual(['Patient/1'])
    expect(() => read(['CodeableConcept', 'Reference'], reference)).toThrow(
      'The env value %x does not say which of its declared types it is, ' +
        'FHIR.CodeableConcept or FHIR.Reference; type it with toTyped()'
    )
    expect(read(['CodeableConcept', 'Reference'], r4.toTyped(reference, 'Reference'))).toEqual(['Patient/1'])
  })

  it('binds a name that every object inherits', () => {
    for (const name of ['toString', 'constructor', '__proto__']) {
      const named = JSON.parse(`{ "${name}": "x" }`) as Record<string, unknown>
      expect(r4.evaluate(`%\`${name}\``, undefined, { env: named })).toEqual(['x'])
      class Row extends r4.defineView('Patient', { callerEnv: [name] }) {
        read = this.column(`%\`${name}\`` as string)
      }
      expect(Row.from(patient, { env: named }).read).toBe('x')
    }
  })

  it('without a model, applies System types only', () => {
    const engine = new FhirPathEngine({ env, envTypes })
    expect(engine.evaluate('%who.family')).toEqual(['Doe'])
    expect(engine.evaluate('%rate.ofType(System.Integer)')).toEqual([])
    const dose = { env: { dose: { value: 5, unit: 'mg' } }, envTypes: { dose: { type: 'System.Quantity' } } } as const
    expect(new FhirPathEngine(dose).evaluate("%dose > 4 'mg'")).toEqual([true])
    const plain = new FhirPathEngine()
    const status: EvaluateOptions = {
      env: { x: plain.evaluateTyped('status', observation) },
      envTypes: { x: { type: 'System.String' } },
    }
    expect(plain.evaluate('%x', undefined, status)).toEqual(['final'])
    // A FHIR type among the declared ones leaves the value as it is, as a FHIR type alone does.
    const mixed = { env: { x: env.who }, envTypes: { x: { type: ['System.String', 'HumanName'] } } } as const
    expect(plain.evaluate('%x.family', undefined, mixed)).toEqual(['Doe'])
    expect(() => new FhirPathEngine({ env: { x: 'a' }, envTypes: { x: { type: 'System.Integer' } } as never })).toThrow(
      'The env value %x does not fit its declared type System.Integer'
    )
    expect(() => new FhirPathEngine({ env: { x: ['a', 'b'] }, envTypes: { x: { type: 'code' } } as never })).toThrow(
      'The env value %x holds 2 items'
    )
  })

  it('merges declarations by name, the per-call one winning, and copies the engine declarations', () => {
    const types: Record<string, { type: 'code' | 'string' }> = { '%kind': { type: 'code' }, note: { type: 'code' } }
    const engine = new FhirPathEngine({ model: r4Model, env: { kind: 'home' }, envTypes: types })
    const typesOf = (options?: object) =>
      engine
        .evaluateTyped('%kind.combine(%note)', undefined, { env: { note: 'n' }, ...options })
        .map(({ type }) => type)
    expect(typesOf()).toEqual(['FHIR.code', 'FHIR.code'])
    expect(typesOf({ envTypes: { '%note': { type: 'string' } } })).toEqual(['FHIR.code', 'FHIR.string'])
    expect(typesOf({ envTypes: { kind: { type: 'string' } } })).toEqual(['FHIR.string', 'FHIR.code'])
    types['%kind'] = { type: 'string' }
    expect(typesOf()).toEqual(['FHIR.code', 'FHIR.code'])
    // The declarations of a call are read afresh, over a value the engine keeps.
    const undeclared = new FhirPathEngine({ model: r4Model, env: { kind: 'home' } })
    const passed: { kind: { type: 'code' | 'string' } } = { kind: { type: 'code' } }
    const kindOf = () => undeclared.evaluateTyped('%kind', undefined, { envTypes: passed })[0]?.type
    expect(kindOf()).toBe('FHIR.code')
    passed.kind = { type: 'string' }
    expect(kindOf()).toBe('FHIR.string')
  })

  it('in a DTO, follows the declaration its columns were typed from, not one of the call', () => {
    const engine = new FhirPathEngine({ model: r4Model, env, envTypes })
    // The DTO's own value has no declaration, so it is typed from the value.
    class Row extends engine.defineView('Patient', { env: { who: 'Reyes' }, callerEnv: { note: { type: 'code' } } }) {
      who = this.column('%who.ofType(System.String)')
      kind = this.column('%kind.ofType(code)')
      note = this.column('%note.ofType(code)')
    }
    // The engine's value without a declaration was typed from the value too.
    const binding = new FhirPathEngine({ model: r4Model, env: { label: 'abc' } })
    class Bound extends binding.defineView('Patient') {
      label = this.column('%label.upper()')
    }
    for (const strict of [false, true]) {
      expect(Bound.from(patient, { strict, envTypes: { label: { type: 'integer' } } })).toEqual({ label: 'ABC' })
    }

    // The same holds for a name the engine only declares.
    const declaring = new FhirPathEngine({ model: r4Model, envTypes: { note: { type: 'code' } } })
    class Named extends declaring.defineView('Patient', { callerEnv: ['note'] }) {
      note = this.column('%note.ofType(code)')
    }
    const integer = { note: { type: 'integer' } } as const
    for (const strict of [false, true]) {
      expect(Named.from(patient, { strict, env: { note: 'n' }, envTypes: integer }).note).toBe('n')
      expect(() => Named.from(patient, { strict, env: { note: 5 }, envTypes: integer })).toThrow(
        'The env value %note does not fit its declared type code'
      )
    }

    const string = { type: 'string' } as const
    for (const options of [{}, { strict: true }, { functions: {} }]) {
      expect(
        Row.from(patient, { ...options, env: { note: 'n' }, envTypes: { who: string, kind: string, note: string } })
      ).toEqual({ who: 'Reyes', kind: 'home', note: 'n' })
    }
  })

  it('makes toTyped() refuse a value that is not of the type', () => {
    expect(() => r4.toTyped('Doe', 'HumanName')).toThrow('toTyped(): the value is System.String, not FHIR.HumanName')
    expect(() => r4.toTyped('yesterday', 'date')).toThrow('toTyped(): the value is System.String, not FHIR.date')
    expect(() => r4.toTyped(undefined, 'date')).toThrow('toTyped(): the value is empty, not FHIR.date')
  })
})
