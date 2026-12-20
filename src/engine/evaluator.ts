import '../functions/install.ts'

import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { describeArity, lookupFunction } from '../functions/registry.ts'
import type { AstNode } from '../parser/ast.ts'
import { criteriaBoolean, singleton, wrapBoolean } from '../values/collection.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { integerLiteral } from '../values/numeric.ts'
import {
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
import { alsoCollecting } from './async.ts'
import {
  type EvaluationContext,
  forkVariables,
  type HostFunction,
  resolveEnvironmentVariable,
  withEnvOverlay,
  withFrame,
  withFunctionOverlay,
} from './context.ts'
import { evaluateInstanceSelector } from './instance-selector.ts'
import { navigateIdentifier } from './navigation.ts'
import { evaluateBinary, evaluateTypeOp, evaluateUnary } from './operators/index.ts'
import { decidedByLeft } from './operators/logic.ts'
import { resolveHostCall } from './type-matching.ts'

function evaluateArgument(node: AstNode, context: EvaluationContext, _input: TypedValue[]): TypedValue[] {
  // Arguments evaluate against $this (the current context item), not the function's
  // input collection: `name.given.combine(name.family)` resolves name.family on the
  // Patient. Lambda-style functions bind their own frame first, so they see each item.
  const forked = forkVariables(context)
  return evaluateNode(node, forked, forked.frame.thisValue)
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
  const host = resolveHostCall(name, entry, context, input)
  if ('ast' in host) {
    if (args.length > 0) {
      throw new FhirPathTypeError(`Function '${name}' expects ${describeArity(0, 0)}, got ${args.length} arguments`)
    }
    if (context.activeExpressionFunctions.has(name)) {
      throw new FhirPathRuntimeError(
        `Expression-defined function '${name}' calls itself, directly or through another function`
      )
    }
    context.activeExpressionFunctions.add(name)
    try {
      // Keep the function's environment local and recursion detection active.
      const withEnv = host.env === undefined ? context : withEnvOverlay(context, host.env)
      const withFunctions = host.functions === undefined ? withEnv : withFunctionOverlay(withEnv, host.functions)
      const scoped = host.ownVariables === true ? { ...withFunctions, variables: new Map() } : withFunctions
      // withFrame rebinds $this to the input and forks variables, so the
      // body's defineVariable() bindings stay local to the body.
      const result = withFrame(scoped, { thisValue: input }, forked => evaluateNode(host.ast, forked, input))
      // Inside the try, so a body that returns several items still removes its
      // name from activeExpressionFunctions on the way out.
      return host.criteria === true ? wrapBoolean(criteriaBoolean(result)) : result
    } finally {
      context.activeExpressionFunctions.delete(name)
    }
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
      return [
        node.isLong === true
          ? { type: SYSTEM_LONG, value: BigInt(node.text) }
          : evaluateNumberLiteral(node.text, node.isDecimal),
      ]
    case 'date':
      return [{ type: SYSTEM_DATE, value: parseTemporalLiteral('date', node.text) }]
    case 'dateTime':
      return [{ type: SYSTEM_DATETIME, value: parseTemporalLiteral('dateTime', node.text) }]
    case 'time':
      return [{ type: SYSTEM_TIME, value: parseTemporalLiteral('time', node.text) }]
    case 'quantity':
      return [evaluateQuantityLiteral(node.value, node.unit, node.unitKind)]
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
      // Operator operands are separate chains; variables defined in one are not
      // visible in the other (locked by the official defineVariable tests). Being
      // independent, a suspended left operand also collects the right's requests.
      let left: TypedValue[]
      try {
        left = evaluateNode(node.left, forkVariables(context), input)
      } catch (error) {
        throw alsoCollecting(error, () => evaluateNode(node.right, forkVariables(context), input))
      }
      return (
        decidedByLeft(node.operator, left) ??
        evaluateBinary(context, node.operator, left, evaluateNode(node.right, forkVariables(context), input))
      )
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
