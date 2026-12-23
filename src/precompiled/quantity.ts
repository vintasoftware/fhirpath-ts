/**
 * `toQuantity()` and `convertsToQuantity()` for precompiled DTO columns, in a
 * module of their own: a bundle that calls neither holds no UCUM unit tables.
 */
import { FhirPathTypeError } from '../errors.ts'
import { Decimal } from '../values/decimal.ts'
import { coerceQuantity, convertQuantity, stringToQuantity } from '../values/quantity.ts'
import type { QuantityValue } from '../values/typed-value.ts'
import { decimalOf, type Items, singleton, SystemQuantity } from './helpers.ts'

function asQuantity(item: unknown): QuantityValue | undefined {
  if (typeof item === 'string') {
    return stringToQuantity(item)
  }
  const value = typeof item === 'boolean' ? Decimal.fromString(item ? '1.0' : '0.0') : decimalOf(item)
  if (value !== undefined) {
    return { value, unit: '1', calendar: false }
  }
  return item instanceof SystemQuantity ? item : coerceQuantity({ type: 'FHIR.Quantity', value: item })
}

export function toQuantity(items: Items, unit?: () => Items): Items {
  const item = singleton(items)
  let quantity = item === undefined ? undefined : asQuantity(item)
  if (quantity !== undefined && unit !== undefined) {
    const target = singleton(unit())
    if (typeof target !== 'string') {
      throw new FhirPathTypeError('toQuantity() expects a String unit argument')
    }
    if (quantity.unit !== target || quantity.calendar) {
      quantity = convertQuantity(quantity, target)
    }
  }
  return quantity === undefined ? [] : [new SystemQuantity(quantity.value, quantity.unit, quantity.calendar)]
}

export function convertsToQuantity(items: Items, unit?: () => Items): Items {
  return singleton(items) === undefined ? [] : [toQuantity(items, unit).length > 0]
}
