import { describe, expect, it, vi } from 'vitest'

import { FhirPathEngine } from '../api/engine.ts'
import { parseFhirJson } from '../api/parse-fhir-json.ts'
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { r4Model } from '../r4/index.ts'
import { Decimal } from '../values/decimal.ts'
import * as shared from '../values/shared-functions.ts'
import * as own from './helpers.ts'
import { convertsToQuantity, toQuantity } from './quantity.ts'

type Unbound<F> = F extends (as: never, ...args: infer Args) => unknown
  ? (
      ...args: {
        [K in keyof Args]: Args[K] extends unknown[] ? own.Items : Args[K] extends undefined ? Args[K] : own.Read
      }
    ) => own.Items
  : never
/** The shared functions on JSON values, as a compiled column calls them, and the helpers that only a build has. */
const helpers = {
  ...own,
  ...(Object.fromEntries(
    Object.entries(shared).map(([name, run]) => [
      name,
      (...args: never[]) => (run as (...all: unknown[]) => unknown)(own.json, ...args),
    ])
  ) as { [Name in keyof typeof shared]: Unbound<(typeof shared)[Name]> }),
}

const kept = (text: string): unknown => helpers.decimals([parseFhirJson(`{ "value": ${text} }`)], 'value')[0]
const of =
  (...items: unknown[]) =>
  (): own.Items =>
    items

