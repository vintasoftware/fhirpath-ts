import { describe, expect, it } from 'vitest'

import { evaluate } from '../api/evaluate.ts'
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import { r4Model } from '../r4/index.ts'
import { UNRELATED } from '../testing/equality-index.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { MAX_REPEAT_ITEMS } from './filtering.ts'

const patient = {
  resourceType: 'Patient',
  id: 'example',
  active: true,
  name: [
    { use: 'official', family: 'Chalmers', given: ['Peter', 'James'] },
    { use: 'usual', given: ['Jim'] },
    { use: 'maiden', family: 'Windsor', given: ['Peter', 'James'] },
  ],
  birthDate: '1974-12-25',
}

describe('existence functions', () => {
  it.each([
    ['{}.empty()', [true]],
    ['(1).empty()', [false]],
    ['{}.exists()', [false]],
    ['(1 | 2).exists()', [true]],
    ['(1 | 2 | 3).exists($this > 2)', [true]],
    ['(1 | 2 | 3).exists($this > 5)', [false]],
    ['(1 | 2 | 3).all($this > 0)', [true]],
    ['(1 | 2 | 3).all($this > 1)', [false]],
    ['{}.all($this > 1)', [true]],
    ['(true | true).allTrue()', [true]],
    ['(true.combine(false)).allTrue()', [false]],
    ['{}.allTrue()', [true]],
    ['(true.combine(false)).anyTrue()', [true]],
    ['(false.combine(false)).anyTrue()', [false]],
    ['(false.combine(false)).allFalse()', [true]],
    ['(true.combine(false)).allFalse()', [false]],
    ['(true.combine(false)).anyFalse()', [true]],
    ['(true | true).anyFalse()', [false]],
    ['{}.count()', [0]],
    ['(1 | 2).count()', [2]],
    ['(1.combine(1).combine(2)).distinct()', [1, 2]],
    ['(1.combine(1)).isDistinct()', [false]],
    ['(1 | 2).isDistinct()', [true]],
    ['{}.distinct()', []],
    ['(1 | 2).subsetOf(1 | 2 | 3)', [true]],
    ['(1 | 4).subsetOf(1 | 2 | 3)', [false]],
    ['(1 | 2 | 3).supersetOf(1 | 2)', [true]],
    ['(1 | 2).supersetOf(1 | 2 | 3)', [false]],
    ['{}.subsetOf(1 | 2)', [true]],
    ['(1 | 2).supersetOf({})', [true]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('rejects non-boolean input for the boolean aggregates', () => {
    expect(() => evaluate('(1 | 2).allTrue()')).toThrow(FhirPathTypeError)
  })

  it('exists(criteria) sees $index', () => {
    expect(evaluate('name.exists($index = 2)', patient)).toEqual([true])
    expect(evaluate('name.tail().exists($index = 2)', patient)).toEqual([false])
  })
})

describe('filtering and projection', () => {
  it('where filters with $this scoping', () => {
    expect(evaluate("name.where(use = 'official').family", patient)).toEqual(['Chalmers'])
    expect(evaluate("name.where(use = 'missing')", patient)).toEqual([])
    expect(evaluate('name.where($this.use.exists())', patient)).toHaveLength(3)
  })

  it('select projects and flattens', () => {
    expect(evaluate('name.select(given)', patient)).toEqual(['Peter', 'James', 'Jim', 'Peter', 'James'])
    expect(evaluate('name.select(use)', patient)).toEqual(['official', 'usual', 'maiden'])
  })

  it('select exposes $index per item', () => {
    expect(evaluate('name.select($index)', patient)).toEqual([0, 1, 2])
  })

  it('nested iteration frames do not leak', () => {
    expect(evaluate('name.select(given.select($this))', patient)).toEqual(['Peter', 'James', 'Jim', 'Peter', 'James'])
  })

  it('repeat computes a transitive closure and stops on cycles', () => {
    const tree = {
      resourceType: 'Basic',
      part: [{ name: 'a', part: [{ name: 'b' }, { name: 'c', part: [{ name: 'd' }] }] }],
    }
    expect(evaluate('repeat(part).name', tree)).toEqual(['a', 'b', 'c', 'd'])
    const looped: { resourceType: string; name: string; self?: unknown } = {
      resourceType: 'Basic',
      name: 'root',
    }
    looped.self = looped
    expect(evaluate('repeat($this).name', looped)).toEqual(['root'])
  })

  it('repeat fails once a projection keeps producing new values', () => {
    expect(() => evaluate('1.repeat($this + 1)')).toThrow(`more than ${MAX_REPEAT_ITEMS} items`)
    expect(() => evaluate("'a'.repeat($this + 'a')")).toThrow(FhirPathRuntimeError)
    expect(evaluate(`0.repeat(iif($this < ${MAX_REPEAT_ITEMS}, $this + 1, {})).count()`)).toEqual([MAX_REPEAT_ITEMS])
  })

  it('repeat keeps one of each equal value', () => {
    expect(evaluate('1.repeat(1.0 | 1 | 2 | 2.00)')).toEqual([1, 2])
    // A number equals a Quantity with unit '1', whichever comes first.
    expect(evaluate("2.repeat(iif($this = 2, 1 '1', 1)).count()")).toEqual([1])
    expect(evaluate("2.repeat(iif($this = 2, 1, 1 '1'))")).toEqual([1])
    expect(evaluate("1 'mg'.repeat(1 'mg' | 1000 'ug' | 2 'mg').count()")).toEqual([2])
    expect(evaluate("'a'.repeat('a' | 'b')")).toEqual(['a', 'b'])
  })

  it('repeatAll keeps duplicates and walks the same tree as repeat', () => {
    const tree = {
      resourceType: 'Basic',
      part: [{ name: 'a', part: [{ name: 'b' }, { name: 'c', part: [{ name: 'd' }] }] }],
    }
    expect(evaluate('repeatAll(part).name', tree)).toEqual(['a', 'b', 'c', 'd'])
    // Only projected items are output, not the input (fhirpath-rs counts the 10 as well).
    expect(evaluate('10.repeatAll(iif($this > 1, $this - 2, {}))')).toEqual([8, 6, 4, 2, 0])
    expect(evaluate('(1 | 2).repeatAll(iif($this < 3, 3, {}))')).toEqual([3, 3])
    expect(evaluate('{}.repeatAll($this + 1).empty()')).toEqual([true])
  })

  it('repeatAll fails once a projection never stops', () => {
    // Spec examples of unsafe projections: each round produces a value again.
    expect(() => evaluate("'abc'.repeatAll(replace('a', 'A'))")).toThrow(`more than ${MAX_REPEAT_ITEMS} items`)
    expect(() => evaluate("Patient.repeatAll('item')", { resourceType: 'Patient' })).toThrow(FhirPathRuntimeError)
    expect(() => evaluate('1.repeatAll($this | $this.combine($this))')).toThrow(FhirPathRuntimeError)
    expect(evaluate(`0.repeatAll(iif($this < ${MAX_REPEAT_ITEMS}, $this + 1, {})).count()`)).toEqual([MAX_REPEAT_ITEMS])
  })

  it('repeat reaches its limit quickly on temporal values', () => {
    expect(() => evaluate('@2016-01-01.repeat($this + 1 day)')).toThrow(`more than ${MAX_REPEAT_ITEMS} items`)
    expect(() => evaluate("@T00:00:00.000.repeat($this + 1 'ms')")).toThrow(`more than ${MAX_REPEAT_ITEMS} items`)
  })

  it('membership functions agree with in when = is not transitive', () => {
    // The untyped %u deep-equals the FHIR Quantity, which equals 1000 'g' by
    // conversion; %u itself does not. Membership must still find the Quantity.
    const quantity = { value: 1, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' }
    const observation = { resourceType: 'Observation', valueQuantity: quantity }
    const options = { model: r4Model, env: { u: { ...quantity } } }
    const others = '%u.combine(Observation.value)'
    const run = (expression: string): unknown[] => evaluate(expression, observation, options)
    expect(run(`(1000 'g') in (${others})`)).toEqual([true])
    expect(run(`(1000 'g').subsetOf(${others})`)).toEqual([true])
    expect(run(`(${others}).supersetOf(1000 'g')`)).toEqual([true])
    expect(run(`(1000 'g').exclude(${others})`)).toEqual([])
    expect(run(`(1000 'g').intersect(${others}).count()`)).toEqual([1])
  })

  it('distinct() keeps two values exactly when = is not true for them', () => {
    // Every kind the deduplication index keys differently: numbers and quantities
    // by canonical unit, temperatures, calendar words, opaque units, temporals at
    // each precision and zone, strings, and booleans.
    const values = [
      '1',
      '1.0',
      '1L',
      '2',
      "1 '1'",
      "1 'g'",
      "1000 'mg'",
      "37 'Cel'",
      "98.6 '[degF]'",
      "37 'K'",
      '1 day',
      "1 'd'",
      '24 hours',
      "86400 's'",
      '1 week',
      "7 'd'",
      '1 year',
      '12 months',
      "1 'a'",
      "12 'mo'",
      "100 '%'",
      "1 '{tablet}'",
      "1 '[foo]'",
      "1.0 '[foo]'",
      "1 '[bar]'",
      "1 'cm'",
      "10 'mm'",
      "1 'g/m'",
      "1 'mg/mm'",
      '@2016-01-01',
      '@2016-01-01T',
      '@2016-01',
      '@2016-01-01T10:00',
      '@2016-01-01T10:00Z',
      '@2016-01-01T12:00+02:00',
      '@2016-01-01T10:00:00.000Z',
      '@2016-01-01T10:00:00Z',
      '@T10:00',
      '@T10:00:00',
      '@T10:00:00.000',
      "'1'",
      "'a'",
      "'true'",
      'true',
      'false',
    ]
    for (const a of values) {
      for (const b of values) {
        const equal = evaluate(`${a} = ${b}`)[0] === true
        const pair = `(${a}).combine(${b})`
        const kept = equal ? 1 : 2
        expect([pair, evaluate(`${pair}.distinct().count()`)]).toEqual([pair, [kept]])
        // Among more items, distinct() finds the pair by key.
        const among = evaluate(`%unrelated.combine(${pair}).distinct().count()`, undefined, {
          env: { unrelated: UNRELATED },
        })
        expect([pair, among]).toEqual([pair, [UNRELATED.length + kept]])
      }
    }
  })

  it('ofType filters by type', () => {
    expect(evaluate("(1 | 'a' | 2.5 | true).ofType(Integer)")).toEqual([1])
    expect(evaluate("(1 | 'a' | 2.5 | true).ofType(String)")).toEqual(['a'])
    expect(evaluate("(1 | 'a').ofType(System.Integer)")).toEqual([1])
    expect(evaluate('$this.ofType(Patient).id', patient)).toEqual(['example'])
    expect(evaluate('$this.ofType(Encounter)', patient)).toEqual([])
  })

  it('is() and as() function forms work like the operators', () => {
    expect(evaluate('1.is(Integer)')).toEqual([true])
    expect(evaluate('1.as(Integer)')).toEqual([1])
    expect(evaluate('1.as(String)')).toEqual([])
    expect(evaluate('{}.is(Integer)')).toEqual([])
  })

  it('rejects non-type arguments to ofType/is/as', () => {
    expect(() => evaluate('1.ofType(1 + 2)')).toThrow("Function 'ofType' expects a type name argument")
    expect(() => evaluate("1.is('Integer')")).toThrow(FhirPathTypeError)
  })
})

describe('subsetting', () => {
  it.each([
    ['(1 | 2 | 3).single()', null, 'error'],
    ['(1).single()', [1], null],
    ['{}.single()', [], null],
    ['(1 | 2 | 3).first()', [1], null],
    ['(1 | 2 | 3).last()', [3], null],
    ['(1 | 2 | 3).tail()', [2, 3], null],
    ['{}.tail()', [], null],
    ['(1 | 2 | 3).skip(1)', [2, 3], null],
    ['(1 | 2 | 3).skip(0)', [1, 2, 3], null],
    ['(1 | 2 | 3).skip(-1)', [1, 2, 3], null],
    ['(1 | 2 | 3).skip(5)', [], null],
    ['(1 | 2 | 3).take(2)', [1, 2], null],
    ['(1 | 2 | 3).take(0)', [], null],
    ['(1 | 2 | 3).take(-1)', [], null],
    ['(1 | 2 | 3).take(5)', [1, 2, 3], null],
    ['(1 | 2 | 3).intersect(2 | 3 | 4)', [2, 3], null],
    ['(1 | 2).intersect(3 | 4)', [], null],
    ['(1 | 2 | 3).exclude(2)', [1, 3], null],
    ['(1.combine(2).combine(1)).exclude(2)', [1, 1], null],
  ] as [string, unknown[] | null, string | null][])('%s', (expression, expected, error) => {
    if (error) {
      expect(() => evaluate(expression)).toThrow(FhirPathRuntimeError)
    } else {
      expect(evaluate(expression)).toEqual(expected)
    }
  })

  it('skip/take demand integer arguments', () => {
    expect(() => evaluate("(1 | 2).skip('a')")).toThrow(FhirPathRuntimeError)
    expect(() => evaluate("(1 | 2).take('a')")).toThrow(FhirPathRuntimeError)
  })

  it('skip/take with an empty count return empty', () => {
    expect(evaluate('(1 | 2).skip({})')).toEqual([])
    expect(evaluate('(1 | 2).take({})')).toEqual([])
  })
})

describe('combining', () => {
  it('union dedupes, combine keeps duplicates', () => {
    expect(evaluate('(1 | 2).union(2 | 3)')).toEqual([1, 2, 3])
    expect(evaluate('(1 | 2).combine(2 | 3)')).toEqual([1, 2, 2, 3])
    expect(evaluate('{}.combine(1)')).toEqual([1])
  })

  it('combine() accepts preserveOrder and appends in order', () => {
    expect(evaluate('(1 | 2 | 3).combine(2 | 3, true)')).toEqual([1, 2, 3, 2, 3])
    expect(evaluate('(1 | 2 | 3).combine(2 | 3, false)')).toEqual([1, 2, 3, 2, 3])
    expect(evaluate('(1 | 2).combine({}, true)')).toEqual([1, 2])
    expect(() => evaluate('(1 | 2).combine(3, true | false)')).toThrow(FhirPathRuntimeError)
    // Nothing converts to a Boolean implicitly, so another type is an error.
    expect(() => evaluate('(1 | 2).combine(3, 1)')).toThrow(
      'combine() expects a Boolean argument, found System.Integer'
    )
    expect(() => evaluate("(1 | 2).combine(3, 'true')")).toThrow(FhirPathTypeError)
    const patient = { resourceType: 'Patient', active: true, name: [{ family: 'a' }] }
    expect(evaluate('Patient.name.combine(Patient.name, Patient.active).count()', patient, { model: r4Model })).toEqual(
      [2]
    )
  })
})

describe('iif', () => {
  it.each([
    ["iif(true, 'yes', 'no')", ['yes']],
    ["iif(false, 'yes', 'no')", ['no']],
    ["iif({}, 'yes', 'no')", ['no']],
    ["iif(false, 'yes')", []],
    ["iif(1 > 0, 'yes', 'no')", ['yes']],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('only evaluates the selected branch', () => {
    expect(evaluate("iif(true, 'ok', 1/0.single().not())")).toEqual(['ok'])
    expect(evaluate("iif(false, (1 | 2).single(), 'ok')")).toEqual(['ok'])
    expect(() => evaluate("iif(false, 'ok', (1 | 2).single())")).toThrow(FhirPathRuntimeError)
  })

  it('a non-boolean criterion counts as true via the singleton rule', () => {
    expect(evaluate("iif('x', 'yes', 'no')")).toEqual(['yes'])
  })
})

describe('tree navigation', () => {
  it('children returns immediate child nodes, skipping resourceType', () => {
    const children = evaluate('children()', patient)
    expect(children).toContain('example')
    expect(children).toContain(true)
    expect(children).toContain('1974-12-25')
    expect(children).not.toContain('Patient')
    expect(children.filter(child => typeof child === 'object')).toHaveLength(3)
  })

  it('children of primitives is empty', () => {
    expect(evaluate('id.children()', patient)).toEqual([])
  })

  it('descendants returns all nested nodes and excludes the input', () => {
    const descendants = evaluate('descendants()', patient)
    expect(descendants).toContain('Peter')
    expect(descendants).toContain('Chalmers')
    expect(descendants).toContain('official')
    expect(descendants).toContain(true)
    expect(descendants.some(item => (item as { resourceType?: string }).resourceType === 'Patient')).toBe(false)
  })

  it('children() of a primitive whose JSON holds an object are its id and extensions', () => {
    // Not valid FHIR, but input is not validated.
    const malformed = { resourceType: 'Patient', gender: { a: 1 }, _gender: { id: 'g', extension: [{ url: 'u' }] } }
    expect(evaluate('gender.children()', malformed, { model: r4Model })).toEqual([{ url: 'u' }, 'g'])
  })

  it('children() of a class instance include the elements that its getters give', () => {
    class LazyPatient {
      readonly resourceType = 'Patient'
      readonly id = 'p'
      get gender(): string {
        return 'other'
      }
    }
    expect(evaluate('children()', new LazyPatient(), { model: r4Model })).toEqual(['other', 'p'])
  })

  it('children() keep the order of the model, whatever the order of the JSON keys', () => {
    const inOrder = { resourceType: 'Patient', active: true, birthDate: '1980-01-01', gender: 'other', id: 'p' }
    const reversed = Object.fromEntries(Object.entries(inOrder).reverse())
    expect(evaluate('children()', inOrder, { model: r4Model })).toEqual([true, '1980-01-01', 'other', 'p'])
    expect(evaluate('children()', reversed, { model: r4Model })).toEqual([true, '1980-01-01', 'other', 'p'])
  })

  it('children() read one type of a choice element, the first that holds a value', () => {
    const extension = { url: 'u', valueString: 's', valueBoolean: true, _valueBase64Binary: { id: 'b' } }
    const input = { resourceType: 'Patient', extension: [extension] }
    const children = (text: string): unknown[] => evaluate(text, input, { model: r4Model })
    expect(children('extension.value.id')).toEqual(['b'])
    expect(children('extension.children().id')).toEqual(['b'])
    expect(children('extension.children().count()')).toEqual([2])
  })

  it('descendants() keeps every node, equal ones included', () => {
    const coding = { system: 'http://example.org/yes-no', code: 'yes' }
    const response = {
      resourceType: 'QuestionnaireResponse',
      item: [
        { linkId: '1', answer: [{ valueCoding: coding }] },
        { linkId: '2', answer: [{ valueCoding: { ...coding } }] },
        { linkId: 'group', item: [{ linkId: '3', answer: [{ valueCoding: { ...coding } }] }] },
      ],
    }
    for (const options of [undefined, { model: r4Model }]) {
      expect(evaluate("descendants().where(code = 'yes').count()", response, options)).toEqual([3])
      expect(evaluate("descendants().where($this = 'yes').count()", response, options)).toEqual([3])
      expect(evaluate('descendants().count()', response, options)).toEqual([20])
    }
    expect(evaluate('descendants().ofType(Coding).code', response, { model: r4Model })).toEqual(['yes', 'yes', 'yes'])
  })

  it('descendants() reads the extensions of a primitive, with a value and without', () => {
    const extension = (valueString: string): object => ({ extension: [{ url: 'u', valueString }] })
    const input = { resourceType: 'Patient', gender: 'male', _gender: extension('a'), _birthDate: extension('b') }
    expect(evaluate('descendants().ofType(Extension).value', input, { model: r4Model })).toEqual(['b', 'a'])
  })

  it('descendants() returns an object once for each place that holds it', () => {
    const shared = { code: 'a' }
    expect(evaluate('descendants().code', { first: shared, second: { third: shared } })).toEqual(['a', 'a'])
  })

  it('descendants() ends on a host object that holds itself', () => {
    const item: Record<string, unknown> = { linkId: 'a' }
    item['item'] = [item, { linkId: 'b' }]
    const response = { resourceType: 'QuestionnaireResponse', item: [item] }
    // The second time, the item is returned and not walked again.
    expect(evaluate('descendants().linkId', response)).toEqual(['a', 'a', 'b'])
    expect(evaluate('descendants().linkId', response, { model: r4Model })).toEqual(['a', 'a', 'b'])
    expect(evaluate('descendants().linkId', item)).toEqual(['a', 'b'])
  })

  it('name.children() flattens per item', () => {
    expect(evaluate('name.children().count()', patient)).toEqual([10])
  })

  it('children() reads the elements of the model it is given, also when models share their lists', () => {
    const withInteger64: ModelProvider = {
      ...r4Model,
      getElement: (type, element) => {
        const info = r4Model.getElement(type, element)
        return info && type === 'FHIR.Extension' && element === 'value'
          ? { ...info, types: [...info.types, 'integer64'] }
          : info
      },
    }
    const resource = {
      resourceType: 'Patient',
      extension: [{ url: 'http://example.org/size', valueInteger64: '5' }],
    }
    expect(evaluate('extension.children()', resource, { model: r4Model })).toEqual(['http://example.org/size'])
    expect(evaluate('extension.children()', resource, { model: withInteger64 })).toEqual([
      'http://example.org/size',
      '5',
    ])
    expect(evaluate('extension.children()', resource, { model: r4Model })).toEqual(['http://example.org/size'])
  })

  it('children() reads each type of a model that returns one frozen list for several types', () => {
    const elements = Object.freeze(['value'])
    const types: Record<string, string[]> = { 'FHIR.Single': ['string'], 'FHIR.Choice': ['string', 'integer'] }
    const model: ModelProvider = {
      namespace: 'FHIR',
      resolveType: name => (`FHIR.${name}` in types ? `FHIR.${name}` : undefined),
      isSubtypeOf: (type, base) => type === base,
      listElements: type => (type in types ? elements : undefined),
      getElement: (type, element) => {
        const names = element === 'value' ? types[type] : undefined
        return names && { types: names, isCollection: false, isChoice: names.length > 1 }
      },
    }
    expect(evaluate('children()', { resourceType: 'Single', value: 'a' }, { model })).toEqual(['a'])
    expect(evaluate('children()', { resourceType: 'Choice', valueInteger: 1 }, { model })).toEqual([1])
  })
})

describe('utility', () => {
  it('not() follows three-valued logic', () => {
    expect(evaluate('true.not()')).toEqual([false])
    expect(evaluate('false.not()')).toEqual([true])
    expect(evaluate('{}.not()')).toEqual([])
    expect(evaluate('(1 = 1).not()')).toEqual([false])
  })

  it('trace passes input through and feeds the sink', () => {
    const traced: { name: string; values: TypedValue[] }[] = []
    const trace = (name: string, values: TypedValue[]): void => {
      traced.push({ name, values })
    }
    expect(evaluate("name.trace('names').count()", patient, { trace })).toEqual([3])
    expect(traced).toHaveLength(1)
    expect(traced[0]?.name).toBe('names')
    expect(traced[0]?.values).toHaveLength(3)
  })

  it('trace with a projection traces the projection instead', () => {
    const traced: { name: string; values: TypedValue[] }[] = []
    const trace = (name: string, values: TypedValue[]): void => {
      traced.push({ name, values })
    }
    expect(evaluate("name.trace('uses', use).count()", patient, { trace })).toEqual([3])
    expect(traced[0]?.values.map(item => item.value)).toEqual(['official', 'usual', 'maiden'])
  })

  it('trace without a sink is silent', () => {
    expect(evaluate("name.trace('names').count()", patient)).toEqual([3])
  })
})
