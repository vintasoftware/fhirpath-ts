import { GREGORIAN_UTC_YEAR_OFFSET, type Temporal } from './datetime.ts'

/**
 * Precision levels for comparison. Seconds and milliseconds are one level: the spec
 * treats the second field as a decimal, so `@T10:00:00` and `@T10:00:00.0` compare
 * as equal values rather than as a precision mismatch.
 */
const LEVELS = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const
type Level = (typeof LEVELS)[number]

/** The offsets, in minutes, that put a time without a timezone at its earliest and its latest moment. */
export const EARLIEST_OFFSET = 14 * 60
export const LATEST_OFFSET = -12 * 60

export type TemporalComparison = -1 | 0 | 1 | 'differentPrecision' | 'incompatible'

/**
 * Compare two temporal values per spec "Date/Time Equality" and "Comparison": equal at the shared precision but
 * with different precisions → 'differentPrecision' (empty for `=` and `<`); a time
 * never compares with a date/dateTime.
 *
 * A value with a timezone and one without compare only when every offset the second
 * could have gives the same answer. The spec leaves the default offset to the
 * implementation; Firely answers the same way, and the official suites expect `=`
 * between two such values five hours apart to be empty (testEquality23).
 */
export function compareTemporal(a: Temporal, b: Temporal): TemporalComparison {
  if ((a.kind === 'time') !== (b.kind === 'time')) {
    return 'incompatible'
  }
  const levelA = comparisonLevel(a)
  const levelB = comparisonLevel(b)
  const shared = Math.min(levelA, levelB)
  if (shared >= 3 && (a.timezoneOffsetMinutes === undefined) !== (b.timezoneOffsetMinutes === undefined)) {
    // The two extreme offsets decide it: every offset between them gives an answer between theirs.
    const order = orderAt(a, b, shared, EARLIEST_OFFSET)
    return order !== 0 && order === orderAt(a, b, shared, LATEST_OFFSET) ? order : 'differentPrecision'
  }
  const order = orderAt(a, b, shared, 0)
  return order === 0 && levelA !== levelB ? 'differentPrecision' : order
}

/** The order of two values at `level`, with one that has no timezone read at `offset`. */
function orderAt(a: Temporal, b: Temporal, level: number, offset: number): -1 | 0 | 1 {
  return Math.sign(rank(a, level, offset) - rank(b, level, offset)) as -1 | 0 | 1
}

/** Two values have the same key exactly when `compareTemporal` returns 0. */
export function temporalEqualityKey(value: Temporal): string {
  const level = comparisonLevel(value)
  const zoned = level >= 3 && value.timezoneOffsetMinutes !== undefined ? 'z' : ''
  return `${value.kind === 'time' ? 'T' : 'D'}${level}${zoned}:${rank(value, level, 0)}`
}

function comparisonLevel(value: Temporal): number {
  const precision = value.precision === 'millisecond' ? 'second' : value.precision
  return LEVELS.indexOf(precision as Level)
}

/**
 * Milliseconds on a common axis, truncated to `level`. Years are shifted by +400 to
 * dodge Date.UTC's 0-99 → 19xx mapping; the Gregorian calendar repeats exactly every
 * 400 years, so ordering and equality are unaffected.
 */
function rank(value: Temporal, level: number, offset: number): number {
  const year = (value.year ?? 1970) + GREGORIAN_UTC_YEAR_OFFSET
  const month = level >= 1 ? (value.month ?? 1) : 1
  const day = level >= 2 ? (value.day ?? 1) : 1
  const hour = level >= 3 ? (value.hour ?? 0) : 0
  let minute = level >= 4 ? (value.minute ?? 0) : 0
  let milliseconds = 0
  if (level >= 5) {
    const fraction = value.fraction === undefined ? 0 : Number.parseFloat(`0.${value.fraction}`)
    milliseconds = Math.round(((value.second ?? 0) + fraction) * 1000)
  }
  if (level >= 3) {
    minute -= value.timezoneOffsetMinutes ?? offset
  }
  return Date.UTC(year, month - 1, day, hour, minute, 0, milliseconds)
}
