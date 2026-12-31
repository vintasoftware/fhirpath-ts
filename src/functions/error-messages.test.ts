import { expect, it } from 'vitest'

import { FhirPathEngine } from '../api/engine.ts'
import { FhirPathError } from '../errors.ts'
import { r4Model } from '../r4/index.ts'
import { functions } from './registry.ts'

/**
 * Hosts log engine error messages, so a message never repeats a value of the
 * data (docs/api.md, "What throws errors"). Each function runs with values of the
 * data as its input and as its arguments, and each operator with them as operands.
 */

const engine = new FhirPathEngine({ model: r4Model })

/** Values that no message holds by chance. The second is a date format made of one repeated code letter. */
const MARKS = ['zq7mark', 'MMMMMMM']

/** `mark` in each element that an expression below reads, except in the identifiers that a message may name. */
function observation(mark: string): object {
  return {
    resourceType: 'Observation',
    id: mark,
    status: mark,
    code: { text: mark, coding: [{ system: 'urn:scores', code: mark, version: mark, display: mark }] },
    effectiveDateTime: '2020-01-01T10:00:00Z',
    subject: { reference: `${mark}/${mark}`, display: mark },
    valueQuantity: { value: 1.5, unit: mark, system: 'http://unitsofmeasure.org', code: mark },
    component: [{ code: { text: mark }, valueString: mark }, { code: { text: mark } }],
  }
}

const PATHS = ['code.text', 'code.coding', 'effective', 'value', 'subject', 'component.code.text']
const VALUES = ['%resource', ...PATHS.map(path => `%resource.${path}`)]
const ARGUMENTS = [...VALUES, "'a'", '1']
const OPERATORS = ['=', '~', '<', '+', '-', '*', '/', 'div', 'mod', '&', '|', 'in', 'contains', 'and', 'implies']

/** Every list of `length` arguments, as text. */
function argumentLists(length: number): string[] {
  if (length <= 1) {
    return length === 0 ? [''] : ARGUMENTS
  }
  return argumentLists(length - 1).flatMap(list => ARGUMENTS.map(value => `${list}, ${value}`))
}

/** The messages that repeat a mark, and how many evaluations threw. */
function run(expressions: readonly string[]): { repeating: string[]; threw: number } {
  const repeating = new Set<string>()
  let threw = 0
  for (const mark of MARKS) {
    const input = observation(mark)
    for (const expression of expressions) {
      try {
        engine.evaluate(expression, input)
      } catch (error) {
        expect(error, expression).toBeInstanceOf(FhirPathError)
        threw++
        const { message } = error as Error
        if (message.includes(mark)) {
          repeating.add(message)
        }
      }
    }
  }
  return { repeating: [...repeating], threw }
}

it.each([...functions.keys()].sort())('%s() names no value of the data in an error', name => {
  const { minArity, maxArity } = functions.get(name) as { minArity: number; maxArity: number }
  const lengths = [0, 1, 2, 3].filter(length => length >= minArity && length <= maxArity)
  const calls = lengths.flatMap(argumentLists).map(list => `${name}(${list})`)
  // A second call too, because defineVariable() refuses a name that is taken.
  const expressions = VALUES.flatMap(value => calls.flatMap(call => [`${value}.${call}`, `${value}.${call}.${call}`]))
  expect(run(expressions).repeating).toEqual([])
})

it('no operator names a value of the data in an error', () => {
  const pairs = VALUES.flatMap(left => ARGUMENTS.map(right => [left, right] as const))
  const { repeating, threw } = run([
    ...pairs.flatMap(([left, right]) => OPERATORS.map(operator => `${left} ${operator} ${right}`)),
    ...pairs.map(([left, right]) => `${left}[${right}]`),
    ...VALUES.map(value => `-${value}`),
  ])
  expect(repeating).toEqual([])
  // Without errors there would be nothing to check.
  expect(threw).toBeGreaterThan(100)
})

it.each([
  ["'a'.encode('rot13')", "encode() does not support the format 'rot13'"],
  ["'a'.encode(%resource.code.text)", 'encode() does not support the format'],
  ["'a'.toDate('yyy')", "toDate() received an invalid format 'yyy': 'yyy' is not a format code"],
  ["'a'.toDate('yy' & 'y')", 'toDate() received an invalid format: it holds letters that are not a format code'],
  ["'a'.matches('a', 'x')", "matches() received an invalid regex flag 'x'; the flags are 'i' and 'm'"],
  ["'a'.matches('a', %resource.id)", "matches() received an invalid regex flag; the flags are 'i' and 'm'"],
])('quotes an argument only when the expression writes it: %s', (expression, message) => {
  let thrown: unknown
  try {
    engine.evaluate(expression, observation('zq7mark'))
  } catch (error) {
    thrown = (error as Error).message
  }
  expect(thrown).toBe(message)
})
