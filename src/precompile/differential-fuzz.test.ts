import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseFhirJson } from '../api/parse-fhir-json.ts'
import type { ProjectionRowError } from '../errors.ts'
import { fuzzRuns } from '../testing/fuzz-runs.ts'
import { compilePair, outcome } from '../testing/precompile/harness.ts'
import {
  boundProgramArb,
  calledProgramArb,
  callEnv,
  type ClassSpec,
  declareProgram,
  describeProgram,
  type Program,
  viewProgramArb,
} from '../testing/precompile/programs.ts'
import { callerValuesArb, resourceText, subjectsArb } from '../testing/precompile/resources.ts'

/**
 * Compares compiled columns with the engine on generated DTO classes and
 * resources: for every class the compiler accepts, the precompiled runtime
 * gives the engine's rows, and an error of the same class and message where the
 * engine throws. A class the compiler refuses passes, so each property also
 * checks that enough classes compile.
 *
 * Every class that compiles projects subjects of its root type: a view or a
 * resource DTO takes resources, and a datatype DTO takes values of its datatype,
 * primitives included. A DTO's columns also run where other classes call them.
 */

/** The rows of a projection, and the error of each subject that has none. */
function projection(cls: object, subjects: unknown, env: unknown): { rows: unknown; errors: unknown[] } {
  const errors: unknown[] = []
  const onRowError = ({ index, column, cause }: ProjectionRowError): 'skip' => {
    const { name, message } = cause as Error
    errors.push({ index, column, name, message })
    return 'skip'
  }
  return { rows: outcome(cls, subjects, { env, onRowError }), errors }
}

/**
 * Programs of up to nine classes for each property, unseeded, so the runs of
 * every CI job add up. A rare case needs thousands: run it once with
 * `FUZZ_RUNS=10000` after a change to the compiler.
 */
const RUNS = fuzzRuns(700)
/** A program takes about 4 ms on a laptop. The allowance follows `RUNS`, so a longer run does not time out. */
const TIMEOUT = 60_000 + RUNS * 20

/** Checks generated programs, and that more than the `compiling` share of their classes compile. */
function check(programArb: fc.Arbitrary<Program>, compiling: number): void {
  let classes = 0
  let compiled = 0
  fc.assert(
    fc.property(programArb, subjectsArb, callerValuesArb, (program, subjects, values) => {
      const { engine, precompiled, code } = compilePair(declareProgram(program))
      const compare = (spec: ClassSpec): void => {
        const text = resourceText([subjects[spec.root], callEnv(spec, values)])
        for (const read of [JSON.parse, parseFhirJson]) {
          const [input, env] = read(text) as [unknown, unknown]
          expect(
            projection(precompiled[spec.name] as object, input, env),
            `${spec.name}, input read by ${read.name}\n${describeProgram(program)}\n${text}\n${code[spec.name]}`
          ).toStrictEqual(projection(engine[spec.name] as object, input, env))
        }
      }
      for (const spec of program.classes) {
        classes++
        if (code[spec.name] !== undefined) {
          compiled++
          compare(spec)
        }
      }
    }),
    { numRuns: RUNS }
  )
  expect(compiled / classes).toBeGreaterThan(compiling)
}

describe('compiled columns give what the engine gives', () => {
  it('in views that call no column', () => check(viewProgramArb, 0.7), TIMEOUT)

  it('in registered DTOs and views that call their columns', () => check(calledProgramArb, 0.4), TIMEOUT)

  it('with env, caller env, vars, and the projected resource', () => check(boundProgramArb, 0.35), TIMEOUT)
})
