import { GREGORIAN_UTC_YEAR_OFFSET, type Temporal } from './datetime.ts'

/**
 * Precision levels for comparison. Seconds and milliseconds are one level: the spec
 * treats the second field as a decimal, so `@T10:00:00` and `@T10:00:00.0` compare
 * as equal values rather than as a precision mismatch.
 */
const LEVELS = ['year', 'month', 'day', 'hour', 'minute', 'second'] as const
type Level = (typeof LEVELS)[number]

/** The offsets a local time can have, +14:00 to -12:00, as `lowBoundary()` and `highBoundary()` read them. */
const MAX_AHEAD_OF_UTC_MS = 14 * 3_600_000
const MAX_BEHIND_UTC_MS = 12 * 3_600_000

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
  const rankA = rank(a, shared)
  const rankB = rank(b, shared)
  if (shared >= 3 && (a.timezoneOffsetMinutes === undefined) !== (b.timezoneOffsetMinutes === undefined)) {
    // How far A is after B when the one without a timezone is read at its earliest and its latest in UTC.
    const [least, most] =
      b.timezoneOffsetMinutes === undefined
        ? [rankA - rankB - MAX_BEHIND_UTC_MS, rankA - rankB + MAX_AHEAD_OF_UTC_MS]
        : [rankA - rankB - MAX_AHEAD_OF_UTC_MS, rankA - rankB + MAX_BEHIND_UTC_MS]
    return least > 0 ? 1 : most < 0 ? -1 : 'differentPrecision'
  }
  if (rankA < rankB) {
    return -1
  }
  if (rankA > rankB) {
    return 1
  }
  return levelA === levelB ? 0 : 'differentPrecision'
}

/** Two values have the same key exactly when `compareTemporal` returns 0. */
export function temporalEqualityKey(value: Temporal): string {
  const level = comparisonLevel(value)
  const zoned = level >= 3 && value.timezoneOffsetMinutes !== undefined ? 'z' : ''
  return `${value.kind === 'time' ? 'T' : 'D'}${level}${zoned}:${rank(value, level)}`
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
function rank(value: Temporal, level: number): number {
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
  if (level >= 3 && value.timezoneOffsetMinutes !== undefined) {
    minute -= value.timezoneOffsetMinutes
  }
  return Date.UTC(year, month - 1, day, hour, minute, 0, milliseconds)
}
