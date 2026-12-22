import { FhirPathRuntimeError } from '../errors.ts'
import { Decimal } from './decimal.ts'
import { jsonValue } from './json-numbers.ts'
import { asNumeric } from './numeric.ts'
import { type QuantityValue, SYSTEM_QUANTITY, type TypedValue, typeLocalName } from './typed-value.ts'
import {
  baseEqualityKey,
  canonicalizeUnit,
  compareInBase,
  compareRational,
  convertUnitValue,
  isSpecialUnit,
  sameDimensions,
} from './ucum.ts'

/**
 * FHIR Quantity and its specializations coerce to System.Quantity for
 * comparison. The type layer reads this list through the generated metadata.
 */
export const FHIR_QUANTITY_TYPE_NAMES = [
  'Quantity',
  'Age',
  'Distance',
  'Duration',
  'Count',
  'SimpleQuantity',
  'MoneyQuantity',
] as const

const FHIR_QUANTITY_TYPES: ReadonlySet<string> = new Set(FHIR_QUANTITY_TYPE_NAMES)

/**
 * Calendar duration data used to build every lookup below. Years and months use
 * months; smaller units use seconds. Week-and-smaller UCUM forms are equal to
 * calendar values. Year and month UCUM forms are equivalent only.
 */
interface CalendarUnit {
  plural: string
  family: 'month' | 'second'
  factor: string
  /** Spec conversion factor in seconds (1 year = 365 days, 1 month = 30 days) for explicit toQuantity(). */
  seconds: string
  ucum: string
  exact: boolean
  /** FHIR's FHIRPath page maps a FHIR Quantity with this UCUM code to this keyword. */
  fhirMapped: boolean
}

const CALENDAR_UNITS: Readonly<Record<string, CalendarUnit>> = {
  year: {
    plural: 'years',
    family: 'month',
    factor: '12',
    seconds: '31536000',
    ucum: 'a',
    exact: false,
    fhirMapped: true,
  },
  month: {
    plural: 'months',
    family: 'month',
    factor: '1',
    seconds: '2592000',
    ucum: 'mo',
    exact: false,
    fhirMapped: true,
  },
  week: {
    plural: 'weeks',
    family: 'second',
    factor: '604800',
    seconds: '604800',
    ucum: 'wk',
    exact: true,
    fhirMapped: false,
  },
  day: {
    plural: 'days',
    family: 'second',
    factor: '86400',
    seconds: '86400',
    ucum: 'd',
    exact: true,
    fhirMapped: true,
  },
  hour: {
    plural: 'hours',
    family: 'second',
    factor: '3600',
    seconds: '3600',
    ucum: 'h',
    exact: true,
    fhirMapped: true,
  },
  minute: {
    plural: 'minutes',
    family: 'second',
    factor: '60',
    seconds: '60',
    ucum: 'min',
    exact: true,
    fhirMapped: true,
  },
  second: {
    plural: 'seconds',
    family: 'second',
    factor: '1',
    seconds: '1',
    ucum: 's',
    exact: true,
    fhirMapped: true,
  },
  millisecond: {
    plural: 'milliseconds',
    family: 'second',
    factor: '0.001',
    seconds: '0.001',
    ucum: 'ms',
    exact: true,
    fhirMapped: false,
  },
}

const CALENDAR_UNIT_ENTRIES = Object.entries(CALENDAR_UNITS)

/** Calendar duration words, singular and plural, usable in quantity literals such as `4 days` (spec "Time-valued Quantities"). */
export const CALENDAR_DURATION_UNITS: ReadonlySet<string> = new Set(
  CALENDAR_UNIT_ENTRIES.flatMap(([singular, unit]) => [singular, unit.plural])
)

/** Plural keyword → singular (`years` → `year`). */
const SINGULAR_CALENDAR_UNITS: Readonly<Record<string, string>> = Object.fromEntries(
  CALENDAR_UNIT_ENTRIES.map(([singular, unit]) => [unit.plural, singular])
)

/** Year/month family, factor in months. */
const MONTH_FAMILY: Readonly<Record<string, string>> = Object.fromEntries(
  CALENDAR_UNIT_ENTRIES.filter(([, unit]) => unit.family === 'month').map(([singular, unit]) => [singular, unit.factor])
)

