import { FhirPathTypeError } from '../../errors.ts'
import type { UnaryOperator } from '../../parser/ast.ts'
import { valuedSingleton } from '../../values/collection.ts'
import { Temporal } from '../../values/datetime.ts'
import type { Decimal } from '../../values/decimal.ts'
import { asNumeric, integerPair, numericResult, widerKind } from '../../values/numeric.ts'
import { addQuantities, coerceQuantity, promoteQuantity, withCalendarWord } from '../../values/quantity.ts'
import { addDuration } from '../../values/temporal-arithmetic.ts'
import {
  isInteger32,
  type QuantityValue,
  SYSTEM_INTEGER,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  systemTypeOf,
  type TypedValue,
} from '../../values/typed-value.ts'
import { canonicalizeUnit, composeUnits, isSpecialUnit, toBase } from '../../values/ucum.ts'
import type { BinaryOperatorTable, UnaryOperatorImpl } from './index.ts'

type ArithmeticOperator = '+' | '-' | '*' | '/' | 'div' | 'mod'

/** An operator on two Integers, but `/`, which gives a Decimal. An overflow or a zero divisor is empty. */
function integerArithmetic(operator: Exclude<ArithmeticOperator, '/'>, a: number, b: number): TypedValue[] {
  let result: number
  switch (operator) {
    case '+':
      result = a + b
      break
    case '-':
      result = a - b
      break
    case '*':
      result = a * b
      break
    case 'div':
      result = Math.trunc(a / b)
      break
    default:
      result = a % b
      break
  }
  // Adding 0 turns the -0 of `0 * -1` into 0.
  return isInteger32(result) ? [{ type: SYSTEM_INTEGER, value: result + 0 }] : []
}

function numericArithmetic(operator: ArithmeticOperator, a: TypedValue, b: TypedValue): TypedValue[] {
  const left = asNumeric(a) as NonNullable<ReturnType<typeof asNumeric>>
  const right = asNumeric(b) as NonNullable<ReturnType<typeof asNumeric>>
  let result: Decimal | undefined
  let kind = widerKind(left.kind, right.kind)
  switch (operator) {
    case '+':
      result = left.value.add(right.value)
      break
    case '-':
      result = left.value.subtract(right.value)
      break
    case '*':
      result = left.value.multiply(right.value)
      break
    case '/':
      result = left.value.divide(right.value)
      kind = 'Decimal'
      break
    case 'div':
      result = left.value.integerDivide(right.value)
      kind = kind === 'Decimal' ? 'Integer' : kind
      break
    default:
      result = left.value.modulo(right.value)
      break
  }
  return numericResult(result, kind)
}

function temporalArithmetic(operator: ArithmeticOperator, a: TypedValue, b: TypedValue): TypedValue[] {
  if (operator !== '+' && operator !== '-') {
    throw new FhirPathTypeError(`Operator '${operator}' is not defined for date/time values`)
  }
  const result = addDuration(a.value as Temporal, b.value as QuantityValue, operator === '+' ? 1 : -1)
  return result === undefined ? [] : [{ type: systemTypeOf(a) ?? a.type, value: result }]
}

function quantityArithmetic(operator: ArithmeticOperator, left: QuantityValue, right: QuantityValue): TypedValue[] {
  if (operator === '+' || operator === '-') {
    // Convertible units align on the more granular one (spec "Math" operators); else empty.
    const sum = addQuantities(left, right, operator === '+' ? 1 : -1)
    return sum === undefined ? [] : [{ type: SYSTEM_QUANTITY, value: sum }]
  }
  if (operator === '*' || operator === '/') {
    // UCUM special units (temperatures, logarithmic units) do not scale.
    if (isSpecialUnit(left.unit) || isSpecialUnit(right.unit)) {
      return []
    }
    if (left.calendar || right.calendar) {
      return calendarMultiplicative(operator, left, right)
    }
    const value = operator === '*' ? left.value.multiply(right.value) : left.value.divide(right.value)
    if (value === undefined) {
      return []
    }
    const unit = composeUnits(operator, left.unit, right.unit)
    return [{ type: SYSTEM_QUANTITY, value: { value, unit, calendar: false } }]
  }
  throw new FhirPathTypeError(`Operator '${operator}' is not defined for quantities`)
}

/**
 * Calendar durations have no general unit algebra (FHIRPath 3.0.0 "/ (division)"):
 * only scaling by a dimensionless quantity is defined (2 year * 3 = 6 years,
 * 1 year / 2 = 0.5 years). Everything else is undefined → empty.
 */
