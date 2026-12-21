import type { BinaryOperator } from '../parser/ast.ts'
import { type NumericKind, widerKind } from '../values/numeric.ts'
import { commonValueKind } from '../values/type-compat.ts'
import { systemTypeOfName } from '../values/typed-value.ts'
import { sequentialOrder, type StaticStateLike, unionStates, withOrder, withSingle } from './signatures.ts'

export type OperatorResultRule =
  | { kind: 'fixed'; types: readonly string[]; single: boolean }
  | { kind: 'arithmetic' }
  | { kind: 'union' }
  | { kind: 'narrow' }

const BOOLEAN = { kind: 'fixed', types: ['System.Boolean'], single: true } as const

/** Result semantics for every runtime binary operator. */
export const OPERATOR_RESULT_RULES = {
  '*': { kind: 'arithmetic' },
  '/': { kind: 'arithmetic' },
  div: { kind: 'arithmetic' },
  mod: { kind: 'arithmetic' },
  '+': { kind: 'arithmetic' },
  '-': { kind: 'arithmetic' },
  '&': { kind: 'fixed', types: ['System.String'], single: true },
  '|': { kind: 'union' },
  '<': BOOLEAN,
  '>': BOOLEAN,
  '<=': BOOLEAN,
  '>=': BOOLEAN,
  '=': BOOLEAN,
  '~': BOOLEAN,
  '!=': BOOLEAN,
  '!~': BOOLEAN,
  in: BOOLEAN,
  contains: BOOLEAN,
  and: BOOLEAN,
  or: BOOLEAN,
  xor: BOOLEAN,
  implies: BOOLEAN,
} as const satisfies Record<BinaryOperator, OperatorResultRule>

export const TYPE_OPERATOR_RESULT_RULES = {
  is: BOOLEAN,
  as: { kind: 'narrow' },
} as const satisfies Record<'is' | 'as', OperatorResultRule>

/** Interpret a binary rule after the analyzer has reported operand diagnostics. */
export function applyOperatorResultRule(
  operator: BinaryOperator,
  left: StaticStateLike,
  right: StaticStateLike
): StaticStateLike {
  const rule = OPERATOR_RESULT_RULES[operator]
  switch (rule.kind) {
    case 'fixed':
      return { types: [...rule.types], single: rule.single, ordered: true }
    case 'arithmetic':
      return { types: arithmeticTypes(operator, left.types, right.types), single: true, ordered: true }
    case 'union':
      if (left.types?.length === 0) {
        return right
      }
      if (right.types?.length === 0) {
        return left
      }
      return withOrder(withSingle(unionStates([left, right]), false), sequentialOrder(left.ordered, right.ordered))
  }
}

/**
 * The types an arithmetic result has. The evaluator builds a new System value
 * (`src/engine/operators/math.ts`), so an operand's FHIR type never carries
 * over: `birthDate + 1 day` is a `System.Date`, `'a' + 'b'` a `System.String`,
 * and an Integer meeting a Decimal gives a Decimal. Operands that do not share
 * one kind give an unknown result.
 */
function arithmeticTypes(
  operator: BinaryOperator,
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): string[] | undefined {
  const leftKind = commonValueKind(left)
  const rightKind = commonValueKind(right)
  // A date or time plus or minus a duration is a date or time; addition commutes, so `1 day + date` is one too.
  if (leftKind === 'Temporal') {
    return systemTypes(left)
  }
  if (operator === '+' && leftKind === 'Quantity' && rightKind === 'Temporal') {
    return systemTypes(right)
  }
  const quantity =
    operator === '*' || operator === '/'
      ? leftKind === 'Quantity' || rightKind === 'Quantity'
      : // A number meets a Quantity as a Quantity.
        (operator === '+' || operator === '-') &&
        (leftKind === 'Quantity' || (leftKind === 'Numeric' && rightKind === 'Quantity'))
  if (quantity) {
    return ['System.Quantity']
  }
  if (operator === '/') {
    return ['System.Decimal']
  }
  if (left?.length === 0 || right?.length === 0) {
    return []
  }
  if (leftKind === 'String' && rightKind === 'String') {
    return ['System.String']
  }
  if (left !== undefined && right !== undefined && leftKind === 'Numeric' && rightKind === 'Numeric') {
    return numericTypes(operator, left, right)
  }
  return undefined
}

/** Types the way a result of unary `-` has them: a number is a new System number. */
export function negatedTypes(types: string[] | undefined): string[] | undefined {
  return commonValueKind(types) === 'Numeric' ? systemTypes(types) : types
}

/** The System type of each FHIR primitive or System type: `FHIR.date` becomes `System.Date`. */
function systemTypes(types: readonly string[] | undefined): string[] | undefined {
  return types && [...new Set(types.map(type => systemTypeOfName(type) ?? type))]
}

/** The numeric kind a type name has, as the evaluator reads it (`asNumeric`). */
function numericKindOf(type: string): NumericKind {
  switch (systemTypeOfName(type)) {
    case 'System.Long':
      return 'Long'
    case 'System.Decimal':
      return 'Decimal'
    default:
      return 'Integer'
  }
}

/** The wider kind of each operand pair, as `numericArithmetic` computes it; `div` of a Decimal is an Integer. */
function numericTypes(operator: BinaryOperator, left: readonly string[], right: readonly string[]): string[] {
  const kinds = new Set<NumericKind>()
  for (const leftType of left) {
    for (const rightType of right) {
      const kind = widerKind(numericKindOf(leftType), numericKindOf(rightType))
      kinds.add(operator === 'div' && kind === 'Decimal' ? 'Integer' : kind)
    }
  }
  return [...kinds].map(kind => `System.${kind}`)
}

/** Interpret a type-operator rule after the analyzer has validated its operand and target. */
export function applyTypeOperatorResultRule(
  operator: keyof typeof TYPE_OPERATOR_RESULT_RULES,
  narrowedTypes: readonly string[] | undefined
): StaticStateLike {
  const rule = TYPE_OPERATOR_RESULT_RULES[operator]
  switch (rule.kind) {
    case 'fixed':
      return { types: [...rule.types], single: rule.single, ordered: true }
    case 'narrow':
      return narrowedTypes === undefined
        ? { types: undefined, single: undefined, ordered: undefined }
        : { types: [...narrowedTypes], single: true, ordered: true }
  }
}