/** Calendar words that equal their UCUM twin (week and below). */
const CALENDAR_TO_UCUM_EXACT: Readonly<Record<string, string>> = Object.fromEntries(
  CALENDAR_UNIT_ENTRIES.filter(([, unit]) => unit.exact).map(([singular, unit]) => [singular, unit.ucum])
)

/** UCUM time codes that do not align with calendar durations in `+` / `-` (`a`, `mo`). */
const INEXACT_UCUM_TIME: ReadonlySet<string> = new Set(
  CALENDAR_UNIT_ENTRIES.filter(([, unit]) => !unit.exact).map(([, unit]) => unit.ucum)
)

/** Every calendar word to its UCUM twin (equivalence-only for year/month). */
const CALENDAR_TO_UCUM_LOOSE: Readonly<Record<string, string>> = Object.fromEntries(
  CALENDAR_UNIT_ENTRIES.map(([singular, unit]) => [singular, unit.ucum])
)

/**
 * The UCUM time codes a FHIR Quantity converts to calendar duration keywords
 * with (FHIR fhirpath page, "Use of FHIR Quantity", R4 and R5): a Duration of
 * 1 'a' behaves as `1 year`. The page maps a, mo, d, h, min, and s; `wk` and
 * `ms` stay UCUM units.
 */
const UCUM_TIME_TO_CALENDAR: Readonly<Record<string, string>> = Object.fromEntries(
  CALENDAR_UNIT_ENTRIES.filter(([, unit]) => unit.fhirMapped).map(([singular, unit]) => [unit.ucum, singular])
)

const UCUM_SYSTEM = 'http://unitsofmeasure.org'

/** True for FHIR Quantity and its specializations (`Age`, `SimpleQuantity`, ...), by local name. */
export function isFhirQuantityType(localName: string): boolean {
  return FHIR_QUANTITY_TYPES.has(localName)
}

function isFhirQuantity(item: TypedValue): boolean {
  return item.type.startsWith('FHIR.') && FHIR_QUANTITY_TYPES.has(typeLocalName(item.type))
}

/**
 * True for a FHIR Quantity with a comparator. FHIR marks `comparator` as a
 * modifier: `<5 'mg'` is an amount below 5 mg, which no System.Quantity holds,
 * so `coerceQuantity` refuses it. Membership asks this of every item, so the
 * cheap property test runs before the type test.
 */
export function hasComparator(item: TypedValue): boolean {
  const raw = item.value as { comparator?: unknown } | null
  return typeof raw === 'object' && raw !== null && raw.comparator !== undefined && isFhirQuantity(item)
}

/**
 * A System.Quantity as FHIR Quantity JSON with a UCUM code. A calendar duration
 * keeps its word as the unit and takes its UCUM twin as the code, so
 * `coerceQuantity` reads it back as the same duration.
 */
export function toFhirQuantity(quantity: QuantityValue): { value: number; unit: string; system: string; code: string } {
  return {
    value: quantity.value.toNumber(),
    unit: quantity.unit,
    system: UCUM_SYSTEM,
    code: asUcum(quantity).unit,
  }
}

/**
 * Read a TypedValue as a quantity: System.Quantity directly, FHIR Quantity
 * objects by value+code/unit. Throws for a FHIR Quantity with a comparator
 * (`hasComparator`), whatever its system.
 */
export function coerceQuantity(item: TypedValue): QuantityValue | undefined {
  if (item.type === SYSTEM_QUANTITY) {
    return item.value as QuantityValue
  }
  if (!isFhirQuantity(item)) {
    return undefined
  }
  const raw = item.value as { value?: unknown; code?: unknown; unit?: unknown; system?: unknown; comparator?: unknown }
  if (typeof raw !== 'object' || raw === null || typeof raw.value !== 'number') {
    return undefined
  }
  const written = jsonValue(raw, 'value')
  const value = written instanceof Decimal ? written : Decimal.fromNumber(raw.value)
  if (!value) {
    return undefined
  }
  if (raw.comparator !== undefined) {
    throw new FhirPathRuntimeError(`Cannot use a ${item.type} that has a comparator as a quantity`)
  }
  if (raw.code !== undefined && typeof raw.code !== 'string') {
    return undefined
  }
  if (raw.system === UCUM_SYSTEM && typeof raw.code === 'string' && UCUM_TIME_TO_CALENDAR[raw.code] !== undefined) {
    return { value, unit: UCUM_TIME_TO_CALENDAR[raw.code] as string, calendar: true }
  }
  const unit = typeof raw.code === 'string' ? raw.code : typeof raw.unit === 'string' ? raw.unit : '1'
  return { value, unit, calendar: false }
}

