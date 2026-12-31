import { describe, expect, it, vi } from 'vitest'

import { evaluate } from '../../api/evaluate.ts'
import { FhirPathRuntimeError, FhirPathTypeError } from '../../errors.ts'
import { r4, r4Model } from '../../r4/index.ts'
import { indexesHolding, UNRELATED } from '../../testing/equality-index.ts'
import { Temporal } from '../../values/datetime.ts'
import { Decimal } from '../../values/decimal.ts'
import { jsonEquals, JsonKeys } from '../../values/json-equality.ts'
import { temporalEqualityKey } from '../../values/temporal-compare.ts'
import type { TypedValue } from '../../values/typed-value.ts'
import { itemEquals } from './equality.ts'

/** `{}` for empty, `true`/`false` for booleans — mirrors the spec's truth tables. */
function triLiteral(value: boolean | undefined): string {
  if (value === undefined) {
    return '{}'
  }
  return value ? 'true' : 'false'
}

function triResult(value: boolean | undefined): unknown[] {
  return value === undefined ? [] : [value]
}

describe('three-valued logic (spec "Boolean logic", all 9 cells per operator)', () => {
  const T = true
  const F = false
  const E = undefined
  const cells: [boolean | undefined, boolean | undefined][] = [
    [T, T],
    [T, F],
    [T, E],
    [F, T],
    [F, F],
    [F, E],
    [E, T],
    [E, F],
    [E, E],
  ]

  const tables: Record<string, (boolean | undefined)[]> = {
    and: [T, F, E, F, F, F, E, F, E],
    or: [T, T, T, T, F, E, T, E, E],
    xor: [F, T, E, T, F, E, E, E, E],
    implies: [T, F, E, T, T, T, T, E, E],
  }

  for (const [operator, results] of Object.entries(tables)) {
    describe(operator, () => {
      cells.forEach(([a, b], index) => {
        it(`${triLiteral(a)} ${operator} ${triLiteral(b)} = ${triLiteral(results[index])}`, () => {
          expect(evaluate(`${triLiteral(a)} ${operator} ${triLiteral(b)}`)).toEqual(triResult(results[index]))
        })
      })
    })
  }

  it('applies the singleton implicit-true rule to operands', () => {
    expect(evaluate("'a' and true")).toEqual([true])
    expect(evaluate("'a' or false")).toEqual([true])
  })

  it('skips the right operand only when the left decides the result', () => {
    const fails = '(1 | 2).single()'
    expect(evaluate(`false and ${fails}`)).toEqual([false])
    expect(evaluate(`true or ${fails}`)).toEqual([true])
    expect(evaluate(`false implies ${fails}`)).toEqual([true])
    expect(evaluate(`{} xor ${fails}`)).toEqual([])
    for (const left of ['true and', '{} and', 'false or', '{} or', 'true implies', '{} implies', 'true xor']) {
      expect(() => evaluate(`${left} ${fails}`), left).toThrow(FhirPathRuntimeError)
    }
  })
})

