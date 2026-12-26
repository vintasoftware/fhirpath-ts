// The package check copies this file next to the .d.ts files the compiler wrote
// for declarations.ts and declarations-root.ts, so it reads those: a type they do
// not carry over reads as `any`, or loses its columns and functions.
import { ComponentRow, engine, names, PatientRow, patientRows, rooted, rows } from './declarations.js'
import type { LimitRow } from './declarations-root.js'

type Equal<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends <T>() => T extends Right ? 1 : 2 ? true : false

export const families = engine.evaluate('Patient.name.family()', { resourceType: 'Patient' as const })
export const starts = engine.evaluate('Patient.name.period().start', { resourceType: 'Patient' as const })
export const given = rooted.evaluate({ resourceType: 'Patient' })
export const component = ComponentRow.from({ code: {} })

export const carriedOver: [
  Equal<typeof families, string[]>,
  Equal<typeof starts, string[]>,
  Equal<typeof given, string[]>,
  Equal<typeof component.value, number | undefined>,
  Equal<(typeof patientRows)[number]['gender'], 'M' | 'F' | undefined>,
  Equal<(typeof names)[number]['family'], string | undefined>,
  Equal<(typeof rows)[number]['active'], boolean | undefined>,
  Equal<LimitRow['sum'], number | undefined>,
] = [true, true, true, true, true, true, true, true]
// @ts-expect-error the required column of the base still needs an id
PatientRow.from({ resourceType: 'Patient' as const })
