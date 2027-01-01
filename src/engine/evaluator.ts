import '../functions/install.ts'

import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { describeArity, lookupFunction } from '../functions/registry.ts'
import type { AstNode } from '../parser/ast.ts'
import { criteriaBoolean, singleton, wrapBoolean } from '../values/collection.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { integerLiteral } from '../values/numeric.ts'
import {
  type QuantityValue,
  SYSTEM_BOOLEAN,
  SYSTEM_DATE,
  SYSTEM_DATETIME,
  SYSTEM_DECIMAL,
  SYSTEM_INTEGER,
  SYSTEM_LONG,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  SYSTEM_TIME,
  toCollection,
  type TypedValue,
  unwrapAll,
} from '../values/typed-value.ts'
import { alsoCollecting, forEachCollecting } from './async.ts'
import {
  bodyContext,
  type EvaluationContext,
  type HostFunction,
  isRunning,
  resolveEnvironmentVariable,
  scopeFor,
} from './context.ts'
import { evaluateInstanceSelector } from './instance-selector.ts'
import { navigateIdentifier } from './navigation.ts'
import { evaluateBinary, evaluateTypeOp, evaluateUnary } from './operators/index.ts'
import { resolveHostCall } from './type-matching.ts'

function evaluateArgument(node: AstNode, context: EvaluationContext, _input: TypedValue[]): TypedValue[] {
  // Arguments evaluate against $this (the current context item), not the function's
  // input collection: `name.given.combine(name.family)` resolves name.family on the
  // Patient. Lambda-style functions bind their own frame first, so they see each item.
  return evaluateNode(node, scopeFor(context, node), context.frame.thisValue)
}

/**
 * Calls a host function after focus-type dispatch. Expression functions keep
 * typed values, use the call focus as `$this`, and apply their local environment.
 * Native functions receive eagerly evaluated plain JavaScript values.
 */
function evaluateHostFunction(
  name: string,
  entry: HostFunction,
  args: AstNode[],
  context: EvaluationContext,
  input: TypedValue[]
): TypedValue[] {
  // An empty focus has no type to choose a declaration by.
  if (input.length === 0 && 'overloads' in entry && entry.overloads.length > 1) {
    return []
  }
  const host = resolveHostCall(name, entry, context, input)
  if ('ast' in host) {
    if (args.length > 0) {
      throw new FhirPathTypeError(`Function '${name}' expects ${describeArity(0, 0)}, got ${args.length} arguments`)
    }
    if (isRunning(context, host.declaration)) {
      throw new FhirPathRuntimeError(
        `Expression-defined function '${name}' calls itself, directly or through another function`
      )
    }
    // The body sees the input as $this, its own environment and functions,
    // and a variable scope of its own, so its defineVariable() bindings stay
    // local to the body. A DTO column's scope starts empty (`ownVariables`).
    const result = evaluateNode(host.ast, bodyContext(context, input, host), input)
    return host.criteria === true ? wrapBoolean(criteriaBoolean(result)) : result
  }
  const minArity = host.minArity ?? 0
  const maxArity = host.maxArity ?? Number.POSITIVE_INFINITY
  if (args.length < minArity || args.length > maxArity) {
    throw new FhirPathTypeError(
      `Function '${name}' expects ${describeArity(minArity, maxArity)}, got ${args.length} arguments`
    )
  }
  const argValues = args.map(node => unwrapAll(evaluateArgument(node, context, input)))
  return toCollection(host.fn(unwrapAll(input), ...argValues))
}

