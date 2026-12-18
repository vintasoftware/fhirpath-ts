import type { EvaluationContext } from '../engine/context.ts'
import { FhirPathTypeError } from '../errors.ts'
import { CALENDAR_DURATION_UNITS } from '../lexer/tokens.ts'
import type { AstNode } from '../parser/ast.ts'
import { singleton, wrapBoolean } from '../values/collection.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { LONG_MAX, LONG_MIN } from '../values/numeric.ts'
import { calendarWordFor, coerceQuantity, convertQuantity } from '../values/quantity.ts'
import {
  isInteger32,
  type QuantityValue,
  SYSTEM_BOOLEAN,
  SYSTEM_DATE,
  SYSTEM_DATETIME,
  SYSTEM_DECIMAL,
  SYSTEM_INTEGER,
  SYSTEM_LONG,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  SYSTEM_TIME,
  systemTypeOf,
  type TypedValue,
} from '../values/typed-value.ts'
import { compileDateFormat } from './date-format.ts'
import type { NodeEvaluator } from './iteration.ts'
import type { FhirPathFunction } from './registry.ts'
import { argAt, registerFunction } from './registry.ts'

type Converter = (item: TypedValue) => TypedValue | undefined

/**
 * Registers `to<Type>()` plus its `convertsTo<Type>()` twin (spec "Conversion"). With
 * `formatted`, both take an optional format argument (FHIRPath 3.0.0) that
 * replaces the default format for a String input; other inputs ignore it.
 */
function conversionPair(
  typeName: string,
  convert: Converter,
  formatted?: { kind: 'date' | 'dateTime'; type: string }
): void {
  const converter = (
    name: string,
    context: EvaluationContext,
    input: TypedValue[],
    args: AstNode[],
    evaluateNode: NodeEvaluator
  ): Converter => {
    if (formatted === undefined || args.length === 0) {
      return convert
    }
    const format = singleton(evaluateNode(argAt(args, 0), context, input))
    if (format === undefined) {
      return convert
    }
    if (systemTypeOf(format) !== SYSTEM_STRING) {
      throw new FhirPathTypeError(`${name}() expects a String format, found ${format.type}`)
    }
    return item => {
      if (systemTypeOf(item) !== SYSTEM_STRING) {
        return convert(item)
      }
      const value = compileDateFormat(name, format.value as string, formatted.kind).read(item.value as string)
      return value === undefined ? undefined : { type: formatted.type, value }
    }
  }
  const maxArity = formatted === undefined ? 0 : 1
  registerFunction(`to${typeName}`, {
    minArity: 0,
    maxArity,
    evaluate: (context, input, args, evaluateNode) => {
      const item = singleton(input)
      if (item === undefined) {
        return []
      }
      const converted = converter(`to${typeName}`, context, input, args, evaluateNode)(item)
      return converted === undefined ? [] : [converted]
    },
  })
  registerFunction(`convertsTo${typeName}`, {
    minArity: 0,
    maxArity,
    evaluate: (context, input, args, evaluateNode) => {
      const item = singleton(input)
      if (item === undefined) {
        return []
      }
      return wrapBoolean(converter(`convertsTo${typeName}`, context, input, args, evaluateNode)(item) !== undefined)
    },
  })
}

const TRUE_STRINGS = new Set(['true', 't', 'yes', 'y', '1', '1.0'])
const FALSE_STRINGS = new Set(['false', 'f', 'no', 'n', '0', '0.0'])

conversionPair('Boolean', item => {
  switch (systemTypeOf(item)) {
    case SYSTEM_BOOLEAN:
      return item
    case SYSTEM_INTEGER: {
      if (item.value === 1) {
        return { type: SYSTEM_BOOLEAN, value: true }
      }
      return item.value === 0 ? { type: SYSTEM_BOOLEAN, value: false } : undefined
    }
    case SYSTEM_LONG: {
      if (item.value === 1n) {
        return { type: SYSTEM_BOOLEAN, value: true }
      }
      return item.value === 0n ? { type: SYSTEM_BOOLEAN, value: false } : undefined
    }
    case SYSTEM_DECIMAL: {
      const value = item.value as Decimal
      if (value.equals(new Decimal(1n, 0))) {
        return { type: SYSTEM_BOOLEAN, value: true }
      }
      return value.isZero() ? { type: SYSTEM_BOOLEAN, value: false } : undefined
    }
    case SYSTEM_STRING: {
      const text = (item.value as string).toLowerCase()
      if (TRUE_STRINGS.has(text)) {
        return { type: SYSTEM_BOOLEAN, value: true }
      }
      return FALSE_STRINGS.has(text) ? { type: SYSTEM_BOOLEAN, value: false } : undefined
    }
    default:
      return undefined
  }
})

