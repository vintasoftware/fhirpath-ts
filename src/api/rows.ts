/**
 * The pass of a projection over its subjects. The interpreter and the
 * precompiled runtime (`src/precompiled`) both project through here, so this
 * file imports nothing from the engine.
 */
import { FhirPathTypeError, ProjectionRowError } from '../errors.ts'
import { isBundle, toSubjects } from './bundle.ts'
import type { RowPosition } from './column-shape.ts'
import type { RowErrorAction } from './project.ts'

/** What a row reader tells the pass while it reads a row. */
export interface Reading {
  /** The column being read, for the ProjectionRowError of a row that fails. */
  column: string | undefined
}

/** Reads one subject into a row. */
export type RowReader = (subject: unknown, at: RowPosition, reading: Reading) => object

/** Throws on a subject the projection cannot read. */
export type SubjectCheck = (subject: unknown, index: number) => void

/**
 * Projects an input: a row for each item of an array or entry of a Bundle, and
 * one row for a single subject. `prepare` builds what the rows share, so an
 * error in it fails the projection. Without `onRowError`, every subject is
 * checked before that, and the first row error throws as it is. With it, a row
 * that fails, in its check too, gives a ProjectionRowError to skip or throw.
 */
export function projectInput(
  input: unknown,
  check: SubjectCheck | undefined,
  onRowError: ((error: ProjectionRowError) => RowErrorAction) | undefined,
  prepare: () => RowReader
): unknown {
  const subjects = toSubjects(input).map(subject => subject.value)
  if (onRowError === undefined && check !== undefined) {
    subjects.forEach(check)
  }
  const read = prepare()
  const total = subjects.length
  const reading: Reading = { column: undefined }
  const rows =
    onRowError === undefined
      ? subjects.map((subject, index) => read(subject, { index, total }, reading))
      : subjects.flatMap((subject, index) => {
          reading.column = undefined
          try {
            check?.(subject, index)
            return [read(subject, { index, total }, reading)]
          } catch (cause) {
            const error = new ProjectionRowError(cause, { index, total, column: reading.column, subject })
            if (onRowError(error) === 'skip') {
              return []
            }
            throw error
          }
        })
  return Array.isArray(input) || isBundle(input) ? rows : rows[0]
}

/** A short description of a non-resource value for an error message; never its contents. */
function describeValue(value: unknown): string {
  if (value === null) {
    return 'null'
  }
  return Array.isArray(value) ? 'an array' : `a ${typeof value}`
}

/**
 * Checks one subject against the DTO type before its row is projected.
 * Without this check, a wrong value could produce a typed row filled with
 * defaults. A `resource` root demands an object carrying its `resourceType`. A
 * datatype root has none to check, so only a present one is compared. `takes`
 * says which `resourceType` values the root covers.
 */
export function subjectCheck(
  dto: { readonly name: string; readonly fhirType: string },
  resource: boolean,
  takes: (resourceType: string) => boolean
): SubjectCheck {
  return (value, index) => {
    const refuse = (found: string): never => {
      throw new FhirPathTypeError(
        `project(): row ${index} ${found}, but ${dto.name} declares fhirType '${dto.fhirType}'`
      )
    }
    const resourceType =
      typeof value === 'object' && value !== null ? (value as { resourceType?: unknown }).resourceType : undefined
    if (typeof resourceType === 'string') {
      if (!takes(resourceType)) {
        refuse(`is a ${resourceType}`)
      }
    } else if (resource) {
      refuse(
        typeof value !== 'object' || value === null || Array.isArray(value)
          ? `is ${describeValue(value)}, not a resource`
          : 'has no resourceType'
      )
    }
  }
}
