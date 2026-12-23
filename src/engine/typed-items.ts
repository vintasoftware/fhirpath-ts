import { FhirPathTypeError } from '../errors.ts'
import { booleanSingleton, singleton } from '../values/collection.ts'
import type { Representation } from '../values/shared-functions.ts'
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
