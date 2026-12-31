import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

import { r4, r4Model } from '../r4/index.ts'
import { analyzeExpression } from './analyze.ts'
import { ANALYZER_CHECK_CODES, DATA_INDEPENDENT_ERROR_CODES } from './diagnostic-codes.ts'

const patient = { resourceType: 'Patient', id: 'p' }
const named = { ...patient, name: [{ family: 'Doe' }] }
const functions = { loop: { expression: 'name.loop()' } }

/** What evaluating `expression` gives: its values, or the class of the error it throws. */
function outcome(expression: string, input: unknown): unknown {
  try {
    return r4.evaluate(expression, input, { functions })
  } catch (error) {
    return (error as Error).constructor.name
  }
}

const codes = (expression: string, inputType = 'Patient') =>
  analyzeExpression(expression, { model: r4Model, inputType, functions }).map(({ code }) => code)

/** An expression for each code whose marked part throws or is empty whatever the data: here, with and without a name. */
const DATA_INDEPENDENT = [
  ['syntax', 'name.'],
  ['unknown-element', 'name.famly'],
  ['unknown-function', 'name.frist()'],
  ['unknown-variable', '%nope'],
  ['unknown-type', 'name.ofType(Foo)'],
  ['wrong-arity', 'name.first(1)'],
  ['variable-override', "name.defineVariable('context', 1)"],
  ['variable-redefined', "name.defineVariable('a', 1).defineVariable('a', 2)"],
  ['invalid-value', "Coding { code: 'a  b' }"],
  ['recursive-call', 'loop()'],
] as const

describe('DATA_INDEPENDENT_ERROR_CODES', () => {
  it('has a case here for every code, because hosts refuse expressions on these codes alone', () => {
    expect(DATA_INDEPENDENT.map(([code]) => code).sort()).toEqual([...DATA_INDEPENDENT_ERROR_CODES].sort())
  })

  it.each(DATA_INDEPENDENT)('%s is wrong whatever the data: %s', (code, expression) => {
    expect(codes(expression)).toEqual([code])
    for (const input of [patient, named]) {
      expect([[], 'FhirPathSyntaxError', 'FhirPathTypeError', 'FhirPathRuntimeError']).toContainEqual(
        outcome(expression, input)
      )
    }
  })

  it('datatype-root depends on the data: typed input matches the type name, JSON does not', () => {
    expect(DATA_INDEPENDENT_ERROR_CODES.has('datatype-root')).toBe(false)
    expect(codes('HumanName.family', 'HumanName')).toEqual(['datatype-root'])
    expect(outcome('HumanName.family', r4.toTyped({ family: 'Doe' }, 'HumanName'))).toEqual(['Doe'])
    expect(outcome('HumanName.family', { family: 'Doe' })).toEqual([])
  })

  it.each([
    ['singleton-required', 'name.family + 1', patient, [], { ...patient, name: [{ family: 'a' }, { family: 'b' }] }],
    ['operand-type', "name.family.first() + 1 'mg'", patient, [], named],
    ['invalid-argument', "name.family.first().matches('a', 'q')", patient, [], named],
    ['subtype-element', 'contained.name.family', { ...patient, contained: [named] }, ['Doe'], patient],
  ] as const)('%s depends on the data: %s', (code, expression, works, result, fails) => {
    expect(DATA_INDEPENDENT_ERROR_CODES.has(code)).toBe(false)
    expect(codes(expression)).toEqual([code])
    expect(outcome(expression, works)).toEqual(result)
    expect(outcome(expression, fails)).not.toEqual(result)
  })

  it('lists codes the analyzer reports', () => {
    const directory = fileURLToPath(new URL('.', import.meta.url))
    const sources = readdirSync(directory)
      .filter(file => file.endsWith('.ts') && !file.endsWith('.test.ts') && file !== 'diagnostic-codes.ts')
      .map(file => readFileSync(`${directory}/${file}`, 'utf8'))
      .join('\n')
    for (const code of ANALYZER_CHECK_CODES) {
      expect(sources, code).toContain(`'${code}'`)
    }
    for (const code of DATA_INDEPENDENT_ERROR_CODES) {
      expect(ANALYZER_CHECK_CODES).toContain(code)
    }
  })
})
