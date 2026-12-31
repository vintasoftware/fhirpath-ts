import { EqualityIndex, MAX_COMPARED_ITEMS } from '../engine/operators/equality.ts'
import type { TypedValue } from '../values/typed-value.ts'

/**
 * Objects that equal nothing else in a test, enough that `EqualityIndex`, and so
 * `distinct()` and `|`, finds every other item by key. With fewer items it only
 * compares them, and a test of the keys passes whatever the keys are.
 */
export const UNRELATED: readonly object[] = Array.from({ length: MAX_COMPARED_ITEMS + 1 }, (_, unrelated) => ({
  unrelated,
}))

/** Different JSON with the hash of `value`, which leaves `_field` siblings out. */
function lookalikes(value: object): object[] {
  return UNRELATED.map((_, index) => ({ ...value, _lookalike: { id: `${index}` } }))
}

/**
 * An index for each way that `EqualityIndex` holds an item: among a few that it
 * compares, by key, and among many items that share its hash. In all of them,
 * only `item` can equal another item of the test.
 */
export function indexesHolding(item: TypedValue): EqualityIndex[] {
  const unrelated = UNRELATED.map(value => ({ type: 'Object', value }))
  const { value, primitiveElement } = item
  const sharingHash: TypedValue[] =
    value === undefined
      ? lookalikes(primitiveElement ?? {}).map(element => ({ ...item, primitiveElement: element }))
      : typeof value === 'object' && value !== null && !Array.isArray(value)
        ? lookalikes(value).map(other => ({ type: 'Object', value: other }))
        : []
  return [[], unrelated, [...unrelated, ...sharingHash]].map(others => new EqualityIndex([...others, item]))
}
