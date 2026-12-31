import { describe, expect, it } from 'vitest'

import { evaluate } from '../../api/evaluate.ts'
import { FhirPathTypeError } from '../../errors.ts'
import { r4Model } from '../../r4/index.ts'
import { jsonEqualityKey, jsonHash, JsonKeys } from '../../values/json-equality.ts'
import { toTypedValue, type TypedValue } from '../../values/typed-value.ts'
import { distinctItems, EqualityIndex, itemEquals } from './equality.ts'

/** Differs from its siblings only below the levels that `jsonHash` reads. */
const deep = (leaf: unknown): object => ({ a: { b: { c: { d: { e: leaf } } } } })
/** Differs from its siblings only by an extension, which `jsonHash` leaves out. */
const extended = (id: string): object => ({ family: 'x', _family: { id } })

describe('EqualityIndex on items that share a hash', () => {
  const values = [
    ...Array.from({ length: 20 }, (_, i) => deep(i)),
    ...Array.from({ length: 20 }, (_, i) => extended(`e${i}`)),
    // Not JSON, so these have no key among the others.
    deep(Number.NaN),
    deep(undefined),
  ]
  const items: TypedValue[] = values.map(toTypedValue)

  it('gives them one hash per shape', () => {
    expect(new Set(values.slice(0, 20).map(value => jsonHash(value))).size).toBe(1)
    expect(new Set(values.slice(20, 40).map(value => jsonHash(value))).size).toBe(1)
  })

  it('answers as = does for every pair', () => {
    const copies = items.map(({ type, value }) => ({ type, value: structuredClone(value) }))
    copies.forEach((copy, position) => {
      const others = items.filter((_, index) => index !== position)
      expect(new EqualityIndex(items).has(copy)).toBe(items.some(item => itemEquals(item, copy)))
      expect(new EqualityIndex(others).has(copy)).toBe(others.some(item => itemEquals(item, copy)))
    })
    expect(distinctItems([...items, ...copies.slice(0, 40)])).toEqual(items)
  })

  it('keeps equal items of one round, and none that equals an earlier one', () => {
    const index = new EqualityIndex(items)
    const added = [deep('new'), deep('new'), deep(3)].map(toTypedValue)
    expect(index.addRound(added)).toEqual(added.slice(0, 2))
  })
})

describe('JsonKeys', () => {
  it('has a key exactly when jsonEqualityKey does, and tells the same values apart', () => {
    const cycle: Record<string, unknown> = {}
    cycle['self'] = cycle
    const values: unknown[] = [
      ...[{}, [], [[]], null, 0, -0, 1, '1', '', 'null', true, 'true', Number.NaN, undefined, [undefined], cycle],
      ...[{ a: 1, b: 2 }, { b: 2, a: 1 }, { a: 1, b: undefined }, { a: 1 }, { a: { a: 1 } }, new Date(0)],
      ...[{ a: [1], _a: [null] }, { a: [1] }, { a: [1], _a: [null, { id: 'x' }] }, { a: [1], _a: [{ id: 'x' }] }],
      ...[{ _a: {} }, { _a: null }, { _a: [] }, { _a: { id: 'x' } }, { _a: [{ id: 'x' }, null] }],
    ]
    const keys = new JsonKeys()
    for (const a of values) {
      expect(keys.of(a) === undefined).toBe(jsonEqualityKey(a) === undefined)
      for (const b of values) {
        if (keys.of(a) !== undefined && keys.of(b) !== undefined) {
          expect(keys.of(a) === keys.of(b)).toBe(jsonEqualityKey(a) === jsonEqualityKey(b))
        }
      }
    }
  })
})

describe('an Integer element that holds a fraction', () => {
  it.each(['-value', 'value + 1', '1 - value', 'value * 3', 'value.abs()'])(
    '%s throws without the value',
    expression => {
      for (const valueInteger of [1.5, '1.5']) {
        const run = (): unknown =>
          evaluate(expression, { resourceType: 'Observation', valueInteger }, { model: r4Model })
        expect(run).toThrow(FhirPathTypeError)
        expect(run).not.toThrow(/1\.5/)
      }
    }
  )
})
