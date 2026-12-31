import { isReservedVariableName, withFrame } from '../engine/context.ts'
import { FhirPathTypeError } from '../errors.ts'
import { singleton } from '../values/collection.ts'
import { SYSTEM_STRING, systemTypeOf, type TypedValue } from '../values/typed-value.ts'
import { argAt, registerFunction } from './registry.ts'

/**
 * defineVariable(name [, value]) (FHIRPath 3.0.0, trial use). The variable joins the current
 * expression chain's scope (see EvaluationContext.variables): later links of the
 * same dot chain see it, sibling operator operands and arguments do not.
 */
registerFunction('defineVariable', {
  minArity: 1,
  maxArity: 2,
  evaluate: (context, input, args, evaluateNode) => {
    const nameNode = argAt(args, 0)
    const nameValue = singleton(evaluateNode(nameNode, context, input))
    if (nameValue === undefined || systemTypeOf(nameValue) !== SYSTEM_STRING) {
      throw new FhirPathTypeError('defineVariable() expects a String name')
    }
    const name = nameValue.value as string
    // A name that the expression does not write may come from the data.
    const written = nameNode.kind === 'string'
    if (isReservedVariableName(context, name)) {
      throw new FhirPathTypeError(
        written
          ? `Cannot override the environment variable %${name}`
          : 'defineVariable() cannot override an environment variable'
      )
    }
    if (context.variables.has(name)) {
      throw new FhirPathTypeError(
        written
          ? `Variable %${name} is already defined in this scope`
          : 'defineVariable() received the name of a variable that is already defined in this scope'
      )
    }
    // The value expression evaluates against the function input, e.g.
    // Patient.name.defineVariable('n2', skip(1).first()).
    const value: TypedValue[] =
      args.length === 2
        ? withFrame(context, { thisValue: input }, frameContext => evaluateNode(argAt(args, 1), frameContext, input))
        : input
    context.variables.set(name, value)
    return input
  },
})
