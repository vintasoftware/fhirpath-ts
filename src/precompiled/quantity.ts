/**
 * Tree-shakeable Quantity conversion helpers for precompiled DTO columns.
 * Kept in its own module so bundles that never call `toQuantity()` or
 * `convertsToQuantity()` pay zero bytes for UCUM unit tables.
 */
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { Decimal } from '../values/decimal.ts'
import { coerceQuantity, convertQuantity, stringToQuantity } from '../values/quantity.ts'
import type { QuantityValue } from '../values/typed-value.ts'

type Items = readonly unknown[]

/** Marks `QuantityValue` instances produced by `toQuantity()` so chained calls recognize them. */
const systemQuantities = new WeakSet<object>()

function single(items: Items): unknown {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`Expected a collection with at most one item, found ${items.length}`)
  }
  return items[0]
}

function asQuantity(item: unknown): QuantityValue | undefined {
  if (typeof item === 'object' && item !== null) {
    if (systemQuantities.has(item)) {
      return item as QuantityValue
    }
    if (item instanceof Decimal) {
      return { value: item, unit: '1', calendar: false }
    }
    return coerceQuantity({ type: 'FHIR.Quantity', value: item })
  }
  if (typeof item === 'number') {
    const value = Decimal.fromNumber(item)
    return value === undefined ? undefined : { value, unit: '1', calendar: false }
  }
  if (typeof item === 'boolean') {
    return { value: Decimal.fromString(item ? '1.0' : '0.0') as Decimal, unit: '1', calendar: false }
  }
  if (typeof item === 'string') {
    return stringToQuantity(item)
  }
  return undefined
}

function convert(items: Items, unit?: () => Items): QuantityValue | undefined {
  const item = single(items)
  if (item === undefined) {
    return undefined
  }
  const quantity = asQuantity(item)
  if (quantity === undefined) {
    return undefined
  }
  if (unit !== undefined) {
    const target = single(unit())
    if (typeof target !== 'string') {
      throw new FhirPathTypeError('toQuantity() expects a String unit argument')
    }
    if (quantity.unit !== target || quantity.calendar) {
      const converted = convertQuantity(quantity, target)
      if (converted === undefined) {
        return undefined
      }
      systemQuantities.add(converted)
      return converted
    }
  }
  systemQuantities.add(quantity)
  return quantity
}

/** `toQuantity()` and `toQuantity(unit)` on FHIR Quantities, System Quantities, or convertible primitives. */
export function toQuantity(items: Items, unit?: () => Items): unknown[] {
  const result = convert(items, unit)
  return result === undefined ? [] : [result]
}

/** `convertsToQuantity()` and `convertsToQuantity(unit)`. */
export function convertsToQuantity(items: Items, unit?: () => Items): unknown[] {
  if (items.length === 0) {
    return []
  }
  return [convert(items, unit) !== undefined]
}

/** Unwraps `System.Quantity` values into plain `{ value, unit }` objects for projected rows. */
export function plainQuantity(items: Items): unknown[] {
  return items.map(item => {
    if (typeof item === 'object' && item !== null && systemQuantities.has(item)) {
      const quantity = item as QuantityValue
      return { value: quantity.value.toNumber(), unit: quantity.unit }
    }
    return item
  })
}
