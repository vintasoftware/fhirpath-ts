import { Temporal } from '../../values/datetime.ts'
import { Decimal } from '../../values/decimal.ts'
import {
  isElementKey,
  jsonEqualityKey,
  jsonEquals,
  NO_CHILDREN,
  sameChildren,
  sameItems,
  sameSidecars,
} from '../../values/json-equality.ts'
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
  /** Calendar years and months, which no key can stand for: every lookup compares with each. */
  private readonly unkeyableDurations: TypedValue[] = []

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
    if (isUnkeyableDuration(item, key)) {
      return this.items.some(existing => itemEquals(existing, item))
    }
    return (
      this.unkeyableDurations.some(existing => itemEquals(existing, item)) || this.findKeyed(item, key, complex, jKey)
    )
  }

  private findKeyed(item: TypedValue, key: string | undefined, complex: boolean, jKey: string | undefined): boolean {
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
    if (isUnkeyableDuration(item, key)) {
      this.unkeyableDurations.push(item)
    } else if (item.value === undefined) {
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
    const key = quantityEqualityKey(quantity)
    return key === undefined ? undefined : `q${key}`
  }
  return undefined
}

/** True for a calendar year or month, given the item's `equalityKey`. */
function isUnkeyableDuration(item: TypedValue, key: string | undefined): boolean {
  return key === undefined && item.value !== undefined && !hasComparator(item) && promoteQuantity(item) !== undefined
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

/**
 * FHIR equivalence for Coding: system and code only (display and id do not
 * matter). Two Codings without a code have nothing to match by, so they compare
 * by all their children, as other complex values do.
 */
function codingEquivalent(a: unknown, b: unknown): boolean {
  const codingA = a as { system?: unknown; code?: unknown }
  const codingB = b as { system?: unknown; code?: unknown }
  if (codingA.code === undefined && codingB.code === undefined) {
    return deepEquivalent(a, b)
  }
  return codingA.system === codingB.system && codingA.code === codingB.code
}

/** FHIR equivalence for CodeableConcept: any pair of equivalent codings, or all children when neither has a coding. */
function codeableConceptEquivalent(a: unknown, b: unknown): boolean {
  const codingsA = ((a as { coding?: unknown[] }).coding ?? []) as unknown[]
  const codingsB = ((b as { coding?: unknown[] }).coding ?? []) as unknown[]
  if (codingsA.length === 0 && codingsB.length === 0) {
    return deepEquivalent(a, b)
  }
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
      sameItems(a, b, index => deepEquivalent(jsonValue(a, index), jsonValue(b, index)))
    )
  }
  if (typeof a === 'object' && a !== null && typeof b === 'object' && b !== null) {
    // Equivalence compares every child element but the ids, primitives' extensions included.
    const left = a as Record<string, unknown>
    const right = b as Record<string, unknown>
    return (
      sameChildren(left, right, isValueKey, key => deepEquivalent(jsonValue(left, key), jsonValue(right, key))) &&
      sameSidecars(left, right, deepEquivalent)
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

/** Up to this many items, `collectionEquivalent` remembers each pair it compared: 16 MB at most. */
const MAX_REMEMBERED_ITEMS = 4096

/**
 * Collection `~`: whether every left item can take an equivalent right item of
 * its own, in any order. `~` is not transitive (`1.2 ~ 1`, `1 ~ 1.4`), so an item
 * may have to give up the one it took: when no free right item fits, a
 * breadth-first search finds a chain of such moves that ends at a free one.
 *
 * The searches compare each pair once. Without that, data built for it makes them
 * compare a number of pairs that is cubic in the items: seconds for 800 items.
 */
export function collectionEquivalent(left: TypedValue[], right: TypedValue[]): boolean {
  if (left.length !== right.length) {
    return false
  }
  const size = right.length
  const compare = (from: number, to: number): boolean =>
    pairEquivalent(left[from] as TypedValue, right[to] as TypedValue)
  /** By pair: 0 before it is compared, 1 when it is not equivalent, 2 when it is. */
  let compared: Uint8Array | undefined
  const fits = (from: number, to: number): boolean => {
    if (size > MAX_REMEMBERED_ITEMS) {
      return compare(from, to)
    }
    compared ??= new Uint8Array(size * size)
    return (compared[from * size + to] ||= compare(from, to) ? 2 : 1) === 2
  }
  const free = right.map((_item, index) => index)
  /** The left item that took each right item, and the right item each left item took. */
  const takenBy = new Map<number, number>()
  const took = new Map<number, number>()
  for (let start = 0; start < left.length; start++) {
    /** The left item that reached each right item in this search. */
    const reachedBy = new Map<number, number>()
    let end = free.find(to => compare(start, to))
    if (end !== undefined) {
      reachedBy.set(end, start)
    }
    const queue = [start]
    let unreached = end === undefined ? right.map((_item, index) => index) : []
    for (let head = 0; head < queue.length && end === undefined; head++) {
      const from = queue[head] as number
      const reached = unreached.filter(to => fits(from, to))
      if (reached.length === 0) {
        continue
      }
      for (const to of reached) {
        reachedBy.set(to, from)
        const holder = takenBy.get(to)
        if (holder === undefined) {
          end = to
          break
        }
        queue.push(holder)
      }
      unreached = unreached.filter(to => !reachedBy.has(to))
    }
    if (end === undefined) {
      return false
    }
    free.splice(free.indexOf(end), 1)
    // Each left item on the chain takes the right item it reached, and frees the one it had.
    for (let to: number | undefined = end; to !== undefined;) {
      const from = reachedBy.get(to) as number
      const freed = took.get(from)
      takenBy.set(to, from)
      took.set(from, to)
      to = freed
    }
  }
  return true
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
