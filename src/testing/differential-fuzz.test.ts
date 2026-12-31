import { readFileSync } from 'node:fs'

import fc from 'fast-check'
import fhirpathjs from 'fhirpath'
import fhirpathjsR4Model from 'fhirpath/fhir-context/r4'
import { describe, expect, it, vi } from 'vitest'

import { evaluate } from '../index.ts'
import { r4Model } from '../r4/index.ts'
import { fuzzRuns } from './fuzz-runs.ts'
import { testDataPath } from './test-data.ts'

/**
 * Compares generated expressions with fhirpath.js on the official Patient
 * fixture. The generator leaves out what the engines are known to answer
 * differently, so a failure is something new:
 *
 * - integers outside 32 bits;
 * - what shows the floats that fhirpath.js calculates with: `/`, `div`, and `mod`
 *   on decimals; `~`, rounding, and `toString()` of a calculated decimal; `~` of a
 *   calculated quantity;
 * - `round()` of a negative number;
 * - an operator on two unrelated types, such as a number and a date;
 * - hours and smaller units added to a Date, a dateTime without a timezone or
 *   with an offset other than `Z`, and `.000` milliseconds, which fhirpath.js
 *   drops when it adds;
 * - a sum of a calendar duration and a UCUM one, quantities in years or months,
 *   and a product or quotient of two quantities.
 *
 * docs/conformance.md and the quirk manifest record the differences that are not
 * a defect of its floats or its `.000`.
 */

const patient = JSON.parse(readFileSync(testDataPath('official/r4/fixtures/patient-example.json'), 'utf8')) as object

// Collection-valued paths on the fixture, mixing present and absent elements.
const COLLECTION_PATHS = [
  'name.given',
  'name.family',
  'name.use',
  'telecom.value',
  'address.city',
  'address.line',
  'identifier.value',
  'contact.name.given',
  'communication.language.text',
]

const STRING_LITERALS = ['official', 'Chalmers', 'x', '', 'home phone', "it's"]

const stringCollectionArb = fc.constantFrom(...COLLECTION_PATHS)

// FHIRPath's Integer is 32-bit signed. Past that range a calculation is empty
// here, while fhirpath.js keeps a JS float. So
// the integer generator stays inside the shared range by construction: each node
// carries the value it evaluates to (empty is undefined, which both engines
// agree on and which propagates harmlessly), and any concrete result outside the
// 32-bit range is rejected before it reaches the assertion.
const INTEGER_MIN = -2147483648
const INTEGER_MAX = 2147483647

interface IntExpr {
  expr: string
  value: number | undefined
}

// Exact count() of each collection path on the fixture, so the generator knows
// the true value of a `path.count()` leaf. count() is unambiguous across engines.
const PATH_COUNTS: Record<string, number> = Object.fromEntries(
  COLLECTION_PATHS.map(path => [path, theirs(`${path}.count()`)[0] as number])
)

function applyIntOp(left: number | undefined, operator: string, right: number | undefined): number | undefined {
  if (left === undefined || right === undefined) {
    return undefined
  }
  switch (operator) {
    case '+':
      return left + right
    case '-':
      return left - right
    case '*':
      return left * right
    case 'div':
      return right === 0 ? undefined : Math.trunc(left / right)
    case 'mod':
      return right === 0 ? undefined : left % right
    default:
      return undefined
  }
}

const overflows = (value: number | undefined): boolean =>
  value !== undefined && (value < INTEGER_MIN || value > INTEGER_MAX)

const intExprArb: fc.Arbitrary<IntExpr> = fc.letrec<{ int: IntExpr }>(tie => ({
  int: fc.oneof(
    { depthSize: 'small' },
    fc.integer({ min: 0, max: 1000 }).map(n => ({ expr: String(n), value: n })),
    fc.integer({ min: 0, max: 1000 }).map(n => ({ expr: String(n), value: n })),
    stringCollectionArb.map(path => ({ expr: `${path}.count()`, value: PATH_COUNTS[path] })),
    fc
      .tuple(tie('int'), fc.constantFrom('+', '-', '*', 'div', 'mod'), tie('int'))
      .map(([left, operator, right]) => ({
        expr: `(${left.expr} ${operator} ${right.expr})`,
        value: applyIntOp(left.value, operator, right.value),
      }))
      .filter(node => !overflows(node.value))
  ),
})).int

const intArb: fc.Arbitrary<string> = intExprArb.map(node => node.expr)

type Text = fc.Arbitrary<string>

/** Expressions that `build` makes from smaller ones. */
const nested = (build: (smaller: Text) => Text[]): Text =>
  fc.letrec<{ node: string }>(tie => ({ node: fc.oneof({ depthSize: 'small' }, ...build(tie('node'))) })).node

