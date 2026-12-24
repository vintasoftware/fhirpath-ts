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
  usesUnitAtom,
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
  readonly plural: string
  readonly family: 'month' | 'second'
  readonly factor: Decimal
  /** Spec conversion factor in seconds: 1 year = 365 days, 1 month = 30 days. */
  readonly seconds: Decimal
  readonly ucum: string
  /** A FHIR Quantity with this UCUM code reads as this keyword (`UCUM_TIME_TO_CALENDAR`). */
  readonly fhirMapped: boolean
}

function calendarUnit(
  plural: string,
  family: 'month' | 'second',
  factor: string,
  ucum: string,
  fhirMapped: boolean,
  seconds = factor
): CalendarUnit {
  return {
    plural,
    family,
    factor: Decimal.fromString(factor) as Decimal,
    seconds: Decimal.fromString(seconds) as Decimal,
    ucum,
    fhirMapped,
  }
}

const DECIMAL_ONE = new Decimal(1n, 0)

const CALENDAR_UNITS: Readonly<Record<string, CalendarUnit>> = {
  year: calendarUnit('years', 'month', '12', 'a', true, '31536000'),
  month: calendarUnit('months', 'month', '1', 'mo', true, '2592000'),
  week: calendarUnit('weeks', 'second', '604800', 'wk', true),
  day: calendarUnit('days', 'second', '86400', 'd', true),
  hour: calendarUnit('hours', 'second', '3600', 'h', true),
  minute: calendarUnit('minutes', 'second', '60', 'min', true),
  second: calendarUnit('seconds', 'second', '1', 's', true),
  millisecond: calendarUnit('milliseconds', 'second', '0.001', 'ms', false),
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

const CALENDAR_UNIT_BY_UCUM: ReadonlyMap<string, CalendarUnit> = new Map(
  CALENDAR_UNIT_ENTRIES.map(([, unit]) => [unit.ucum, unit])
)

/** UCUM time codes that do not align with calendar durations in `+` / `-` (`a`, `mo`). */
const INEXACT_UCUM_TIME: ReadonlySet<string> = new Set(
  CALENDAR_UNIT_ENTRIES.filter(([, unit]) => unit.family === 'month').map(([, unit]) => unit.ucum)
)

/**
 * The UCUM time codes a FHIR Quantity converts to calendar duration keywords
 * with (FHIR fhirpath page, "Use of FHIR Quantity", R4 and R5): a Duration of
 * 1 'a' behaves as `1 year`. The page maps a, mo, d, h, min, and s. `wk` is
 * mapped too, because FHIRPath defines `1 week = 1 'wk'`: without it, an age of
 * 30 'wk' would not compare with `2 years`. `ms` stays a UCUM unit.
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
    return { value, unit: UCUM_TIME_TO_CALENDAR[raw.code] as string, calendar: true, fromUcum: true }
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

/** The unit of `year`/`days`/...; undefined for UCUM codes such as `wk` or `mo`. */
function calendarUnitOf(unit: string): CalendarUnit | undefined {
  return CALENDAR_UNITS[normalizeCalendarUnit(unit)]
}

/**
 * Compare two quantities. Undefined when the units are not comparable: different
 * dimensions, opaque units with different spellings, or a calendar year or month
 * against a UCUM time unit (those are only equivalent, spec "Quantity Equality"),
 * unless the year or month was read from a FHIR Quantity's UCUM code.
 *
 * Years and months compare with smaller calendar units by the spec's factors, so
 * `=` is not transitive here: `1 year` equals `365 days` and `12 months`, and
 * `12 months` equals `360 days` (spec "Quantity Equality" says so).
 */
export function compareQuantities(a: QuantityValue, b: QuantityValue): -1 | 0 | 1 | undefined {
  if (a.calendar && b.calendar) {
    const unitA = calendarUnitOf(a.unit)
    const unitB = calendarUnitOf(b.unit)
    /* v8 ignore next 3 -- every calendar quantity has a calendar word */
    if (!(unitA && unitB)) {
      return undefined
    }
    const factor = unitA.family === unitB.family ? 'factor' : 'seconds'
    return a.value.multiply(unitA[factor]).compare(b.value.multiply(unitB[factor]))
  }
  if (a.calendar || b.calendar) {
    const [calendar, ucum] = a.calendar ? [a, b] : [b, a]
    const unit = calendarUnitOf(calendar.unit)
    if (unit === undefined || (unit.family === 'month' && calendar.fromUcum !== true)) {
      return undefined
    }
    const comparison = compareUcum({ ...calendar, unit: unit.ucum, calendar: false }, ucum)
    return comparison === undefined ? undefined : a.calendar ? comparison : (-comparison as -1 | 0 | 1)
  }
  return compareUcum(a, b)
}

/**
 * Text keys that decide `=`: a value equals another exactly when one of its
 * `matches` is among the other's `own` keys.
 */
export interface EqualityKeys {
  readonly own: readonly string[]
  readonly matches: readonly string[]
}

/** How `ucumEqualityKey` starts for a unit of time. */
const UCUM_TIME_KEY = 'Us1|'

/**
 * Keys for `compareQuantities` returning 0. One key would do if `=` were
 * transitive, but `1 year` equals `12 months` and `365 days`, which differ. So
 * each way that two durations compare has a key of its own:
 *
 * - `M`: a year or month against another, in months;
 * - `S` and `D`: a year or month against a smaller calendar unit, in seconds;
 * - `T` and `X`: a year or month read from a UCUM code against a UCUM time unit;
 * - the UCUM key: every other pair. Smaller calendar units use it too, because
 *   each equals its UCUM twin.
 */
export function quantityEqualityKeys(quantity: QuantityValue): EqualityKeys {
  const ucum = ucumEqualityKey(asUcum(quantity))
  if (!quantity.calendar) {
    return ucum.startsWith(UCUM_TIME_KEY)
      ? { own: [ucum, `X${ucum}`], matches: [ucum, `T${ucum}`] }
      : { own: [ucum], matches: [ucum] }
  }
  const unit = calendarUnitOf(quantity.unit) as CalendarUnit
  const seconds = decimalKey(quantity.value.multiply(unit.seconds))
  if (unit.family === 'second') {
    return { own: [ucum, `D${seconds}`], matches: [ucum, `S${seconds}`] }
  }
  const months = `M${decimalKey(quantity.value.multiply(unit.factor))}`
  return quantity.fromUcum === true
    ? { own: [months, `S${seconds}`, `T${ucum}`], matches: [months, `D${seconds}`, `X${ucum}`] }
    : { own: [months, `S${seconds}`], matches: [months, `D${seconds}`] }
}

function ucumEqualityKey({ value, unit }: QuantityValue): string {
  const canonical = canonicalizeUnit(unit)
  if (canonical === undefined) {
    // An opaque unit compares only with the same spelling.
    return `O${unit}|${decimalKey(value)}`
  }
  const dimensions = Object.entries(canonical.dimensions)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([dimension, exponent]) => `${dimension}${exponent}`)
    .join('.')
  return `U${dimensions}|${baseEqualityKey(value, canonical)}`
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
  if (a.calendar && b.calendar) {
    const unitA = calendarUnitOf(a.unit) as CalendarUnit
    const unitB = calendarUnitOf(b.unit) as CalendarUnit
    if (unitA.family !== unitB.family) {
      // As `=` compares them: 100.5 years are 36682.5 days, by the calendar's 365 days and not UCUM's 365.25.
      const [larger, smaller, largerUnit, smallerUnit] =
        unitA.family === 'month' ? [a, b, unitA, unitB] : [b, a, unitB, unitA]
      const converted = smaller.value.multiply(smallerUnit.seconds).divide(largerUnit.seconds) as Decimal
      return larger.value.equivalent(converted)
    }
  }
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
  return quantity.value.abs().equals(DECIMAL_ONE) ? singular : unit.plural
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
  const unit = calendarUnitOf(quantity.unit)
  /* v8 ignore next 3 -- every calendar word has a loose twin */
  if (unit === undefined) {
    return quantity
  }
  return { ...quantity, unit: unit.ucum, calendar: false }
}

