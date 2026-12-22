import { describe, expect, it } from 'vitest'

import { FhirPathEngine } from '../api/engine.ts'
import { parseFhirJson } from '../api/parse-fhir-json.ts'
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { r4Model } from '../r4/index.ts'
import { Decimal } from '../values/decimal.ts'
import * as helpers from './helpers.ts'
import { convertsToQuantity, plainQuantity, toQuantity } from './quantity.ts'

// `src/precompile/precompile.test.ts` compares compiled columns with the engine
// on data that follows the model. These cases are the ones such data does not
// reach: values of another JSON type, which a host function or a malformed
// resource can supply.
describe('precompiled helpers', () => {
  it('navigate only objects', () => {
    expect(helpers.nav(['text', 1, null, { a: 1 }, { a: [2, null, 3] }], 'a')).toEqual([1, 2, 3])
    expect(
      helpers.choice(
        ['text', null, { valueString: 'a' }, { valueInteger: 2, valueString: null }],
        ['valueString', 'valueInteger']
      )
    ).toEqual(['a', 2])
    expect(
      helpers.ofResourceType([null, 'text', { resourceType: 'Patient' }, { resourceType: 'Group' }], 'Patient')
    ).toEqual([{ resourceType: 'Patient' }])
    expect(
      helpers.extension([null, { extension: 'text' }, { extension: [null, { url: 'u' }, { url: 'v' }] }], ['u'])
    ).toEqual([{ url: 'u' }])
  })

  it('read one non-Boolean item as true', () => {
    expect(helpers.truthOf(false)).toBe(false)
    expect(helpers.truthOf(0)).toBe(true)
    expect(helpers.truth([])).toBeUndefined()
    expect(helpers.truth(['text'])).toBe(true)
    expect(() => helpers.truth([true, false])).toThrow(FhirPathRuntimeError)
  })

  it('keep three-valued logic for an empty operand', () => {
    expect(helpers.xor(undefined, () => true)).toBeUndefined()
    expect(helpers.xor(true, () => undefined)).toBeUndefined()
    expect(helpers.xor(true, () => false)).toBe(true)
    expect(helpers.le([], [1])).toBeUndefined()
    expect(helpers.ge([1], [])).toBeUndefined()
    expect(helpers.le([1], [1])).toBe(true)
    expect(helpers.ge([1], [2])).toBe(false)
  })

  it('compare complex values by their elements, in order', () => {
    expect(helpers.deepEqualAll([{ a: [1, 2] }], [{ a: [1, 2] }])).toBe(true)
    expect(helpers.deepEqualAll([{ a: [1, 2] }], [{ a: [1] }])).toBe(false)
    expect(helpers.deepEqualAll([{ a: [1, 2] }], [{ a: 1 }])).toBe(false)
    expect(helpers.deepEqualAll([{ a: 1 }], [{ a: [1] }])).toBe(false)
    // A primitive's id and extension are child elements, in its `_field` sibling; none equals an absent sibling.
    expect(helpers.deepEqualAll([{ a: 1, _a: { id: 'x' } }], [{ a: 1 }])).toBe(false)
    expect(helpers.deepEqualAll([{ a: 1, _a: { id: 'x' } }], [{ a: 1, _a: { id: 'x' } }])).toBe(true)
    expect(helpers.deepEqualAll([{ a: [1, 2], _a: [null, { id: 'x' }] }], [{ a: [1, 2] }])).toBe(false)
    expect(helpers.deepEqualAll([{ a: [1, 2], _a: [null, null] }], [{ a: [1, 2] }])).toBe(true)
    expect(helpers.deepEqualAll([{ a: 1, _a: {} }], [{ a: 1 }])).toBe(true)
    expect(helpers.deepEqualAll([{ a: 1 }], [{ a: 1 }, { a: 1 }])).toBe(false)
    expect(helpers.deepEqualAll([], [{ a: 1 }])).toBeUndefined()
    expect(helpers.equal(['a', 'b'], ['a'])).toBe(false)
    expect(helpers.isIn([{ a: 1 }], [{ a: 2 }, { a: 1 }])).toBe(true)
    expect(helpers.isIn([{ a: 1 }], [{ a: 2 }])).toBe(false)
  })

  it('name the function or operator that got a value of another type', () => {
    expect(() => helpers.concat([1], ['a'])).toThrow(new FhirPathTypeError("Operator '&' expects strings"))
    expect(() => helpers.plus(['a'], [true])).toThrow(new FhirPathTypeError("Operator '+' expects strings"))
    expect(() => helpers.onString('lower', [1], value => value)).toThrow(
      new FhirPathTypeError('lower() expects a String input')
    )
    expect(() =>
      helpers.onStrings(
        'startsWith',
        ['a'],
        () => [1],
        () => true
      )
    ).toThrow(new FhirPathTypeError('startsWith() expects a String argument'))
    expect(
      helpers.onStrings(
        'startsWith',
        ['a'],
        () => [],
        () => true
      )
    ).toEqual([])
    expect(() => helpers.join(['a', 1])).toThrow(new FhirPathTypeError('join() expects a collection of strings'))
    expect(helpers.join(['a', 'b'], () => [])).toEqual(['ab'])
    expect(() => helpers.skip(['a'], ['1'])).toThrow(
      new FhirPathRuntimeError('Expected a value of type System.Integer')
    )
    expect(() => helpers.extension([{}], [1])).toThrow(
      new FhirPathTypeError('extension() expects a String url argument')
    )
    expect(() =>
      helpers.iif(
        [1, 2],
        () => true,
        () => []
      )
    ).toThrow(new FhirPathRuntimeError('iif() expects a collection with at most one item as input'))
    expect(() => helpers.only([1, 2])).toThrow(new FhirPathRuntimeError('single() expects at most one item, found 2'))
    expect(helpers.only([1])).toEqual([1])
  })

  it('read an empty count as the engine does', () => {
    expect(helpers.skip(['a', 'b'], [])).toEqual([])
    expect(helpers.take(['a', 'b'], [])).toEqual([])
    expect(helpers.skip(['a', 'b'], [0])).toEqual(['a', 'b'])
    expect(helpers.substring(['abc'], () => [])).toEqual([])
    expect(
      helpers.substring(
        ['abc'],
        () => [1],
        () => []
      )
    ).toEqual(['bc'])
    expect(
      helpers.substring(
        ['abc'],
        () => [1],
        () => [-2]
      )
    ).toEqual([''])
  })

  it('read a decimal element that holds another JSON type as it is', () => {
    const kept = parseFhirJson('{ "value": 1.50, "list": [2.0, null, "text"] }') as object
    const [decimal, ...none] = helpers.decimals([kept], 'value')
    expect(none).toEqual([])
    expect(String(decimal)).toBe('1.50')
    expect(helpers.decimals(['text', null, kept, { value: 'text' }, { value: -0 }], 'value')).toEqual([
      decimal,
      'text',
      0,
    ])
    expect(helpers.decimals([kept], 'list').map(String)).toEqual(['2.0', 'text'])
    // A string never equals a decimal, and the two order as JavaScript orders them.
    expect(helpers.sameDecimal('1.50', decimal)).toBe(false)
    expect(helpers.orderDecimal('1', decimal)).toBe(-1)
    expect(helpers.orderDecimal(2, decimal)).toBe(1)
    expect(helpers.numbers([decimal, 'text', 2])).toEqual([1.5, 'text', 2])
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
    expect(helpers.text([value])).toEqual(expected)
  })

  it('converts quantities and primitives in toQuantity(), convertsToQuantity(), and plainQuantity()', () => {
    const fromNumber = toQuantity([5])
    expect(plainQuantity(fromNumber)).toEqual([{ value: 5, unit: '1' }])
    expect(plainQuantity(toQuantity([Decimal.fromString('2.50')!]))).toEqual([{ value: 2.5, unit: '1' }])
    expect(plainQuantity(toQuantity([true]))).toEqual([{ value: 1, unit: '1' }])
    expect(plainQuantity(toQuantity([false]))).toEqual([{ value: 0, unit: '1' }])
    expect(plainQuantity(toQuantity(["5 'mg'"]))).toEqual([{ value: 5, unit: 'mg' }])
    expect(plainQuantity(toQuantity(toQuantity(["2 'kg'"]), () => ['g']))).toEqual([{ value: 2000, unit: 'g' }])
    expect(toQuantity([])).toEqual([])
    expect(toQuantity([null])).toEqual([])
    expect(toQuantity(['not a quantity'])).toEqual([])
    expect(toQuantity([Number.NaN])).toEqual([])
    expect(convertsToQuantity([])).toEqual([])
    expect(convertsToQuantity(["5 'kg'"], () => ['g'])).toEqual([true])
    expect(convertsToQuantity(["5 'kg'"], () => ['m'])).toEqual([false])
    expect(plainQuantity(['unchanged'])).toEqual(['unchanged'])
    expect(() => toQuantity([1, 2])).toThrow(FhirPathRuntimeError)
    expect(() => toQuantity(["5 'kg'"], () => [1])).toThrow(FhirPathTypeError)
  })
})