/** A quantity as-is, or a number implicitly converted to a unity quantity (spec "Conversion"). */
export function promoteQuantity(item: TypedValue): QuantityValue | undefined {
  const coerced = coerceQuantity(item)
  if (coerced) {
    return coerced
  }
  const numeric = asNumeric(item)
  return numeric === undefined ? undefined : { value: numeric.value, unit: '1', calendar: false }
}

/**
 * Coerce a pair of operands for quantity operations. Integers, Longs, and
 * Decimals implicitly convert to unity quantities (spec "Conversion") when the other
 * side is a quantity: `9 = 9 '1'` and `2 * 4 'kg'` both work.
 */
export function coerceQuantityPair(a: TypedValue, b: TypedValue): [QuantityValue, QuantityValue] | undefined {
  const quantityA = coerceQuantity(a)
  const quantityB = coerceQuantity(b)
  if (quantityA && quantityB) {
    return [quantityA, quantityB]
  }
  if (quantityA) {
    const numeric = asNumeric(b)
    return numeric ? [quantityA, { value: numeric.value, unit: '1', calendar: false }] : undefined
  }
  if (quantityB) {
    const numeric = asNumeric(a)
    return numeric ? [{ value: numeric.value, unit: '1', calendar: false }, quantityB] : undefined
  }
  return undefined
}

/** `4 days` and `1 day` use the same unit; plurals normalize to the singular word. */
export function normalizeCalendarUnit(unit: string): string {
  return SINGULAR_CALENDAR_UNITS[unit] ?? unit
}

function calendarFamily(unit: string): { family: 'month' | 'second'; factor: Decimal; seconds: Decimal } | undefined {
  const entry = CALENDAR_UNITS[normalizeCalendarUnit(unit)]
  if (entry === undefined) {
    /* v8 ignore next 2 -- the lexer only produces the units above */
    return undefined
  }
  return {
    family: entry.family,
    factor: Decimal.fromString(entry.factor) as Decimal,
    seconds: Decimal.fromString(entry.seconds) as Decimal,
  }
}

/**
 * Compare two quantities. Undefined when the units are not comparable: different
 * dimensions, opaque units with different spellings, or calendar words above
 * seconds against UCUM time units (those are only equivalent, spec "Quantity Equality").
 */
export function compareQuantities(a: QuantityValue, b: QuantityValue): -1 | 0 | 1 | undefined {
  if (a.calendar && b.calendar) {
    const familyA = calendarFamily(a.unit)
    const familyB = calendarFamily(b.unit)
    if (!(familyA && familyB) || familyA.family !== familyB.family) {
      return undefined
    }
    return a.value.multiply(familyA.factor).compare(b.value.multiply(familyB.factor))
  }
  if (a.calendar || b.calendar) {
    const [calendar, ucum] = a.calendar ? [a, b] : [b, a]
    const exactTwin = CALENDAR_TO_UCUM_EXACT[normalizeCalendarUnit(calendar.unit)]
    if (exactTwin === undefined) {
      return undefined
    }
    const comparison = compareUcum({ ...calendar, unit: exactTwin, calendar: false }, ucum)
    return comparison === undefined ? undefined : a.calendar ? comparison : (-comparison as -1 | 0 | 1)
  }
  return compareUcum(a, b)
}

/**
 * Two quantities have the same key exactly when `compareQuantities` returns 0.
 * Calendar years and months compare only with each other; smaller calendar words
 * take their UCUM twin's key, as the comparison does.
 */
export function quantityEqualityKey(quantity: QuantityValue): string {
  if (quantity.calendar) {
    const singular = normalizeCalendarUnit(quantity.unit)
    const months = MONTH_FAMILY[singular]
    if (months !== undefined) {
      return `M${decimalKey(quantity.value.multiply(Decimal.fromString(months) as Decimal))}`
    }
    // Every calendar word below a month has an exact twin.
    const twin = CALENDAR_TO_UCUM_EXACT[singular] as string
    return quantityEqualityKey({ value: quantity.value, unit: twin, calendar: false })
  }
  const canonical = canonicalizeUnit(quantity.unit)
  if (canonical === undefined) {
    // An opaque unit compares only with the same spelling.
    return `O${quantity.unit}|${decimalKey(quantity.value)}`
  }
  const dimensions = Object.entries(canonical.dimensions)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([dimension, exponent]) => `${dimension}${exponent}`)
    .join('.')
  return `U${dimensions}|${baseEqualityKey(quantity.value, canonical)}`
}