function calendarMultiplicative(operator: '*' | '/', left: QuantityValue, right: QuantityValue): TypedValue[] {
  if (operator === '/' && (!left.calendar || right.calendar)) {
    return []
  }
  const [calendar, scalar] = left.calendar ? [left, right] : [right, left]
  if (scalar.calendar) {
    // year * year has no meaning.
    return []
  }
  const factor = dimensionlessValue(scalar)
  if (factor === undefined) {
    return []
  }
  const value = operator === '*' ? calendar.value.multiply(factor) : calendar.value.divide(factor)
  return value === undefined ? [] : [{ type: SYSTEM_QUANTITY, value: withCalendarWord({ ...calendar, value }) }]
}

/** The scalar value of a dimensionless quantity (2000 'g/kg' → 2); else undefined. */
function dimensionlessValue(quantity: QuantityValue): Decimal | undefined {
  const canonical = canonicalizeUnit(quantity.unit)
  if (!canonical || Object.keys(canonical.dimensions).length > 0) {
    return undefined
  }
  return toBase(quantity.value, canonical)
}

function isTemporalType(item: TypedValue): boolean {
  return item.value instanceof Temporal
}

function arithmeticOperator(operator: ArithmeticOperator) {
  return (_context: unknown, leftInput: TypedValue[], rightInput: TypedValue[]): TypedValue[] => {
    const a = valuedSingleton(leftInput)
    const b = valuedSingleton(rightInput)
    if (a === undefined || b === undefined) {
      return []
    }
    const integers = operator === '/' ? undefined : integerPair(a, b)
    if (operator !== '/' && integers !== undefined) {
      return integerArithmetic(operator, integers[0], integers[1])
    }
    if (systemTypeOf(a) === SYSTEM_STRING || systemTypeOf(b) === SYSTEM_STRING) {
      if (operator === '+' && systemTypeOf(a) === SYSTEM_STRING && systemTypeOf(b) === SYSTEM_STRING) {
        return [{ type: SYSTEM_STRING, value: (a.value as string) + (b.value as string) }]
      }
      throw new FhirPathTypeError(`Operator '${operator}' is not defined for strings`)
    }
    if (isTemporalType(a) && coerceQuantity(b)) {
      return temporalArithmetic(operator, a, { type: SYSTEM_QUANTITY, value: coerceQuantity(b) })
    }
    if (isTemporalType(b) && coerceQuantity(a) && operator === '+') {
      // Addition commutes: 1 year + @2016 works like @2016 + 1 year.
      return temporalArithmetic(operator, b, { type: SYSTEM_QUANTITY, value: coerceQuantity(a) })
    }
    if (asNumeric(a) && asNumeric(b)) {
      return numericArithmetic(operator, a, b)
    }
    if (coerceQuantity(a) || coerceQuantity(b)) {
      const left = promoteQuantity(a)
      const right = promoteQuantity(b)
      if (left && right && operator !== 'div' && operator !== 'mod') {
        return quantityArithmetic(operator, left, right)
      }
      throw new FhirPathTypeError(`Operator '${operator}' is not defined for these quantity operands`)
    }
    throw new FhirPathTypeError(`Operator '${operator}' is not defined for ${a.type} and ${b.type}`)
  }
}

export const arithmeticOperators = {
  '+': arithmeticOperator('+'),
  '-': arithmeticOperator('-'),
  '*': arithmeticOperator('*'),
  '/': arithmeticOperator('/'),
  div: arithmeticOperator('div'),
  mod: arithmeticOperator('mod'),
} satisfies BinaryOperatorTable

function unaryOperator(sign: 1 | -1) {
  return (_context: unknown, input: TypedValue[]): TypedValue[] => {
    const item = valuedSingleton(input)
    if (item === undefined) {
      return []
    }
    const numeric = asNumeric(item)
    if (numeric) {
      if (sign === 1) {
        return [item]
      }
      // -(-2147483648) overflows Integer, which is empty (spec "Unary operators").
      return numericResult(numeric.value.negate(), numeric.kind)
    }
    const quantity = coerceQuantity(item)
    if (quantity) {
      const value = sign === 1 ? quantity : { ...quantity, value: quantity.value.negate() }
      return [{ type: SYSTEM_QUANTITY, value }]
    }
    throw new FhirPathTypeError(`Unary '${sign === 1 ? '+' : '-'}' is not defined for ${item.type}`)
  }
}

export const unaryArithmeticOperators: Readonly<Record<UnaryOperator, UnaryOperatorImpl>> = {
  '+': unaryOperator(1),
  '-': unaryOperator(-1),
}
