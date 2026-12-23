/**
 * What each function and operator of `shared-functions.ts` takes. The
 * interpreter registers them from these tables (`src/functions/shared.ts`,
 * `src/engine/operators/index.ts`), and a build compiles them from the same
 * tables (`src/precompile/expression.ts`).
 */
import type { BinaryOperator } from '../parser/ast.ts'
import type * as shared from './shared-functions.ts'

/** The name of a shared function. */
export type SharedName = keyof typeof shared

/** How a function reads a value. A build compiles a value only where its JSON form reads as the interpreter's item does. */
export type Reading = 'string' | 'integer' | 'number' | 'equality' | 'text' | 'quantity'

export interface FunctionRule {
  /** The fewest and the most arguments, which the interpreter registers a shared function with. */
  arity?: readonly [min: number, max: number]
  /** How it reads its input; absent when it only passes the items on, counts them, or reads a Boolean. */
  input?: Reading
  /** How it reads its arguments, likewise. */
  args?: Reading
  /** What `$this` is in an argument: each item of the input, or the whole input. Without it, the caller's `$this`. */
  binds?: 'item' | 'input'
}

export type SharedFunctionRule = FunctionRule & Required<Pick<FunctionRule, 'arity'>>

export const SHARED_FUNCTIONS = {
  first: { arity: [0, 0] },
  last: { arity: [0, 0] },
  tail: { arity: [0, 0] },
  single: { arity: [0, 0] },
  skip: { arity: [1, 1], args: 'integer' },
  take: { arity: [1, 1], args: 'integer' },
  empty: { arity: [0, 0] },
  count: { arity: [0, 0] },
  not: { arity: [0, 0] },
  exists: { arity: [0, 1], binds: 'item' },
  all: { arity: [1, 1], binds: 'item' },
  where: { arity: [1, 1], binds: 'item' },
  select: { arity: [1, 1], binds: 'item' },
  iif: { arity: [2, 3], binds: 'input' },
  distinct: { arity: [0, 0], input: 'equality' },
  union: { arity: [1, 1], input: 'equality', args: 'equality' },
  join: { arity: [0, 1], input: 'string', args: 'string' },
  lower: { arity: [0, 0], input: 'string' },
  upper: { arity: [0, 0], input: 'string' },
  trim: { arity: [0, 0], input: 'string' },
  length: { arity: [0, 0], input: 'string' },
  startsWith: { arity: [1, 1], input: 'string', args: 'string' },
  endsWith: { arity: [1, 1], input: 'string', args: 'string' },
  contains: { arity: [1, 1], input: 'string', args: 'string' },
  substring: { arity: [1, 2], input: 'string', args: 'integer' },
} as const satisfies Partial<Record<SharedName, SharedFunctionRule>>

export interface OperatorRule<Name = SharedName> {
  helper: Name
  /** The readings the operator has. One of them must read both operands. */
  reads?: readonly Reading[]
}

export const SHARED_OPERATORS = {
  and: { helper: 'and' },
  or: { helper: 'or' },
  xor: { helper: 'xor' },
  implies: { helper: 'implies' },
  '|': { helper: 'union', reads: ['equality'] },
  in: { helper: 'isIn', reads: ['equality'] },
  contains: { helper: 'has', reads: ['equality'] },
  '&': { helper: 'concat', reads: ['string'] },
  '<': { helper: 'lt', reads: ['string', 'number'] },
  '>': { helper: 'gt', reads: ['string', 'number'] },
  '<=': { helper: 'le', reads: ['string', 'number'] },
  '>=': { helper: 'ge', reads: ['string', 'number'] },
} as const satisfies Partial<Record<BinaryOperator, OperatorRule>>

export type SharedOperator = keyof typeof SHARED_OPERATORS

/** The operators whose right operand does not run when the left one decides the result. */
export const LOGIC_OPERATORS: ReadonlySet<BinaryOperator> = new Set(['and', 'or', 'xor', 'implies'])