function decimalKey(value: Decimal): string {
  const trimmed = value.trimTrailingZeros()
  return `${trimmed.digits}e${trimmed.scale}`
}

function compareUcum(a: QuantityValue, b: QuantityValue): -1 | 0 | 1 | undefined {
  if (a.unit === b.unit) {
    return a.value.compare(b.value)
  }
  const canonicalA = canonicalizeUnit(a.unit)
  const canonicalB = canonicalizeUnit(b.unit)
  if (!(canonicalA && canonicalB && sameDimensions(canonicalA, canonicalB))) {
    return undefined
  }
  return compareInBase(a.value, canonicalA, b.value, canonicalB)
}

/**
 * Equivalence (spec "Quantity Equivalence"): calendar durations match their UCUM
 * twins (`1 year ~ 1 'a'`); quantities with different commensurable units are
 * converted to the least granular unit and compared with decimal equivalence
 * (trailing zeroes ignored in determining precision).
 */
export function quantitiesEquivalent(a: QuantityValue, b: QuantityValue): boolean {
  const ucumA = asUcum(a)
  const ucumB = asUcum(b)
  if (ucumA.unit === ucumB.unit) {
    return ucumA.value.equivalent(ucumB.value)
  }
  const canonicalA = canonicalizeUnit(ucumA.unit)
  const canonicalB = canonicalizeUnit(ucumB.unit)
  if (!(canonicalA && canonicalB && sameDimensions(canonicalA, canonicalB))) {
    return false
  }
  const factorOrder = compareRational(canonicalA.factor, canonicalB.factor)
  if (factorOrder === 0) {
    if (canonicalA.offset === undefined && canonicalB.offset === undefined) {
      return ucumA.value.equivalent(ucumB.value)
    }
    const scaleA = ucumA.value.trimTrailingZeros().scale
    const scaleB = ucumB.value.trimTrailingZeros().scale
    const scale = Math.min(scaleA, scaleB)
    // Both units have the same step size; convert the higher-precision operand
    // into the lower-precision operand's unit so the less-precise value keeps
    // its original rounding bin without offset drift (.15 / .67), and break
    // equal-precision ties symmetrically by converting into the offset unit.
    const keepA = scaleA < scaleB || (scaleA === scaleB && canonicalA.offset !== undefined)
    const [valueA, valueB] = keepA
      ? [ucumA.value, convertUnitValue(ucumB.value, canonicalB, canonicalA)]
      : [convertUnitValue(ucumA.value, canonicalA, canonicalB), ucumB.value]
    return valueA.round(scale).equals(valueB.round(scale))
  }
  const [valueA, valueB] =
    factorOrder > 0
      ? [ucumA.value, convertUnitValue(ucumB.value, canonicalB, canonicalA)]
      : [convertUnitValue(ucumA.value, canonicalA, canonicalB), ucumB.value]
  return valueA.equivalent(valueB)
}

/**
 * The calendar word for a calendar duration's value, singular only for 1 and
 * -1: `1 day`, `-1 day`, `4 days`. `toString()` prints every duration with it:
 * one from a UCUM time code has no word of its own. A result computed from
 * another value takes it too (`withCalendarWord`).
 */
export function calendarWordFor(quantity: QuantityValue): string {
  const singular = normalizeCalendarUnit(quantity.unit)
  const unit = CALENDAR_UNITS[singular]
  /* v8 ignore next 3 -- coerceQuantity only produces calendar words */
  if (unit === undefined) {
    return quantity.unit
  }
  return quantity.value.abs().equals(new Decimal(1n, 0)) ? singular : unit.plural
}

/**
 * A quantity a computation produced, with the calendar word for its new value
 * (`1 day + 1 day` is `2 days`, `1 year / 2` is `0.5 years`). A UCUM quantity
 * passes through.
 */
export function withCalendarWord(quantity: QuantityValue): QuantityValue {
  return quantity.calendar ? { ...quantity, unit: calendarWordFor(quantity) } : quantity
}

