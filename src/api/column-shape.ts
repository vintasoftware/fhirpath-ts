/**
 * What a `project()` column does with its expression's values: the `as`,
 * `choices`, and `enum` conversions, the one-value rule, and `default`. The
 * interpreter and the precompiled runtime (`src/precompiled`) both shape
 * through here, so this file imports nothing from the engine.
 */
import { FhirPathRuntimeError } from '../errors.ts'
import type { ProjectionColumn } from './project.ts'

/** A column that reads a path, as opposed to a criteria column. */
export type PathColumn = Extract<ProjectionColumn, { path: string }>

/** Where a row sits in the batch, for the errors that need to point at one of many. */
export interface RowPosition {
  index: number
  total: number
}

/**
 * Which row an error came from, when there is more than one to choose between.
 * A single-resource projection has no position worth reporting, so it says
 * nothing rather than "row 0".
 */
function inRow({ index, total }: RowPosition): string {
  return total > 1 ? ` in row ${index}` : ''
}

/** A year, a month, or a day, without a time. */
const DATE_ONLY = /^(\d{4})(?:-(\d\d)(?:-(\d\d))?)?$/

/** The `as: 'Date'` coercion; a value that is not a parseable date string becomes empty. */
function toJsDates(values: unknown[]): Date[] {
  return values.flatMap(value => {
    if (typeof value !== 'string') {
      return []
    }
    const day = DATE_ONLY.exec(value)
    const date =
      day === null ? new Date(value) : localMidnight(Number(day[1]), Number(day[2] ?? 1), Number(day[3] ?? 1))
    return Number.isNaN(date.getTime()) ? [] : [date]
  })
}

/**
 * The start of a day in the host's timezone, so `getDate()` and
 * `toLocaleDateString()` give the day as written. `new Date('1990-03-15')` is
 * midnight in UTC, which is March 14 in the Americas. A day the calendar lacks,
 * such as February 30, is an invalid Date.
 */
function localMidnight(year: number, month: number, day: number): Date {
  const date = new Date(2000, 0, 1)
  // setFullYear() reads the years 0 to 99 as written, where the constructor adds 1900.
  date.setFullYear(year, month - 1, day)
  return date.getMonth() === month - 1 && date.getDate() === day ? date : new Date(Number.NaN)
}

/** The string key `choices` looks up: primitives via String(), anything else never matches. */
function mapKey(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    ? String(value)
    : undefined
}

/** The `choices` lookup over a plain Record: own keys only; a miss becomes empty. */
function recordLookup(choices: Readonly<Record<string, unknown>>): (values: unknown[]) => unknown[] {
  return values =>
    values.flatMap(value => {
      const key = mapKey(value)
      return key !== undefined && Object.hasOwn(choices, key) ? [choices[key]] : []
    })
}

/** Looks up display rows by `code`. The first row wins; a missing row or field returns empty. */
function tableLookup(rows: readonly { code: string }[], pick: string | undefined): (values: unknown[]) => unknown[] {
  const byCode = new Map<string, { code: string }>()
  for (const row of rows) {
    if (!byCode.has(row.code)) {
      byCode.set(row.code, row)
    }
  }
  return values =>
    values.flatMap(value => {
      const key = mapKey(value)
      const row = key === undefined ? undefined : byCode.get(key)
      if (row === undefined) {
        return []
      }
      if (pick === undefined) {
        return [row]
      }
      const field = (row as Record<string, unknown>)[pick]
      return field === undefined ? [] : [field]
    })
}

/** The `enum` check: values outside the listed strings become empty. */
function enumLookup(allowed: readonly string[]): (values: unknown[]) => unknown[] {
  const members = new Set<unknown>(allowed)
  return values => values.filter(value => members.has(value))
}

/** The table form of `choices`; Array.isArray alone cannot exclude the Record form for the checker. */
function isTable(
  choices: Readonly<Record<string, unknown>> | readonly { code: string }[]
): choices is readonly { code: string }[] {
  return Array.isArray(choices)
}

/**
 * Resolve a column's `as`/`choices`/`enum` option into its values mapping;
 * undefined when it has none. The mapping holds a copy of the table, so a
 * change to the caller's object after the column is planned has no effect.
 */
function coercion(spec: PathColumn): ((values: unknown[]) => unknown[]) | undefined {
  if (spec.choices !== undefined) {
    return isTable(spec.choices)
      ? tableLookup(
          spec.choices.map(row => ({ ...row })),
          spec.pick
        )
      : recordLookup({ ...spec.choices })
  }
  if (spec.enum !== undefined) {
    return enumLookup(spec.enum)
  }
  if (spec.as === 'Date') {
    return toJsDates
  }
  if (typeof spec.as === 'function') {
    const as = spec.as
    return values => values.map(as)
  }
  return undefined
}

/** Checks conversion options for JavaScript callers and transpile-only code. */
function assertShaperOptions(name: string, spec: PathColumn): void {
  const shapers = [spec.as, spec.choices, spec.enum].filter(option => option !== undefined).length
  if (shapers > 1) {
    throw new FhirPathRuntimeError(
      `project(): column '${name}' declares more than one of 'as', 'choices', 'enum'; use one`
    )
  }
  if (spec.pick !== undefined && !Array.isArray(spec.choices)) {
    throw new FhirPathRuntimeError(
      `project(): column '${name}' has 'pick' without a table 'choices' (an array of { code, … } rows)`
    )
  }
  if (spec.pick !== undefined && Array.isArray(spec.choices) && spec.choices.length > 0) {
    const pick = spec.pick
    // A field no row carries is a typo, not a sparse table — fail at plan time.
    if (!spec.choices.some(row => Object.hasOwn(row as object, pick))) {
      throw new FhirPathRuntimeError(`project(): column '${name}' picks '${pick}', which no row of its table has`)
    }
  }
}

/**
 * Turns a path column's unwrapped values into the row's value. Options are
 * checked here, once per column. `at` locates the row for an error message.
 */
export function columnShaper(name: string, spec: PathColumn): (values: unknown[], at: RowPosition) => unknown {
  assertShaperOptions(name, spec)
  const applyAs = coercion(spec)
  const empty = 'default' in spec ? spec.default : undefined
  if (spec.collection === true) {
    return applyAs ?? (values => values)
  }
  return (values, at) => {
    // The scalar-column rule counts the expression's values, before any `as`
    // coercion or `choices` miss drops them. One row of a batch can be the only
    // one that breaks it, so the message says which — `%rowIndex` numbering,
    // the same the columns see.
    if (values.length > 1) {
      throw new FhirPathRuntimeError(
        `project(): column '${name}' yielded ${values.length} values${inRow(at)}; append first() or set collection: true`
      )
    }
    const coerced = applyAs === undefined ? values : applyAs(values)
    return coerced.length > 0 ? coerced[0] : empty
  }
}
