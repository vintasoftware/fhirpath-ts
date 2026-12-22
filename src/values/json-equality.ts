/**
 * `=` between FHIR complex values read as JSON (spec "= (Equals)": for complex
 * types, equality requires all child elements to be equal, recursively).
 *
 * A primitive's `id` and `extension` are its child elements. JSON keeps them in
 * a `_field` sibling of the primitive's own key, as an object, or as an array
 * with `null` for each item that has none. Two values are equal only when
 * those siblings are equal too, so two names that differ only by an extension
 * on `family` are different names. A sibling that is absent, `null`, or empty
 * has no children, and equals any other that has none.
 *
 * The evaluator and the precompiled DTO runtime both compare complex values
 * with this, so a compiled column and the engine cannot disagree on one.
 */

export const NO_CHILDREN: object = {}

/** A key that names an element, as opposed to the `_field` sibling that carries a primitive's `id` and `extension`. */
export function isElementKey(key: string): boolean {
  return !key.startsWith('_')
}

/** Deep equality of two JSON values, `_field` siblings included. */
export function jsonEquals(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => jsonEquals(item, b[index]))
    )
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const keysA = Object.keys(a)
    const keysB = Object.keys(b)
    const elementsA = keysA.filter(isElementKey)
    const elementsB = keysB.filter(isElementKey)
    return (
      elementsA.length === elementsB.length &&
      elementsA.every(key => jsonEquals((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) &&
      sameSidecars(a as Record<string, unknown>, b as Record<string, unknown>, jsonEquals)
    )
  }
  return false
}

/**
 * Whether the `_field` siblings of two JSON objects hold the same children,
 * judged by `same`. Equivalence passes its own comparison, which ignores ids.
 */
export function sameSidecars(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  same: (left: unknown, right: unknown) => boolean
): boolean {
  const names = new Set<string>()
  for (const object of [a, b]) {
    for (const key in object) {
      if (!isElementKey(key)) {
        names.add(key)
      }
    }
  }
  for (const name of names) {
    if (!sameSidecar(a[name], b[name], same)) {
      return false
    }
  }
  return true
}

function sameSidecar(a: unknown, b: unknown, same: (left: unknown, right: unknown) => boolean): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    // An item with no `id` or `extension` is `null` in the array, and a missing array has none at all.
    const left = a === undefined || a === null ? [] : a
    const right = b === undefined || b === null ? [] : b
    if (!Array.isArray(left) || !Array.isArray(right)) {
      return false
    }
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      if (!same(left[index] ?? NO_CHILDREN, right[index] ?? NO_CHILDREN)) {
        return false
      }
    }
    return true
  }
  return same(a ?? NO_CHILDREN, b ?? NO_CHILDREN)
}
