import { withFrame } from '../engine/context.ts'
import { sharedFunction, typedItems } from '../engine/typed-items.ts'
import type { AstNode } from '../parser/ast.ts'
import type { Argument } from '../values/shared-functions.ts'
import { SHARED_FUNCTIONS, type SharedFunctionRule, type SharedName } from '../values/shared-rules.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { registerFunction } from './registry.ts'

/** Registers the functions that the interpreter shares with a precompiled build. */
for (const [name, rule] of Object.entries<SharedFunctionRule>(SHARED_FUNCTIONS)) {
  const run = sharedFunction(name as SharedName)
  registerFunction(name, {
    minArity: rule.arity[0],
    maxArity: rule.arity[1],
    evaluate: (context, input, args, evaluateNode) => {
      const argument = (node: AstNode): Argument<TypedValue> =>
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
