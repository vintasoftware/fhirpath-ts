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

/** One character that no message holds, because a message can repeat a part of a value. */
const MARK = '§'
/** A date format made of one repeated code letter, which has a message of its own. */
const FORMAT_MARK = 'MMMMMMM'

const observation = {
  resourceType: 'Observation',
  id: MARK,
  status: FORMAT_MARK,
  code: { text: MARK, coding: [{ system: 'urn:scores', code: MARK, version: MARK, display: MARK }] },
  effectiveDateTime: '2020-01-01T10:00:00Z',
  subject: { reference: `${MARK}/${MARK}`, display: MARK },
  valueQuantity: { value: 1.5, unit: MARK, system: 'http://unitsofmeasure.org', code: MARK },
  component: [{ code: { text: MARK }, valueString: MARK }, { code: { text: MARK } }],
}

const PATHS = ['status', 'code.text', 'code.coding', 'effective', 'value', 'subject', 'component.code.text']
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

/** The message `expression` throws, or undefined when it gives a result. */
function messageOf(expression: string): string | undefined {
  try {
    engine.evaluate(expression, observation)
    return undefined
  } catch (error) {
    expect(error, expression).toBeInstanceOf(FhirPathError)
    return (error as Error).message
  }
}

const repeatsData = (message: string | undefined): boolean =>
  message !== undefined && (message.includes(MARK) || message.includes(FORMAT_MARK))

it.each([...functions.keys()].sort())(
  '%s() names no value of the data in an error',
  name => {
    const { minArity, maxArity } = functions.get(name) as { minArity: number; maxArity: number }
    const lengths = [0, 1, 2, 3].filter(length => length >= minArity && length <= maxArity)
    const calls = lengths.flatMap(argumentLists).map(list => `${name}(${list})`)
    const messages = VALUES.flatMap(value => calls.map(call => messageOf(`${value}.${call}`)))
    expect(messages.filter(repeatsData), 'quote an argument with quotedLiteral()').toEqual([])
  },
  // Each call of repeatAll() here runs to its limit of 10,000 items.
  30_000
)

it('no operator names a value of the data in an error', () => {
  const pairs = VALUES.flatMap(left => ARGUMENTS.map(right => [left, right] as const))
  const messages = [
    ...pairs.flatMap(([left, right]) => OPERATORS.map(operator => `${left} ${operator} ${right}`)),
    ...pairs.map(([left, right]) => `${left}[${right}]`),
    ...VALUES.map(value => `-${value}`),
  ].map(messageOf)
  expect(messages.filter(repeatsData)).toEqual([])
  // Without errors there would be nothing to check.
  expect(messages.filter(message => message !== undefined).length).toBeGreaterThan(100)
})

it.each([
  ["'a'.encode('rot13')", "encode() does not support the format 'rot13'"],
  ["'a'.encode(%resource.code.text)", 'encode() does not support the format'],
  ["'a'.toDate('yyy')", "toDate() received an invalid format 'yyy': 'yyy' is not a format code"],
  ["'a'.toDate('yy' & 'y')", 'toDate() received an invalid format: it holds letters that are not a format code'],
  ["'a'.matches('a', 'x')", "matches() received an invalid regex flag 'x'; the flags are 'i' and 'm'"],
  ["'a'.matches('a', %resource.id)", "matches() received an invalid regex flag; the flags are 'i' and 'm'"],
  ["defineVariable('x').defineVariable('x')", 'Variable %x is already defined in this scope'],
  ['defineVariable(%resource.id).defineVariable(%resource.id)', 'Variable is already defined in this scope'],
])('quotes an argument only when the expression writes it: %s', (expression, message) => {
  expect(messageOf(expression)).toBe(message)
})
