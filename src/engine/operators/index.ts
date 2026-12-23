import type { BinaryOperator, TypeSpecifier, UnaryOperator } from '../../parser/ast.ts'
import * as shared from '../../values/shared-functions.ts'
import { SHARED_OPERATORS, type SharedOperator } from '../../values/shared-rules.ts'
import type { TypedValue } from '../../values/typed-value.ts'
import type { EvaluationContext } from '../context.ts'
import { typedItems } from '../typed-items.ts'
import { equalityOperators } from './equality.ts'
import { arithmeticOperators, unaryArithmeticOperators } from './math.ts'
import { typeOperator } from './types.ts'

export type BinaryOperatorImpl = (context: EvaluationContext, left: TypedValue[], right: TypedValue[]) => TypedValue[]

/** What each operator module exports; modules import this type-only, so no cycle. */
export type BinaryOperatorTable = Partial<Record<BinaryOperator, BinaryOperatorImpl>>

export type UnaryOperatorImpl = (context: EvaluationContext, operand: TypedValue[]) => TypedValue[]

export type TypeOperatorImpl = (
  context: EvaluationContext,
  operator: 'is' | 'as',
  operand: TypedValue[],
  type: TypeSpecifier
) => TypedValue[]

/**
 * The operators the interpreter does not share with a precompiled build. Every
 * other member of the BinaryOperator union is in `SHARED_OPERATORS`, so an
 * operator in neither is a compile error here, not a runtime throw.
 */
export const binaryOperators: Readonly<Record<Exclude<BinaryOperator, SharedOperator>, BinaryOperatorImpl>> = {
  ...equalityOperators,
  ...arithmeticOperators,
}

type SharedImpl = (typeof shared)[(typeof SHARED_OPERATORS)[SharedOperator]['helper']]
/** The shared operators' functions, looked up once: a key read from a module namespace is slow on every evaluation. */
const sharedOperators: ReadonlyMap<string, SharedImpl> = new Map(
  Object.entries(SHARED_OPERATORS).map(([operator, { helper }]) => [operator, shared[helper]])
)

export const unaryOperators: Readonly<Record<UnaryOperator, UnaryOperatorImpl>> = unaryArithmeticOperators

/** `right` evaluates the right operand, which a logic operator that its left operand decides does not run. */
export function evaluateBinary(
  context: EvaluationContext,
  operator: BinaryOperator,
  left: TypedValue[],
  right: () => TypedValue[]
): TypedValue[] {
  const run = sharedOperators.get(operator)
  return run === undefined
    ? binaryOperators[operator as keyof typeof binaryOperators](context, left, right())
    : run(typedItems, left, right)
}

export function evaluateUnary(
  context: EvaluationContext,
  operator: UnaryOperator,
  operand: TypedValue[]
): TypedValue[] {
  return unaryOperators[operator](context, operand)
}

export function evaluateTypeOp(
  context: EvaluationContext,
  operator: 'is' | 'as',
  operand: TypedValue[],
  type: TypeSpecifier
): TypedValue[] {
  return typeOperator(context, operator, operand, type)
}
