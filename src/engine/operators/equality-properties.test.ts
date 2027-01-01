import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { evaluate } from '../../api/evaluate.ts'
import { indexesHolding, UNRELATED } from '../../testing/equality-index.ts'
import { fuzzRuns } from '../../testing/fuzz-runs.ts'
import { jsonEquals, jsonHash, JsonKeys } from '../../values/json-equality.ts'
import { toTypedValue } from '../../values/typed-value.ts'
import { itemEquals } from './equality.ts'

/**
 * Laws for `=`, `~`, and the JSON equality under them. An equality that
 * answers differently when its operands swap, or that deduplication disagrees
 * with, gives one expression two results. The cases that break a law are
 * values nobody writes as an example (a property that holds `undefined`, two
 * spellings of one Quantity), so the values here are generated or enumerated.
 */

/**
 * Values host code can hand the engine as input or `env`: JSON, the `_field`
 * siblings of primitives, and what JSON cannot hold, a property that holds
 * `undefined` and an array with a hole. Few keys and few scalars, so two
 * generated values are often equal.
 */
const hostValues = fc.letrec<{ value: unknown; array: unknown[]; object: Record<string, unknown> }>(tie => ({
  value: fc.oneof(
    { depthSize: 'small' },
    fc.constantFrom<unknown>(null, undefined, true, false, 0, 1, 1.5, '', 'x'),
    tie('array'),
    tie('object')
  ),
  array: fc.oneof(fc.array(tie('value'), { maxLength: 3 }), fc.sparseArray(tie('value'), { maxLength: 3 })),
  object: fc.dictionary(fc.constantFrom('a', 'b', '_a', '_b'), tie('value'), { maxKeys: 3 }),
}))

const hostValueArb = fc.oneof(hostValues.object, hostValues.array, hostValues.value)

/**
 * The same value in another spelling: keys in the opposite order, one more
 * property that holds `undefined`, a hole written as `undefined`, and a `null`
 * sibling left out.
 */
function respelled(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Array.from(value, respelled)
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const kept = Object.entries(value).filter(([key, child]) => !(key.startsWith('_') && child === null))
  return Object.fromEntries([
    ...kept.reverse().map(([key, child]): [string, unknown] => [key, respelled(child)]),
    ['absent', undefined],
  ])
}

/**
 * Few generated pairs tell the two sides of a comparison apart (a hole against
 * a value, an `undefined` property against another key), and one comparison
 * takes microseconds, so these laws run many pairs.
 */
const MANY_PAIRS = { numRuns: fuzzRuns(1000) }

fc.configureGlobal({ numRuns: fuzzRuns(100) })

describe('jsonEquals laws (values host code can build)', () => {
  it('gives one answer whichever side a value is on', () => {
    fc.assert(
      fc.property(hostValueArb, hostValueArb, (a, b) => {
        expect(jsonEquals(b, a)).toBe(jsonEquals(a, b))
      }),
      MANY_PAIRS
    )
  })

  it('a value equals its copy and its other spelling, from either side', () => {
    fc.assert(
      fc.property(hostValueArb, value => {
        for (const same of [structuredClone(value), respelled(value)]) {
          expect(jsonEquals(value, same)).toBe(true)
          expect(jsonEquals(same, value)).toBe(true)
        }
      }),
      MANY_PAIRS
    )
  })

  it('two spellings of a value compare alike with any third value', () => {
    fc.assert(
      fc.property(hostValueArb, hostValueArb, (value, third) => {
        expect(jsonEquals(respelled(value), third)).toBe(jsonEquals(value, third))
      }),
      MANY_PAIRS
    )
  })

  it('jsonHash gives equal values one number', () => {
    fc.assert(
      fc.property(hostValueArb, hostValueArb, (a, b) => {
        expect(jsonHash(respelled(a))).toBe(jsonHash(a))
        if (jsonEquals(a, b)) {
          expect(jsonHash(b)).toBe(jsonHash(a))
        }
      }),
      MANY_PAIRS
    )
  })

  it('EqualityIndex finds a value exactly when it equals one, however it holds that one', () => {
    fc.assert(
      fc.property(hostValueArb, hostValueArb, (a, b) => {
        const [held, sought] = [toTypedValue(a), toTypedValue(b)]
        const indexes = indexesHolding(held)
        expect(indexes.map(index => index.has(sought))).toEqual(indexes.map(() => itemEquals(held, sought)))
        const spelled = toTypedValue(respelled(a))
        expect(indexes.map(index => index.has(spelled))).toEqual(indexes.map(() => itemEquals(held, spelled)))
      }),
      MANY_PAIRS
    )
  })

  it('JsonKeys gives equal values one key, and unequal values two', () => {
    fc.assert(
      fc.property(hostValueArb, hostValueArb, (a, b) => {
        const keys = new JsonKeys()
        const keyA = keys.of(a)
        const keyB = keys.of(b)
        if (keyA !== undefined && keyB !== undefined) {
          expect(keyA === keyB).toBe(jsonEquals(a, b))
        }
        const keySpelled = keys.of(respelled(a))
        if (keyA !== undefined && keySpelled !== undefined) {
          expect(keySpelled).toBe(keyA)
        }
      }),
      MANY_PAIRS
    )
  })
})

