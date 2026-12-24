import { describe, expect, it } from 'vitest'

import { analyzeExpression } from '../analyzer/analyze.ts'
import { analyzeDto } from '../analyzer/analyze-dto.ts'
import { r4Model } from '../r4/index.ts'
import type { CustomFunction, EvaluateOptions } from './compile.ts'
import { FhirPathEngine } from './engine.ts'

/*
 * Which value an engine function's body reads for a name, and who reports a
 * name that nothing binds. `dto-called-column-names.test.ts` covers DTO columns.
 */

const patient = { resourceType: 'Patient', gender: 'female' } as const

type Options = Pick<EvaluateOptions, 'env' | 'envTypes' | 'vars' | 'varTypes'>

function engineWith(functions: Record<string, CustomFunction>, options: Options = {}): FhirPathEngine {
  return new FhirPathEngine({ model: r4Model, functions, ...options }) as unknown as FhirPathEngine
}

/** The evaluation's value, the strict evaluation's, and the errors of the static check on the same options. */
function answers(engine: FhirPathEngine, expression: string, options: Options = {}): unknown[] {
  const run = (strict: boolean): unknown => {
    try {
      return engine.evaluate(expression, patient, { ...options, strict })
    } catch (error) {
      return (error as Error).message.replace(/^Strict evaluation failed:\n- /, '')
    }
  }
  const { functions, env, envTypes, vars, varTypes } = engine.defaults
  const reports = analyzeExpression(expression, {
    model: r4Model,
    inputType: 'Patient',
    functions: { ...functions },
    env: { ...env, ...options.env },
    envTypes: { ...envTypes, ...options.envTypes },
    vars: { ...vars, ...options.vars },
    varTypes: { ...varTypes, ...options.varTypes },
  })
  return [run(false), run(true), reports.map(({ message, span }) => [message, expression.slice(span.start, span.end)])]
}

describe("a name that a function's own env and a caller's variable both bind", () => {
  const text = engineWith({ reader: { expression: '%x', env: { x: 'text' } } })
  const number = engineWith({ reader: { expression: '%x', env: { '%x': 1 } } })

  it.each<[string, FhirPathEngine, string, Options]>([
    ["a call's var", text, "reader() & '!'", { vars: { x: '1' } }],
    ["the engine's var", engineWith(text.defaults.functions ?? {}, { vars: { x: '1' } }), "reader() & '!'", {}],
    ['defineVariable()', text, "defineVariable('x', 1).select(reader() & '!')", {}],
  ])('reads its own env, over %s', (_kind, engine, expression, options) => {
    expect(answers(engine, expression, options)).toEqual([['text!'], ['text!'], []])
  })

  it('types the result from its own env, whatever the variable holds', () => {
    expect(answers(number, 'reader() + 1', { vars: { x: "'text'" } })).toEqual([[2], [2], []])
    expect(answers(text, 'reader() + 1', { vars: { x: '1' } })[2]).toEqual([
      ["Operator '+' is not defined for these operand types", 'reader() + 1'],
    ])
  })

  it('reads it in a function the body calls, and the variable again after the call', () => {
    const engine = engineWith({
      outer: { expression: 'inner()', env: { x: 'outer' } },
      inner: { expression: "%x & '.'" },
      nearest: { expression: 'outer() & own()', env: { x: 'nearest' } },
      own: { expression: '%x', env: { x: 'own' } },
    })
    const vars = { x: "'var'" }
    expect(answers(engine, 'outer() & %x', { vars })).toEqual([['outer.var'], ['outer.var'], []])
    expect(answers(engine, 'nearest() & inner()', { vars })).toEqual([['outer.ownvar.'], ['outer.ownvar.'], []])
  })

  it('still reads a variable that its own env does not bind', () => {
    const engine = engineWith({ reader: { expression: '%x & %y', env: { x: 'own' } } })
    expect(answers(engine, 'reader()', { vars: { x: "'var'", y: "'y'" } })).toEqual([['owny'], ['owny'], []])
  })
})

