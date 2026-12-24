import { withFrame } from '../engine/context.ts'
import { compareValues } from '../engine/operators/comparison.ts'
import { FhirPathTypeError } from '../errors.ts'
import { Decimal } from '../values/decimal.ts'
import { asNumeric, type NumericOperand, numericResult, widerKind } from '../values/numeric.ts'
import { addQuantities, coerceQuantity, withCalendarWord } from '../values/quantity.ts'
import {
  type QuantityValue,
  SYSTEM_DATE,
  SYSTEM_DATETIME,
  SYSTEM_DECIMAL,
  SYSTEM_INTEGER,
  SYSTEM_LONG,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  SYSTEM_TIME,
  systemTypeOf,
  type TypedValue,
} from '../values/typed-value.ts'
import { argAt, registerFunction } from './registry.ts'

registerFunction('aggregate', {
  minArity: 1,
  maxArity: 2,
  evaluate: (context, input, args, evaluateNode) => {
    let total: TypedValue[] = args.length === 2 ? evaluateNode(argAt(args, 1), context, input) : []
    input.forEach((item, index) => {
      total = withFrame(context, { thisValue: [item], index, total }, frameContext =>
        evaluateNode(argAt(args, 0), frameContext, [item])
      )
    })
    return total
  },
})

const NUMBER_TYPES = [SYSTEM_INTEGER, SYSTEM_LONG, SYSTEM_DECIMAL]
const NUMERIC_TYPES = [...NUMBER_TYPES, SYSTEM_QUANTITY]
const ORDERED_TYPES = [...NUMERIC_TYPES, SYSTEM_DATE, SYSTEM_DATETIME, SYSTEM_TIME, SYSTEM_STRING]

/**
 * The one System type every item of an aggregate's input shares (spec
 * "Aggregates": "All items in the input collection SHALL be the same type").
 * A FHIR primitive counts as its System type and any FHIR Quantity, such as
 * Age, as System.Quantity. Numbers of different types convert to the widest one,
 * as the operands of `+` do: JSON has one number type, so `[1, 2.5]` mixes
 * Integer and Decimal by its values alone. A type outside `accepted` or a second
 * type of another kind throws.
 * Undefined when an item is a primitive with no value: the aggregate is then
 * empty, as an arithmetic operator on that item is.
 */
function sharedType(name: string, input: TypedValue[], accepted: readonly string[]): string | undefined {
  let shared: string | undefined
  let valueless = false
  for (const item of input) {
    valueless ||= item.value === undefined
    const type = coerceQuantity(item) ? SYSTEM_QUANTITY : systemTypeOf(item)
    if (type === undefined || !accepted.includes(type)) {
      throw new FhirPathTypeError(`${name}() is not defined for ${item.type}`)
    }
    const bothNumbers = shared !== undefined && NUMBER_TYPES.includes(shared) && NUMBER_TYPES.includes(type)
    if (shared !== undefined && shared !== type && !bothNumbers) {
      throw new FhirPathTypeError(`${name}() expects items of one type, found ${shared} and ${type}`)
    }
    shared = type
  }
  return valueless ? undefined : shared
}

/**
 * Quantity collections add by pairwise-aligning units, exactly like repeated
 * `+`: (1 'cm' | 3 'cm' | 1 'm').sum() = 104 'cm'. Empty when any pair of units
 * cannot align.
 */
function sumQuantities(input: TypedValue[]): QuantityValue | undefined {
  const [first, ...rest] = input.map(item => coerceQuantity(item) as QuantityValue)
  let total = first as QuantityValue | undefined
  for (const quantity of rest) {
    total = total && addQuantities(total, quantity)
  }
  return total
}

/** The total of numbers, in the widest of their kinds. */
function sumNumbers(input: TypedValue[]): NumericOperand {
  return input
    .map(item => asNumeric(item) as NumericOperand)
    .reduce((a, b) => ({ kind: widerKind(a.kind, b.kind), value: a.value.add(b.value) }))
}

// Convenience aggregates (FHIRPath 3.0.0, trial use). All four are empty for empty input.
registerFunction('sum', {
  minArity: 0,
  maxArity: 0,
  evaluate: (_context, input) => {
    if (input.length === 0) {
      return []
    }
    const type = sharedType('sum', input, NUMERIC_TYPES)
    if (type === undefined) {
      return []
    }
    if (type === SYSTEM_QUANTITY) {
      const total = sumQuantities(input)
      return total === undefined ? [] : [{ type: SYSTEM_QUANTITY, value: total }]
    }
    // An Integer or Long total outside its type's range overflows: empty.
    const total = sumNumbers(input)
    return numericResult(total.value, total.kind)
  },
})

/**
 * min() and max() return the extreme item itself, compared as the comparison
 * operators compare (spec "Aggregates"). When two items have no order, such as
 * dates of different precision or quantities whose units do not convert, the
 * result is empty, as `<` is.
 */
function extremum(name: string, keep: (comparison: number) => boolean): void {
  registerFunction(name, {
    minArity: 0,
    maxArity: 0,
    evaluate: (_context, input) => {
      if (input.length === 0) {
        return []
      }
      if (sharedType(name, input, ORDERED_TYPES) === undefined) {
        return []
      }
      let best = input[0] as TypedValue
      for (const item of input.slice(1)) {
        const comparison = compareValues(item, best)
        if (comparison === undefined) {
          return []
        }
        if (keep(comparison)) {
          best = item
        }
      }
      return [best]
    },
  })
}

extremum('min', comparison => comparison < 0)
extremum('max', comparison => comparison > 0)

registerFunction('avg', {
  minArity: 0,
  maxArity: 0,
  evaluate: (_context, input) => {
    if (input.length === 0) {
      return []
    }
    const type = sharedType('avg', input, NUMERIC_TYPES)
    if (type === undefined) {
      return []
    }
    const count = Decimal.fromString(String(input.length)) as Decimal
    if (type === SYSTEM_QUANTITY) {
      const total = sumQuantities(input)
      const average = total?.value.divide(count)
      return total === undefined || average === undefined
        ? []
        : [{ type: SYSTEM_QUANTITY, value: withCalendarWord({ ...total, value: average }) }]
    }
    // Integer and Long items convert to Decimal (spec "avg").
    const average = sumNumbers(input).value.divide(count)
    /* v8 ignore next -- the divisor is the non-zero item count */
    return average === undefined ? [] : [{ type: SYSTEM_DECIMAL, value: average }]
  },
})