type Env = Record<string, unknown>

/** The single Boolean an expression gives, or undefined for empty. */
function tri(expression: string, env: Env = {}): boolean | undefined {
  const result = evaluate(expression, {}, { env })
  expect(result.length, expression).toBeLessThanOrEqual(1)
  return result[0] as boolean | undefined
}

/**
 * The laws two single items keep, whatever they are: `=` and `~` answer alike
 * from either side, equal items are equivalent, an item equals itself, and
 * `|` keeps one item exactly when `=` is true.
 */
function expectPairLaws(x: string, y: string, env: Env = {}): void {
  const equal = tri(`(${x}) = (${y})`, env)
  const equivalent = tri(`(${x}) ~ (${y})`, env)
  expect(tri(`(${y}) = (${x})`, env), `(${y}) = (${x})`).toBe(equal)
  expect(tri(`(${y}) ~ (${x})`, env), `(${y}) ~ (${x})`).toBe(equivalent)
  if (equal === true) {
    expect(equivalent, `(${x}) ~ (${y}), which are equal`).toBe(true)
  }
  if (x === y) {
    expect(equal, `(${x}) = (${y})`).toBe(true)
    expect(equivalent, `(${x}) ~ (${y})`).toBe(true)
  }
  const union = `((${x}) | (${y})).count()`
  const kept = equal === true ? 1 : 2
  expect(evaluate(union, {}, { env }), union).toEqual([kept])
  // Among more items, `|` finds them by key.
  const among = `(%unrelated | (${x}) | (${y})).count()`
  expect(evaluate(among, {}, { env: { ...env, unrelated: UNRELATED } }), among).toEqual([UNRELATED.length + kept])
}

/**
 * Single items of every System type, with several spellings of one value:
 * numbers that differ in type or precision, strings that differ in case and
 * whitespace, temporals that differ in precision and offset, and Quantities
 * that differ in unit, in calendar or UCUM form, and in plural.
 */
const ITEMS = [
  '1',
  '2',
  '1.0',
  '1.5',
  '1.50',
  '1.6',
  '2.0',
  "'a'",
  "'A'",
  "' a'",
  "'b'",
  'true',
  'false',
  '@2012',
  '@2012-01',
  '@2012-01-01',
  '@2012-01-01T10:00',
  '@2012-01-01T10:00:00.000Z',
  '@2012-01-01T12:00:00.000+02:00',
  '@2012-01-01T10:00:00.000+00:00',
  '@T10:00',
  '@T10:00:00',
  "1 '1'",
  "1 'mg'",
  "1.0 'mg'",
  "1000 'ug'",
  "1 'kg'",
  '1 year',
  '12 months',
  "1 'a'",
  '7 days',
  '1 week',
  "1 'wk'",
  "7 'd'",
  '1 month',
  '30 days',
  '360 days',
  '365 days',
]

