/** Written `+00:00` or `-00:00` zero offsets, kept out of Temporal's public API. */
const zeroOffsets = new WeakMap<Temporal, string>()

export type TemporalKind = 'date' | 'dateTime' | 'time'

export type TemporalPrecision = 'year' | 'month' | 'day' | 'hour' | 'minute' | 'second' | 'millisecond'

/**
 * A Date, DateTime, or Time value with partial precision. Components beyond the
 * value's precision are undefined; comparison across precisions is decided by the
 * operators (spec "Equality" and "Comparison"), not here.
 */
export class Temporal {
  readonly kind: TemporalKind
  readonly year: number | undefined
  readonly month: number | undefined
  readonly day: number | undefined
  readonly hour: number | undefined
  readonly minute: number | undefined
  readonly second: number | undefined
  /** Fraction-of-second digits as written, e.g. `559` or `5591`; undefined when absent. */
  readonly fraction: string | undefined
  /** Offset in minutes; 0 for `Z`; undefined when the literal has no timezone. */
  readonly timezoneOffsetMinutes: number | undefined

  private constructor(fields: {
    kind: TemporalKind
    year?: number | undefined
    month?: number | undefined
    day?: number | undefined
    hour?: number | undefined
    minute?: number | undefined
    second?: number | undefined
    fraction?: string | undefined
    timezoneOffsetMinutes?: number | undefined
    zeroOffset?: string | undefined
  }) {
    this.kind = fields.kind
    this.year = fields.year
    this.month = fields.month
    this.day = fields.day
    this.hour = fields.hour
    this.minute = fields.minute
    this.second = fields.second
    this.fraction = fields.fraction
    this.timezoneOffsetMinutes = fields.timezoneOffsetMinutes
    if (fields.timezoneOffsetMinutes === 0 && fields.zeroOffset !== undefined) {
      zeroOffsets.set(this, fields.zeroOffset)
    }
  }

  /** Parse the text of a date literal (`2014-01`) or FHIR date value. */
  static parseDate(text: string): Temporal | undefined {
    const date = scanDate(text, 0, text.length)
    if (date === undefined) {
      return undefined
    }
    return Temporal.checked({ kind: 'date', year: date.year, month: date.month, day: date.day })
  }

  /** Parse the text of a dateTime literal (`2014-01-25T14:30:00Z`, `2014T`). */
  static parseDateTime(text: string): Temporal | undefined {
    const timeSeparator = text.indexOf('T')
    if (timeSeparator === -1) {
      const dateOnly = Temporal.parseDate(text)
      return dateOnly ? dateOnly.withKind('dateTime') : undefined
    }
    const date = scanDate(text, 0, timeSeparator)
    if (date === undefined) {
      return undefined
    }
    let end = text.length
    let timezoneOffsetMinutes: number | undefined
    let zeroOffset: string | undefined
    if (end > timeSeparator + 1 && text.charCodeAt(end - 1) === Z) {
      timezoneOffsetMinutes = 0
      end -= 1
    } else if (end - (timeSeparator + 1) >= 6 && isOffset(text, end - 6)) {
      const sign = text.charCodeAt(end - 6) === MINUS ? -1 : 1
      timezoneOffsetMinutes = sign * ((digits(text, end - 5, 2) as number) * 60 + (digits(text, end - 2, 2) as number))
      // Only a zero offset has more than one spelling; the text keeps the one the data holds.
      if (timezoneOffsetMinutes === 0) {
        zeroOffset = text.slice(end - 6, end)
      }
      end -= 6
    }
    let time: ScannedTime | undefined
    if (end > timeSeparator + 1) {
      time = scanTime(text, timeSeparator + 1, end)
      if (time === undefined) {
        return undefined
      }
    }
    return Temporal.checked({
      kind: 'dateTime',
      year: date.year,
      month: date.month,
      day: date.day,
      hour: time?.hour,
      minute: time?.minute,
      second: time?.second,
      fraction: time?.fraction,
      timezoneOffsetMinutes,
      zeroOffset,
    })
  }

  /** Parse the text of a time literal (`14:30:14.559`). Times have no timezone. */
  static parseTime(text: string): Temporal | undefined {
    const time = scanTime(text, 0, text.length)
    if (time === undefined) {
      return undefined
    }
    return Temporal.checked({
      kind: 'time',
      hour: time.hour,
      minute: time.minute,
      second: time.second,
      fraction: time.fraction,
    })
  }

  /** Build from components with the same range validation as parsing. */
  static fromFields(
    kind: TemporalKind,
    fields: {
      year?: number | undefined
      month?: number | undefined
      day?: number | undefined
      hour?: number | undefined
      minute?: number | undefined
      second?: number | undefined
      fraction?: string | undefined
      timezoneOffsetMinutes?: number | undefined
    }
  ): Temporal | undefined {
    return Temporal.build(kind, fields)
  }

