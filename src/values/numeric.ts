import { FhirPathTypeError } from '../errors.ts'
import { Decimal } from './decimal.ts'
import {
  isInteger32,
  SYSTEM_DECIMAL,
  SYSTEM_INTEGER,
  SYSTEM_LONG,
  systemTypeOf,
  type TypedValue,
} from './typed-value.ts'

export type NumericKind = 'Integer' | 'Long' | 'Decimal'

export interface NumericOperand {
  kind: NumericKind
  value: Decimal
}

const INTEGER_MIN = -2147483648n
const INTEGER_MAX = 2147483647n
export const LONG_MIN = -9223372036854775808n
export const LONG_MAX = 9223372036854775807n

/**
 * Read an Integer/Long/Decimal operand as a Decimal, remembering its kind.
 * Undefined for any other item, and for a primitive with no value.
 */
export function asNumeric(item: TypedValue): NumericOperand | undefined {
  if (item.value === undefined) {
    return undefined
  }
  switch (systemTypeOf(item)) {
    case SYSTEM_INTEGER:
      return { kind: 'Integer', value: integerDecimal(item.value) }
    case SYSTEM_LONG:
      return { kind: 'Long', value: integerDecimal(item.value) }
    case SYSTEM_DECIMAL:
      return { kind: 'Decimal', value: item.value as Decimal }
    default:
      return undefined
  }
}

/** An Integer's or a Long's value, which invalid data may hold as text. */
function integerDecimal(value: unknown): Decimal {
  return typeof value === 'bigint' || Number.isSafeInteger(value)
    ? new Decimal(BigInt(value as bigint | number), 0)
    : (Decimal.fromString(String(value)) as Decimal)
}

/**
 * Two Integers as numbers, whose sums, products, and order a double gives
 * exactly. Undefined for any other pair, and for a number outside 32 bits.
 */
export function integerPair(a: TypedValue, b: TypedValue): readonly [number, number] | undefined {
  const { value: left } = a
  const { value: right } = b
  return typeof left === 'number' &&
    typeof right === 'number' &&
    isInteger32(left) &&
    isInteger32(right) &&
    systemTypeOf(a) === SYSTEM_INTEGER &&
    systemTypeOf(b) === SYSTEM_INTEGER
    ? [left, right]
    : undefined
}

/** The wider of two numeric kinds: Decimal > Long > Integer (spec implicit conversion). */
export function widerKind(a: NumericKind, b: NumericKind): NumericKind {
  if (a === 'Decimal' || b === 'Decimal') {
    return 'Decimal'
  }
  if (a === 'Long' || b === 'Long') {
    return 'Long'
  }
  return 'Integer'
}

/**
 * Wrap a numeric result as a value of `kind`. Integer is 32-bit and Long is
 * 64-bit; a whole result outside its kind's range overflows, and an overflow is
 * empty (spec "Math" operators), so this returns undefined. Decimal results
 * pass through unchanged.
 */
export function wrapNumeric(value: Decimal, kind: NumericKind): TypedValue | undefined {
  if (kind === 'Decimal') {
    return { type: SYSTEM_DECIMAL, value }
  }
  const whole = value.trimTrailingZeros()
  if (whole.scale !== 0) {
    // Whole operands give whole results, so an operand was not one: data can hold `"valueInteger": 1.5`.
    throw new FhirPathTypeError(`Expected a whole number in a value of type ${kind}`)
  }
  const big = whole.digits
  if (kind === 'Integer') {
    return big >= INTEGER_MIN && big <= INTEGER_MAX ? { type: SYSTEM_INTEGER, value: Number(big) } : undefined
  }
  return big >= LONG_MIN && big <= LONG_MAX ? { type: SYSTEM_LONG, value: big } : undefined
}

/** A numeric result as a collection: empty when the computation failed or overflows its kind. */
export function numericResult(value: Decimal | undefined, kind: NumericKind): TypedValue[] {
  const wrapped = value === undefined ? undefined : wrapNumeric(value, kind)
  return wrapped === undefined ? [] : [wrapped]
}

/**
 * An integer literal's value. The grammar's NUMBER rule has no digit limit, so a
 * literal takes the narrowest type that holds it: Integer within 32 bits, then
 * Long, then Decimal. Evaluation and the analyzer both type literals here.
 */
export function integerLiteral(text: string): TypedValue {
  const whole = Decimal.fromString(text) as Decimal
  return wrapNumeric(whole, 'Integer') ?? wrapNumeric(whole, 'Long') ?? { type: SYSTEM_DECIMAL, value: whole }
}