/**
 * Convert to another unit. UCUM to UCUM converts through base dimensions.
 * Calendar words convert by the spec's table: within a family (`12 months` →
 * `1 year`), or through days between the families (1 year = 365 days, 1 month
 * = 30 days). Undefined when no conversion exists.
 *
 * Between a calendar word and a UCUM unit, the spec converts within the
 * source's own system and then swaps the unit for its twin ("Time-valued unit
 * conversions"): `182.5 days` → `0.5 years` → `0.5 'a'`, and `1 'a'` →
 * `365.25 'd'` → `365.25 days`.
 */
export function convertQuantity(quantity: QuantityValue, targetUnit: string): QuantityValue | undefined {
  const targetWord = calendarUnitOf(targetUnit)
  if (quantity.unit === targetUnit && quantity.calendar === (targetWord !== undefined)) {
    return quantity
  }
  const sourceWord = quantity.calendar ? calendarUnitOf(quantity.unit) : undefined
  if (sourceWord !== undefined) {
    // A UCUM unit without a calendar twin, such as `us`, converts from seconds.
    const target = targetWord ?? CALENDAR_UNIT_BY_UCUM.get(targetUnit) ?? (CALENDAR_UNITS['second'] as CalendarUnit)
    const [from, to] =
      sourceWord.family === target.family ? [sourceWord.factor, target.factor] : [sourceWord.seconds, target.seconds]
    const value = quantity.value.multiply(from).divide(to) as Decimal
    return targetWord === undefined
      ? convertQuantity({ value, unit: target.ucum, calendar: false }, targetUnit)
      : { value, unit: targetUnit, calendar: true }
  }
  const source = canonicalizeUnit(quantity.unit)
  const target = canonicalizeUnit(targetWord?.ucum ?? targetUnit)
  if (!(source && target && sameDimensions(source, target))) {
    return undefined
  }
  return {
    value: convertUnitValue(quantity.value, source, target),
    unit: targetUnit,
    calendar: targetWord !== undefined,
  }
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
    const unitA = calendarUnitOf(a.unit)
    const unitB = calendarUnitOf(b.unit)
    if (!(unitA && unitB) || unitA.family !== unitB.family) {
      return undefined
    }
    const [smaller, factor] = unitA.factor.compare(unitB.factor) <= 0 ? [a, unitA.factor] : [b, unitB.factor]
    return {
      left: a.value.multiply(unitA.factor).divide(factor) as Decimal,
      right: b.value.multiply(unitB.factor).divide(factor) as Decimal,
      unit: normalizeCalendarUnit(smaller.unit),
      calendar: true,
    }
  }
  if (a.calendar || b.calendar) {
    // Spec "+ (addition)": quantity addition with month or year units requires explicit conversion.
    const ucum = a.calendar ? b : a
    if (usesUnitAtom(ucum.unit, INEXACT_UCUM_TIME)) {
      return undefined
    }
    const exactUnit = (quantity: QuantityValue): string | undefined => {
      if (!quantity.calendar) {
        return quantity.unit
      }
      const unit = calendarUnitOf(quantity.unit)
      return unit?.family === 'second' ? unit.ucum : undefined
    }
    const exactA = exactUnit(a)
    const exactB = exactUnit(b)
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