  private static build(
    kind: TemporalKind,
    fields: {
      year?: number | undefined
      month?: number | undefined
      day?: number | undefined
      hour?: number | undefined
      minute?: number | undefined
      second?: number | undefined
      fraction?: string | undefined
      timezoneOffsetMinutes?: number | undefined
      zeroOffset?: string | undefined
    }
  ): Temporal | undefined {
    return Temporal.checked({ kind, ...fields })
  }

  /** A value from its fields, or undefined when a field is out of range (see `build`). */
  private static checked(fields: {
    kind: TemporalKind
    year?: number | undefined
    month?: number | undefined
    day?: number | undefined
    hour?: number | undefined
    minute?: number | undefined
    second?: number | undefined
    fraction?: string | undefined
    timezoneOffsetMinutes?: number | undefined
    zeroOffset?: string | undefined
  }): Temporal | undefined {
    if (!(
      inRange(fields.month, 1, 12) &&
      inRange(fields.day, 1, 31) &&
      inRange(fields.hour, 0, 23) &&
      inRange(fields.minute, 0, 59) &&
      inRange(fields.second, 0, 60)
    )) {
      return undefined
    }
    // @2019-02-29 is not a date; timezone offsets only exist within -12:00..+14:00.
    if (
      fields.day !== undefined &&
      fields.month !== undefined &&
      fields.year !== undefined &&
      fields.day > daysInMonth(fields.year, fields.month)
    ) {
      return undefined
    }
    if (fields.timezoneOffsetMinutes !== undefined && Math.abs(fields.timezoneOffsetMinutes) > 14 * 60) {
      return undefined
    }
    return new Temporal(fields)
  }

  get precision(): TemporalPrecision {
    if (this.fraction !== undefined) {
      return 'millisecond'
    }
    if (this.second !== undefined) {
      return 'second'
    }
    if (this.minute !== undefined) {
      return 'minute'
    }
    if (this.hour !== undefined) {
      return 'hour'
    }
    if (this.day !== undefined) {
      return 'day'
    }
    if (this.month !== undefined) {
      return 'month'
    }
    return 'year'
  }

  private withKind(kind: TemporalKind): Temporal {
    return new Temporal({
      kind,
      year: this.year,
      month: this.month,
      day: this.day,
      hour: this.hour,
      minute: this.minute,
      second: this.second,
      fraction: this.fraction,
      timezoneOffsetMinutes: this.timezoneOffsetMinutes,
      zeroOffset: zeroOffsets.get(this),
    })
  }

  toString(): string {
    let text = ''
    if (this.year !== undefined) {
      text += pad4(this.year)
      if (this.month !== undefined) {
        text += `-${pad2(this.month)}`
        if (this.day !== undefined) {
          text += `-${pad2(this.day)}`
        }
      }
    }
    if (this.kind === 'dateTime' && this.hour !== undefined) {
      text += 'T'
    }
    if (this.hour !== undefined) {
      text += pad2(this.hour)
      if (this.minute !== undefined) {
        text += `:${pad2(this.minute)}`
        if (this.second !== undefined) {
          text += `:${pad2(this.second)}`
          if (this.fraction !== undefined) {
            text += `.${this.fraction}`
          }
        }
      }
      if (this.timezoneOffsetMinutes !== undefined) {
        text +=
          (this.timezoneOffsetMinutes === 0 ? zeroOffsets.get(this) : undefined) ??
          formatTimezone(this.timezoneOffsetMinutes)
      }
    }
    return text
  }

  /** Literal form including the `@` (and `@T` for times); used when printing values. */
  toLiteralString(): string {
    return this.kind === 'time' ? `@T${this.toString()}` : `@${this.toString()}`
  }
}

/** Package-internal rebuild that preserves a parsed `+00:00`/`-00:00` zero offset when the offset stays zero. */
export function rebuildTemporal(
  base: Temporal,
  kind: TemporalKind,
  fields: {
    year?: number | undefined
    month?: number | undefined
    day?: number | undefined
    hour?: number | undefined
    minute?: number | undefined
    second?: number | undefined
    fraction?: string | undefined
    timezoneOffsetMinutes?: number | undefined
  }
): Temporal | undefined {
  const rebuilt = Temporal.fromFields(kind, fields)
  if (rebuilt !== undefined && rebuilt.timezoneOffsetMinutes === 0) {
    const written = zeroOffsets.get(base)
    if (written !== undefined) {
      zeroOffsets.set(rebuilt, written)
    }
  }
  return rebuilt
}

const DASH = 45
const COLON = 58
const DOT = 46
const PLUS = 43
const MINUS = 45
const Z = 90

