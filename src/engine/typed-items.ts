import { FhirPathTypeError } from '../errors.ts'
import { booleanSingleton, singleton } from '../values/collection.ts'
import type { Argument, Representation } from '../values/shared-functions.ts'
import * as shared from '../values/shared-functions.ts'
import type { SharedName } from '../values/shared-rules.ts'
import { SYSTEM_BOOLEAN, SYSTEM_INTEGER, SYSTEM_STRING, systemTypeOf, type TypedValue } from '../values/typed-value.ts'
import { forEachCollecting } from './async.ts'
import { compareValues } from './operators/comparison.ts'
import { distinctItems, itemEquals } from './operators/equality.ts'

/** The interpreter's items, as the shared functions (`src/values/shared-functions.ts`) read and build them. */
export const typedItems: Representation<TypedValue> = {
  item: value => ({
    type: typeof value === 'boolean' ? SYSTEM_BOOLEAN : typeof value === 'string' ? SYSTEM_STRING : SYSTEM_INTEGER,
    value,
  }),
  boolean: booleanSingleton,
  // A primitive present only through its _field sibling has no value, and reads as empty.
  string: (items, expected) => {
    const item = singleton(items)
    if (item !== undefined && systemTypeOf(item) !== SYSTEM_STRING) {
      throw new FhirPathTypeError(`${expected}, found ${item.type}`)
    }
    return item?.value as string | undefined
  },
  integer: items => singleton(items, SYSTEM_INTEGER)?.value as number | undefined,
  compare: (left, right) => {
    const a = singleton(left)
    const b = singleton(right)
    return a === undefined || b === undefined ? undefined : compareValues(a, b)
  },
  equals: itemEquals,
  distinct: distinctItems,
  forEach: forEachCollecting,
}

/** A shared function on the interpreter's items: the input or left operand, then the arguments its rule gives. */
type SharedFunction = (as: typeof typedItems, items: TypedValue[], ...args: Argument<TypedValue>[]) => TypedValue[]

/**
 * A shared function by name. Look it up as the module loads: a key read from a
 * module namespace is slow on every evaluation. The type is written out because
 * comparing each generic signature with it costs every consumer's type check.
 */
export function sharedFunction(name: SharedName): SharedFunction {
  return (shared as unknown as Readonly<Record<SharedName, SharedFunction>>)[name]
}