describe('= and ~ laws (single items)', () => {
  it('hold for every pair of literals', () => {
    for (const x of ITEMS) {
      for (const y of ITEMS) {
        expectPairLaws(x, y)
      }
    }
  })

  it('hold for complex values host code builds, against each other and against literals', () => {
    fc.assert(
      fc.property(hostValues.object, hostValues.object, fc.constantFrom(...ITEMS), (a, b, literal) => {
        const env = { a, b, spelled: respelled(a) }
        expectPairLaws('%a', '%b', env)
        expectPairLaws('%a', '%a', env)
        expectPairLaws('%a', literal, env)
        expectPairLaws('%a', '%spelled', env)
        expect(tri('%a = %spelled', env)).toBe(true)
        expect(tri('%spelled = %b', env)).toBe(tri('%a = %b', env))
      })
    )
  })

  it('a chain of | keeps the items that union() keeps one operand at a time', () => {
    const operands = fc.array(fc.constantFrom(...ITEMS, '{}', '%several'), { minLength: 3, maxLength: 8 })
    fc.assert(
      fc.property(operands, items => {
        const options = { env: { several: [2, 1, 2, 'b'] } }
        const chain = items.map(item => `(${item})`).join(' | ')
        const steps = items.map(item => `(${item})`).reduce((all, item) => `${all}.union(${item})`)
        expect(evaluate(chain, {}, options), chain).toEqual(evaluate(steps, {}, options))
      })
    )
  })
})

/**
 * Numbers and Quantities close enough that item `~` is not transitive:
 * `2 ~ 1.6` and `2 ~ 1.5`, while `1.6 ~ 1.5` is false. The item a collection
 * pairs first then decides whether the rest still pair.
 */
const NEAR_ITEMS = ['2', '2.0', '1.6', '1.5', '1.50', '1.55', '1.4', "5 'g'", "4.6 'g'", "5000 'mg'", "4500 'mg'"]

/** For each near item, the near items equivalent to it, itself included. */
const NEAR_EQUIVALENTS = new Map(
  NEAR_ITEMS.map(item => [item, NEAR_ITEMS.filter(other => evaluate(`(${item}) ~ (${other})`)[0] === true)])
)

const nearEquivalent = (x: string, y: string): boolean => (NEAR_EQUIVALENTS.get(x) as string[]).includes(y)

/** A collection of the items, duplicates kept. */
function collection(items: string[]): string {
  return items.map(item => `(${item})`).reduce((all, item) => `${all}.combine(${item})`)
}

/** The pairings are 14,641 evaluations: under a second on a laptop, and over 5 seconds on a slow CI runner. */
const PAIRINGS_TIMEOUT = 30_000

describe('~ laws (collections)', () => {
  it(
    'two items are equivalent to two others exactly when they pair up one way or the other',
    () => {
      for (const a of NEAR_ITEMS) {
        for (const b of NEAR_ITEMS) {
          for (const c of NEAR_ITEMS) {
            for (const d of NEAR_ITEMS) {
              const pairs =
                (nearEquivalent(a, c) && nearEquivalent(b, d)) || (nearEquivalent(a, d) && nearEquivalent(b, c))
              const expression = `${collection([a, b])} ~ ${collection([c, d])}`
              expect(tri(expression), expression).toBe(pairs)
            }
          }
        }
      }
    },
    PAIRINGS_TIMEOUT
  )

  it('a collection is equivalent to its items in another order, each written as an equivalent item', () => {
    const respelledArb = fc.array(fc.constantFrom(...NEAR_ITEMS), { minLength: 1, maxLength: 4 }).chain(left =>
      fc
        .tuple(...left.map(item => fc.constantFrom(...(NEAR_EQUIVALENTS.get(item) as string[]))))
        .chain(right => fc.shuffledSubarray(right, { minLength: right.length }))
        .map(right => ({ left, right }))
    )
    fc.assert(
      fc.property(respelledArb, ({ left, right }) => {
        const expression = `${collection(left)} ~ ${collection(right)}`
        expect(tri(expression), expression).toBe(true)
      })
    )
  })
})

const pad = (value: number, width = 2): string => String(value).padStart(width, '0')

/** A decimal literal with exactly `scale` fraction digits, trailing zeros included. */
const decimalArb = fc
  .tuple(fc.bigInt({ min: -(10n ** 12n), max: 10n ** 12n }), fc.integer({ min: 1, max: 8 }))
  .map(([digits, scale]) => {
    const text = (digits < 0n ? -digits : digits).toString().padStart(scale + 1, '0')
    return `${digits < 0n ? '-' : ''}${text.slice(0, -scale)}.${text.slice(-scale)}`
  })