// `src/precompile/precompile.test.ts` compares compiled columns with the engine
// on data that follows the model. These cases are the ones such data does not
// reach: values of another JSON type, which a host function or a malformed
// resource can supply, and which argument a helper runs.
describe('precompiled helpers', () => {
  it('navigate only objects', () => {
    expect(helpers.nav(['text', 1, null, { a: 1 }, { a: [2, null, 3] }], 'a')).toEqual([1, 2, 3])
    expect(
      helpers.nav(['text', null, { valueString: 'a' }, { valueInteger: 2, valueString: null }, {}], 'valueString', [
        'valueBoolean',
        'valueInteger',
      ])
    ).toEqual(['a', 2])
    expect(
      helpers.ofResourceType([null, 'text', { resourceType: 'Patient' }, { resourceType: 'Group' }], 'Patient')
    ).toEqual([{ resourceType: 'Patient' }])
    expect(
      helpers.extension(
        [null, { extension: 'text' }, { extension: { url: 'u' } }, { extension: [null, { url: 'u' }, { url: 'v' }] }],
        of('u')
      )
    ).toEqual([{ url: 'u' }])
  })

  it('read one non-Boolean item as true, and refuse several', () => {
    const FALSE_FIRST = [false, 1, 2]
    expect(helpers.not([false])).toEqual([true])
    expect(helpers.not(['a'])).toEqual([false])
    expect(helpers.not([])).toEqual([])
    expect(helpers.criteria([])).toEqual([false])
    expect(helpers.criteria([1])).toEqual([true])
    expect(() => helpers.not(FALSE_FIRST)).toThrow(
      new FhirPathRuntimeError('Expected a collection with at most one item, but found 3')
    )
  })

  it.each([
    ['and', [false], [false]],
    ['or', [true], [true]],
    ['implies', [false], [true]],
    ['xor', [], []],
  ] as const)('%s does not run a right operand that the left one decides', (operator, left, result) => {
    const right = vi.fn(of(true))
    expect(helpers[operator](left, right)).toEqual(result)
    expect(right).not.toHaveBeenCalled()
  })

  it('run each argument once, and none that the input leaves unread', () => {
    const argument = vi.fn(of('a'))
    expect(helpers.startsWith([], argument)).toEqual([])
    expect(helpers.join([], argument)).toEqual([])
    expect(helpers.substring([], argument)).toEqual([])
    expect(helpers.substring(['abc'], of(5), argument)).toEqual([])
    expect(argument).not.toHaveBeenCalled()
    expect(helpers.startsWith(['ab'], argument)).toEqual([true])
    expect(helpers.has(['a', 'b'], argument)).toEqual([true])
    expect(argument).toHaveBeenCalledTimes(2)
  })

  it('compare values of different JSON types', () => {
    expect(helpers.equal(['1'], of(1))).toEqual([false])
    expect(helpers.equal([{ a: 1 }], of('a'))).toEqual([false])
    expect(helpers.notEqual([true], of('true'))).toEqual([true])
    expect(helpers.equal([], of(1))).toEqual([])
    expect(helpers.equal([1, 2], of(1))).toEqual([false])
    expect(helpers.isIn(['a'], of({ a: 1 }, 'a'))).toEqual([true])
    expect(helpers.isIn(['a'], of())).toEqual([false])
    expect(helpers.isIn([], of('a'))).toEqual([])
    expect(() => helpers.isIn(['a', 'b'], of('a'))).toThrow(
      new FhirPathRuntimeError("The left operand of 'in' must have at most one item")
    )
    expect(helpers.distinct(['a', { b: 1 }, 1, 'a', { b: 1 }, 1, '1', true])).toEqual(['a', { b: 1 }, 1, '1', true])
  })

  it('refuse a value that is not a String or an Integer', () => {
    expect(() => helpers.concat([1], of('a'))).toThrow(new FhirPathTypeError("Operator '&' expects strings"))
    expect(() => helpers.plus(['a'], of(true))).toThrow(new FhirPathTypeError("Operator '+' expects strings"))
    expect(() => helpers.lower([1])).toThrow(new FhirPathTypeError('lower() expects a String input'))
    expect(() => helpers.endsWith(['a'], of(1))).toThrow(new FhirPathTypeError('endsWith() expects a String argument'))
    expect(() => helpers.join(['a', 1])).toThrow(new FhirPathTypeError('join() expects a collection of strings'))
    expect(() => helpers.skip(['a'], of('1'))).toThrow(
      new FhirPathRuntimeError('Expected a value of type System.Integer')
    )
    expect(() => helpers.extension([{}], of(1))).toThrow(
      new FhirPathTypeError('extension() expects a String url argument')
    )
    expect(() => helpers.iif([1, 2], of(true), of())).toThrow(
      new FhirPathRuntimeError('iif() expects a collection with at most one item as input')
    )
    expect(() => helpers.single([1, 2])).toThrow(new FhirPathRuntimeError('single() expects at most one item, found 2'))
  })

  it('read an empty argument as the engine does', () => {
    expect(helpers.skip(['a', 'b'], of())).toEqual([])
    expect(helpers.take(['a', 'b'], of())).toEqual([])
    expect(helpers.at(['a', 'b'], of())).toEqual([])
    expect(helpers.at(['a', 'b'], of(-1))).toEqual([])
    expect(helpers.at(['a', 'b'], of(0.5))).toEqual([])
    expect(helpers.skip(['a', 'b'], of(-1))).toEqual(['a', 'b'])
    expect(helpers.take(['a', 'b'], of(-1))).toEqual([])
    expect(helpers.join(['a', 'b'], of())).toEqual(['ab'])
    expect(helpers.substring(['abc'], of())).toEqual([])
    expect(helpers.substring(['abc'], of(1), of())).toEqual(['bc'])
    expect(helpers.substring(['abc'], of(1), of(-2))).toEqual([''])
  })

  it('read a decimal element that holds another JSON type as it is', () => {
    const source = parseFhirJson('{ "value": 1.50, "list": [2.0, null, "text"] }') as object
    const [decimal, ...none] = helpers.decimals([source], 'value')
    expect(none).toEqual([])
    expect(String(decimal)).toBe('1.50')
    expect(helpers.decimals(['text', null, source, { value: 'text' }, { value: -0 }], 'value')).toEqual([
      decimal,
      'text',
      0,
    ])
    expect(helpers.decimals([source], 'list').map(String)).toEqual(['2.0', 'text'])
    // A string never equals a decimal, and the two order as JavaScript orders them.
    expect(helpers.equal(['1.50'], of(decimal))).toEqual([false])
    expect(helpers.equal([decimal], of('1.50'))).toEqual([false])
    expect(helpers.lt(['1'], of(decimal))).toEqual([true])
    expect(helpers.gt([2], of(decimal))).toEqual([true])
  })

  it('give rows and native functions plain values, in an array of their own', () => {
    const items = [kept('1.50'), 'text', 2, { value: 3 }]
    expect(helpers.plain(items)).toEqual([1.5, 'text', 2, { value: 3 }])
    expect(helpers.plain(['a'])).not.toBe(helpers.plain(['a']))
    const fn = vi.fn((..._collections: unknown[][]): unknown => [null, ['x', undefined], 1])
    expect(helpers.native({ fn }, 0, items, of(kept('2.0')))).toEqual(['x', 1])
    expect(fn).toHaveBeenCalledWith([1.5, 'text', 2, { value: 3 }], [2])
    const overloads = [{ fn: () => 'first' }, { fn: () => 'second' }]
    expect(helpers.native({ overloads }, 1, ['a'])).toEqual(['second'])
    expect(helpers.native({ overloads }, 1, [])).toEqual([])
    expect(helpers.native({ overloads: overloads.slice(0, 1) }, 0, [])).toEqual(['first'])
  })

  // A JSON number prints without an exponent, as the engine's Decimal does.
  it.each([
    1e21, 1.5e21, 123456789012345680000, 1e-7, 1.5e-7, -2.5e-9, -1e25, 1.2345e22, 5e-324, 0.000001, 1e20, 0, -0, 12.5,
  ])('print %d as the engine does', value => {
    const engine = new FhirPathEngine({ model: r4Model })
    const expected = engine.evaluate('value.ofType(Quantity).value.toString()', {
      resourceType: 'Observation',
      valueQuantity: { value },
    } as never)
    expect(helpers.toString([value])).toEqual(expected)
  })

  it('converts quantities and primitives in toQuantity() and convertsToQuantity()', () => {
    const { plain } = helpers
    expect(plain(toQuantity([5]))).toEqual([{ value: 5, unit: '1' }])
    expect(plain(toQuantity([Decimal.fromString('2.50')!]))).toEqual([{ value: 2.5, unit: '1' }])
    expect(plain(toQuantity([true]))).toEqual([{ value: 1, unit: '1' }])
    expect(plain(toQuantity([false]))).toEqual([{ value: 0, unit: '1' }])
    expect(plain(toQuantity(["5 'mg'"]))).toEqual([{ value: 5, unit: 'mg' }])
    expect(plain(toQuantity(toQuantity(["2 'kg'"]), of('g')))).toEqual([{ value: 2000, unit: 'g' }])
    expect(toQuantity([])).toEqual([])
    expect(toQuantity(['not a quantity'])).toEqual([])
    expect(toQuantity([Number.NaN])).toEqual([])
    expect(convertsToQuantity([])).toEqual([])
    expect(convertsToQuantity(["5 'kg'"], of('g'))).toEqual([true])
    expect(convertsToQuantity(["5 'kg'"], of('m'))).toEqual([false])
    expect(() => toQuantity([1, 2])).toThrow(FhirPathRuntimeError)
    expect(() => toQuantity(["5 'kg'"], of(1))).toThrow(FhirPathTypeError)
  })
})
