import { Temporal } from '../../values/datetime.ts'
import { Decimal } from '../../values/decimal.ts'
import { isElementKey, jsonEqualityKey, jsonEquals, NO_CHILDREN, sameSidecars } from '../../values/json-equality.ts'
import { jsonValue } from '../../values/json-numbers.ts'
import { asNumeric } from '../../values/numeric.ts'
import {
  coerceQuantityPair,
  compareQuantities,
  hasComparator,
  promoteQuantity,
  quantitiesEquivalent,
  quantityEqualityKey,
} from '../../values/quantity.ts'
import { compareTemporal, temporalEqualityKey } from '../../values/temporal-compare.ts'
import {
  SYSTEM_BOOLEAN,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  systemTypeOf,
  type TypedValue,
  typeLocalName,
} from '../../values/typed-value.ts'
import type { BinaryOperatorTable } from './index.ts'

/**
 * Single-item `=` semantics (spec "= (Equals)"). Undefined means empty: date/time values
 * whose precisions differ, or quantities whose units cannot be compared yet.
 */
export function pairEquals(a: TypedValue, b: TypedValue): boolean | undefined {
  if (a.value === undefined || b.value === undefined) {
    // Two valueless FHIR primitives compare by their children (id and extension);
    // a valueless primitive never equals a valued item.
    return (
      a.value === undefined &&
      b.value === undefined &&
      jsonEquals(a.primitiveElement ?? NO_CHILDREN, b.primitiveElement ?? NO_CHILDREN)
    )
  }
  // Two Strings or two Booleans compare by value; none of the numeric,
  // temporal, or quantity rules below applies to them.
  const plain = plainSystemType(a)
  if (plain !== undefined && plainSystemType(b) === plain) {
    return a.value === b.value
  }
  const numericA = asNumeric(a)
  const numericB = asNumeric(b)
  if (numericA && numericB) {
    return numericA.value.equals(numericB.value)
  }
  if (a.value instanceof Temporal && b.value instanceof Temporal) {
    const comparison = compareTemporal(a.value, b.value)
    if (comparison === 'differentPrecision') {
      return undefined
    }
    return comparison === 0
  }
  const quantityPair = coerceQuantityPair(a, b)
  if (quantityPair) {
    const comparison = compareQuantities(quantityPair[0], quantityPair[1])
    return comparison === undefined ? undefined : comparison === 0
  }
  if (systemTypeOf(a) === SYSTEM_STRING && systemTypeOf(b) === SYSTEM_STRING) {
    return a.value === b.value
  }
  if (systemTypeOf(a) === SYSTEM_BOOLEAN && systemTypeOf(b) === SYSTEM_BOOLEAN) {
    return a.value === b.value
  }
  if (isComplex(a) && isComplex(b)) {
    return jsonEquals(a.value, b.value)
  }
  return false
}

/**
 * `=` as membership and deduplication use it: `in`, `contains`, and every
 * `EqualityIndex` lookup. A FHIR Quantity with a comparator, which `=` refuses,
 * is compared by its JSON here, as other complex values are, so `distinct()`,
 * `union()`, and tree walks such as `descendants()` still work on data that holds one.
 */
export function itemEquals(a: TypedValue, b: TypedValue): boolean {
  if (hasComparator(a) || hasComparator(b)) {
    return isComplex(a) && isComplex(b) && jsonEquals(a.value, b.value)
  }
  return pairEquals(a, b) === true
}

/**
 * Items indexed for `=` (`itemEquals`) lookups, in insertion order. `=` is not
 * transitive (an untyped object deep-equals a FHIR Quantity that equals another
 * by unit conversion), so a lookup index keeps every item; only deduplication
 * drops one, through `add`. Every JSON-backed item answers in O(1) amortized
 * time: Strings and Booleans by value, temporals/quantities/valueless primitives
 * through `equalityKey`, and complex objects through `jsonEqualityKey` (split
 * across all complex items and unkeyed complex items to preserve untyped-object
 * ↔ FHIR Quantity semantics). Only non-JSON values that cannot be keyed fall
 * back to linear `itemEquals` scans.
 */