/** `a + b`, or `a - b` for a negative `sign`, in the more granular unit; undefined when the units do not align. */
export function addQuantities(a: QuantityValue, b: QuantityValue, sign: 1 | -1 = 1): QuantityValue | undefined {
  const aligned = alignQuantities(a, b)
  if (!aligned) {
    return undefined
  }
  const value = sign === 1 ? aligned.left.add(aligned.right) : aligned.left.subtract(aligned.right)
  return withCalendarWord({ value, unit: aligned.unit, calendar: aligned.calendar })
}

function asUcum(quantity: QuantityValue): QuantityValue {
  if (!quantity.calendar) {
    return quantity
  }
  const twin = CALENDAR_TO_UCUM_LOOSE[normalizeCalendarUnit(quantity.unit)]
  /* v8 ignore next 3 -- every calendar word has a loose twin */
  if (twin === undefined) {
    return quantity
  }
  return { ...quantity, unit: twin, calendar: false }
}

/** True for `year`/`days`/... — never for UCUM codes like `wk` or `mo`. */
function isCalendarWord(unit: string): boolean {
  return CALENDAR_UNITS[normalizeCalendarUnit(unit)] !== undefined
}

/**
 * Convert to another unit. UCUM↔UCUM converts through base dimensions; calendar
 * words convert within their family (`12 months` → `1 year`, `1 week` → `7 days`)
 * and across year/month ↔ day/time via the spec conversion table (1 year = 365 days,
 * 1 month = 30 days), and week-and-below calendar words cross into UCUM through
 * their exact twins (`1 'wk'` → `7 days`). Calendar year/month never convert
 * directly to UCUM units. Undefined when no conversion exists.
 */
export function convertQuantity(quantity: QuantityValue, targetUnit: string): QuantityValue | undefined {
  if (quantity.unit === targetUnit && !quantity.calendar === !isCalendarWord(targetUnit)) {
    return quantity
  }
  const targetIsCalendar = isCalendarWord(targetUnit)
  if (quantity.calendar || targetIsCalendar) {
    return convertCalendar(quantity, targetUnit, targetIsCalendar)
  }
  const source = canonicalizeUnit(quantity.unit)
  const target = canonicalizeUnit(targetUnit)
  if (!(source && target && sameDimensions(source, target))) {
    return undefined
  }
  return { value: convertUnitValue(quantity.value, source, target), unit: targetUnit, calendar: false }
}

function convertCalendar(
  quantity: QuantityValue,
  targetUnit: string,
  targetIsCalendar: boolean
): QuantityValue | undefined {
  const sourceFamily = quantity.calendar ? calendarFamily(quantity.unit) : undefined
  const targetFamily = targetIsCalendar ? calendarFamily(normalizeCalendarUnit(targetUnit)) : undefined
  if (quantity.calendar && targetIsCalendar) {
    if (!(sourceFamily && targetFamily)) {
      /* v8 ignore next 2 -- both sides are calendar words */
      return undefined
    }
    const [sourceFactor, targetFactor] =
      sourceFamily.family === targetFamily.family
        ? [sourceFamily.factor, targetFamily.factor]
        : [sourceFamily.seconds, targetFamily.seconds]
    const converted = quantity.value.multiply(sourceFactor).divide(targetFactor)
    return converted === undefined ? undefined : { value: converted, unit: targetUnit, calendar: true }
  }
  if (quantity.calendar) {
    // Calendar → UCUM: only week-and-below are definite; year/month stay calendar-only.
    if (sourceFamily?.family !== 'second') {
      return undefined
    }
    const twin = CALENDAR_TO_UCUM_EXACT[normalizeCalendarUnit(quantity.unit)] as string
    return convertQuantity({ value: quantity.value, unit: twin, calendar: false }, targetUnit)
  }
  // UCUM → calendar word: cross through seconds; year/month targets are indefinite.
  if (targetFamily?.family !== 'second') {
    return undefined
  }
  const source = canonicalizeUnit(quantity.unit)
  const secondsPerTarget = canonicalizeUnit(
    CALENDAR_TO_UCUM_EXACT[normalizeCalendarUnit(targetUnit)] as string
  ) as NonNullable<ReturnType<typeof canonicalizeUnit>>
  if (!(source && sameDimensions(source, secondsPerTarget))) {
    return undefined
  }
  return { value: convertUnitValue(quantity.value, source, secondsPerTarget), unit: targetUnit, calendar: true }
}

