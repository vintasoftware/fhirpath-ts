import { FhirPathTypeError } from '../../errors.ts'
import { Temporal } from '../../values/datetime.ts'
import { asNumeric, integerPair } from '../../values/numeric.ts'
import { compareQuantities, quantityOperands } from '../../values/quantity.ts'
import { compareTemporal } from '../../values/temporal-compare.ts'
import { SYSTEM_STRING, systemTypeOf, type TypedValue } from '../../values/typed-value.ts'

/**
 * Order two singleton values (spec "Comparison"). Undefined means empty: an empty operand,
 * a valueless primitive, a date/time precision mismatch, or units that cannot be compared.
 */
export function compareValues(a: TypedValue, b: TypedValue): number | undefined {
  if (a.value === undefined || b.value === undefined) {
    // A primitive present only through its _field sibling has no value to order by.
    return undefined
  }
  const integers = integerPair(a, b)
  if (integers) {
    return Math.sign(integers[0] - integers[1])
  }
  const numericA = asNumeric(a)
  const numericB = asNumeric(b)
  if (numericA && numericB) {
    return numericA.value.compare(numericB.value)
  }
  if (systemTypeOf(a) === SYSTEM_STRING && systemTypeOf(b) === SYSTEM_STRING) {
    const left = a.value as string
    const right = b.value as string
    if (left < right) {
      return -1
    }
    return left > right ? 1 : 0
  }
  if (a.value instanceof Temporal && b.value instanceof Temporal) {
    const comparison = compareTemporal(a.value, b.value)
    if (comparison === 'differentPrecision') {
      return undefined
    }
    if (comparison === 'incompatible') {
      throw new FhirPathTypeError('Cannot compare a time with a date or dateTime')
    }
    return comparison
  }
  const quantityPair = quantityOperands(a, b)
  if (quantityPair) {
    return compareQuantities(quantityPair[0], quantityPair[1])
  }
  throw new FhirPathTypeError(`Cannot compare ${a.type} with ${b.type}`)
}
