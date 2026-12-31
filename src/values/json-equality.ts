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
 * A value built by host code can hold what JSON cannot: a property whose value
 * is `undefined`, or an array with a hole. An object's child elements sit under
 * the element keys `Object.keys` lists, less each one that holds `undefined`,
 * which `JSON.stringify` leaves out. A property that holds `null` is a child,
 * since JSON holds it, although navigation reads nothing from either. A hole
 * in an array is an `undefined` item. Two values then compare alike whichever
 * side each is on.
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
    return Array.isArray(a) && Array.isArray(b) && sameItems(a, b, index => jsonEquals(a[index], b[index]))
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    return (
      sameChildren(left, right, isElementKey, key => jsonEquals(left[key], right[key])) &&
      sameSidecars(left, right, jsonEquals)
    )
  }
  return false
}

/**
 * Whether two arrays have one length and the same item at every index, judged
 * by `same`. The loop visits a hole, which `every` would skip.
 */
export function sameItems(a: readonly unknown[], b: readonly unknown[], same: (index: number) => boolean): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let index = 0; index < a.length; index++) {
    if (!same(index)) {
      return false
    }
  }
  return true
}

/**
 * Whether two objects hold child elements under the same keys, among the keys
 * `isChild` accepts, with the pair under each key judged by `same`. A property
 * that holds `undefined` is no child.
 */
export function sameChildren(
  a: Record<string, unknown>,
  b: Record<string, unknown>,
  isChild: (key: string) => boolean,
  same: (key: string) => boolean
): boolean {
  // No set and no filtered arrays: this runs for every pair of objects that `=` and `~` compare.
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  // Counts the children of `a`, each one a child of `b`, less the children of `b`: at zero the keys are the same.
  let unpaired = 0
  for (let index = 0; index < keysA.length; index++) {
    const key = keysA[index] as string
    if (isChild(key) && a[key] !== undefined) {
      // `b` holds a child under `key` only when `key` is one of `keysB`: a property `b` inherits, or one
      // that is not enumerable, is no child of it. Two values from one writer list their keys in one
      // order, so the same index usually answers.
      const held = b[key] !== undefined && (keysB[index] === key || Object.prototype.propertyIsEnumerable.call(b, key))
      if (!held || !same(key)) {
        return false
      }
      unpaired++
    }
  }
  for (const key of keysB) {
    if (isChild(key) && b[key] !== undefined) {
      unpaired--
    }
  }
  return unpaired === 0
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
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.max(a.length, b.length); index++) {
      if (!same(a[index] ?? NO_CHILDREN, b[index] ?? NO_CHILDREN)) {
        return false
      }
    }
    return true
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    // An item with no `id` or `extension` is `null` in the array, and a missing or empty sibling has none at all.
    const [array, other] = Array.isArray(a) ? [a, b] : [b as unknown[], a]
    return array.every(item => same(item ?? NO_CHILDREN, NO_CHILDREN)) && same(NO_CHILDREN, other ?? NO_CHILDREN)
  }
  return same(a ?? NO_CHILDREN, b ?? NO_CHILDREN)
}

const EMPTY_OBJECT_KEY = '{}'

function isPlainObject(value: object): boolean {
  const prototype: unknown = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Canonical string key for `jsonEquals`: when both `a` and `b` produce a key,
 * their keys match if and only if `jsonEquals(a, b)` is true. A property that
 * holds `undefined` is no child here either. Returns undefined for the other
 * values JSON cannot hold (`NaN`, an `undefined` array item, non-plain objects,
 * sparse arrays, cycles) so callers can fall back to `jsonEquals`.
 */
export function jsonEqualityKey(value: unknown): string | undefined {
  return encodeJsonKey(value, new Set())
}

function encodeJsonKey(value: unknown, seen: Set<object>): string | undefined {
  if (value === null) {
    return 'null'
  }
  const kind = typeof value
  if (kind === 'boolean') {
    return value ? 'true' : 'false'
  }
  if (kind === 'number') {
    return Number.isNaN(value) ? undefined : `N${String(value)}`
  }
  if (kind === 'string') {
    return JSON.stringify(value)
  }
  if (kind !== 'object') {
    return undefined
  }
  const object = value as object
  if (seen.has(object)) {
    return undefined
  }
  if (Array.isArray(object)) {
    seen.add(object)
    const parts: string[] = []
    for (let index = 0; index < object.length; index++) {
      if (!(index in object)) {
        seen.delete(object)
        return undefined
      }
      const part = encodeJsonKey(object[index], seen)
      if (part === undefined) {
        seen.delete(object)
        return undefined
      }
      parts.push(part)
    }
    seen.delete(object)
    return `[${parts.join(',')}]`
  }
  if (!isPlainObject(object)) {
    return undefined
  }
  seen.add(object)
  const record = object as Record<string, unknown>
  const keys = Object.keys(record).sort()
  const entries: string[] = []
  for (const key of keys) {
    const child = record[key]
    if (isElementKey(key)) {
      if (child === undefined) {
        continue
      }
      const encoded = encodeJsonKey(child, seen)
      if (encoded === undefined) {
        seen.delete(object)
        return undefined
      }
      entries.push(`${JSON.stringify(key)}:${encoded}`)
    } else {
      const encoded = encodeSidecarKey(child, seen)
      if (encoded === undefined) {
        seen.delete(object)
        return undefined
      }
      if (encoded !== EMPTY_OBJECT_KEY) {
        entries.push(`${JSON.stringify(key)}:${encoded}`)
      }
    }
  }
  seen.delete(object)
  return `{${entries.join(',')}}`
}

function encodeSidecarKey(sidecar: unknown, seen: Set<object>): string | undefined {
  if (sidecar === undefined || sidecar === null) {
    return EMPTY_OBJECT_KEY
  }
  if (!Array.isArray(sidecar)) {
    return encodeJsonKey(sidecar, seen)
  }
  if (seen.has(sidecar)) {
    return undefined
  }
  seen.add(sidecar)
  const slots: string[] = []
  for (let index = 0; index < sidecar.length; index++) {
    const slot = sidecar[index]
    if (slot === undefined || slot === null) {
      slots.push(EMPTY_OBJECT_KEY)
      continue
    }
    const encoded = encodeJsonKey(slot, seen)
    if (encoded === undefined) {
      seen.delete(sidecar)
      return undefined
    }
    slots.push(encoded)
  }
  seen.delete(sidecar)
  while (slots.length > 0 && slots[slots.length - 1] === EMPTY_OBJECT_KEY) {
    slots.pop()
  }
  return slots.length === 0 ? EMPTY_OBJECT_KEY : `[${slots.join(',')}]`
}