describe('equality (=, !=)', () => {
  it.each([
    ['1 = 1', [true]],
    ['1 = 2', [false]],
    ['1 = 1.0', [true]],
    ['1.01 = 1.0100', [true]],
    ["'abc' = 'abc'", [true]],
    ["'abc' = 'ABC'", [false]],
    ['true = true', [true]],
    ['true = false', [false]],
    ["1 = 'abc'", [false]],
    ['{} = 1', []],
    ['1 = {}', []],
    ['(1 | 2) = (1 | 2)', [true]],
    ['(1 | 2) = (2 | 1)', [false]],
    ['(1 | 2 | 3) = (1 | 2)', [false]],
    ['1 != 2', [true]],
    ['1 != 1', [false]],
    ['{} != 1', []],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('compares dates by component with timezone normalization', () => {
    expect(evaluate('@2012-04-15 = @2012-04-15')).toEqual([true])
    expect(evaluate('@2012-04-15 = @2012-04-16')).toEqual([false])
    expect(evaluate('@2012-04-15T15:00:00Z = @2012-04-15T10:00:00-05:00')).toEqual([true])
  })

  it('mismatched date precision is empty for = and unequal values are false', () => {
    expect(evaluate('@2012-01 = @2012')).toEqual([])
    expect(evaluate('@2012-04-15 = @2012-04-15T10:00:00')).toEqual([])
    expect(evaluate('@2013-01 = @2012')).toEqual([false])
  })

  it('seconds and milliseconds are one precision', () => {
    expect(evaluate('@2012-04-15T15:00:00 = @2012-04-15T15:00:00.000')).toEqual([true])
  })

  it('compares complex values recursively', () => {
    const patient = { resourceType: 'Patient', name: [{ given: ['A'] }] }
    expect(evaluate('name = name', patient)).toEqual([true])
  })

  describe('the extension of a primitive inside a complex value', () => {
    // A primitive's `id` and `extension` are its child elements, so complex equality compares them.
    const mode = (code: string) => ({ extension: [{ url: 'http://example.org/mode', valueCode: code }] })
    const patient = {
      resourceType: 'Patient',
      communication: [
        { preferred: true, _preferred: mode('in-writing') },
        { preferred: true, _preferred: mode('oral') },
        { preferred: true, _preferred: mode('oral') },
        { preferred: true },
      ],
    }
    const options = { model: r4Model }
    const run = (expression: string) => evaluate(expression, patient, options)

    it('makes `=` and `!=` tell the values apart; a bare primitive still compares by its value', () => {
      expect(run('communication[0].preferred = communication[1].preferred')).toEqual([true])
      expect(run('communication[0] = communication[1]')).toEqual([false])
      expect(run('communication[0] != communication[1]')).toEqual([true])
      expect(run('communication[1] = communication[2]')).toEqual([true])
      expect(run('communication[3] = communication[0]')).toEqual([false])
    })

    it('makes every function that compares items by `=` tell the values apart', () => {
      expect(run('communication.distinct().count()')).toEqual([3])
      expect(run('communication.isDistinct()')).toEqual([false])
      expect(run('communication.take(2).isDistinct()')).toEqual([true])
      expect(run('(communication[0] | communication[1]).count()')).toEqual([2])
      expect(run('communication[0].union(communication[1]).count()')).toEqual([2])
      expect(run('communication[0] in communication.skip(1)')).toEqual([false])
      expect(run('communication.skip(1) contains communication[1]')).toEqual([true])
      expect(run('communication[0].intersect(communication[1]).count()')).toEqual([0])
      expect(run('communication[1].intersect(communication[2]).count()')).toEqual([1])
      expect(run('communication.take(2).exclude(communication[1]).count()')).toEqual([1])
      expect(run('communication[0].subsetOf(communication.skip(1))')).toEqual([false])
      expect(run('communication.skip(1).supersetOf(communication[0])')).toEqual([false])
      expect(run('communication[1].subsetOf(communication.skip(1))')).toEqual([true])
      expect(run('communication.repeat($this).count()')).toEqual([3])
    })

    it('makes `~` tell them apart too, while it keeps ignoring ids', () => {
      expect(run('communication[0] ~ communication[1]')).toEqual([false])
      expect(run('communication[1] ~ communication[2]')).toEqual([true])
      expect(run('communication[1] !~ communication[3]')).toEqual([true])
      const withId = { resourceType: 'Patient', communication: [{ preferred: true, _preferred: { id: 'a' } }] }
      expect(evaluate('communication.first() ~ communication.first()', withId, options)).toEqual([true])
      const ids = { a: { preferred: true, _preferred: { id: 'a' } }, b: { preferred: true } }
      expect(evaluate('a = b', ids)).toEqual([false])
      expect(evaluate('a ~ b', ids)).toEqual([true])
    })

    it('reads a repeating primitive item by item, and an absent or null sibling as no extension', () => {
      const names = {
        resourceType: 'Patient',
        name: [
          { given: ['A', 'B'], _given: [null, mode('x')] },
          { given: ['A', 'B'] },
          { given: ['A', 'B'], _given: [null, null] },
          { given: ['A', 'B'], _given: [mode('x'), null] },
          { given: ['A', 'B'], _given: [null, mode('x')] },
          { given: ['A', 'B'], _given: [null] },
        ],
      }
      const runNames = (expression: string) => evaluate(expression, names, options)
      expect(runNames('name[0] = name[1]')).toEqual([false])
      expect(runNames('name[1] = name[2]')).toEqual([true])
      expect(runNames('name[0] = name[3]')).toEqual([false])
      expect(runNames('name[0] = name[4]')).toEqual([true])
      // A sibling array may be shorter than the other: the entries it lacks hold no extension.
      expect(runNames('name[0] = name[5]')).toEqual([false])
      expect(runNames('name[5] = name[0]')).toEqual([false])
      expect(runNames('name[1] = name[5]')).toEqual([true])
      expect(runNames('name.distinct().count()')).toEqual([3])
    })

    describe('value-less FHIR primitives (only _field children)', () => {
      const dar = (code: string) => ({
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: code }],
      })
      const masked = {
        resourceType: 'Patient',
        _birthDate: dar('unknown'),
        _gender: dar('unknown'),
        _deceasedBoolean: dar('asked-unknown'),
        name: [
          {
            given: [null, null, null, null, 'Ada'],
            _given: [
              dar('unknown'),
              {
                extension: [
                  { valueCode: 'unknown', url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason' },
                ],
              },
              { id: 'g2', ...dar('unknown') },
              dar('asked-unknown'),
              null,
            ],
          },
        ],
      }
      const runMasked = (expression: string) => evaluate(expression, masked, options)

      it('reads one as empty where a String is expected, whatever its type', () => {
        expect(runMasked("'DOB: ' & birthDate")).toEqual(['DOB: '])
        expect(runMasked("'DOB: ' + birthDate")).toEqual([])
        expect(runMasked('birthDate.lower()')).toEqual([])
        expect(runMasked("birthDate.indexOf('1')")).toEqual([])
        expect(runMasked("'abc'.replace(birthDate, 'x')")).toEqual([])
        expect(runMasked("'abc'.startsWith(gender)")).toEqual([])
        expect(runMasked("name.given.join(',')")).toEqual(['Ada'])
      })

      it('compares child extensions and ids for = and !=, while never equaling a valued item', () => {
        expect(runMasked('birthDate = birthDate')).toEqual([true])
        expect(runMasked('birthDate != birthDate')).toEqual([false])
        expect(runMasked('birthDate = gender')).toEqual([true])
        expect(runMasked('birthDate = deceased')).toEqual([false])
        expect(runMasked('birthDate != deceased')).toEqual([true])
        expect(runMasked("gender = 'male'")).toEqual([false])
        expect(runMasked("gender != 'male'")).toEqual([true])
        // Key order in _field does not matter; id differences do.
        expect(runMasked('name.given[0] = name.given[1]')).toEqual([true])
        expect(runMasked('name.given[0] = name.given[2]')).toEqual([false])
        expect(runMasked('name.given[0] = name.given[3]')).toEqual([false])
        expect(runMasked('name.given[0] = name.given[4]')).toEqual([false])
      })

      it('keeps deduplication and membership consistent with =', () => {
        expect(runMasked('birthDate.combine(birthDate).distinct().count()')).toEqual([1])
        expect(runMasked('(birthDate | birthDate).count()')).toEqual([1])
        expect(runMasked('birthDate.union(birthDate).count()')).toEqual([1])
        expect(runMasked('birthDate.combine(birthDate).isDistinct()')).toEqual([false])
        expect(runMasked('birthDate.combine(deceased).distinct().count()')).toEqual([2])
        expect(runMasked('(birthDate | deceased).count()')).toEqual([2])
        expect(runMasked('birthDate.combine(deceased).isDistinct()')).toEqual([true])
        // name.given has 5 items: [0] and [1] are equal valueless, [2] has an id, [3] has another code, [4] is 'Ada'.
        expect(runMasked('name.given.distinct().count()')).toEqual([4])
        expect(runMasked('name.given.isDistinct()')).toEqual([false])
        expect(runMasked('name.given.skip(1).isDistinct()')).toEqual([true])
        expect(runMasked('birthDate in name.given')).toEqual([true])
        expect(runMasked('name.given contains birthDate')).toEqual([true])
        expect(runMasked('birthDate.subsetOf(name.given)')).toEqual([true])
        expect(runMasked('name.given.supersetOf(birthDate)')).toEqual([true])
        expect(runMasked('name.given.intersect(birthDate).count()')).toEqual([1])
        expect(runMasked('name.given.exclude(birthDate).count()')).toEqual([3])
        expect(runMasked('name.given.repeat($this).count()')).toEqual([4])
        // descendants() keeps equal ones: birthDate, gender, and given[0] to given[2].
        expect(runMasked("descendants().where(extension.value = 'unknown').count()")).toEqual([5])
        // A valueless primitive never equals a complex object with identical JSON.
        expect(evaluate('(birthDate | %obj).count()', masked, { ...options, env: { obj: dar('unknown') } })).toEqual([
          2,
        ])
        expect(evaluate('birthDate = %obj', masked, { ...options, env: { obj: dar('unknown') } })).toEqual([false])
      })

      it('leaves ~ unchanged (any two valueless primitives remain equivalent)', () => {
        expect(runMasked('birthDate ~ birthDate')).toEqual([true])
        expect(runMasked('birthDate ~ deceased')).toEqual([true])
        expect(runMasked("gender ~ 'male'")).toEqual([false])
      })

      it('scales near-linearly to 10,000 value-less primitives and complex objects', () => {
        const distinctValueless = {
          resourceType: 'Patient',
          name: [
            {
              given: Array.from({ length: 10_000 }, () => null),
              _given: Array.from({ length: 10_000 }, (_, i) => dar(`code-${i}`)),
            },
          ],
        }
        expect(evaluate('name.given.distinct().count()', distinctValueless, options)).toEqual([10_000])
        expect(evaluate('name.given.isDistinct()', distinctValueless, options)).toEqual([true])
        expect(evaluate('name.given.repeat($this).count()', distinctValueless, options)).toEqual([10_000])

        const repeatedValueless = {
          resourceType: 'Patient',
          name: [
            {
              given: Array.from({ length: 10_000 }, () => null),
              _given: Array.from({ length: 10_000 }, (_, i) => dar(`code-${i % 5_000}`)),
            },
          ],
        }
        expect(evaluate('name.given.distinct().count()', repeatedValueless, options)).toEqual([5_000])
        expect(evaluate('(name.given | name.given).count()', repeatedValueless, options)).toEqual([5_000])
        expect(evaluate('name.given.isDistinct()', repeatedValueless, options)).toEqual([false])

        const distinctComplex = {
          resourceType: 'Patient',
          name: Array.from({ length: 10_000 }, (_, i) => ({ family: `Family-${i}`, given: ['Ada'] })),
        }
        expect(evaluate('name.distinct().count()', distinctComplex, options)).toEqual([10_000])
        expect(evaluate('(name | name).count()', distinctComplex, options)).toEqual([10_000])

        const bundle = {
          resourceType: 'Bundle',
          entry: Array.from({ length: 4_000 }, (_, i) => ({
            resource: {
              resourceType: 'Patient',
              _birthDate: dar(`bd-${i}`),
              name: [{ _family: dar(`fam-${i}`) }],
            },
          })),
        }
        expect(
          evaluate(
            'entry.resource.descendants().where($this.hasValue().not() and extension.exists()).count()',
            bundle,
            options
          )
        ).toEqual([8_000])
      })

      it('keeps JsonKeys and EqualityIndex aligned with jsonEquals and itemEquals on edge cases', () => {
        const samples: unknown[] = [
          {},
          { _a: null },
          { _a: undefined },
          { _a: {} },
          { _a: { _nested: null } },
          { _a: [] },
          { _a: [null, {}, undefined] },
          { a: 1, b: -0 },
          { b: 0, a: 1 },
          { a: 'x', _a: { id: '1' } },
          { _a: { id: '1' }, a: 'x' },
          { _g: [null, { id: 'x' }] },
          { _g: [null, { id: 'x' }, null, {}] },
          { _g: [{ id: 'x' }, null] },
          { _g: 'non-object-sidecar' },
          { x: undefined },
          { a: 1, b: 0, x: undefined },
          { _a: [null, { x: undefined }] },
          { a: null },
          { a: false },
          { a: [] },
          { a: [null] },
          { a: [false] },
        ]
        const keys = new JsonKeys()
        for (const a of samples) {
          expect(keys.of(a)).toBeTypeOf('number')
          for (const b of samples) {
            expect(keys.of(a) === keys.of(b)).toBe(jsonEquals(a, b))
          }
        }

        // Unkeyable non-JSON values return undefined and fall back cleanly in EqualityIndex.
        const cyclic: Record<string, unknown> = {}
        cyclic['self'] = cyclic
        const sparse = new Array(2)
        for (const unkeyable of [
          Number.NaN,
          { x: Number.NaN },
          { x: [undefined] },
          new Date(1),
          sparse,
          cyclic,
          { _a: [null, { x: [undefined] }] },
        ]) {
          expect(keys.of(unkeyable)).toBeUndefined()
        }

        // Non-transitive FHIR Quantity ↔ untyped object parity in both insertion orders.
        const fhirMeters = {
          type: 'FHIR.Quantity',
          value: { value: 1, code: 'm', system: 'http://unitsofmeasure.org' },
        }
        const fhirCentimeters = {
          type: 'FHIR.Quantity',
          value: { value: 100, code: 'cm', system: 'http://unitsofmeasure.org' },
        }
        const untypedMeters = { type: 'Object', value: { value: 1, code: 'm', system: 'http://unitsofmeasure.org' } }
        expect(itemEquals(fhirMeters, untypedMeters)).toBe(true)
        expect(itemEquals(fhirMeters, fhirCentimeters)).toBe(true)
        expect(itemEquals(fhirCentimeters, untypedMeters)).toBe(false)

        for (const qtyFirst of indexesHolding(fhirMeters)) {
          expect(qtyFirst.has(untypedMeters)).toBe(true)
          expect(qtyFirst.has(fhirCentimeters)).toBe(true)
        }
        for (const untypedFirst of indexesHolding(untypedMeters)) {
          expect(untypedFirst.has(fhirMeters)).toBe(true)
          expect(untypedFirst.has(fhirCentimeters)).toBe(false)
        }

        // Non-plain object fallback and String-typed object fallback agree in both orders.
        const plainEmpty = { type: 'Object', value: {} }
        const dateObject = { type: 'Object', value: new Date(1) }
        for (const index of indexesHolding(plainEmpty)) {
          expect(index.has(dateObject)).toBe(itemEquals(plainEmpty, dateObject))
        }
        for (const index of indexesHolding(dateObject)) {
          expect(index.has(plainEmpty)).toBe(itemEquals(dateObject, plainEmpty))
        }

        const stringObjA = { type: 'System.String', value: { a: 1 } }
        const stringObjB = { type: 'System.String', value: { a: 1 } }
        const untypedObj = { type: 'Object', value: { a: 1 } }
        for (const index of indexesHolding(stringObjA)) {
          expect(index.has(stringObjB)).toBe(false)
          expect(index.has(untypedObj)).toBe(true)
        }
        for (const index of indexesHolding(untypedObj)) {
          expect(index.has(stringObjA)).toBe(true)
        }

        // A String that spells the text a date is found by is not that date.
        const date = Temporal.parseDate('2020-01-01') as Temporal
        for (const index of indexesHolding({ type: 'System.Date', value: date })) {
          expect(index.has({ type: 'System.Date', value: Temporal.parseDate('2020-01-01') })).toBe(true)
          expect(index.has({ type: 'System.String', value: temporalEqualityKey(date) })).toBe(false)
        }
      })
    })
  })

  it('EqualityIndex keeps every item it is given, also after a lookup of another', () => {
    const numbers = [1, 2, 3].map(value => ({ type: 'System.Integer', value }))
    // JSON holds no undefined array item, so these have no key. They share a hash.
    const withoutKey = ['a', 'b', 'c'].map(id => ({ type: 'Object', value: { x: [undefined], _x: [{ id }] } }))
    for (const [held, inserted, missing] of [numbers, withoutKey] as [TypedValue, TypedValue, TypedValue][]) {
      for (const index of indexesHolding(held)) {
        expect(index.has(missing)).toBe(false)
        index.insert(inserted)
        expect([held, inserted, missing].map(item => index.has(item))).toEqual([true, true, false])
      }
    }
  })

  it('compares element ids, which ~ ignores (#131)', () => {
    const data = {
      child: [
        { id: '1', a: 'x' },
        { id: '2', a: 'x' },
      ],
      nodes: [{ child: { id: '1' } }, { child: { id: '2' } }],
    }
    expect(evaluate("child.where(id = '1') = child.where(id = '2')", data)).toEqual([false])
    expect(evaluate("child.where(id = '1') ~ child.where(id = '2')", data)).toEqual([true])
    expect(evaluate('nodes.repeat(child).count()', data)).toEqual([2])
    expect(evaluate('child.distinct().count()', data)).toEqual([2])
    expect(evaluate('child.isDistinct()', data)).toEqual([true])
    expect(evaluate('(child | child).count()', data)).toEqual([2])
    expect(evaluate("child.where(id = '1').intersect(child).count()", data)).toEqual([1])
    expect(evaluate("child.exclude(child.where(id = '1')).id", data)).toEqual(['2'])
  })

  it('compares a value host code built by the properties JSON.stringify would write, from either side', () => {
    // Host code can build what JSON cannot: a property that holds `undefined`,
    // an array with a hole, a property that sits on a prototype, and one that
    // is not enumerable.
    const hole = new Array<unknown>(2)
    hole[1] = 1
    const hidden = Object.defineProperty({ gender: 'female', birthDate: '1970-01-01' }, 'active', { value: true })
    const cases: [a: unknown, b: unknown, equal: boolean][] = [
      [{ gender: undefined }, { active: true }, false],
      [{ gender: undefined }, { birthDate: undefined }, true],
      [{ resourceType: 'Patient', gender: undefined }, { resourceType: 'Patient' }, true],
      [{ gender: null }, {}, false],
      [hole, [2, 1], false],
      [hole, [undefined, 1], true],
      [{ toString: Object.prototype.toString }, { active: true }, false],
      [{ active: true, gender: 'female' }, hidden, false],
    ]
    for (const [a, b, equal] of cases) {
      expect(jsonEquals(a, b)).toBe(equal)
      expect(jsonEquals(b, a)).toBe(equal)
    }

    const env = {
      unset: { resourceType: 'Patient', gender: undefined },
      absent: { resourceType: 'Patient' },
      other: { resourceType: 'Patient', active: true },
    }
    for (const [left, right] of [
      ['%unset', '%absent'],
      ['%absent', '%unset'],
    ]) {
      expect(evaluate(`${left} = ${right}`, {}, { env })).toEqual([true])
      expect(evaluate(`${left} ~ ${right}`, {}, { env })).toEqual([true])
      expect(evaluate(`(${left} | ${right}).count()`, {}, { env })).toEqual([1])
    }
    for (const [left, right] of [
      ['%unset', '%other'],
      ['%other', '%unset'],
    ]) {
      expect(evaluate(`${left} = ${right}`, {}, { env })).toEqual([false])
      expect(evaluate(`${left} ~ ${right}`, {}, { env })).toEqual([false])
      expect(evaluate(`(${left} | ${right}).count()`, {}, { env })).toEqual([2])
    }
  })

  it('quantities with the same unit compare by value', () => {
    expect(evaluate("4 'mg' = 4 'mg'")).toEqual([true])
    expect(evaluate("4 'mg' = 5 'mg'")).toEqual([false])
    expect(evaluate('1 year = 1 year')).toEqual([true])
    expect(evaluate('1 year = 12 months')).toEqual([true])
    expect(evaluate('1 year = 11 months')).toEqual([false])
    expect(evaluate('1 year = 365 days')).toEqual([true])
  })

  it('calendar years never equal UCUM years', () => {
    expect(evaluate("1 year = 1 'a'")).toEqual([])
    expect(evaluate("1 second = 1 's'")).toEqual([true])
  })

  it('collection equality returns false if any pair is false, even after an empty pair', () => {
    expect(evaluate('(@2018 | 1) = (@2018-02 | 2)')).toEqual([false])
    expect(evaluate('(@2018 | 1) != (@2018-02 | 2)')).toEqual([true])
    expect(evaluate('(@2018 | 1) = (@2018-02 | 1)')).toEqual([])
    expect(evaluate("(1 'cm' | 2 'g') = (1 's' | 3 'g')")).toEqual([false])
    expect(evaluate("(1 'cm' | 2 'g') = (1 's' | 2 'g')")).toEqual([])
  })
})

describe('equivalence (~, !~)', () => {
  it.each([
    ['{} ~ {}', [true]],
    ['{} ~ 1', [false]],
    ['1 ~ 1', [true]],
    ['1 ~ 1.0', [true]],
    ['1.010 ~ 1.012', [true]],
    ['1.011 ~ 1.012', [false]],
    ['1.01 ~ 1.012', [true]],
    ['0.012 ~ 0.0124', [true]],
    ["'abc' ~ 'ABC'", [true]],
    ["'a b' ~ 'a\\tb'", [true]],
    ['@2012-01 ~ @2012', [false]],
    ['@2012 ~ @2012', [true]],
    ['(1 | 2) ~ (2 | 1)', [true]],
    ['(1 | 2 | 3) ~ (2 | 1)', [false]],
    ['1 !~ 2', [true]],
    ['{} !~ {}', [false]],
    ["1 year ~ 1 'a'", [true]],
    ["1 ~ 'abc'", [false]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('multi-item ~ is order-independent even when item equivalence is non-transitive', () => {
    // 2 ~ 2.0, 2 ~ 1.5, and 1.6 ~ 2.0 are true, while 1.6 ~ 1.5 is false;
    // greedy matching fails when 2 consumes 2.0 first.
    for (const expression of [
      '(2 | 1.6) ~ (2.0 | 1.5)',
      '(2 | 1.6) ~ (1.5 | 2.0)',
      '(1.6 | 2) ~ (2.0 | 1.5)',
      '(1.6 | 2) ~ (1.5 | 2.0)',
      '(2.0 | 1.5) ~ (2 | 1.6)',
      '(1.5 | 2.0) ~ (2 | 1.6)',
      "(5 'g' | 4.6 'g') ~ (5000 'mg' | 4500 'mg')",
      "(5 'g' | 4.6 'g') ~ (4500 'mg' | 5000 'mg')",
      "(4.6 'g' | 5 'g') ~ (5000 'mg' | 4500 'mg')",
      "(5000 'mg' | 4500 'mg') ~ (5 'g' | 4.6 'g')",
    ]) {
      expect(evaluate(expression), expression).toEqual([true])
    }
    for (const expression of [
      '(2 | 1.4) ~ (2.0 | 1.5)',
      '(2 | 1.4) ~ (1.5 | 2.0)',
      '(2 | 1.6).combine(1.6) ~ (2.0 | 1.5).combine(1.5)',
      "(5 'g' | 4.4 'g') ~ (5000 'mg' | 4500 'mg')",
    ]) {
      expect(evaluate(expression), expression).toEqual([false])
    }
    // Multi-hop and multi-unmatched augmenting paths:
    // 10 ~ 9.51 and 10 ~ 10.4; 9.5 ~ 9.51 and 9.5 ~ 9.461; 9.46 ~ 9.461 only.
    expect(evaluate('(2 | 1 | 3) ~ (3 | 2 | 1)')).toEqual([true])
    expect(evaluate('(10 | 9.5 | 9.46) ~ (9.51 | 9.461 | 10.4)')).toEqual([true])
    expect(
      evaluate('%a ~ %b', undefined, {
        env: { a: [10, 10, 9.5, 9.5, 9.46, 9.46], b: [9.51, 9.51, 9.461, 9.461, 10.4, 10.4] },
      })
    ).toEqual([true])
    expect(evaluate('%a ~ %b', undefined, { env: { a: [2, 2, 1.6, 1.6], b: [2.0, 2.0, 1.5, 1.5] } })).toEqual([true])
    expect(evaluate('%a ~ %b', undefined, { env: { a: [2, 2, 1.6, 1.4], b: [2.0, 2.0, 1.5, 1.5] } })).toEqual([false])
  })

  it('handles large repeated collections without stack overflow or cubic blowup', () => {
    const identical = Array.from({ length: 10_000 }, () => 'a')
    const alike = identical.slice(0, 2_000)
    const oneDifferent = [...alike.slice(0, -1), 'b']
    const disjointLeft = Array.from({ length: 10_000 }, (_, index) => `a${index}`)
    const disjointRight = Array.from({ length: 10_000 }, (_, index) => `b${index}`)
    const codes = ['c1', 'c2', 'c3', 'c4', 'c5']
    const cycling = Array.from({ length: 2_000 }, (_, index) => codes[index % codes.length])
    const cyclingReversed = [...cycling].reverse()

    const started = performance.now()
    expect(evaluate('%a ~ %a', undefined, { env: { a: alike } })).toEqual([true])
    expect(evaluate('%a ~ %b', undefined, { env: { a: alike, b: oneDifferent } })).toEqual([false])
    expect(evaluate('%a ~ %b', undefined, { env: { a: disjointLeft, b: disjointRight } })).toEqual([false])
    expect(evaluate('%a ~ %a', undefined, { env: { a: cycling } })).toEqual([true])
    expect(evaluate('%a ~ %b', undefined, { env: { a: cycling, b: cyclingReversed } })).toEqual([true])
    expect(evaluate('%a = %a', undefined, { env: { a: identical } })).toEqual([true])
    expect(evaluate('%a.distinct().count()', undefined, { env: { a: identical } })).toEqual([1])
    expect(evaluate('%a.distinct().count()', undefined, { env: { a: cycling } })).toEqual([5])
    // The last items fit no free item, so another item has to give up the one it took.
    const largeLeft = [...Array.from({ length: 1_000 }, () => 2), 1.6, 1.6]
    const largeRight = [...Array.from({ length: 1_000 }, () => 2.0), 1.5, 1.5]
    expect(evaluate('%a ~ %b', undefined, { env: { a: largeLeft, b: largeRight } })).toEqual([true])
    expect(performance.now() - started).toBeLessThan(3_000)
  })

  it('compares each pair of items at most twice, on data built to need long searches', () => {
    // Each of the last items searches past many that reach nothing new.
    const of = (value: number): number[] => Array.from({ length: 50 }, () => value)
    const a = [...of(7), ...of(1.2), ...of(1), ...of(1.2)]
    const b = [...of(7), ...of(1.2), ...of(1.2), ...of(1.4)]
    const equivalent = vi.spyOn(Decimal.prototype, 'equivalent')
    try {
      expect(evaluate('%a ~ %b', undefined, { env: { a, b } })).toEqual([true])
      expect(equivalent.mock.calls.length).toBeGreaterThan(0)
      // Once when an item looks for a free one, and once in the searches.
      expect(equivalent.mock.calls.length).toBeLessThanOrEqual(2 * a.length * b.length)
    } finally {
      equivalent.mockRestore()
    }
  })
})

describe('a backbone element named like a primitive type', () => {
  // `SubstanceSpecification.code` is a backbone element, and `code` is also a primitive type.
  const specification = {
    resourceType: 'SubstanceSpecification',
    code: [{ comment: 'same' }, { comment: 'same' }, { comment: 'other' }],
  }

  it.each([
    ['code[0] = code[1]', [true]],
    ['code[0] = code[2]', [false]],
    ['code[0] ~ code[1]', [true]],
    ['code[0] ~ code[2]', [false]],
    ['code.distinct().count()', [2]],
    ['code.first().hasValue()', [false]],
  ])('compares by its children: %s -> %j', (expression, expected) => {
    expect(evaluate(expression, specification, { model: r4Model })).toEqual(expected)
  })
})

describe('comparison (< > <= >=)', () => {
  it.each([
    ['1 < 2', [true]],
    ['2 < 1', [false]],
    ['1 <= 1', [true]],
    ['2 > 1', [true]],
    ['1 >= 2', [false]],
    ['1.5 > 1', [true]],
    ["'abc' > 'ABC'", [true]],
    ["'a' < 'b'", [true]],
    ['{} < 1', []],
    ['1 < {}', []],
    ['@2012-04-15 < @2012-04-16', [true]],
    ['@2012-04-15T15:00 > @2012-04-15T10:00', [true]],
    ['@T10:00 < @T14:30', [true]],
    ['@2012-04-15 > @2012-04-15T10:00', []],
    ["4 'mg' < 5 'mg'", [true]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('rejects incomparable types', () => {
    expect(() => evaluate("1 < 'abc'")).toThrow(FhirPathTypeError)
    expect(() => evaluate('true < false')).toThrow(FhirPathTypeError)
    expect(() => evaluate('@T10:00 < @2012-04-15')).toThrow('Cannot compare a time with a date or dateTime')
  })

  // docs/conformance.md, "Deviations from the specification"
  it.each(['1 = @2020', '1.5 = @T10', "'a' = @2020", 'true = 1', '@2020 = @T10'])(
    'two values of unrelated types are not equal: %s',
    expression => {
      expect(evaluate(expression)).toEqual([false])
      expect(evaluate(expression.replace('=', '!='))).toEqual([true])
      expect(() => evaluate(expression.replace('=', '<'))).toThrow('Cannot compare')
    }
  )
})

describe('math', () => {
  it.each([
    ['1 + 2', [3]],
    ['5 - 2', [3]],
    ['3 * 4', [12]],
    ['1 / 2', [0.5]],
    // Exact decimals: a non-terminating quotient times 3 is 0.99..., equal fails, equivalence rounds.
    ['1.0 / 3 * 3 = 1.0', [false]],
    ['1.0 / 3 * 3 ~ 1.0', [true]],
    ['0.1 + 0.2 = 0.3', [true]],
    ['7 div 2', [3]],
    ['-7 div 2', [-3]],
    ['7 mod 2', [1]],
    ['5.5 mod 0.7 = 0.6', [true]],
    ['1 / 0', []],
    ['1 div 0', []],
    ['1 mod 0', []],
    // An Integer has no negative zero.
    ['0 * -1', [0]],
    ['-4 mod 2', [0]],
    ['-1 div 2', [0]],
    ['1.5 + 1', [2.5]],
    ['{} + 1', []],
    ['1 + {}', []],
    ["'abc' + 'def'", ['abcdef']],
    ['-5', [-5]],
    ['+5', [5]],
    ['-(1.5)', [-1.5]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  // Kept out of the table above because its '%j' title formatter can't
  // serialize a bigint: Integer results outside the 32-bit range widen to Long
  // rather than being dropped.
  it('arithmetic past the Integer or Long range is empty', () => {
    // FHIRPath 3.0.0 "Math" operators; rh testPlusOverflow1, testMinusUnderflow1,
    // testPolarityNegateOverflow.
    expect(evaluate('2147483647 + 1')).toEqual([])
    expect(evaluate('-2147483648 - 1')).toEqual([])
    expect(evaluate('-2147483647 - 2')).toEqual([])
    expect(evaluate('(-(0-2147483647-1)).empty()')).toEqual([true])
    expect(evaluate('65536 * 65536')).toEqual([])
    expect(evaluate('-2147483648 div -1')).toEqual([])
    expect(evaluate('9223372036854775807L + 1')).toEqual([])
    expect(evaluate('-9223372036854775807L - 2L')).toEqual([])
    expect(evaluate('2147483647L + 1')).toEqual([2147483648n])
    expect(evaluate('(-2147483648).abs()')).toEqual([])
  })

  it('a minus sign before an integer literal reads as one negative literal', () => {
    expect(evaluate('-2147483648 is Integer')).toEqual([true])
    expect(evaluate('-2147483649 is Long')).toEqual([true])
    expect(evaluate('(-2147483648).abs()')).toEqual([])
    // A parenthesized literal is negated as a value: 2147483648 is a Long.
    expect(evaluate('-(2147483648) is Long')).toEqual([true])
    expect(evaluate('-(2147483648) - 1')).toEqual([-2147483649n])
  })

  it('reads a primitive with only extensions as empty in arithmetic and math functions', () => {
    const patient = { resourceType: 'Patient', _multipleBirthInteger: { extension: [{ url: 'u', valueString: 'x' }] } }
    const options = { model: r4Model }
    for (const expression of [
      'Patient.multipleBirth + 1',
      '-Patient.multipleBirth',
      'Patient.multipleBirth.abs()',
      'Patient.multipleBirth.round()',
      'Patient.multipleBirth.exp()',
      '2.power(Patient.multipleBirth)',
      'Patient.multipleBirth.sum()',
      'Patient.multipleBirth.avg()',
      'Patient.multipleBirth.max()',
    ]) {
      expect(evaluate(expression, patient, options), expression).toEqual([])
    }
  })

  it('rejects string operands for non-concat operators', () => {
    expect(() => evaluate("'abc' - 'c'")).toThrow(FhirPathTypeError)
    expect(() => evaluate("1 + 'abc'")).toThrow(FhirPathTypeError)
    expect(() => evaluate('-true')).toThrow(FhirPathTypeError)
  })

  it('errors on multi-item operands', () => {
    expect(() => evaluate('(1 | 2) + 1')).toThrow(FhirPathRuntimeError)
  })
})

describe('string concatenation (&)', () => {
  it.each([
    ["'abc' & 'def'", ['abcdef']],
    ["'abc' & {}", ['abc']],
    ["{} & 'def'", ['def']],
    ['{} & {}', ['']],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('rejects non-string operands', () => {
    expect(() => evaluate("1 & 'a'")).toThrow(FhirPathTypeError)
  })
})

describe('date/time arithmetic', () => {
  it.each([
    ['@2014 + 1 year', ['2015']],
    ['@2014 + 24 months', ['2016']],
    ['@2014 + 23 months', ['2015']],
    ['@2014-01 + 1 month', ['2014-02']],
    ['@2014-12 + 1 month', ['2015-01']],
    ['@2020-01-31 + 1 month', ['2020-02-29']],
    ['@2019-01-31 + 1 month', ['2019-02-28']],
    ['@2016-02-29 + 1 year', ['2017-02-28']],
    ['@2014-01-01 + 10 days', ['2014-01-11']],
    ['@2014-01-01 - 1 day', ['2013-12-31']],
    ['@2014-01-01 + 2 weeks', ['2014-01-15']],
    ["@2014-01-01 + 2 'wk'", ['2014-01-15']],
    ['@2014-01-01T + 36 hours', ['2014-01-02']],
    ['@2014-01-01T10:00 + 90 minutes', ['2014-01-01T11:30']],
    ['@2014-01-01T00:00 - 1 minute', ['2013-12-31T23:59']],
    ['@T10:00 + 3 hours', ['13:00']],
    ['@T23:00 + 2 hours', ['01:00']],
    ['@T01:00 - 2 hours', ['23:00']],
    ['@2014-01-01T10:00:00.500 + 500 milliseconds', ['2014-01-01T10:00:01.000']],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('keeps the timezone through arithmetic', () => {
    expect(evaluate('@2014-01-01T10:00+02:00 + 1 hour')).toEqual(['2014-01-01T11:00+02:00'])
  })

  // A Date has no hour, minute, second, or millisecond component to add to.
  it.each([
    ['@1973-12-25 + 1 hour'],
    ["@1973-12-25 + 24 'h'"],
    ['@1973-12-25 - 60 minutes'],
    ["@2016-01 + 1 's'"],
    ['@2016 + 1 millisecond'],
  ])('rejects a time unit on a Date: %s', expression => {
    expect(() => evaluate(expression)).toThrow('to a Date value')
  })

  // Values keep millisecond precision: durations round to whole milliseconds,
  // half away from zero, and the result is a valid literal.
  it.each([
    ["@T12:00:00.000 + 0.5 'ms'", ['12:00:00.001']],
    ["@T12:00:00.000 - 0.5 'ms'", ['11:59:59.999']],
    ["@T12:00:00.000 + 0.4 'ms'", ['12:00:00.000']],
    ['@T12:00:00.000 + 1.5 milliseconds', ['12:00:00.002']],
    ["@T12:00:00 + 0.0005 's'", ['12:00:00.001']],
    ["@2026-01-01T12:00:00.000 + 0.5 'ms'", ['2026-01-01T12:00:00.001']],
    ["@2026-01-01T12:00:00.000 - 0.5 'ms'", ['2026-01-01T11:59:59.999']],
    ["(@T12:00:00.000 + 0.5 'ms').toString().toTime().exists()", [true]],
  ])('rounds fractional milliseconds: %s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('rejects UCUM year and month for calendar arithmetic', () => {
    expect(() => evaluate("@2014 + 1 'a'")).toThrow(
      new FhirPathRuntimeError("Cannot use UCUM unit 'a' for date/time arithmetic; use a calendar duration keyword")
    )
    expect(() => evaluate("@2014-01 + 1 'mo'")).toThrow(
      new FhirPathRuntimeError("Cannot use UCUM unit 'mo' for date/time arithmetic; use a calendar duration keyword")
    )
  })

  it('does not repeat a unit from the data in a date arithmetic error', () => {
    const observation = {
      resourceType: 'Observation',
      status: 'final',
      code: {},
      valueQuantity: { value: 2, unit: 'doses per caregiver note' },
    }
    expect(() => evaluate('@2014-01-01 + Observation.value', observation, { model: r4Model })).toThrow(
      new FhirPathRuntimeError('Date/time arithmetic needs a calendar duration keyword or a UCUM time unit')
    )
  })

  it('out-of-range years are empty', () => {
    expect(evaluate('@9999 + 1 year')).toEqual([])
    expect(evaluate('@0001 - 1 year')).toEqual([])
    // evaluate() leaves out an item without a value, so ask the expression too.
    expect(evaluate('(@9999 + 1 year).exists()')).toEqual([false])
    // Past the JavaScript Date range, and past the number range.
    expect(evaluate('@2020-01-01 + 100000000 days')).toEqual([])
    expect(evaluate("@2020-01-01T00:00:00Z - 100000000 'd'")).toEqual([])
    expect(evaluate(`@T10:00:00 + ${'9'.repeat(310)} seconds`)).toEqual([])
  })
})

describe('membership and union', () => {
  it.each([
    ['1 in (1 | 2 | 3)', [true]],
    ['4 in (1 | 2 | 3)', [false]],
    ['{} in (1 | 2)', []],
    ['1 in {}', [false]],
    ['(1 | 2) contains 2', [true]],
    ['(1 | 2) contains 3', [false]],
    ['{} contains 1', [false]],
    ['1 contains {}', []],
    ['1 | 2 | 2 | 3', [1, 2, 3]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('union eliminates duplicates across both sides', () => {
    expect(evaluate('(1 | 2) | (2 | 3)')).toEqual([1, 2, 3])
    expect(evaluate("'a' | 'a'")).toEqual(['a'])
  })

  it('keeps a String, a Boolean, and a number with the same text apart', () => {
    expect(evaluate("'true' | true | 'true' | true | false | '1' | 1 | 1.0 | 1 'kg'")).toEqual([
      'true',
      true,
      false,
      '1',
      1,
      { value: 1, unit: 'kg' },
    ])
    expect(evaluate("('a' | 'b' | 'c').intersect('b' | true | 'c')")).toEqual(['b', 'c'])
    expect(evaluate("('a' | true | 'true').exclude('true')")).toEqual(['a', true])
    expect(evaluate("('x' | 'y').combine('x' | true).isDistinct()")).toEqual([false])
    // A FHIR string-like element equals a String of the same value.
    const patient = { resourceType: 'Patient', id: 'p1', gender: 'male' }
    expect(evaluate("(id | 'p1' | gender | 'male').count()", patient, { model: r4Model })).toEqual([2])
  })

  it('keeps a time and a dateTime with the same clock time apart', () => {
    // A time is ordered on 1970-01-01, so only its kind tells it from this dateTime.
    expect(evaluate('(@T10:30 | @1970-01-01T10:30).count()')).toEqual([2])
    const env = { unrelated: UNRELATED }
    expect(evaluate('(%unrelated | @T10:30 | @1970-01-01T10:30).count()', undefined, { env })).toEqual([
      UNRELATED.length + 2,
    ])
  })

  it('keeps apart the items `=` tells apart when a string element holds an object', () => {
    // Not valid FHIR, but input is not validated: two family names that are objects.
    const patient = { resourceType: 'Patient', name: [{ family: { a: 1 } }, { family: { b: 2 } }] }
    const options = { model: r4Model }
    expect(evaluate('name[0].family = name[1].family', patient, options)).toEqual([false])
    expect(evaluate('name.family.distinct().count()', patient, options)).toEqual([2])
    expect(evaluate('name.family.isDistinct()', patient, options)).toEqual([true])
    expect(evaluate('(name[0].family | name[1].family).count()', patient, options)).toEqual([2])
    expect(evaluate('(name[0].family | name[0].family).count()', patient, options)).toEqual([1])
  })

  it("errors when 'in' has a multi-item left operand", () => {
    expect(() => evaluate('(1 | 2) in (1 | 2)')).toThrow(FhirPathRuntimeError)
  })
})

describe('is / as', () => {
  const patient = { resourceType: 'Patient', active: true, birthDate: '1974-12-25' }

  it.each([
    ['1 is Integer', [true]],
    ['1 is System.Integer', [true]],
    ['1 is Decimal', [false]],
    ['1.0 is Decimal', [true]],
    ["'a' is String", [true]],
    ['true is Boolean', [true]],
    ['true is boolean', [true]],
    ['@2014 is Date', [true]],
    ['@2014T is DateTime', [true]],
    ['@T10:00 is Time', [true]],
    ["4 'mg' is Quantity", [true]],
    ['1 is System.Any', [true]],
    ['1 is Any', [true]],
    ['{} is Integer', []],
    ['{}.is(Integer)', []],
    ['1 is Unknown', [false]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it("resolves an unqualified name in the model first, so a System value is not the model's primitive", () => {
    const options = { model: r4Model }
    // FHIR defines `integer`, `string`, and `Quantity`: a System value is none of them.
    for (const expression of [
      '1 is integer',
      "'a' is string",
      "(4 'mg') is Quantity",
      '(1 + 2) is integer',
      '(birthDate + 1 day) is date',
    ]) {
      expect(evaluate(expression, patient, options), expression).toEqual([false])
    }
    // FHIR defines no `Integer`, `String`, or `Date`, so those names reach the System namespace.
    for (const expression of ['1 is Integer', "'a' is String", '(birthDate + 1 day) is Date', '1 is System.Integer']) {
      expect(evaluate(expression, patient, options), expression).toEqual([true])
    }
    expect(evaluate("'a'.ofType(string)", patient, options)).toEqual([])
    expect(evaluate("'a'.ofType(String)", patient, options)).toEqual(['a'])
    expect(evaluate("'a' as string", patient, options)).toEqual([])
    // A FHIR value still matches the model's name.
    expect(evaluate('active is boolean', patient, options)).toEqual([true])
  })

  // FHIRPath 3.0.0: the identifier "must resolve to the name of a type in a model", in every type test.
  it.each([
    ['active is NAME', "Operator 'is'"],
    ['active.is(NAME)', 'is()'],
    ['active as NAME', "Operator 'as'"],
    ['active.as(NAME)', 'as()'],
    ['active.ofType(NAME)', 'ofType()'],
  ])('refuses a type name that does not exist: %s', (expression, subject) => {
    // Type names are case-sensitive, FHIR defines `boolean`, and no model is named `Foo`.
    for (const name of ['FHIR.Boolean', 'System.boolean', 'BOOLEAN', 'Foo.boolean', 'Foo']) {
      const run = (input: unknown) => evaluate(expression.replace('NAME', name), input, { model: r4Model })
      expect(() => run(patient)).toThrow(new FhirPathRuntimeError(`${subject} received an unknown type name '${name}'`))
      // The name is wrong whatever the data.
      expect(() => run({ resourceType: 'Patient' })).toThrow(FhirPathRuntimeError)
    }
    // Without a model the engine still knows the System types, and no others.
    const plain = (name: string) => () => evaluate(expression.replace('NAME', name), patient)
    expect(plain('System.Banana')).toThrow(
      new FhirPathRuntimeError(`${subject} received an unknown type name 'System.Banana'`)
    )
    for (const name of ['System.Boolean', 'FHIR.Boolean', 'Foo.boolean', 'Foo']) {
      expect(plain(name), name).not.toThrow()
    }
  })

  it('System.Any is the base type of the System types, not of the types of the model', () => {
    const options = { model: r4Model }
    expect(evaluate('1 is System.Any', patient, options)).toEqual([true])
    expect(evaluate('$this is System.Any', patient, options)).toEqual([false])
    expect(evaluate('active is System.Any', patient, options)).toEqual([false])
  })

  it('matches resource types dynamically', () => {
    expect(evaluate('$this is Patient', patient)).toEqual([true])
    expect(evaluate('$this is Encounter', patient)).toEqual([false])
    // An unqualified `System` is a type name, not the namespace.
    expect(evaluate('$this is System', { resourceType: 'System' })).toEqual([true])
  })

  it('does not name an untyped object Object', () => {
    const named = { ...patient, name: [{ family: 'Chalmers' }] }
    expect(evaluate('name is Object', named)).toEqual([false])
    expect(evaluate('name.ofType(Object).exists()', named)).toEqual([false])
  })

  it('as keeps matching items and drops the rest', () => {
    expect(evaluate('1 as Integer', patient)).toEqual([1])
    expect(evaluate('1 as String', patient)).toEqual([])
    expect(evaluate('{} as Integer')).toEqual([])
  })

  it('errors on multi-item input', () => {
    expect(() => evaluate('(1 | 2) is Integer')).toThrow(FhirPathRuntimeError)
    expect(() => evaluate('(1 | 2) as Integer')).toThrow(FhirPathRuntimeError)
  })

  it('as/ofType walk FHIR resource and element inheritance like is does', () => {
    const options = { model: r4Model }
    expect(evaluate('Patient is DomainResource', patient, options)).toEqual([true])
    expect(evaluate('Patient as DomainResource', patient, options)).toEqual([patient])
    expect(evaluate('Patient.ofType(Resource).count()', patient, options)).toEqual([1])
    const named = { ...patient, name: [{ family: 'Chalmers' }] }
    expect(evaluate('Patient.name is Element', named, options)).toEqual([true])
    expect(evaluate('Patient.name.as(Element).count()', named, options)).toEqual([1])
    expect(evaluate('Patient.name.ofType(Element).count()', named, options)).toEqual([1])
  })

  it('as/ofType still demand an exact match for the primitive/System name ambiguity', () => {
    // testFHIRPathAsFunction11/16 (official suite): "Contested: code type is a
    // subtype of string" — gender.is(string) is true, but as/ofType stay exact here.
    const gendered = { ...patient, gender: 'male' }
    const options = { model: r4Model }
    expect(evaluate('Patient.gender.is(string)', gendered, options)).toEqual([true])
    expect(evaluate('Patient.gender.as(string)', gendered, options)).toEqual([])
    expect(evaluate('Patient.gender.ofType(string)', gendered, options)).toEqual([])
    expect(evaluate('Patient.gender.as(code)', gendered, options)).toEqual(['male'])
  })

  it('as/ofType(Quantity) keep FHIR subtypes of Quantity such as Age', () => {
    // testFHIRPathAsFunction26 (reason-healthcare/rh extended R5 suite).
    const observation = {
      resourceType: 'Observation',
      extension: [{ url: 'u', valueAge: { value: 41, unit: 'yr', system: 'http://unitsofmeasure.org', code: 'a' } }],
    }
    const options = { model: r4Model }
    expect(evaluate("Observation.extension('u').value.is(Quantity)", observation, options)).toEqual([true])
    expect(evaluate("Observation.extension('u').value.as(Quantity).value", observation, options)).toEqual([41])
    expect(evaluate("Observation.extension('u').value.ofType(Quantity).value", observation, options)).toEqual([41])
    expect(evaluate("Observation.extension('u').value.as(FHIR.Quantity).value", observation, options)).toEqual([41])
    expect(evaluate("Observation.extension('u').value.as(Duration)", observation, options)).toEqual([])
  })
})

describe('quantity arithmetic', () => {
  it.each([
    ["4 'mg' + 3 'mg'", [{ value: 7, unit: 'mg' }]],
    ["4 'mg' - 3 'mg'", [{ value: 1, unit: 'mg' }]],
    ['4 days + 3 days', [{ value: 7, unit: 'days' }]],
    ["4 'mg' * 2", [{ value: 8, unit: 'mg' }]],
    ["4 'mg' / 2", [{ value: 2, unit: 'mg' }]],
    ["4 'mg' / 0", []],
    ["-(4 'mg')", [{ value: -4, unit: 'mg' }]],
    ["+(4 'mg')", [{ value: 4, unit: 'mg' }]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('numbers promote to unity quantities; undefined combinations are empty', () => {
    // Implicit Integer/Decimal -> Quantity conversion (spec conversion table).
    expect(evaluate("4 'mg' + 2")).toEqual([]) // mg vs '1': not alignable
    expect(evaluate("3 '1' + 2")).toEqual([{ value: 5, unit: '1' }])
    expect(evaluate("2 * 4 'kg'")).toEqual([{ value: 8, unit: 'kg' }])
    expect(evaluate("4 'kg' / 2")).toEqual([{ value: 2, unit: 'kg' }])
    expect(evaluate('1 year * 2 months')).toEqual([]) // no calendar unit algebra
    expect(() => evaluate('@2014 * 1 day')).toThrow(FhirPathTypeError)
    expect(() => evaluate("4 'mg' div 2")).toThrow(FhirPathTypeError)
  })

  it('a unary sign converts a FHIR Quantity as the binary operators do', () => {
    const ucum = { system: 'http://unitsofmeasure.org' }
    const run = (expression: string, valueQuantity: object) =>
      evaluate(expression, { resourceType: 'Observation', valueQuantity }, { model: r4Model })
    const weight = { ...ucum, value: 185, unit: 'kg', code: 'kg' }
    expect(run('-Observation.value', weight)).toEqual([{ value: -185, unit: 'kg' }])
    expect(run('+Observation.value', weight)).toEqual([{ value: 185, unit: 'kg' }])
    expect(run('-Observation.value.ofType(Quantity)', weight)).toEqual([{ value: -185, unit: 'kg' }])
    expect(run('-Observation.value = Observation.value * -1', { ...ucum, value: 4, code: 'd' })).toEqual([true])
    expect(run('-Observation.value', { value: 2, unit: 'tablets' })).toEqual([{ value: -2, unit: 'tablets' }])
    // A Quantity without a value converts to nothing, so the sign has no operand it can read.
    expect(() => run('-Observation.value', { unit: 'kg' })).toThrow(FhirPathTypeError)

    const condition = { resourceType: 'Condition', onsetAge: { ...ucum, value: 30, code: 'a' } }
    expect(evaluate('-Condition.onset', condition, { model: r4Model })).toEqual([{ value: -30, unit: 'year' }])
    expect(evaluate('-{}')).toEqual([])
  })

  it('a unary sign keeps the unit of a calendar duration (spec "Unary operators")', () => {
    expect(evaluate('-(4 day)')).toEqual([{ value: -4, unit: 'day' }])
    expect(evaluate('+(1 days)')).toEqual([{ value: 1, unit: 'days' }])
  })

  it('addition with a temporal commutes', () => {
    expect(evaluate('1 year + @2016-02-29')).toEqual(['2017-02-28'])
    expect(() => evaluate('1 year - @2016-02-29')).toThrow(FhirPathTypeError)
  })
})

describe('a FHIR Quantity without a UCUM code', () => {
  // The official suites compare unit text and missing units (testQuantityUnitComparison,
  // testLessThan33). The conversions of mg-text and other-system go further than any
  // suite case; docs/conformance.md records both.
  const parameters = {
    resourceType: 'Parameters',
    parameter: [
      { name: 'tablets', valueQuantity: { value: 2, unit: 'tablets' } },
      { name: 'tablets-again', valueQuantity: { value: 2, unit: 'tablets' } },
      { name: 'no-unit', valueQuantity: { value: 2 } },
      { name: 'mg-text', valueQuantity: { value: 5, unit: 'mg' } },
      { name: 'other-system', valueQuantity: { value: 4, system: 'http://example.org/units', code: 'min' } },
    ],
  }
  const value = (name: string) => `Parameters.parameter.where(name = '${name}').value`

  it.each([
    [`${value('tablets')} = ${value('tablets-again')}`, [true]],
    [`${value('tablets')} < 3 'tablets'`, [true]],
    [`${value('tablets')} = ${value('no-unit')}`, []],
    [`${value('tablets')} ~ ${value('no-unit')}`, [false]],
    [`${value('no-unit')} = 2`, [true]],
    [`${value('tablets')} = 2 'mg'`, []],
    [`${value('mg-text')} < 6 'mg'`, [true]],
    [`${value('mg-text')} = 5000 'ug'`, [true]],
    [`${value('other-system')} = 240 's'`, [true]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression, parameters, { model: r4Model })).toEqual(expected)
  })
})

describe('a FHIR Quantity with a comparator', () => {
  // FHIR marks comparator as a modifier: `<5 'mg'` is an amount below 5 mg.
  const observation = {
    resourceType: 'Observation',
    status: 'final',
    code: { text: 'level' },
    valueQuantity: { value: 5, comparator: '<', unit: 'mg', system: 'http://unitsofmeasure.org', code: 'mg' },
  }
  const run = (expression: string) => evaluate(expression, observation, { model: r4Model })

  it.each([
    "Observation.value = 5 'mg'",
    "Observation.value != 5 'mg'",
    "Observation.value ~ 5 'mg'",
    'Observation.value = Observation.value',
    "Observation.value < 6 'mg'",
    'Observation.value * 2',
    '-Observation.value',
    '+Observation.value',
    '@2020-01-01 + Observation.value',
    'Observation.value.abs()',
    'Observation.value.sum()',
    "Observation.value.comparable(5 'mg')",
    'Observation.value.toQuantity()',
    'Observation.value.convertsToQuantity()',
    'Observation.value.toString()',
    'Observation.value.convertsToString()',
  ])('%s throws instead of reading the bare value', expression => {
    expect(() => run(expression)).toThrow(
      new FhirPathRuntimeError('Cannot use a FHIR.Quantity that has a comparator as a quantity')
    )
  })

  it.each([
    ['Observation.value.value', [5]],
    ['Observation.value.comparator', ['<']],
    ['Observation.value is Quantity', [true]],
    ["Observation.value.ofType(Quantity).where(comparator.empty()) < 6 'mg'", []],
    ['Observation.value.distinct().count()', [1]],
    ['(Observation.value | Observation.value).count()', [1]],
    ['Observation.value.union(Observation.code).count()', [2]],
    ['Observation.value in Observation.value', [true]],
    ["5 'mg' in Observation.value", [false]],
    ['Observation.value.subsetOf(Observation.value)', [true]],
    ['Observation.descendants().where($this is Quantity).count()', [1]],
    ['Observation.repeat(children()).comparator', ['<']],
  ])('%s -> %j', (expression, expected) => {
    expect(run(expression)).toEqual(expected)
  })

  it('is found by its JSON, however an index holds it', () => {
    const bound = (comparator: string): TypedValue => ({
      type: 'FHIR.Quantity',
      value: { ...observation.valueQuantity, comparator },
    })
    for (const index of indexesHolding(bound('<'))) {
      expect(index.has(bound('<'))).toBe(true)
      expect(index.has(bound('>'))).toBe(false)
    }
  })

  it('stops at the first unmatched item in ~ before touching a later comparator Quantity', () => {
    expect(run("('a' | Observation.value) ~ ('b' | 5 'mg')")).toEqual([false])
    expect(run("('x' | 'a' | Observation.value) ~ ('x' | 'b' | 5 'mg')")).toEqual([false])
  })

  it('names the Quantity type, never the comparator', () => {
    const condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/p1' },
      onsetAge: { value: 18, comparator: '>=', unit: 'a', system: 'http://unitsofmeasure.org', code: 'a' },
    }
    expect(() => evaluate('Condition.onset > 10 years', condition, { model: r4Model })).toThrow(
      new FhirPathRuntimeError('Cannot use a FHIR.Age that has a comparator as a quantity')
    )
  })

  it('applies to a Quantity without a UCUM code, which fhirpath.js leaves unconverted', () => {
    const tablets = { ...observation, valueQuantity: { value: 5, comparator: '<', unit: 'tablets' } }
    for (const expression of ["Observation.value = 5 'tablets'", 'Observation.value.toString()']) {
      expect(() => evaluate(expression, tablets, { model: r4Model })).toThrow(
        new FhirPathRuntimeError('Cannot use a FHIR.Quantity that has a comparator as a quantity')
      )
    }
    expect(evaluate('Observation.value in Observation.value', tablets, { model: r4Model })).toEqual([true])
  })
})

describe('Long arithmetic through environment values', () => {
  it('keeps Long-ness for integral results', () => {
    expect(evaluate('%a + %b', undefined, { env: { a: 5n, b: 2n } })).toEqual([7n])
    expect(evaluate('%a + 1', undefined, { env: { a: 5n } })).toEqual([6n])
    expect(evaluate('%a * 2', undefined, { env: { a: 5n } })).toEqual([10n])
    expect(evaluate('-%a', undefined, { env: { a: 5n } })).toEqual([-5n])
  })

  it('division always produces a Decimal', () => {
    expect(evaluate('%a / 2', undefined, { env: { a: 5n } })).toEqual([2.5])
  })

  it('compares and equates Longs with Integers', () => {
    expect(evaluate('%a = 5', undefined, { env: { a: 5n } })).toEqual([true])
    expect(evaluate('%a < 6', undefined, { env: { a: 5n } })).toEqual([true])
    expect(evaluate('%a is Long', undefined, { env: { a: 5n } })).toEqual([true])
  })
})

describe('untyped JSON numbers', () => {
  it('read a whole number outside the Integer range as a Decimal, so arithmetic does not overflow', () => {
    const data = { small: 2147483647, large: 3000000000 }
    expect(evaluate('small.type().name', data)).toEqual(['Integer'])
    expect(evaluate('small + 1', data)).toEqual([])
    expect(evaluate('large.type().name', data)).toEqual(['Decimal'])
    expect(evaluate('large + 1', data)).toEqual([3000000001])
    expect(evaluate('large', data)).toEqual([3000000000])
    expect(evaluate("'3000000000'.toInteger()")).toEqual([])
  })
})

describe('equivalence over complex values', () => {
  const patient = {
    resourceType: 'Patient',
    name: [{ family: 'Chalmers', given: ['Peter', 'James'] }],
    contact: [{ name: { family: 'DU  MARCHÉ' } }],
  }

  it('booleans and identical complex values are equivalent', () => {
    expect(evaluate('true ~ true')).toEqual([true])
    expect(evaluate('true ~ false')).toEqual([false])
    expect(evaluate('name ~ name', patient)).toEqual([true])
  })

  it('nested strings compare with equivalence semantics', () => {
    expect(evaluate('contact.name ~ %other', patient, { env: { other: { family: 'du  marché' } } })).toEqual([true])
    expect(evaluate('contact.name ~ %other', patient, { env: { other: { family: 'other' } } })).toEqual([false])
    expect(
      evaluate('name ~ %other', patient, { env: { other: { family: 'Chalmers', given: ['Peter', 'X'] } } })
    ).toEqual([false])
    expect(evaluate('name ~ %other', patient, { env: { other: { family: 'Chalmers' } } })).toEqual([false])
  })

  it('mismatched quantities are not equivalent', () => {
    expect(evaluate("4 'mg' ~ 4 'kg'")).toEqual([false])
    expect(evaluate("4 'mg' ~ 5 'mg'")).toEqual([false])
  })

  it('equal strings compare as equal in ordering', () => {
    expect(evaluate("'a' <= 'a'")).toEqual([true])
    expect(evaluate("'b' < 'a'")).toEqual([false])
  })
})

describe('ages and durations recorded in any UCUM time unit', () => {
  const condition = (value: number, code: string): object => ({
    resourceType: 'Condition',
    onsetAge: { value, unit: code, system: 'http://unitsofmeasure.org', code },
  })

  it.each([
    [1, 'a'],
    [18, 'mo'],
    [30, 'wk'],
    [400, 'd'],
  ])("%d '%s' is under two years, written either way", (value, code) => {
    const input = condition(value, code)
    expect(evaluate('onset < 2 years', input, { model: r4Model })).toEqual([true])
    expect(evaluate("onset < 2 'a'", input, { model: r4Model })).toEqual([true])
    expect(evaluate('onset > 6 months', input, { model: r4Model })).toEqual([true])
    expect(evaluate("onset.comparable(2 years) and onset.comparable(2 'a')", input, { model: r4Model })).toEqual([true])
  })

  it("keeps 'wk' a UCUM unit in arithmetic and as text", () => {
    const input = condition(30, 'wk')
    expect(evaluate("onset / 1 'wk'", input, { model: r4Model })).toEqual([{ value: 30, unit: '1' }])
    expect(evaluate("onset * 2 'mg/wk'", input, { model: r4Model })).toEqual([{ value: 60, unit: 'mg' }])
    expect(evaluate('onset.toString()', input, { model: r4Model })).toEqual(["30 'wk'"])
    expect(evaluate('onset * 1 < 2 years', input, { model: r4Model })).toEqual([])
  })

  it('reads a code from another system as no duration', () => {
    const input = {
      resourceType: 'Condition',
      onsetAge: { value: 30, unit: 'wk', system: 'http://example.org/units', code: 'wk' },
    }
    expect(evaluate('onset < 2 years', input, { model: r4Model })).toEqual([])
  })

  it('reads only the element itself by its code, so a computed age answers alike however it was computed', () => {
    const input = condition(40, 'a')
    for (const age of ['onset * 1', 'onset + 0 years', "onset.toQuantity('year')", "onset.toQuantity('years')"]) {
      expect(evaluate(`(${age}) > 18 years`, input, { model: r4Model }), age).toEqual([true])
      expect(evaluate(`(${age}) > 18 'a'`, input, { model: r4Model }), age).toEqual([])
    }
  })

  it('a year equals each of its forms, which do not equal each other', () => {
    const input = condition(1, 'a')
    const count = (expression: string): unknown[] => evaluate(expression, input, { model: r4Model })
    expect(count("onset = 1 year and onset = 1 'a' and onset = 365 days and onset = 12 months")).toEqual([true])
    // `=` is not transitive here, so what `|` keeps depends on the first item.
    expect(count("(onset | 1 year | 1 'a' | 365 days).count()")).toEqual([1])
    expect(count("(1 year | 1 'a' | onset).count()")).toEqual([2])
    expect(count('(12 months | 365 days | 1 year).count()')).toEqual([2])
    expect(count('(365 days | 1 | 2).intersect(1 year | 2).count()')).toEqual([2])
    expect(count('365 days in (3 months | 1 year)')).toEqual([true])
  })
})

describe('duplicates among durations', () => {
  it('EqualityIndex answers as = does for every pair of duration kinds', () => {
    // Amounts that are equal under one rule and not another: 365 and 365.25 days, 12 months and 360 days.
    const amounts: [number, string, string][] = [
      [1, 'year', 'a'],
      [12, 'months', 'mo'],
      [365, 'days', 'd'],
      [365.25, 'days', 'd'],
      [360, 'days', 'd'],
      [31536000, 'seconds', 's'],
      // Both are 2190 days, and they differ.
      [6, 'years', 'a'],
      [73, 'months', 'mo'],
      [2190, 'days', 'd'],
      [2, 'weeks', 'wk'],
      [14, 'days', 'd'],
      [250, 'milliseconds', 'ms'],
    ]
    const items = amounts.flatMap(([value, word, code]) => {
      const input = {
        resourceType: 'Condition',
        onsetAge: { value, unit: code, system: 'http://unitsofmeasure.org', code },
      }
      return [`${value} ${word}`, `${value} '${code}'`, 'onset'].flatMap(expression =>
        r4
          .evaluateTyped(`(${expression})`, input as never)
          .map(item => ({ item, label: `${expression} (${value} ${code})` }))
      )
    })
    expect(items).toHaveLength(amounts.length * 3)
    for (const a of items) {
      const indexes = indexesHolding(a.item)
      for (const b of items) {
        const equal = itemEquals(a.item, b.item)
        expect(
          indexes.map(index => index.has(b.item)),
          `${a.label} and ${b.label}`
        ).toEqual(indexes.map(() => equal))
      }
    }
  })

  it('finds them among 20,000 ages without comparing every pair', () => {
    const ages = (code: string): object => ({
      resourceType: 'Bundle',
      entry: Array.from({ length: 20_000 }, (_, index) => ({
        resource: {
          resourceType: 'Condition',
          onsetAge: { value: index + 1, unit: code, system: 'http://unitsofmeasure.org', code },
        },
      })),
    })
    const distinct = 'entry.resource.onset.distinct().count()'
    expect(evaluate(distinct, ages('a'), { model: r4Model })).toEqual([20_000])
    expect(evaluate(distinct, ages('mo'), { model: r4Model })).toEqual([20_000])
  })
})

describe('a dateTime with a timezone against one without', () => {
  it.each([
    // Every offset from +14:00 to -12:00 gives the same answer.
    ['@2024-05-01T10:00:00Z > @2020-01-01T00:00:00', [true]],
    ['@2020-01-01T00:00:00 < @2024-05-01T10:00:00Z', [true]],
    ['@2024-05-01T10:00:00Z = @2020-01-01T00:00:00', [false]],
    ['@2024-05-01T10:00:00Z ~ @2020-01-01T00:00:00', [false]],
    ['now() > @2020-01-01T00:00:00', [true]],
    // 00:00 at -12:00 is 12:00 in UTC, and at +14:00 it is 10:00 of the day before.
    ['@2024-05-01T12:00:00Z > @2024-05-01T00:00:00', []],
    ['@2024-05-01T12:00:01Z > @2024-05-01T00:00:00', [true]],
    ['@2024-04-30T10:00:00Z < @2024-05-01T00:00:00', []],
    ['@2024-04-30T09:59:59Z < @2024-05-01T00:00:00', [true]],
    ['@2024-05-01T10:00:00Z = @2024-05-01T10:00:00', []],
    ['@2024-05-01T10:00:00Z ~ @2024-05-01T10:00:00', [false]],
    // The hour is the least precise value that can have a timezone.
    ['@2024-05-01T10+00:00 = @2024-05-01T10', []],
    ['(@2024-05-01T10+00:00 | @2024-05-01T10).count()', [2]],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })
})

describe('~ on concepts without codes', () => {
  const compare = (left: object, right: object): unknown[] =>
    evaluate(
      'entry[0].resource.code ~ entry[1].resource.code',
      {
        resourceType: 'Bundle',
        entry: [left, right].map(code => ({ resource: { resourceType: 'Observation', code } })),
      },
      { model: r4Model }
    )

  it('compares two concepts without a coding by their text', () => {
    expect(compare({ text: 'BP' }, { text: 'BP' })).toEqual([true])
    expect(compare({ text: 'BP' }, { text: 'bp' })).toEqual([true])
    expect(compare({ text: 'BP' }, { text: 'Pulse' })).toEqual([false])
    expect(compare({ text: 'BP' }, { text: 'BP', coding: [{ code: 'bp' }] })).toEqual([false])
  })

  it('compares two codings without a code by their other children', () => {
    expect(compare({ coding: [{ display: 'Diabetes' }] }, { coding: [{ display: 'Hypertension' }] })).toEqual([false])
    expect(compare({ coding: [{ display: 'Diabetes' }] }, { coding: [{ display: 'Diabetes' }] })).toEqual([true])
    expect(compare({ coding: [{ system: 's' }] }, { coding: [{ system: 's', code: 'a' }] })).toEqual([false])
    expect(
      compare({ coding: [{ system: 's', code: 'a', display: 'x' }] }, { coding: [{ system: 's', code: 'a' }] })
    ).toEqual([true])
  })
})

describe('lowBoundary() and highBoundary() on a FHIR Quantity', () => {
  it('read it as the quantity it converts to', () => {
    const input = {
      resourceType: 'Observation',
      valueQuantity: { value: 5.5, unit: 'mg', system: 'http://unitsofmeasure.org', code: 'mg' },
    }
    expect(evaluate('value.lowBoundary(2)', input, { model: r4Model })).toEqual([{ value: 5.45, unit: 'mg' }])
    expect(evaluate('value.highBoundary(2)', input, { model: r4Model })).toEqual([{ value: 5.55, unit: 'mg' }])
  })
})
