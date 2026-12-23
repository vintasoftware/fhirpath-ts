import { withFrame } from '../engine/context.ts'
import { typedItems } from '../engine/typed-items.ts'
import type { AstNode } from '../parser/ast.ts'
import * as shared from '../values/shared-functions.ts'
import { SHARED_FUNCTIONS, type SharedFunctionRule } from '../values/shared-rules.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { registerFunction } from './registry.ts'

type Argument = shared.Argument<TypedValue>
/** Any shared function, whose arity the registry has checked. */
type SharedFunction = (as: typeof typedItems, items: TypedValue[], ...args: Argument[]) => TypedValue[]

/** Registers the functions that the interpreter shares with a precompiled build. */
for (const [name, rule] of Object.entries<SharedFunctionRule>(SHARED_FUNCTIONS)) {
  const run = shared[name as keyof typeof SHARED_FUNCTIONS] as SharedFunction
  registerFunction(name, {
    minArity: rule.arity[0],
    maxArity: rule.arity[1],
    evaluate: (context, input, args, evaluateNode) => {
      const argument = (node: AstNode): Argument =>
        rule.binds === undefined
          ? () => evaluateNode(node, context, input)
          : (focus, index) =>
              withFrame(context, index === undefined ? { thisValue: focus } : { thisValue: focus, index }, frame =>
                evaluateNode(node, frame, focus)
              )
      return run(typedItems, input, ...args.map(argument))
    },
  })
}
