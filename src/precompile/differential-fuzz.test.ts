import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { parseFhirJson } from '../api/parse-fhir-json.ts'
import type { ProjectionRowError } from '../errors.ts'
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
 * Only a class on a resource type is projected. A datatype DTO's own `from()`
 * reads its subject without the model on the engine, a difference that
 * `docs/precompiled-dtos.md` describes. Its columns run where others call them.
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

/** Checks generated programs, and that more than the `compiling` share of their classes compile. */
function check(programArb: fc.Arbitrary<Program>, compiling: number): void {
  let classes = 0
  let compiled = 0
  fc.assert(
    fc.property(programArb, subjectsArb, callerValuesArb, (program, subjects, values) => {
      const { engine, precompiled, code } = compilePair(declareProgram(program))
      const compare = (spec: ClassSpec, input: object[]): void => {
        const text = resourceText([input, callEnv(spec, values)])
        for (const read of [JSON.parse, parseFhirJson]) {
          const [resources, env] = read(text) as [unknown, unknown]
          expect(
            projection(precompiled[spec.name] as object, resources, env),
            `${spec.name}, input read by ${read.name}\n${describeProgram(program)}\n${text}\n${code[spec.name]}`
          ).toStrictEqual(projection(engine[spec.name] as object, resources, env))
        }
      }
      for (const spec of program.classes) {
        classes++
        if (code[spec.name] === undefined) {
          continue
        }
        compiled++
        if (spec.root === 'Resource') {
          compare(spec, Object.values(subjects).flat())
        } else if (Object.hasOwn(subjects, spec.root)) {
          compare(spec, subjects[spec.root as keyof typeof subjects])
        }
      }
    }),
    // 700 programs of up to nine classes for each property, unseeded, so the
    // runs of every CI job add up. A rare case needs thousands: raise this for
    // one run after a change to the compiler (AGENTS.md, "Precompiled DTOs").
    { numRuns: 700 }
  )
  expect(compiled / classes).toBeGreaterThan(compiling)
}

describe('compiled columns give what the engine gives', () => {
  it('in views that call no column', () => check(viewProgramArb, 0.7), 60_000)

  it('in registered DTOs and views that call their columns', () => check(calledProgramArb, 0.4), 60_000)

  it('with env, caller env, vars, and the projected resource', () => check(boundProgramArb, 0.35), 60_000)
})
