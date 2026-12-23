import { distinctItems, EqualityIndex } from '../engine/operators/equality.ts'
import { argAt, registerFunction } from './registry.ts'

registerFunction('intersect', {
  minArity: 1,
  maxArity: 1,
  evaluate: (context, input, args, evaluateNode) => {
    const other = evaluateNode(argAt(args, 0), context, input)
    const others = new EqualityIndex(other)
    return distinctItems(input).filter(item => others.has(item))
  },
})

registerFunction('exclude', {
  minArity: 1,
  maxArity: 1,
  evaluate: (context, input, args, evaluateNode) => {
    const other = evaluateNode(argAt(args, 0), context, input)
    // Keeps duplicates and order, unlike intersect().
    const others = new EqualityIndex(other)
    return input.filter(item => !others.has(item))
  },
})