const dateArb = fc
  .tuple(fc.integer({ min: 1900, max: 2100 }), fc.integer({ min: 1, max: 12 }), fc.integer({ min: 1, max: 28 }))
  .chain(([year, month, day]) =>
    fc.constantFrom(`${year}`, `${year}-${pad(month)}`, `${year}-${pad(month)}-${pad(day)}`)
  )

const timeArb = fc
  .tuple(
    fc.integer({ min: 0, max: 23 }),
    fc.integer({ min: 0, max: 59 }),
    fc.integer({ min: 0, max: 59 }),
    fc.integer({ min: 0, max: 999 })
  )
  .chain(([hour, minute, second, millisecond]) =>
    fc.constantFrom(
      pad(hour),
      `${pad(hour)}:${pad(minute)}`,
      `${pad(hour)}:${pad(minute)}:${pad(second)}`,
      `${pad(hour)}:${pad(minute)}:${pad(second)}.${pad(millisecond, 3)}`
    )
  )

/** A literal, and the text `toString()` prints for it when that is the text the literal was written with. */
interface Printed {
  literal: string
  text?: string
}

const written = (prefix: string) => (text: string) => ({ literal: `${prefix}${text}`, text })

/**
 * A dateTime literal at any precision. One with a time may carry an offset, a
 * zero offset in each spelling included; one without a time ends in `T`, which
 * is the literal's mark and no part of the value's text.
 */
const dateTimeArb: fc.Arbitrary<Printed> = fc.oneof(
  dateArb.map(date => ({ literal: `@${date}T`, text: date })),
  fc
    .tuple(
      dateArb.filter(date => date.length === 10),
      timeArb,
      fc.constantFrom('', 'Z', '+00:00', '-00:00', '+02:00', '-05:30')
    )
    .map(([date, time, offset]) => written('@')(`${date}T${time}${offset}`))
)

/** UCUM units with and without a calendar reading, an annotation, and the calendar words in both numbers. */
const unitArb = fc.constantFrom(
  "'mg'",
  "'kg'",
  "'cm'",
  "'mm[Hg]'",
  "'{beats}/min'",
  "'1'",
  "'a'",
  "'mo'",
  "'wk'",
  "'d'",
  "'h'",
  "'min'",
  "'s'",
  "'ms'",
  'year',
  'years',
  'month',
  'months',
  'week',
  'weeks',
  'day',
  'days',
  'hour',
  'hours',
  'minute',
  'minutes',
  'second',
  'seconds',
  'millisecond',
  'milliseconds'
)

const quantityArb = fc
  .tuple(fc.oneof(fc.integer({ min: -1000, max: 1000 }).map(String), decimalArb), unitArb)
  .map(([value, unit]) => `${value} ${unit}`)

describe('toString() round trips', () => {
  /**
   * A value prints the text it was written with, precision and offset
   * included. That text converts back to a value equal to the one printed,
   * which prints the same text again. A Quantity's text is its own: the
   * calendar word follows the value (`1 years` prints `1 year`).
   */
  const cases: [name: string, printed: fc.Arbitrary<Printed>, convert: string][] = [
    ['Integer', fc.integer({ min: -2147483647, max: 2147483647 }).map(String).map(written('')), 'toInteger()'],
    ['Decimal', decimalArb.map(written('')), 'toDecimal()'],
    ['Boolean', fc.constantFrom('true', 'false').map(written('')), 'toBoolean()'],
    ['Date', dateArb.map(written('@')), 'toDate()'],
    ['DateTime', dateTimeArb, 'toDateTime()'],
    ['Time', timeArb.map(written('@T')), 'toTime()'],
    ['Quantity', quantityArb.map(literal => ({ literal })), 'toQuantity()'],
  ]

  it.each(cases)('a %s prints its text, which reads back as an equal value', (_name, printedArb, convert) => {
    fc.assert(
      fc.property(printedArb, ({ literal, text }) => {
        const printed = evaluate(`(${literal}).toString()`)
        if (text !== undefined) {
          expect(printed, `(${literal}).toString()`).toEqual([text])
        }
        const readBack = `(${literal}).toString().${convert}`
        expect(evaluate(`${readBack} = (${literal})`), `${readBack} = (${literal})`).toEqual([true])
        expect(evaluate(`${readBack}.toString()`), `${readBack}.toString()`).toEqual(printed)
      })
    )
  })
})