/** The number written by `count` ASCII digits at `start`, or undefined when one is not a digit. */
function digits(text: string, start: number, count: number): number | undefined {
  let value = 0
  for (let index = start; index < start + count; index++) {
    const code = text.charCodeAt(index)
    if (!(code >= 48 && code <= 57)) {
      return undefined
    }
    value = value * 10 + (code - 48)
  }
  return value
}

/** `YYYY`, `YYYY-MM`, or `YYYY-MM-DD` filling `text` from `start` to `end`, the date pattern. */
function scanDate(
  text: string,
  start: number,
  end: number
): { year: number; month: number | undefined; day: number | undefined } | undefined {
  const length = end - start
  if (length !== 4 && length !== 7 && length !== 10) {
    return undefined
  }
  const year = digits(text, start, 4)
  if (year === undefined) {
    return undefined
  }
  let month: number | undefined
  let day: number | undefined
  if (length >= 7) {
    month = text.charCodeAt(start + 4) === DASH ? digits(text, start + 5, 2) : undefined
    if (month === undefined) {
      return undefined
    }
  }
  if (length === 10) {
    day = text.charCodeAt(start + 7) === DASH ? digits(text, start + 8, 2) : undefined
    if (day === undefined) {
      return undefined
    }
  }
  return { year, month, day }
}

interface ScannedTime {
  hour: number
  minute: number | undefined
  second: number | undefined
  /** Fraction-of-second digits as written. */
  fraction: string | undefined
}

/** `hh`, `hh:mm`, `hh:mm:ss`, or `hh:mm:ss.f+` filling `text` from `start` to `end`, the time pattern. */
function scanTime(text: string, start: number, end: number): ScannedTime | undefined {
  const length = end - start
  if (length !== 2 && length !== 5 && length !== 8 && length < 10) {
    return undefined
  }
  const hour = digits(text, start, 2)
  if (hour === undefined) {
    return undefined
  }
  let minute: number | undefined
  let second: number | undefined
  let fraction: string | undefined
  if (length >= 5) {
    minute = text.charCodeAt(start + 2) === COLON ? digits(text, start + 3, 2) : undefined
    if (minute === undefined) {
      return undefined
    }
  }
  if (length >= 8) {
    second = text.charCodeAt(start + 5) === COLON ? digits(text, start + 6, 2) : undefined
    if (second === undefined) {
      return undefined
    }
  }
  if (length >= 10) {
    if (text.charCodeAt(start + 8) !== DOT || digits(text, start + 9, length - 9) === undefined) {
      return undefined
    }
    fraction = text.slice(start + 9, end)
  }
  return { hour, minute, second, fraction }
}

/** Whether `±hh:mm` is written at `start`. */
function isOffset(text: string, start: number): boolean {
  const sign = text.charCodeAt(start)
  return (
    (sign === PLUS || sign === MINUS) &&
    digits(text, start + 1, 2) !== undefined &&
    text.charCodeAt(start + 3) === COLON &&
    digits(text, start + 4, 2) !== undefined
  )
}

/**
 * Offset added to a FHIRPath year before handing it to `Date.UTC`, which maps
 * years 0–99 to 1900–1999. Shifting by a whole multiple of 400 preserves the
 * proleptic Gregorian leap rule exactly while moving small years out of that
 * remapped range, so date math on years 1–99 stays correct.
 */
export const GREGORIAN_UTC_YEAR_OFFSET = 400

/** Days in a month (1-based), correct across the full FHIRPath year range. */
export function daysInMonth(year: number, month: number): number {
  // The common case, a whole month of a four-digit year, without building a Date.
  if (Number.isInteger(month) && month >= 1 && month <= 12 && Number.isInteger(year) && year >= 0 && year <= 9999) {
    return month === 2 ? (isLeapYear(year) ? 29 : 28) : (DAYS_IN_MONTH[month - 1] as number)
  }
  return new Date(Date.UTC(year + GREGORIAN_UTC_YEAR_OFFSET, month, 0)).getUTCDate()
}

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/** The proleptic Gregorian leap rule, which `Date.UTC` follows. */
function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function inRange(value: number | undefined, min: number, max: number): boolean {
  return value === undefined || (value >= min && value <= max)
}

function formatTimezone(offsetMinutes: number): string {
  if (offsetMinutes === 0) {
    return 'Z'
  }
  const sign = offsetMinutes < 0 ? '-' : '+'
  const absolute = Math.abs(offsetMinutes)
  return `${sign}${pad2(Math.floor(absolute / 60))}:${pad2(absolute % 60)}`
}

const pad2 = (value: number): string => String(value).padStart(2, '0')
const pad4 = (value: number): string => String(value).padStart(4, '0')
