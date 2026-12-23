/**
 * `toQuantity()` and `convertsToQuantity()` for precompiled DTO columns, in a
 * module of their own: a bundle that calls neither holds no UCUM unit tables.
 */
import { FhirPathTypeError } from '../errors.ts'
import { Decimal } from '../values/decimal.ts'
import { coerceQuantity, convertQuantity, stringToQuantity } from '../values/quantity.ts'
import type { QuantityValue } from '../values/typed-value.ts'
import { type Items, singleton, SystemQuantity } from './helpers.ts'

function asQuantity(item: unknown): QuantityValue | undefined {
  switch (typeof item) {
    case 'string':
      return stringToQuantity(item)
    case 'boolean':
      return { value: Decimal.fromString(item ? '1.0' : '0.0') as Decimal, unit: '1', calendar: false }
    case 'number': {
      const value = Decimal.fromNumber(item)
      return value === undefined ? undefined : { value, unit: '1', calendar: false }
    }
    default:
      if (item instanceof Decimal) {
        return { value: item, unit: '1', calendar: false }
      }
      return item instanceof SystemQuantity ? item : coerceQuantity({ type: 'FHIR.Quantity', value: item })
  }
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
