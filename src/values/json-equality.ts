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
  return key.charCodeAt(0) !== 95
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
  for (const key in a) {
    if (!isElementKey(key) && !sameSidecar(a[key], b[key], same)) {
      return false
    }
  }
  for (const key in b) {
    // The first loop compared a sibling that `a` has too. Comparing it again would double the work at each depth.
    if (
      !isElementKey(key) &&
      !Object.prototype.propertyIsEnumerable.call(a, key) &&
      !sameSidecar(a[key], b[key], same)
    ) {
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

/** How deep `jsonHash` reads: a CodeableConcept down to the codes of its codings. */
const HASH_DEPTH = 3
/** How many items of an array `jsonHash` reads. */
const HASH_ITEMS = 8

/**
 * A number that is the same for two values that are `jsonEquals`. Different
 * values may share one, so confirm a match with `jsonEquals`. It reads the top
 * levels only, `_field` siblings left out, so its cost is bounded and a cycle ends.
 */
export function jsonHash(value: unknown, depth: number = HASH_DEPTH): number {
  switch (typeof value) {
    case 'string':
      return textHash(value)
    case 'number':
      // -0 equals 0, and both terms give them one hash.
      return Math.imul(value | 0, 0x9e3779b1) ^ (((value % 1) * 0x10000) | 0)
    case 'boolean':
      return value ? 1 : 2
    case 'object':
      break
    default:
      return 3
  }
  if (value === null) {
    return 4
  }
  if (Array.isArray(value)) {
    let hash = value.length
    if (depth > 0) {
      for (let index = 0; index < value.length && index < HASH_ITEMS; index++) {
        hash = Math.imul(hash, 31) + jsonHash(value[index], depth - 1)
      }
    }
    return hash | 0
  }
  let hash = 5
  if (depth > 0) {
    const record = value as Record<string, unknown>
    for (const name of Object.keys(record)) {
      const child = record[name]
      if (child !== undefined && isElementKey(name)) {
        // A sum, because the order of the keys does not matter.
        hash += Math.imul(textHash(name) ^ Math.imul(jsonHash(child, depth - 1), 0x85ebca6b), 0x9e3779b1)
      }
    }
  }
  return hash | 0
}

/** Reads the start and the end of a long text: links and ids differ at the end. */
function textHash(text: string): number {
  const { length } = text
  let hash = length
  const head = Math.min(length, 8)
  for (let index = 0; index < head; index++) {
    hash = Math.imul(hash, 31) + text.charCodeAt(index)
  }
  for (let index = Math.max(head, length - 16); index < length; index++) {
    hash = Math.imul(hash, 31) + text.charCodeAt(index)
  }
  return hash | 0
}

/** The key of a value without children: `{}`, and a sidecar that is absent, `null`, or empty. */
const NO_CHILDREN_KEY = 0

/**
 * Keys with the meaning of `jsonEqualityKey`, as small numbers that this
 * instance gives to each distinct value. The key of an object or array comes
 * from the keys of its children, and each object is read once, so the keys of a
 * value and of everything under it cost one walk. An instance remembers the
 * objects it read: keep it for one operation, during which nothing changes them.
 */
export class JsonKeys {
  readonly #strings = new Map<string, number>()
  readonly #numbers = new Map<number, number>()
  /** Booleans, `null`, and the texts that name an array's or an object's children by key. */
  readonly #composites = new Map<string, number>()
  /** The key of each object read; `null` when it has none, and while it is being read, which finds a cycle. */
  readonly #objects = new Map<object, number | null>()
  #last = NO_CHILDREN_KEY

  /** The key of a value, or undefined when it has none. */
  of(value: unknown): number | undefined {
    switch (typeof value) {
      case 'string':
        return this.#keyIn(this.#strings, value)
      case 'number':
        return Number.isNaN(value) ? undefined : this.#keyIn(this.#numbers, value)
      case 'boolean':
        return this.#keyIn(this.#composites, value ? 'true' : 'false')
      case 'object':
        return value === null ? this.#keyIn(this.#composites, 'null') : this.#ofObject(value)
      default:
        return undefined
    }
  }

  #keyIn<Value>(known: Map<Value, number>, value: Value): number {
    let key = known.get(value)
    if (key === undefined) {
      key = ++this.#last
      known.set(value, key)
    }
    return key
  }

  #ofObject(object: object): number | undefined {
    const known = this.#objects.get(object)
    if (known !== undefined) {
      return known ?? undefined
    }
    this.#objects.set(object, null)
    const text = Array.isArray(object) ? this.#arrayText(object) : this.#recordText(object)
    if (text === undefined) {
      return undefined
    }
    const key = text === '' ? NO_CHILDREN_KEY : this.#keyIn(this.#composites, text)
    this.#objects.set(object, key)
    return key
  }

  #arrayText(items: readonly unknown[]): string | undefined {
    let text = '['
    for (let index = 0; index < items.length; index++) {
      // A hole reads as undefined, which has no key.
      const key = this.of(items[index])
      if (key === undefined) {
        return undefined
      }
      text += `${key},`
    }
    return text
  }

  /** Empty when the object has no children. */
  #recordText(object: object): string | undefined {
    if (!isPlainObject(object)) {
      return undefined
    }
    const record = object as Record<string, unknown>
    let text = ''
    for (const name of Object.keys(record).sort()) {
      const child = record[name]
      const element = isElementKey(name)
      if (element && child === undefined) {
        continue
      }
      const key = element ? this.of(child) : this.#ofSidecar(child)
      if (key === undefined) {
        return undefined
      }
      if (element || key !== NO_CHILDREN_KEY) {
        text += `${this.#keyIn(this.#strings, name)}:${key},`
      }
    }
    return text
  }

  /** The key of a `_field` sibling. Trailing items without children count as absent. */
  #ofSidecar(sidecar: unknown): number | undefined {
    if (sidecar === undefined || sidecar === null) {
      return NO_CHILDREN_KEY
    }
    if (!Array.isArray(sidecar)) {
      return this.of(sidecar)
    }
    let text = '['
    let used = 0
    for (let index = 0; index < sidecar.length; index++) {
      const key = this.of(sidecar[index] ?? NO_CHILDREN)
      if (key === undefined) {
        return undefined
      }
      text += `${key},`
      if (key !== NO_CHILDREN_KEY) {
        used = text.length
      }
    }
    return used === 0 ? NO_CHILDREN_KEY : this.#keyIn(this.#composites, text.slice(0, used))
  }
}