/**
 * Bring two quantities to a shared unit for + and -; the spec picks the more
 * granular (smaller) unit of the two. Undefined when they cannot be converted,
 * or when either has a UCUM special unit, whose values do not add.
 */
export function alignQuantities(
  a: QuantityValue,
  b: QuantityValue
): { left: Decimal; right: Decimal; unit: string; calendar: boolean } | undefined {
  if (isSpecialUnit(a.unit) || isSpecialUnit(b.unit)) {
    return undefined
  }
  if (a.unit === b.unit && a.calendar === b.calendar) {
    return { left: a.value, right: b.value, unit: a.unit, calendar: a.calendar }
  }
  if (a.calendar && b.calendar) {
    const familyA = calendarFamily(a.unit)
    const familyB = calendarFamily(b.unit)
    if (!(familyA && familyB) || familyA.family !== familyB.family) {
      return undefined
    }
    const smaller = familyA.factor.compare(familyB.factor) <= 0 ? a : b
    const factor = calendarFamily(smaller.unit)?.factor as Decimal
    return {
      left: a.value.multiply(familyA.factor).divide(factor) as Decimal,
      right: b.value.multiply(familyB.factor).divide(factor) as Decimal,
      unit: normalizeCalendarUnit(smaller.unit),
      calendar: true,
    }
  }
  if (a.calendar || b.calendar) {
    // Spec "+ (addition)": quantity addition with month or year units requires explicit conversion.
    const ucum = a.calendar ? b : a
    if (INEXACT_UCUM_TIME.has(ucum.unit)) {
      return undefined
    }
    const exactA = a.calendar ? CALENDAR_TO_UCUM_EXACT[normalizeCalendarUnit(a.unit)] : a.unit
    const exactB = b.calendar ? CALENDAR_TO_UCUM_EXACT[normalizeCalendarUnit(b.unit)] : b.unit
    if (exactA === undefined || exactB === undefined) {
      return undefined
    }
    return alignQuantities(
      { value: a.value, unit: exactA, calendar: false },
      { value: b.value, unit: exactB, calendar: false }
    )
  }
  const canonicalA = canonicalizeUnit(a.unit)
  const canonicalB = canonicalizeUnit(b.unit)
  if (!(canonicalA && canonicalB && sameDimensions(canonicalA, canonicalB))) {
    return undefined
  }
  const order = compareRational(canonicalA.factor, canonicalB.factor)
  // The spec picks the more granular unit; on a tie an annotated or named unit says more than `1`.
  const targetUnit = order < 0 || (order === 0 && a.unit !== '1') ? a.unit : b.unit
  const left = convertQuantity(a, targetUnit)
  const right = convertQuantity(b, targetUnit)
  /* v8 ignore next 3 -- both conversions share the dimensions checked above */
  if (!(left && right)) {
    return undefined
  }
  return { left: left.value, right: right.value, unit: targetUnit, calendar: false }
}

/** Compose the result unit of quantity multiplication or division. */
export function composeUnits(operator: '*' | '/', a: string, b: string): string {
  if (operator === '*') {
    if (a === '1') {
      return b
    }
    return b === '1' ? a : `${a}.${b}`
  }
  if (a === b) {
    return '1'
  }
  return b === '1' ? a : `${a}/${b}`
}

const QUANTITY_STRING = /^([+-]?\d+(?:\.\d+)?)\s*(?:'([^']+)'|([a-zA-Z]+))?$/

/** Parses a FHIRPath quantity string (`"5 'mg'"`, `"4 days"`, `"1.5"`), or returns undefined. */
export function stringToQuantity(text: string): QuantityValue | undefined {
  const match = QUANTITY_STRING.exec(text.trim())
  if (!match) {
    return undefined
  }
  const [, number, ucumUnit, wordUnit] = match
  const value = Decimal.fromString(number as string)
  /* v8 ignore next 3 -- the regex guarantees a parseable number */
  if (!value) {
    return undefined
  }
  if (ucumUnit !== undefined) {
    return { value, unit: ucumUnit, calendar: false }
  }
  if (wordUnit !== undefined) {
    return CALENDAR_DURATION_UNITS.has(wordUnit) ? { value, unit: wordUnit, calendar: true } : undefined
  }
  return { value, unit: '1', calendar: false }
}