/** Evaluate one AST node against an input collection. */
export function evaluateNode(node: AstNode, context: EvaluationContext, input: TypedValue[]): TypedValue[] {
  switch (node.kind) {
    case 'null':
      return []
    case 'boolean':
      return [{ type: SYSTEM_BOOLEAN, value: node.value }]
    case 'string':
      return [{ type: SYSTEM_STRING, value: node.value }]
    case 'number':
    case 'date':
    case 'dateTime':
    case 'time':
    case 'quantity':
      return [evaluateLiteral(node)]
    case 'identifier':
      return navigateIdentifier(context, node.name, input)
    case 'special':
      return evaluateSpecialVariable(node.name, context)
    case 'external':
      return resolveEnvironmentVariable(context, node.name)
    case 'dot':
      return evaluateNode(node.right, context, evaluateNode(node.left, context, input))
    case 'indexer':
      return evaluateIndexer(node.target, node.index, context, input)
    case 'call': {
      const host = context.functions.get(node.name)
      if (host !== undefined) {
        return evaluateHostFunction(node.name, host, node.args, context, input)
      }
      // Each function argument evaluates in its own defineVariable() scope.
      return lookupFunction(node.name, node.args.length).evaluate(context, input, node.args, evaluateArgument, node)
    }
    case 'unary':
      return evaluateUnary(context, node.operator, evaluateNode(node.operand, context, input))
    case 'binary': {
      if (isUnion(node) && isUnion(node.left)) {
        return evaluateUnionChain(node, context, input)
      }
      // Operator operands are separate chains; variables defined in one are not
      // visible in the other (locked by the official defineVariable tests). Being
      // independent, a suspended left operand also collects the right's requests.
      const right = (): TypedValue[] => evaluateNode(node.right, scopeFor(context, node.right), input)
      let left: TypedValue[]
      try {
        left = evaluateNode(node.left, scopeFor(context, node.left), input)
      } catch (error) {
        throw alsoCollecting(error, right)
      }
      return evaluateBinary(context, node.operator, left, right)
    }
    case 'typeOp':
      return evaluateTypeOp(context, node.operator, evaluateNode(node.operand, context, input), node.type)
    case 'instance':
      return evaluateInstanceSelector(node, context, input, evaluateNode)
    /* v8 ignore start -- exhaustive fallback, unreachable for real ASTs */
    default: {
      const unreachable: never = node
      throw new FhirPathRuntimeError(`Unhandled node ${String(unreachable)}`)
    }
    /* v8 ignore stop */
  }
}

function isUnion(node: AstNode): node is AstNode & { kind: 'binary' } {
  return node.kind === 'binary' && node.operator === '|'
}

/**
 * `a | b | c`, which nests to the left, with the duplicates removed once: `|` gets
 * the items of all the operands together. `(a | b) | c` keeps the same items,
 * because one that `a | b` keeps equals none before it.
 */
function evaluateUnionChain(chain: AstNode, context: EvaluationContext, input: TypedValue[]): TypedValue[] {
  const operands: AstNode[] = []
  let node = chain
  for (; isUnion(node); node = node.left) {
    operands.push(node.right)
  }
  operands.push(node)
  const items: TypedValue[] = []
  forEachCollecting(operands.reverse(), operand => {
    for (const item of evaluateNode(operand, scopeFor(context, operand), input)) {
      items.push(item)
    }
  })
  return evaluateBinary(context, '|', items, () => [])
}

type LiteralNode = Extract<AstNode, { kind: 'number' | 'date' | 'dateTime' | 'time' | 'quantity' }>

/** The values of literals already read, by node: an expression evaluated many times parses each once. */
const literals = new WeakMap<LiteralNode, TypedValue>()

/**
 * A literal as a new item, which `evaluateTyped()` may stamp and return. The
 * value it holds is shared by the evaluations: a Decimal or a Temporal, frozen
 * so that no host changes the expression, or a primitive. A Quantity is a plain
 * object, so each item gets its own.
 */
function evaluateLiteral(node: LiteralNode): TypedValue {
  let literal = literals.get(node)
  if (literal === undefined) {
    literal = parseLiteral(node)
    const { value } = literal
    Object.freeze(node.kind === 'quantity' ? (value as QuantityValue).value : value)
    literals.set(node, literal)
  }
  return {
    type: literal.type,
    value: node.kind === 'quantity' ? { ...(literal.value as QuantityValue) } : literal.value,
  }
}