export class EqualityIndex {
  readonly items: TypedValue[] = []
  private readonly keys = new Set<string>()
  /** The values of String items, which equal each other exactly when the values do. */
  private readonly strings = new Set<string>()
  /** The values of Boolean items, as text. */
  private readonly booleans = new Set<string>()
  /** Canonical JSON keys of every keyable complex item, keyed FHIR Quantities included. */
  private readonly jsonKeys = new Set<string>()
  /** Canonical JSON keys of keyable complex items that have no `equalityKey`. */
  private readonly unkeyedJsonKeys = new Set<string>()
  /** Complex items that could not produce a canonical JSON key (non-JSON values or String/Boolean-typed objects). */
  private readonly unkeyableComplex: TypedValue[] = []
  /** Valueless primitives whose `_field` children could not produce a canonical JSON key. */
  private readonly unkeyableValueless: TypedValue[] = []

  constructor(items: Iterable<TypedValue> = []) {
    for (const item of items) {
      this.insert(item)
    }
  }

  /** True when an item `=` to this one is present. */
  has(item: TypedValue): boolean {
    const plain = this.plainValues(item)
    if (plain !== undefined) {
      return plain.has(String(item.value))
    }
    const key = equalityKey(item)
    const complex = isComplex(item)
    return this.find(item, key, complex, complex ? complexJsonKey(item) : undefined)
  }

  /** Inserts the item unless an item `=` to it is present; true when inserted. */
  add(item: TypedValue): boolean {
    const plain = this.plainValues(item)
    if (plain !== undefined) {
      const text = String(item.value)
      if (plain.has(text)) {
        return false
      }
      plain.add(text)
      this.items.push(item)
      return true
    }
    const key = equalityKey(item)
    const complex = isComplex(item)
    const jKey = complex ? complexJsonKey(item) : undefined
    if (this.find(item, key, complex, jKey)) {
      return false
    }
    this.store(item, key, complex, jKey)
    return true
  }

  /** Inserts the item without looking for an equal one. */
  insert(item: TypedValue): void {
    const plain = this.plainValues(item)
    if (plain !== undefined) {
      plain.add(String(item.value))
      this.items.push(item)
      return
    }
    const key = equalityKey(item)
    const complex = isComplex(item)
    this.store(item, key, complex, complex ? complexJsonKey(item) : undefined)
  }

  /** The set a String or Boolean item's value is kept in; undefined for any other item. */
  private plainValues(item: TypedValue): Set<string> | undefined {
    if (item.value === undefined) {
      return undefined
    }
    const plain = plainSystemType(item)
    return plain === undefined ? undefined : plain === SYSTEM_STRING ? this.strings : this.booleans
  }

  private find(item: TypedValue, key: string | undefined, complex: boolean, jKey: string | undefined): boolean {
    if (item.value === undefined) {
      if (key !== undefined) {
        return (
          this.keys.has(key) ||
          (this.unkeyableValueless.length > 0 && this.unkeyableValueless.some(existing => itemEquals(existing, item)))
        )
      }
      return this.items.some(existing => existing.value === undefined && itemEquals(existing, item))
    }
    if (!complex) {
      return key !== undefined && this.keys.has(key)
    }
    if (key !== undefined) {
      if (this.keys.has(key)) {
        return true
      }
      if (jKey !== undefined) {
        return (
          this.unkeyedJsonKeys.has(jKey) ||
          (this.unkeyableComplex.length > 0 && this.unkeyableComplex.some(existing => itemEquals(existing, item)))
        )
      }
      return this.items.some(existing => isComplex(existing) && itemEquals(existing, item))
    }
    if (jKey !== undefined) {
      return (
        this.jsonKeys.has(jKey) ||
        (this.unkeyableComplex.length > 0 && this.unkeyableComplex.some(existing => itemEquals(existing, item)))
      )
    }
    return this.items.some(existing => isComplex(existing) && itemEquals(existing, item))
  }

  private store(item: TypedValue, key: string | undefined, complex: boolean, jKey: string | undefined): void {
    if (item.value === undefined) {
      if (key !== undefined) {
        this.keys.add(key)
      } else {
        this.unkeyableValueless.push(item)
      }
    } else {
      if (key !== undefined) {
        this.keys.add(key)
      }
      if (complex) {
        if (jKey !== undefined) {
          this.jsonKeys.add(jKey)
          if (key === undefined) {
            this.unkeyedJsonKeys.add(jKey)
          }
        } else {
          this.unkeyableComplex.push(item)
        }
      }
    }
    this.items.push(item)
  }
}

