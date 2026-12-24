import { distinctItems, EqualityIndex } from '../engine/operators/equality.ts'
import { FhirPathTypeError } from '../errors.ts'
import { wrapBoolean } from '../values/collection.ts'
import { SYSTEM_BOOLEAN, systemTypeOf } from '../values/typed-value.ts'
import { argAt, registerFunction } from './registry.ts'

function booleanAggregate(name: string, fold: (values: (boolean | undefined)[]) => boolean) {
  registerFunction(name, {
    minArity: 0,
    maxArity: 0,
    evaluate: (_context, input) => {
      const values = input.map(item => {
        if (systemTypeOf(item) !== SYSTEM_BOOLEAN) {
          throw new FhirPathTypeError(`${name}() expects a collection of booleans, found ${item.type}`)
        }
        // Undefined for a primitive present only through its _field sibling: neither true nor false.
        return item.value as boolean | undefined
      })
      return wrapBoolean(fold(values))
    },
  })
}

booleanAggregate('allTrue', values => values.every(value => value === true))
booleanAggregate('anyTrue', values => values.some(value => value === true))
booleanAggregate('allFalse', values => values.every(value => value === false))
booleanAggregate('anyFalse', values => values.some(value => value === false))

registerFunction('isDistinct', {
  minArity: 0,
  maxArity: 0,
  evaluate: (_context, input) => wrapBoolean(distinctItems(input).length === input.length),
})

registerFunction('subsetOf', {
  minArity: 1,
  maxArity: 1,
  evaluate: (context, input, args, evaluateNode) => {
    const other = evaluateNode(argAt(args, 0), context, input)
    const others = new EqualityIndex(other)
    return wrapBoolean(input.every(item => others.has(item)))
  },
})

registerFunction('supersetOf', {
  minArity: 1,
  maxArity: 1,
  evaluate: (context, input, args, evaluateNode) => {
    const other = evaluateNode(argAt(args, 0), context, input)
    const inputs = new EqualityIndex(input)
    return wrapBoolean(other.every(item => inputs.has(item)))
  },
})