const binary = (left: Text, operators: string[], right: Text): Text =>
  fc.tuple(left, fc.constantFrom(...operators), right).map(([a, operator, b]) => `(${a} ${operator} ${b})`)

const call = (input: Text, functions: string[]): Text =>
  fc.tuple(input, fc.constantFrom(...functions)).map(([value, name]) => `${value}.${name}()`)

const compared = (operand: Text): Text => binary(operand, ['=', '!=', '<', '>', '<=', '>='], operand)
const equivalent = (operand: Text): Text => binary(operand, ['~', '!~'], operand)

const decimalLiteralArb = fc.tuple(fc.nat(99), fc.nat(99)).map(([whole, digits]) => `${whole}.${digits}`)
const decimalArb = nested(decimal => [
  decimalLiteralArb,
  binary(decimal, ['+', '-', '*'], decimal),
  call(decimal, ['abs']),
])

/** A moment as ISO text, never with `.000`. */
const momentArb = fc
  .date({ min: new Date('1900-01-01'), max: new Date('2100-01-01'), noInvalidDate: true })
  .map(date => date.toISOString())
  .filter(text => !text.endsWith('.000Z'))

/** `literal`s, with amounts of `units` added and subtracted. */
const movedArb = (literal: Text, units: string[]): Text =>
  nested(moved => [
    literal,
    fc
      .tuple(moved, fc.constantFrom('+', '-'), fc.nat(40), fc.constantFrom(...units))
      .map(([value, operator, amount, unit]) => `(${value} ${operator} ${amount} ${unit})`),
  ])

const DATE_UNITS = ['years', 'months', 'weeks', 'days']
const TIME_UNITS = ['hours', 'minutes', 'seconds']
const dateArb = movedArb(
  fc.oneof(
    fc.constant('birthDate'),
    fc.tuple(momentArb, fc.constantFrom(4, 7, 10)).map(([text, end]) => `@${text.slice(0, end)}`)
  ),
  DATE_UNITS
)
const dateTimeArb = movedArb(
  fc.tuple(momentArb, fc.constantFrom(16, 19, 23)).map(([text, end]) => `@${text.slice(0, end)}Z`),
  [...DATE_UNITS, ...TIME_UNITS]
)
const timeArb = movedArb(
  fc.tuple(momentArb, fc.constantFrom(16, 19, 23)).map(([text, end]) => `@T${text.slice(11, end)}`),
  TIME_UNITS
)

const quantityLiteralArb = (units: string[]): Text =>
  fc.tuple(decimalLiteralArb, fc.constantFrom(...units)).map(([value, unit]) => `${value} ${unit}`)
/** Quantities of `units`, which convert to each other. */
const quantityArb = (units: string[]): Text =>
  nested(quantity => [
    quantityLiteralArb(units),
    binary(quantity, ['+', '-'], quantity),
    binary(quantity, ['*'], fc.nat(40).map(String)),
  ])
const MASS_UNITS = ["'mg'", "'g'", "'kg'"]
const CALENDAR_UNITS = ['weeks', 'days', ...TIME_UNITS]
const UCUM_TIME_UNITS = ["'wk'", "'d'", "'h'", "'min'", "'s'"]
const massArb = quantityArb(MASS_UNITS)
const calendarArb = quantityArb(CALENDAR_UNITS)

const DATE_PARTS = ['yearOf', 'monthOf', 'dayOf']
const TIME_PARTS = ['hourOf', 'minuteOf', 'secondOf', 'millisecondOf']
const valueArb = fc.oneof(
  decimalArb,
  call(decimalLiteralArb, ['round', 'ceiling', 'floor', 'truncate', 'toString', 'toQuantity']),
  dateArb,
  call(dateArb, [...DATE_PARTS, 'toString', 'toDateTime', 'lowBoundary', 'highBoundary']),
  dateTimeArb,
  call(dateTimeArb, [...DATE_PARTS, ...TIME_PARTS, 'timezoneOffsetOf', 'dateOf', 'timeOf', 'toDate']),
  timeArb,
  call(timeArb, [...TIME_PARTS, 'toString']),
  massArb,
  fc.tuple(massArb, fc.constantFrom('mg', 'g', 'kg', 'cm')).map(([mass, unit]) => `${mass}.toQuantity('${unit}')`),
  calendarArb,
  call(fc.oneof(massArb, calendarArb), ['abs', 'toString'])
)

const stringArb: fc.Arbitrary<string> = fc.letrec<{ str: string }>(tie => ({
  str: fc.oneof(
    { depthSize: 'small' },
    fc.constantFrom(...STRING_LITERALS).map(text => `'${text.replace(/'/g, "\\'")}'`),
    stringCollectionArb.map(path => `${path}.first()`),
    fc.tuple(tie('str'), tie('str')).map(([left, right]) => `(${left} & ${right})`),
    tie('str').map(value => `${value}.upper()`),
    tie('str').map(value => `${value}.lower()`),
    fc.tuple(tie('str'), fc.integer({ min: 0, max: 5 })).map(([value, start]) => `${value}.substring(${start})`)
  ),
})).str