/** Duplicate elimination with `=` semantics: `distinct()`, `|`, `union()`, and `intersect()`. */
export function distinctItems(input: Iterable<TypedValue>): TypedValue[] {
  if (Array.isArray(input) && input.length < 2) {
    return [...input]
  }
  const distinct = new EqualityIndex()
  for (const item of input) {
    distinct.add(item)
  }
  return distinct.items
}

/**
 * A key that decides `itemEquals` on its own: two keyed items are equal exactly
 * when their keys are the same. A number takes the key of a Quantity with unit
 * '1', which it equals. A valueless FHIR primitive takes the canonical JSON key
 * of its `_field` children. Undefined for complex values other than comparator-free
 * FHIR Quantities (which `EqualityIndex` indexes via `complexJsonKey`). A String
 * or Boolean item that holds a string or boolean never reaches it: `EqualityIndex`
 * keeps those by value.
 */
function equalityKey(item: TypedValue): string | undefined {
  if (item.value === undefined) {
    const key = jsonEqualityKey(item.primitiveElement ?? NO_CHILDREN)
    return key === undefined ? undefined : `v${key}`
  }
  if (item.value instanceof Temporal) {
    return `t${temporalEqualityKey(item.value)}`
  }
  if (hasComparator(item)) {
    return undefined
  }
  const quantity = promoteQuantity(item)
  if (quantity) {
    return `q${quantityEqualityKey(quantity)}`
  }
  return undefined
}

/**
 * Canonical JSON key for a complex item. String- or Boolean-typed items holding
 * an object (invalid data) compare by `===` against each other rather than
 * `jsonEquals`, so they stay unkeyable and fall back to `itemEquals`.
 */
function complexJsonKey(item: TypedValue): string | undefined {
  const type = systemTypeOf(item)
  if (type === SYSTEM_STRING || type === SYSTEM_BOOLEAN) {
    return undefined
  }
  return jsonEqualityKey(item.value)
}

/**
 * `System.String` or `System.Boolean` for an item of that type holding a
 * string or boolean, which compares by value alone; otherwise undefined.
 */
function plainSystemType(item: TypedValue): string | undefined {
  const type = systemTypeOf(item)
  return (type === SYSTEM_STRING || type === SYSTEM_BOOLEAN) && typeof item.value !== 'object' ? type : undefined
}

/** Single-item `~` semantics (spec "~ (Equivalent)"). Never empty. */
export function pairEquivalent(a: TypedValue, b: TypedValue): boolean {
  if (a.value === undefined || b.value === undefined) {
    // Two valueless primitives are equivalent; a valueless one never matches a value.
    return a.value === undefined && b.value === undefined
  }
  const numericA = asNumeric(a)
  const numericB = asNumeric(b)
  if (numericA && numericB) {
    return numericA.value.equivalent(numericB.value)
  }
  if (a.value instanceof Temporal && b.value instanceof Temporal) {
    return compareTemporal(a.value, b.value) === 0
  }
  const quantityPair = coerceQuantityPair(a, b)
  if (quantityPair) {
    return quantitiesEquivalent(quantityPair[0], quantityPair[1])
  }
  // One typed side is enough: untyped comparison values (e.g. from %env) still get
  // FHIR semantics when compared against a model-typed Coding/CodeableConcept.
  if ((typeLocalName(a.type) === 'Coding' || typeLocalName(b.type) === 'Coding') && isComplex(a) && isComplex(b)) {
    return codingEquivalent(a.value, b.value)
  }
  if (
    (typeLocalName(a.type) === 'CodeableConcept' || typeLocalName(b.type) === 'CodeableConcept') &&
    isComplex(a) &&
    isComplex(b)
  ) {
    return codeableConceptEquivalent(a.value, b.value)
  }
  if (systemTypeOf(a) === SYSTEM_STRING && systemTypeOf(b) === SYSTEM_STRING) {
    return normalizeString(a.value as string) === normalizeString(b.value as string)
  }
  if (systemTypeOf(a) === SYSTEM_BOOLEAN && systemTypeOf(b) === SYSTEM_BOOLEAN) {
    return a.value === b.value
  }
  if (isComplex(a) && isComplex(b)) {
    return deepEquivalent(a.value, b.value)
  }
  return false
}

