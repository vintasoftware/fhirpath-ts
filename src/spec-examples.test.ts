import { readFileSync } from 'node:fs'

import { describe, expect, it } from 'vitest'

import { compile } from './api/compile.ts'
import { evaluate } from './api/evaluate.ts'
import { itemEquals } from './engine/operators/equality.ts'
import { FhirPathError } from './errors.ts'
import { valueToString } from './functions/conversion.ts'
import { r4Model } from './r4/index.ts'
import { testDataPath } from './testing/test-data.ts'
import { normalizeCalendarUnit } from './values/quantity.ts'
import { type QuantityValue, SYSTEM_QUANTITY, type TypedValue } from './values/typed-value.ts'

/**
 * Every example of the FHIRPath 3.0.0 text, with the result the text states.
 * See test-data/spec-examples/README.md for the format.
 */
interface SpecExample {
  section: string
  expression: string
  /** A key of `inputs`. */
  input?: string
  env?: Record<string, unknown>
  /** One FHIRPath expression per result item. Without it or `error`, the text states no result. */
  result?: string[]
  /** The text says the evaluation signals an error. */
  error?: true
  /** The text leaves the order of the items open. */
  anyOrder?: true
  /** The text rounds the value. */
  rounded?: true
  /** What this engine gives instead, and why. */
  engine?: string[]
  reason?: string
}

const { inputs, examples } = JSON.parse(readFileSync(testDataPath('spec-examples/fhirpath-3.0.0.json'), 'utf8')) as {
  inputs: Record<string, unknown>
  examples: SpecExample[]
}

function evaluateItems(expression: string, { input, env }: SpecExample): TypedValue[] {
  return compile(expression).evaluateTyped(input === undefined ? {} : inputs[input], {
    model: r4Model,
    ...(env && { env }),
  })
}

/** `=` alone would accept `1 'm'` for `100 'cm'`, and `2` for `2.0`. */
function isSameItem(actual: TypedValue, expected: TypedValue, rounded: boolean): boolean {
  if (actual.type !== expected.type) {
    return false
  }
  if (actual.type === SYSTEM_QUANTITY) {
    const [a, b] = [actual.value as QuantityValue, expected.value as QuantityValue]
    if (a.calendar !== b.calendar || normalizeCalendarUnit(a.unit) !== normalizeCalendarUnit(b.unit)) {
      return false
    }
  }
  return rounded
    ? evaluate('%actual ~ %expected', {}, { env: { actual, expected } })[0] === true
    : itemEquals(actual, expected)
}

function matches(example: SpecExample, expressions: string[]): boolean {
  const expected = expressions.map(expression => {
    const [item] = evaluateItems(expression, example)
    return item as TypedValue
  })
  const actual = evaluateItems(example.expression, example)
  if (example.anyOrder) {
    actual.sort((a, b) => Number(a.value) - Number(b.value))
  }
  return (
    actual.length === expected.length &&
    actual.every((item, index) => isSameItem(item, expected[index] as TypedValue, example.rounded === true))
  )
}

const sections = [...new Set(examples.map(example => example.section))]

describe.each(sections)('%s', section => {
  for (const example of examples.filter(({ section: title }) => title === section)) {
    const { expression, input, result, error, engine, reason } = example
    const title = `${expression.replace(/\s+/g, ' ')}${input === undefined ? '' : ` on ${input}`}`
    if (error) {
      it(`${title} signals an error`, () => {
        expect(() => evaluateItems(expression, example)).toThrow(FhirPathError)
      })
    } else if (result === undefined) {
      it(`${title} parses`, () => {
        compile(expression)
      })
    } else if (engine === undefined) {
      it(`${title} -> ${result.join(', ') || '{}'}`, () => {
        const given = evaluateItems(expression, example).map(item => `${item.type} ${valueToString(item)}`)
        expect(matches(example, result), `gives ${given.join(', ') || '{}'}`).toBe(true)
      })
    } else {
      it(`${title} -> ${engine.join(', ') || '{}'}, not ${result.join(', ') || '{}'}: ${reason}`, () => {
        expect(matches(example, engine)).toBe(true)
        // The difference is gone: remove `engine` and `reason`.
        expect(matches(example, result)).toBe(false)
      })
    }
  }
})
