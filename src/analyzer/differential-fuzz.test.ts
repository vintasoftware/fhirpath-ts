import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { type DtoClass, dtoDefinition } from '../api/dto.ts'
import { r4Model } from '../r4/index.ts'
import { fuzzRuns } from '../testing/fuzz-runs.ts'
import { ENGINE, type From } from '../testing/precompile/harness.ts'
import {
  callEnv,
  type ClassSpec,
  declareProgram,
  describeProgram,
  fittingProgramArb,
  type Program,
  viewProgramArb,
} from '../testing/precompile/programs.ts'
import { callerValuesArb, resourceText, subjectsArb } from '../testing/precompile/resources.ts'
import { checkDtoExpression, forEachDtoExpression } from './analyze-dto.ts'
import { DATA_INDEPENDENT_ERROR_CODES } from './diagnostic-codes.ts'

/**
 * Holds the checker to the engine on generated DTO classes and resources: each
 * value of a column has a type that the checker infers for the column, and a
 * column that the checker calls single gives at most one value.
 *
 * A column that throws is not compared, because the checker does not promise to
 * report every error. The generated classes also leave out two kinds of call
 * where the checker can miss a type. A call to a name that several columns share
 * runs the first of them on an empty focus. A call on a focus that may hold a
 * value the column does not fit runs the column on that value too.
 */

/**
 * The types of a column's values, for each subject on which it does not throw. A
 * row does not hold them, so a view with the options of the column's class reads
 * `type()` of the column's expression.
 */
function typesOfValues(
  cls: DtoClass,
  { kind, root, options }: ClassSpec,
  expression: string,
  subjects: unknown[],
  env: object
): string[][] {
  const { engine } = dtoDefinition(cls)
  // The columns of a registered DTO call each other.
  const calling = kind === 'dto' ? engine.register(cls as never) : engine
  class Types extends calling.defineView(root as 'Patient', options as object) {
    types = this.column(`(${expression}).type()`, { collection: true })
  }
  const rows = (Types as unknown as { from: From }).from(subjects, { env, onRowError: () => 'skip' })
  return (rows as { types: { namespace: string; name: string }[] }[]).map(({ types }) =>
    types.map(({ namespace, name }) => `${namespace}.${name}`)
  )
}

/**
 * Programs for each property, unseeded, so the runs of every CI job add up.
 * Run it once with `FUZZ_RUNS=10000` after a change to the analyzer.
 */
const RUNS = fuzzRuns(500)
/** A program takes about 10 ms on a laptop. The allowance follows `RUNS`, so a longer run does not time out. */
const TIMEOUT = 60_000 + RUNS * 40

/**
 * Checks every column of generated programs. With `calling`, it counts only the
 * comparisons of columns that call a column. Without, no column calls one, and
 * none deserves an error that is wrong whatever the data: the generator writes
 * only names that exist.
 */
function check(programArb: fc.Arbitrary<Program>, calling: boolean): void {
  const compared = { types: 0, single: 0 }
  fc.assert(
    fc.property(programArb, subjectsArb, callerValuesArb, (program, subjects, callerValues) => {
      const classes = declareProgram(program)(ENGINE)
      const callable = program.classes.flatMap(({ kind, columns }) => (kind === 'dto' ? columns : []))
      for (const spec of program.classes) {
        const cls = classes[spec.name] as DtoClass
        // Without the extra env name, which no class declares and the checker does not know.
        const text = resourceText([subjects[spec.root], callEnv(spec, { ...callerValues, extra: undefined })])
        const [inputs, env] = JSON.parse(text) as [unknown[], object]
        forEachDtoExpression(cls, undefined, dtoExpression => {
          const { member, expression, column } = dtoExpression
          const { diagnostics, result } = checkDtoExpression(dtoExpression)
          const { types, single } = result
          if (column === undefined) {
            return result
          }
          const fail = (claim: string): never =>
            expect.fail(`${spec.name}.${member}: ${expression}\n${claim}\n${text}\n${describeProgram(program)}`)
          // Two steps of one expression may define %bound. The engine throws there, and other errors can follow.
          const redefined = diagnostics.some(({ code }) => code === 'variable-redefined')
          const error = diagnostics.find(({ code }) => DATA_INDEPENDENT_ERROR_CODES.has(code))
          if (!calling && !redefined && error !== undefined) {
            fail(`the checker reports: ${error.message}`)
          }
          const counts = !calling || callable.some(({ name }) => expression.includes(`${name}()`))
          for (const values of typesOfValues(cls, spec, expression, inputs, env)) {
            if (values.length === 0) {
              continue
            }
            if (types !== undefined) {
              compared.types += Number(counts)
              const missed = values.find(type => !types.some(inferred => r4Model.isSubtypeOf(type, inferred)))
              if (missed !== undefined) {
                fail(`the checker infers ${types.join(' | ')}, and a value is ${missed}`)
              }
            }
            if (single === true) {
              compared.single += Number(counts)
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
  it('in views that call no column', () => check(viewProgramArb, false), TIMEOUT)

  it('in registered DTOs and views that call their columns', () => check(fittingProgramArb, true), TIMEOUT)
})