describe('a name that a function reads and its caller does not bind', () => {
  const engine = engineWith({ g: { expression: '%typo' }, f: { expression: 'g()' } })

  it.each(['g()', 'f()'])('is reported at the call %s, as a direct read is', call => {
    expect(answers(engine, `gender & ${call}`)).toEqual([
      'Undefined environment variable %typo',
      expect.stringContaining('Undefined environment variable %typo'),
      [[`In '${call}', Undefined environment variable %typo`, call]],
    ])
  })

  it('is reported when the function declares its result, which types the call', () => {
    const signature = { result: { types: ['System.String'], single: true } }
    const declared = engineWith({
      g: { expression: '%typo', signature },
      f: { expression: 'g()', signature },
    })
    for (const call of ['g()', 'f()']) {
      expect(answers(declared, call)[2]).toEqual([[`In '${call}', Undefined environment variable %typo`, call]])
      expect(answers(declared, call, { env: { typo: 'x' } })).toEqual([['x'], ['x'], []])
    }
  })

  it('is reported once at a call, however often the bodies read it', () => {
    const repeated = engineWith({
      g: { expression: '%typo & id & %typo & %other' },
      f: { expression: 'g() & g()' },
    })
    expect(answers(repeated, 'f()')[2]).toEqual([
      ["In 'f()', Undefined environment variable %typo", 'f()'],
      ["In 'f()', Undefined environment variable %other", 'f()'],
    ])
  })

  it('is not reported where the caller binds it, or may', () => {
    expect(answers(engine, 'f()', { vars: { typo: "'x'" } })).toEqual([['x'], ['x'], []])
    expect(answers(engine, 'f()', { env: { typo: 'x' } })).toEqual([['x'], ['x'], []])
    expect(answers(engine, "defineVariable('ty' + 'po', 'x').select(f())")[2]).toEqual([])
  })

  it('is reported on the column that calls the function', () => {
    class Row extends engine.defineDto('Patient') {
      direct = this.column('%typo')
      read = this.column('f()')
    }
    expect(analyzeDto(Row).map(({ member, message }) => [member, message])).toEqual([
      ['direct', 'Undefined environment variable %typo'],
      ['read', "In 'f()', Undefined environment variable %typo"],
    ])
    expect(analyzeDto(Row, { vars: { typo: "'x'" } })).toEqual([])
    expect(analyzeDto(Row, { variables: { typo: {} } })).toEqual([])
  })
})

it('reports a function that a body calls and nothing declares, at the outermost call', () => {
  const engine = engineWith({ g: { expression: 'nofn() | nofn()' }, f: { expression: 'g()' } })
  for (const call of ['g()', 'f()']) {
    expect(answers(engine, call)).toEqual([
      "Unrecognized function 'nofn'",
      expect.stringContaining("Unrecognized function 'nofn'"),
      [[`In '${call}', Unrecognized function 'nofn'`, call]],
    ])
  }
})

describe('a declaration without a value', () => {
  const reading = "%x & '!'"
  const undefinedName = [
    'Undefined environment variable %x',
    expect.stringMatching(/^\[unknown-variable\] .*Undefined environment variable %x/),
    [],
  ]

  it.each<[string, Options]>([
    ['varTypes', { varTypes: { x: { type: 'string' } } }],
    ['envTypes', { envTypes: { x: { type: 'string' } } }],
  ])('is a promise in %s, which strict evaluation holds the call to', (_option, declared) => {
    const engine = engineWith({}, declared)
    expect(answers(engine, reading)).toEqual(undefinedName)
    expect(answers(engine, reading, 'varTypes' in declared ? { vars: { x: "'a'" } } : { env: { x: 'a' } })).toEqual([
      ['a!'],
      ['a!'],
      [],
    ])
  })

  it("holds for a function's envTypes, which type the caller's env and not its variables", () => {
    const engine = engineWith({ reader: { expression: '%x', envTypes: { x: { type: 'string' } } } })
    expect(answers(engine, "reader() & '!'")).toEqual(undefinedName)
    expect(answers(engine, "reader() & '!'", { env: { x: 'a' } })).toEqual([['a!'], ['a!'], []])
    expect(answers(engine, 'reader() + 1', { vars: { x: '1' } })).toEqual([[2], [2], []])
  })
})

it('types the vars that analyzeDto() is given by their varTypes', () => {
  class Row extends engineWith({}).defineView('Patient') {
    shown = this.column('%v + 1')
  }
  const vars = { '%v': "'x'" }
  expect(analyzeDto(Row).map(({ code }) => code)).toEqual(['unknown-variable'])
  expect(analyzeDto(Row, { vars })).toEqual([])
  expect(analyzeDto(Row, { vars, varTypes: { v: { type: 'string' } } }).map(({ code }) => code)).toEqual([
    'operand-type',
  ])
})
