import { EqualityIndex, MAX_COMPARISONS } from '../engine/operators/equality.ts'
import { toTypedValue, type TypedValue } from '../values/typed-value.ts'

/**
 * Numbers that equal nothing else in a test, enough that `EqualityIndex`, and so
 * `distinct()` and `|`, finds every other number and quantity by key. With fewer
 * numbers it only compares them, and a test of the keys passes whatever the keys are.
 */
export const UNRELATED: readonly number[] = Array.from({ length: MAX_COMPARISONS + 1 }, (_, index) => 1_000_000 + index)

/** Different JSON with the hash of `value`, which leaves `_field` siblings out. */
function lookalikes(value: object): object[] {
  return UNRELATED.map(id => ({ ...value, _lookalike: { id: `${id}` } }))
}

/**
 * An index for each way that `EqualityIndex` finds an item: compared with a few,
 * and by key among many that are compared the same way. In both, only `item` can
 * equal another item of the test.
 */
export function indexesHolding(item: TypedValue): EqualityIndex[] {
  const { value, primitiveElement } = item
  const sharingHash: TypedValue[] =
    value === undefined
      ? lookalikes(primitiveElement ?? {}).map(element => ({ ...item, primitiveElement: element }))
      : typeof value === 'object' && value !== null && !Array.isArray(value)
        ? lookalikes(value).map(other => ({ type: 'Object', value: other }))
        : []
  const many = [...UNRELATED.map(number => toTypedValue(number)), ...sharingHash]
  return [[], many].map(others => new EqualityIndex([...others, item]))
}