conversionPair('Integer', item => {
  switch (systemTypeOf(item)) {
    case SYSTEM_INTEGER:
      return item
    case SYSTEM_LONG: {
      const value = item.value as bigint
      if (value >= -2147483648n && value <= 2147483647n) {
        return { type: SYSTEM_INTEGER, value: Number(value) }
      }
      return undefined
    }
    case SYSTEM_BOOLEAN:
      return { type: SYSTEM_INTEGER, value: item.value === true ? 1 : 0 }
    case SYSTEM_STRING: {
      if (!/^[+-]?\d+$/.test(item.value as string)) {
        return undefined
      }
      const value = Number.parseInt(item.value as string, 10)
      return isInteger32(value) ? { type: SYSTEM_INTEGER, value } : undefined
    }
    default:
      return undefined
  }
})

conversionPair('Long', item => {
  switch (systemTypeOf(item)) {
    case SYSTEM_LONG:
      return item
    case SYSTEM_INTEGER:
      return { type: SYSTEM_LONG, value: BigInt(item.value as number) }
    case SYSTEM_BOOLEAN:
      return { type: SYSTEM_LONG, value: item.value === true ? 1n : 0n }
    case SYSTEM_STRING: {
      if (!/^[+-]?\d+$/.test(item.value as string)) {
        return undefined
      }
      const value = BigInt(item.value as string)
      return value >= LONG_MIN && value <= LONG_MAX ? { type: SYSTEM_LONG, value } : undefined
    }
    default:
      return undefined
  }
})

conversionPair('Decimal', item => {
  switch (systemTypeOf(item)) {
    case SYSTEM_DECIMAL:
      return item
    case SYSTEM_INTEGER:
      return { type: SYSTEM_DECIMAL, value: Decimal.fromString(String(item.value as number)) }
    case SYSTEM_LONG:
      return { type: SYSTEM_DECIMAL, value: Decimal.fromString((item.value as bigint).toString()) }
    case SYSTEM_BOOLEAN:
      return { type: SYSTEM_DECIMAL, value: Decimal.fromString(item.value === true ? '1.0' : '0.0') }
    case SYSTEM_STRING: {
      if (!/^[+-]?\d+(\.\d+)?$/.test(item.value as string)) {
        return undefined
      }
      return { type: SYSTEM_DECIMAL, value: Decimal.fromString(item.value as string) }
    }
    default:
      return undefined
  }
})

export function valueToString(item: TypedValue): string | undefined {
  if (item.value === undefined || item.value === null) {
    // A primitive present only through its _field sibling has no value to render.
    return undefined
  }
  switch (systemTypeOf(item) ?? item.type) {
    case SYSTEM_STRING:
      return item.value as string
    case SYSTEM_BOOLEAN:
      return item.value === true ? 'true' : 'false'
    case SYSTEM_INTEGER:
      return String(item.value as number)
    case SYSTEM_LONG:
      return (item.value as bigint).toString()
    case SYSTEM_DECIMAL:
      return (item.value as Decimal).toString()
    case SYSTEM_DATE:
    case SYSTEM_DATETIME:
    case SYSTEM_TIME:
      return (item.value as Temporal).toString()
    case SYSTEM_QUANTITY: {
      const quantity = item.value as QuantityValue
      return quantity.calendar
        ? `${quantity.value.toString()} ${quantity.unit}`
        : `${quantity.value.toString()} '${quantity.unit}'`
    }
    default: {
      // A FHIR Quantity converts as it does for operators. A UCUM time code the
      // FHIR fhirpath page maps (a, mo, d, h, min, s; "Use of FHIR Quantity")
      // reads as a calendar duration, so 4 'd' prints as `(4 days).toString()`
      // does: 4 days.
      const quantity = coerceQuantity(item)
      if (quantity === undefined) {
        return undefined
      }
      return quantity.calendar
        ? `${quantity.value.toString()} ${calendarWordFor(quantity)}`
        : `${quantity.value.toString()} '${quantity.unit}'`
    }
  }
}

conversionPair('String', item => {
  const value = valueToString(item)
  return value === undefined ? undefined : { type: SYSTEM_STRING, value }
})

conversionPair(
  'Date',
  item => {
    switch (systemTypeOf(item)) {
      case SYSTEM_DATE:
        return item
      case SYSTEM_DATETIME: {
        const value = item.value as Temporal
        const truncated = Temporal.fromFields('date', { year: value.year, month: value.month, day: value.day })
        return truncated === undefined ? undefined : { type: SYSTEM_DATE, value: truncated }
      }
      case SYSTEM_STRING: {
        const parsed = Temporal.parseDate(item.value as string)
        return parsed === undefined ? undefined : { type: SYSTEM_DATE, value: parsed }
      }
      default:
        return undefined
    }
  },
  { kind: 'date', type: SYSTEM_DATE }
)