const boolArb: fc.Arbitrary<string> = fc.letrec<{ bool: string }>(tie => ({
  bool: fc.oneof(
    { depthSize: 'small' },
    fc.boolean().map(String),
    fc
      .tuple(intArb, fc.constantFrom('=', '!=', '<', '>', '<=', '>='), intArb)
      .map(([left, operator, right]) => `(${left} ${operator} ${right})`),
    fc
      .tuple(stringArb, fc.constantFrom('=', '!='), stringArb)
      .map(([left, operator, right]) => `(${left} ${operator} ${right})`),
    ...[decimalArb, dateArb, dateTimeArb, timeArb, massArb].map(compared),
    compared(fc.oneof(calendarArb, quantityArb(UCUM_TIME_UNITS))),
    ...[dateArb, dateTimeArb, timeArb, decimalLiteralArb].map(equivalent),
    ...[MASS_UNITS, [...CALENDAR_UNITS, ...UCUM_TIME_UNITS]].map(units => equivalent(quantityLiteralArb(units))),
    stringCollectionArb.map(path => `${path}.exists()`),
    stringCollectionArb.map(path => `${path}.empty()`),
    fc
      .tuple(stringArb, fc.constantFrom(...STRING_LITERALS.filter(Boolean)))
      .map(([value, literal]) => `${value}.startsWith('${literal.replace(/'/g, "\\'")}')`),
    fc
      .tuple(tie('bool'), fc.constantFrom('and', 'or', 'xor', 'implies'), tie('bool'))
      .map(([left, operator, right]) => `(${left} ${operator} ${right})`),
    tie('bool').map(value => `${value}.not()`)
  ),
})).bool

const collectionArb: fc.Arbitrary<string> = fc.oneof(
  stringCollectionArb,
  stringCollectionArb.map(path => `${path}.distinct()`),
  stringCollectionArb.map(path => `${path}.tail()`),
  fc.tuple(stringCollectionArb, fc.integer({ min: 0, max: 3 })).map(([path, n]) => `${path}.skip(${n})`),
  fc.tuple(stringCollectionArb, fc.integer({ min: 0, max: 3 })).map(([path, n]) => `${path}.take(${n})`),
  fc.tuple(stringCollectionArb, stringCollectionArb).map(([a, b]) => `(${a} | ${b})`),
  fc.tuple(stringCollectionArb, stringCollectionArb).map(([a, b]) => `${a}.union(${b})`),
  stringCollectionArb.map(path => `${path}.where($this.length() > 2)`),
  stringCollectionArb.map(path => `${path}.select($this.upper())`)
)

const expressionArb = fc.oneof(intArb, stringArb, boolArb, collectionArb, valueArb)

function ours(expression: string): unknown[] {
  return evaluate(expression, patient, { model: r4Model })
}

function theirs(expression: string): unknown[] {
  // fhirpath.js's own Model type trips over exactOptionalPropertyTypes; the
  // shipped r4 model object is the documented argument.
  return fhirpathjs.evaluate(
    patient,
    expression,
    {},
    fhirpathjsR4Model as Parameters<typeof fhirpathjs.evaluate>[3]
  ) as unknown[]
}

/**
 * fhirpath.js calculates with floats, so two numbers are equal when they are
 * close. Two different 32-bit integers never are.
 */
expect.addEqualityTesters([
  (a, b) =>
    typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-10 * Math.max(1, Math.abs(a)) : undefined,
])

/**
 * A value in one notation for both engines. fhirpath.js writes a quantity as
 * text, a calculated amount of 1 with a plural word (`1 weeks`), and a dateTime
 * that it calculated with the offset `-00:00`.
 */
function plain(value: unknown): unknown {
  const { value: amount, unit } = value as { value?: number; unit?: string }
  const text = unit === undefined ? value : `${amount} ${unit}`
  if (typeof text !== 'string') {
    return value
  }
  const quantity = /^(-?[\d.]+(?:e[-+]?\d+)?) '?(\w+?)s?'?$/.exec(text)
  if (quantity !== null) {
    return [Number(quantity[1]), quantity[2]]
  }
  return text.replace(/-00:00$/, 'Z')
}

describe('differential fuzz vs fhirpath.js', () => {
  it('generated expressions agree on the patient fixture', () => {
    // fhirpath.js adds a duration to a dateTime in the timezone of the host.
    vi.stubEnv('TZ', 'UTC')
    fc.assert(
      fc.property(expressionArb, expression => {
        expect(ours(expression).map(plain), expression).toEqual(theirs(expression).map(plain))
      }),
      { numRuns: fuzzRuns(3000) }
    )
  })
})