/** FHIR equivalence for Coding: system and code only (display and id do not matter). */
function codingEquivalent(a: unknown, b: unknown): boolean {
  const codingA = a as { system?: unknown; code?: unknown }
  const codingB = b as { system?: unknown; code?: unknown }
  return codingA.system === codingB.system && codingA.code === codingB.code
}

/** FHIR equivalence for CodeableConcept: any pair of equivalent codings. */
function codeableConceptEquivalent(a: unknown, b: unknown): boolean {
  const codingsA = ((a as { coding?: unknown[] }).coding ?? []) as unknown[]
  const codingsB = ((b as { coding?: unknown[] }).coding ?? []) as unknown[]
  return codingsA.some(one => codingsB.some(other => codingEquivalent(one, other)))
}

function isComplex(item: TypedValue): boolean {
  return (
    typeof item.value === 'object' &&
    item.value !== null &&
    !(item.value instanceof Temporal) &&
    !(item.value instanceof Decimal) &&
    item.type !== SYSTEM_QUANTITY
  )
}

function normalizeString(value: string): string {
  // "Normalizing whitespace" (spec "~ (Equivalent)") makes tab/newline/space interchangeable;
  // it does not trim or collapse runs — 'a  b' and 'a b' stay different.
  return value.replace(/\s/g, ' ').toLowerCase()
}

function asDecimalValue(value: unknown): Decimal | undefined {
  if (value instanceof Decimal) {
    return value
  }
  return typeof value === 'number' ? Decimal.fromNumber(value) : undefined
}

function deepEquivalent(a: unknown, b: unknown): boolean {
  if (a === b) {
    return true
  }
  const decimalA = asDecimalValue(a)
  const decimalB = asDecimalValue(b)
  if (decimalA !== undefined && decimalB !== undefined) {
    return decimalA.equivalent(decimalB)
  }
  if (typeof a === 'string' && typeof b === 'string') {
    return normalizeString(a) === normalizeString(b)
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((_, index) => deepEquivalent(jsonValue(a, index), jsonValue(b, index)))
    )
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    // Equivalence compares every child element but the ids, primitives' extensions included.
    const keysA = Object.keys(a).filter(isValueKey)
    const keysB = Object.keys(b).filter(isValueKey)
    return (
      keysA.length === keysB.length &&
      keysA.every(key =>
        deepEquivalent(jsonValue(a as Record<string, unknown>, key), jsonValue(b as Record<string, unknown>, key))
      ) &&
      sameSidecars(a as Record<string, unknown>, b as Record<string, unknown>, deepEquivalent)
    )
  }
  return false
}

/** Excludes a complex value's `id` and `_field` siblings; `sameSidecars` compares the siblings. */
function isValueKey(key: string): boolean {
  return key !== 'id' && isElementKey(key)
}

/** Collection `=`: empty operand → empty; different lengths → false; ordered pairwise (spec "= (Equals)"). */
export function collectionEquals(left: TypedValue[], right: TypedValue[]): boolean | undefined {
  if (left.length === 0 || right.length === 0) {
    return undefined
  }
  if (left.length !== right.length) {
    return false
  }
  let hasEmpty = false
  for (let i = 0; i < left.length; i++) {
    const pair = pairEquals(left[i] as TypedValue, right[i] as TypedValue)
    if (pair === false) {
      return false
    }
    if (pair === undefined) {
      hasEmpty = true
    }
  }
  return hasEmpty ? undefined : true
}

const MAX_PAIR_CACHE_SIZE = 4096