conversionPair(
  'DateTime',
  item => {
    switch (systemTypeOf(item)) {
      case SYSTEM_DATETIME:
        return item
      case SYSTEM_DATE: {
        const value = item.value as Temporal
        const widened = Temporal.fromFields('dateTime', { year: value.year, month: value.month, day: value.day })
        return widened === undefined ? undefined : { type: SYSTEM_DATETIME, value: widened }
      }
      case SYSTEM_STRING: {
        const parsed = Temporal.parseDateTime(item.value as string)
        return parsed === undefined ? undefined : { type: SYSTEM_DATETIME, value: parsed }
      }
      default:
        return undefined
    }
  },
  { kind: 'dateTime', type: SYSTEM_DATETIME }
)

conversionPair('Time', item => {
  switch (systemTypeOf(item)) {
    case SYSTEM_TIME:
      return item
    case SYSTEM_STRING: {
      // The conversion format mirrors the literal form, so the leading T is optional.
      const text = item.value as string
      const parsed = Temporal.parseTime(text.startsWith('T') ? text.slice(1) : text)
      return parsed === undefined ? undefined : { type: SYSTEM_TIME, value: parsed }
    }
    default:
      return undefined
  }
})

const QUANTITY_STRING = /^([+-]?\d+(?:\.\d+)?)\s*(?:'([^']+)'|([a-zA-Z]+))?$/

function stringToQuantity(text: string): QuantityValue | undefined {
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

function quantityConverter(item: TypedValue): TypedValue | undefined {
  // FHIR Quantity values coerce like they do for operators (incl. the UCUM
  // time codes FHIR maps becoming calendar durations).
  const coerced = coerceQuantity(item)
  if (coerced !== undefined) {
    return item.type === SYSTEM_QUANTITY ? item : { type: SYSTEM_QUANTITY, value: coerced }
  }
  switch (systemTypeOf(item) ?? item.type) {
    case SYSTEM_QUANTITY:
      return item
    case SYSTEM_INTEGER:
    case SYSTEM_DECIMAL:
    case SYSTEM_LONG: {
      const text =
        item.type === SYSTEM_LONG ? (item.value as bigint).toString() : String(item.value as number | Decimal)
      const value = Decimal.fromString(text)
      /* v8 ignore next 3 -- numeric values always render parseable text */
      if (!value) {
        return undefined
      }
      return { type: SYSTEM_QUANTITY, value: { value, unit: '1', calendar: false } }
    }
    case SYSTEM_BOOLEAN:
      return {
        type: SYSTEM_QUANTITY,
        value: {
          value: Decimal.fromString(item.value === true ? '1.0' : '0.0') as Decimal,
          unit: '1',
          calendar: false,
        },
      }
    case SYSTEM_STRING: {
      const parsed = stringToQuantity(item.value as string)
      return parsed === undefined ? undefined : { type: SYSTEM_QUANTITY, value: parsed }
    }
    default:
      return undefined
  }
}

const toQuantityImpl: FhirPathFunction['evaluate'] = (context, input, args, evaluateNode) => {
  const item = singleton(input)
  if (item === undefined) {
    return []
  }
  const converted = quantityConverter(item)
  if (converted === undefined) {
    return []
  }
  if (args.length === 1) {
    const unitArg = singleton(evaluateNode(args[0] as NonNullable<(typeof args)[0]>, context, input))
    if (unitArg === undefined || systemTypeOf(unitArg) !== SYSTEM_STRING) {
      throw new FhirPathTypeError('toQuantity() expects a String unit argument')
    }
    const quantity = converted.value as QuantityValue
    const target = unitArg.value as string
    if (quantity.unit !== target || quantity.calendar) {
      const convertedQuantity = convertQuantity(quantity, target)
      return convertedQuantity === undefined ? [] : [{ type: SYSTEM_QUANTITY, value: convertedQuantity }]
    }
  }
  return [converted]
}

registerFunction('toQuantity', {
  minArity: 0,
  maxArity: 1,
  evaluate: toQuantityImpl,
})

registerFunction('convertsToQuantity', {
  minArity: 0,
  maxArity: 1,
  // Same path as toQuantity so the toX/convertsToX contract holds with a unit
  // argument too: convertible exactly when toQuantity(unit) is non-empty.
  evaluate: (context, input, args, evaluateNode, call) => {
    const item = singleton(input)
    if (item === undefined) {
      return []
    }
    return wrapBoolean(toQuantityImpl(context, input, args, evaluateNode, call).length > 0)
  },
})
