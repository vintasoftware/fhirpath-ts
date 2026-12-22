import type { BinaryOperator, UnaryOperator } from '../parser/ast.ts'
import { type NumericKind, widerKind } from '../values/numeric.ts'
import { itemKindOfTypeName, type ValueKind } from '../values/type-compat.ts'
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
 * The types an arithmetic result has. The evaluator reads each pair of items on
 * its own (`src/engine/operators/math.ts`) and builds a new System value, so an
 * operand's FHIR type never carries over: `birthDate + 1 day` is a
 * `System.Date`, `'a' + 'b'` a `System.String`, and an Integer meeting a
 * Decimal gives a Decimal. The result is the union of what each pair of
 * candidate types gives. A pair that has no result the checker can name makes
 * the whole result unknown, so a choice element of mixed kinds stays unknown.
 */
function arithmeticTypes(
  operator: BinaryOperator,
  left: readonly string[] | undefined,
  right: readonly string[] | undefined
): string[] | undefined {
  if (left?.length === 0 || right?.length === 0) {
    return []
  }
  if (left === undefined || right === undefined) {
    return undefined
  }
  const types = new Set<string>()
  for (const leftType of left) {
    for (const rightType of right) {
      const type = pairType(operator, leftType, rightType)
      if (type === undefined) {
        return undefined
      }
      types.add(type)
    }
  }
  return [...types]
}

/** An arithmetic result: a System type name, or a rule that reads the operands. */
type ArithmeticResult = `System.${string}` | 'left' | 'right' | 'wider' | 'wider-whole'

/** A number meets a Quantity as a Quantity; `div` and `mod` have no Quantity form. */
const QUANTITY_RESULTS = {
  '+': 'System.Quantity',
  '-': 'System.Quantity',
  '*': 'System.Quantity',
  '/': 'System.Quantity',
} as const

/**
 * What the evaluator builds for each pair of operand kinds (`itemKindOfTypeName`)
 * and operator, as `src/engine/operators/math.ts` computes it. A missing entry
 * is a pair the evaluator throws on or the checker cannot name. The type layer
 * reads this table through the generated metadata.
 *
 * - A System type name is the result.
 * - `left` and `right` give the System type of that operand: a date plus a
 *   duration is a date. Addition commutes, so `1 day + date` is a date too.
 * - `wider` gives the wider numeric kind of the two operands, and `wider-whole`
 *   does the same for `div`, where a Decimal gives an Integer.
 */
export const ARITHMETIC_PAIR_RULES: Readonly<
  Record<string, Readonly<Partial<Record<BinaryOperator, ArithmeticResult>>>>
> = {
  'String,String': { '+': 'System.String' },
  'Temporal,Quantity': { '+': 'left', '-': 'left' },
  'Quantity,Temporal': { '+': 'right' },
  'Numeric,Numeric': {
    '+': 'wider',
    '-': 'wider',
    '*': 'wider',
    '/': 'System.Decimal',
    div: 'wider-whole',
    mod: 'wider',
  },
  'Quantity,Quantity': QUANTITY_RESULTS,
  'Quantity,Numeric': QUANTITY_RESULTS,
  'Numeric,Quantity': QUANTITY_RESULTS,
}

/** Whether the table has a result for this pair of kinds and operator; a pair without one throws. */
export function hasArithmeticResult(operator: BinaryOperator, left: ValueKind, right: ValueKind): boolean {
  return ARITHMETIC_PAIR_RULES[`${left},${right}`]?.[operator] !== undefined
}

/** The type of one operand pair, or undefined when the evaluator throws on it or the checker cannot name it. */
function pairType(operator: BinaryOperator, left: string, right: string): string | undefined {
  const rule = ARITHMETIC_PAIR_RULES[`${itemKindOfTypeName(left)},${itemKindOfTypeName(right)}`]?.[operator]
  switch (rule) {
    case 'left':
      return systemTypeOfName(left)
    case 'right':
      return systemTypeOfName(right)
    case 'wider':
    case 'wider-whole': {
      const kind = widerKind(numericKindOf(left), numericKindOf(right))
      return rule === 'wider-whole' && kind === 'Decimal' ? 'System.Integer' : `System.${kind}`
    }
    default:
      return rule
  }
}

/**
 * The types of a unary sign. Both signs read a Quantity as a System.Quantity.
 * `-` builds a new System number, and `+` returns a number as it is. Any other
 * member throws or may hold either, so the result is unknown.
 */
export function signedTypes(operator: UnaryOperator, types: string[] | undefined): string[] | undefined {
  if (types === undefined || types.length === 0) {
    return types
  }
  const signed = new Set<string>()
  for (const type of types) {
    const kind = itemKindOfTypeName(type)
    if (kind === 'Quantity') {
      signed.add('System.Quantity')
    } else if (kind === 'Numeric') {
      signed.add(operator === '-' ? `System.${numericKindOf(type)}` : type)
    } else {
      return undefined
    }
  }
  return [...signed]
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