/** Collection `~`: both empty → true; order-independent multiset matching (bipartite matching). */
export function collectionEquivalent(left: TypedValue[], right: TypedValue[]): boolean {
  const count = left.length
  if (count !== right.length) {
    return false
  }
  if (count === 0) {
    return true
  }
  if (count === 1) {
    return pairEquivalent(left[0] as TypedValue, right[0] as TypedValue)
  }
  const matchLeft = new Int32Array(count).fill(-1)
  const matchRight = new Int32Array(count).fill(-1)
  let firstFree = 0
  let noFreeEdge: Uint8Array | undefined
  let pairCache: Uint8Array | undefined
  let parentLeft: Int32Array | undefined
  let unvisited: Int32Array | undefined
  let queue: Int32Array | undefined
  // Greedy pass: take the first free equivalent right item, skipping used ones
  // without calling pairEquivalent. When an item has no free match, augment
  // immediately so a collection with no matching stops at the first unmatched item.
  for (let i = 0; i < count; i++) {
    const item = left[i] as TypedValue
    let matched = false
    for (let j = firstFree; j < count; j++) {
      if (matchRight[j] !== -1) {
        continue
      }
      if (pairEquivalent(item, right[j] as TypedValue)) {
        matchLeft[i] = j
        matchRight[j] = i
        if (j === firstFree) {
          while (firstFree < count && matchRight[firstFree] !== -1) {
            firstFree++
          }
        }
        matched = true
        break
      }
    }
    if (!matched) {
      if (i === 0) {
        return false
      }
      if (noFreeEdge === undefined) {
        // Iterative BFS augmenting search so path length cannot overflow the call stack.
        // Any item that failed the greedy step has no equivalent item among the
        // remaining free right items (free items only shrink as matches are added).
        noFreeEdge = new Uint8Array(count)
        pairCache = count <= MAX_PAIR_CACHE_SIZE ? new Uint8Array(count * count) : undefined
        parentLeft = new Int32Array(count)
        unvisited = new Int32Array(count)
        queue = new Int32Array(count)
      }
      noFreeEdge[i] = 1
      if (
        !augmentMatch(
          i,
          left,
          right,
          matchLeft,
          matchRight,
          noFreeEdge,
          pairCache,
          parentLeft as Int32Array,
          unvisited as Int32Array,
          queue as Int32Array
        )
      ) {
        return false
      }
      while (firstFree < count && matchRight[firstFree] !== -1) {
        firstFree++
      }
    }
  }
  return true
}

function isPairEquivalent(
  left: TypedValue[],
  right: TypedValue[],
  leftIndex: number,
  rightIndex: number,
  pairCache: Uint8Array | undefined
): boolean {
  if (pairCache === undefined) {
    return pairEquivalent(left[leftIndex] as TypedValue, right[rightIndex] as TypedValue)
  }
  const key = leftIndex * right.length + rightIndex
  const cached = pairCache[key]
  if (cached !== 0) {
    return cached === 2
  }
  const equivalent = pairEquivalent(left[leftIndex] as TypedValue, right[rightIndex] as TypedValue)
  pairCache[key] = equivalent ? 2 : 1
  return equivalent
}

function augmentMatch(
  startLeft: number,
  left: TypedValue[],
  right: TypedValue[],
  matchLeft: Int32Array,
  matchRight: Int32Array,
  noFreeEdge: Uint8Array,
  pairCache: Uint8Array | undefined,
  parentLeft: Int32Array,
  unvisited: Int32Array,
  queue: Int32Array
): boolean {
  const count = right.length
  for (let j = 0; j < count; j++) {
    unvisited[j] = j
  }
  let unvisitedCount = count
  let head = 0
  let tail = 0
  queue[tail++] = startLeft
  while (head < tail && unvisitedCount > 0) {
    const leftIndex = queue[head++] as number
    const skipFree = noFreeEdge[leftIndex] === 1
    let index = 0
    while (index < unvisitedCount) {
      const j = unvisited[index] as number
      const previous = matchRight[j] as number
      if ((skipFree && previous === -1) || !isPairEquivalent(left, right, leftIndex, j, pairCache)) {
        index++
        continue
      }
      parentLeft[j] = leftIndex
      if (previous === -1) {
        let currentRight = j
        while (currentRight !== -1) {
          const currentLeft = parentLeft[currentRight] as number
          const nextRight = matchLeft[currentLeft] as number
          matchRight[currentRight] = currentLeft
          matchLeft[currentLeft] = currentRight
          currentRight = nextRight
        }
        return true
      }
      unvisited[index] = unvisited[--unvisitedCount] as number
      queue[tail++] = previous
    }
  }
  return false
}

function wrap(value: boolean | undefined): TypedValue[] {
  return value === undefined ? [] : [{ type: SYSTEM_BOOLEAN, value }]
}

export const equalityOperators = {
  '=': (_context, left, right) => wrap(collectionEquals(left, right)),
  '!=': (_context, left, right) => {
    const result = collectionEquals(left, right)
    return wrap(result === undefined ? undefined : !result)
  },
  '~': (_context, left, right) => wrap(collectionEquivalent(left, right)),
  '!~': (_context, left, right) => wrap(!collectionEquivalent(left, right)),
} satisfies BinaryOperatorTable
