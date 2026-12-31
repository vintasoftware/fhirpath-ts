import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { createCachedCompiler, type EvaluateOptions } from '../api/compile.ts'
import { dtoCallOptions, type DtoClass, dtoDefinition } from '../api/dto.ts'
import { rowReader } from '../api/project.ts'
import { type EvaluationContext, scopeFor } from '../engine/context.ts'
import { evaluateNode } from '../engine/evaluator.ts'
import { parse } from '../parser/parser.ts'
import { r4Model } from '../r4/index.ts'
import { ENGINE } from '../testing/precompile/harness.ts'
import {
  callEnv,
  declareProgram,
  describeProgram,
  type Program,
  settledProgramArb,
  viewProgramArb,
} from '../testing/precompile/programs.ts'
import { callerValuesArb, resourceText, subjectsArb } from '../testing/precompile/resources.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { checkDtoExpression, forEachDtoExpression } from './analyze-dto.ts'
import type { AnalyzerCheckCode } from './diagnostic-codes.ts'

/**
 * Holds the checker to the engine on generated DTO classes and resources: each
 * value of a column has a type that the checker infers for the column, and a
 * column that the checker calls single gives at most one value.
 *
 * A column that throws is not compared, because the checker does not promise to
 * report every error. Calls to columns are limited to the ones where the types
 * of the focus settle which column runs. In the others the checker can miss a
 * type: an empty focus runs the first column of an overloaded name, and a column
 * also runs on the items of a mixed focus that do not fit it.
 */

/** Reads a column as a projection does, but keeps the types that a row drops. Undefined when the column throws. */
function typedReader(
  cls: DtoClass,
  expression: string,
  options: EvaluateOptions
): (subject: unknown) => TypedValue[] | undefined {
  const definition = dtoDefinition(cls)
  const merged = { ...definition.engine.defaults, ...dtoCallOptions(cls, options, createCachedCompiler(0)) }
  const ast = parse(expression)
  const read = (root: TypedValue[], context: EvaluationContext): TypedValue[] =>
    evaluateNode(ast, scopeFor(context, ast), root)
  const readRow = rowReader([['values', { ast, read }]], merged, () => ({}), undefined, definition)
  return subject => {
    try {
      return (readRow(subject, { index: 0, total: 1 }, { column: undefined }) as { values: TypedValue[] }).values
    } catch {
      return undefined
    }
  }
}

/** Whether a value of the type is one of the inferred type. The model compares names without their namespace. */
function isA(type: string, inferred: string): boolean {
  const sameNamespace = type.startsWith('FHIR.') === inferred.startsWith('FHIR.')
  return type === inferred || (sameNamespace && r4Model.isSubtypeOf(type, inferred))
}

/**
 * Programs for each property, unseeded, so the runs of every CI job add up.
 * Raise it for one run after a change to the analyzer.
 */
const RUNS = 500
/** A program takes about 8 ms on a laptop. The allowance follows `RUNS`, so a longer run does not time out. */
const TIMEOUT = 60_000 + RUNS * 40

/** Checks every column of generated programs. `undeserved` holds the errors that no generated column deserves. */
function check(programArb: fc.Arbitrary<Program>, undeserved: readonly AnalyzerCheckCode[] = []): void {
  const compared = { types: 0, single: 0 }
  fc.assert(
    fc.property(programArb, subjectsArb, callerValuesArb, (program, subjects, callerValues) => {
      const classes = declareProgram(program)(ENGINE)
      for (const spec of program.classes) {
        const cls = classes[spec.name] as DtoClass
        const text = resourceText([subjects[spec.root], callEnv(spec, callerValues)])
        const [inputs, env] = JSON.parse(text) as [unknown[], Record<string, unknown>]
        forEachDtoExpression(cls, undefined, dtoExpression => {
          const { member, expression, column } = dtoExpression
          const { diagnostics, result } = checkDtoExpression(dtoExpression)
          const { types, single } = result
          if (column === undefined) {
            return result
          }
          const fail = (claim: string): never =>
            expect.fail(`${spec.name}.${member}: ${expression}\n${claim}\n${text}\n${describeProgram(program)}`)
          const error = diagnostics.find(({ code }) => undeserved.includes(code))
          if (error !== undefined) {
            fail(`the checker reports: ${error.message}`)
          }
          const read = typedReader(cls, expression, { env })
          for (const values of inputs.map(read)) {
            if (values === undefined || values.length === 0) {
              continue
            }
            if (types !== undefined) {
              compared.types++
              const missed = values.find(({ type }) => !types.some(inferred => isA(type, inferred)))
              if (missed !== undefined) {
                fail(`the checker infers ${types.join(' | ')}, and a value is ${missed.type}`)
              }
            }
            if (single === true) {
              compared.single++
              if (values.length > 1) {
                fail(`the checker infers one value, and the column gives ${values.length}`)
              }
            }
          }
          return result
        })
      }
    }),
    { numRuns: RUNS }
  )
  // A generator that yields few values would pass without checking much.
  expect(compared.types).toBeGreaterThan(RUNS)
  expect(compared.single).toBeGreaterThan(RUNS)
}

describe('what the checker says of a column is true of its values', () => {
  it(
    'in views that call no column, which read only elements, functions, and types that exist',
    () => check(viewProgramArb, ['syntax', 'unknown-element', 'unknown-function', 'unknown-type', 'wrong-arity']),
    TIMEOUT
  )

  it('in registered DTOs and views that call their columns', () => check(settledProgramArb), TIMEOUT)
})