function parseLiteral(node: LiteralNode): TypedValue {
  switch (node.kind) {
    case 'number':
      return node.isLong === true
        ? { type: SYSTEM_LONG, value: BigInt(node.text) }
        : evaluateNumberLiteral(node.text, node.isDecimal)
    case 'date':
      return { type: SYSTEM_DATE, value: parseTemporalLiteral('date', node.text) }
    case 'dateTime':
      return { type: SYSTEM_DATETIME, value: parseTemporalLiteral('dateTime', node.text) }
    case 'time':
      return { type: SYSTEM_TIME, value: parseTemporalLiteral('time', node.text) }
    case 'quantity':
      return evaluateQuantityLiteral(node.value, node.unit, node.unitKind)
  }
}

function evaluateNumberLiteral(text: string, isDecimal: boolean): TypedValue {
  if (isDecimal) {
    return { type: SYSTEM_DECIMAL, value: parseDecimalLiteral(text) }
  }
  // Through Decimal rather than a JS double, which loses precision above 2^53.
  return integerLiteral(text)
}

function parseDecimalLiteral(text: string): Decimal {
  const parsed = Decimal.fromString(text)
  /* v8 ignore next 3 -- the lexer only emits parseable decimal literals */
  if (parsed === undefined) {
    throw new FhirPathRuntimeError(`Invalid decimal literal ${text}`)
  }
  return parsed
}

function parseTemporalLiteral(kind: 'date' | 'dateTime' | 'time', text: string): Temporal {
  const parsed =
    kind === 'date'
      ? Temporal.parseDate(text)
      : kind === 'dateTime'
        ? Temporal.parseDateTime(text)
        : Temporal.parseTime(text)
  if (!parsed) {
    throw new FhirPathRuntimeError(`Invalid ${kind} literal @${kind === 'time' ? 'T' : ''}${text}`)
  }
  return parsed
}

function evaluateQuantityLiteral(value: string, unit: string, unitKind: 'ucum' | 'calendar'): TypedValue {
  return {
    type: SYSTEM_QUANTITY,
    value: {
      value: parseDecimalLiteral(value),
      unit,
      calendar: unitKind === 'calendar',
    },
  }
}

function evaluateSpecialVariable(name: 'this' | 'index' | 'total', context: EvaluationContext): TypedValue[] {
  const frame = context.frame
  switch (name) {
    case 'this':
      return frame.thisValue
    case 'index': {
      let current: typeof frame | undefined = frame
      while (current && current.index === undefined && current.hidesIndex === undefined) {
        current = current.parent
      }
      if (current?.hidesIndex !== undefined) {
        throw new FhirPathTypeError(`$index is undefined inside ${current.hidesIndex}() keys`)
      }
      if (!current || current.index === undefined) {
        throw new FhirPathTypeError('$index is only defined inside iteration functions')
      }
      return [{ type: SYSTEM_INTEGER, value: current.index }]
    }
    case 'total': {
      let current: typeof frame | undefined = frame
      while (current && current.total === undefined) {
        current = current.parent
      }
      if (!current || current.total === undefined) {
        throw new FhirPathTypeError('$total is only defined inside aggregate()')
      }
      return current.total
    }
    /* v8 ignore start -- the parser only produces the three names above */
    default:
      return []
    /* v8 ignore stop */
  }
}

function evaluateIndexer(
  target: AstNode,
  indexNode: AstNode,
  context: EvaluationContext,
  input: TypedValue[]
): TypedValue[] {
  const collection = evaluateNode(target, context, input)
  const index = singleton(evaluateNode(indexNode, context, input), SYSTEM_INTEGER)
  if (index === undefined) {
    return []
  }
  // The singleton check already guarantees an Integer, and out-of-range (including
  // negative) array access yields undefined, which is the spec's empty result.
  const item = collection[index.value as number]
  /* v8 ignore next -- both halves run across the suites; v8 misattributes this line */
  return item === undefined ? [] : [item]
}
