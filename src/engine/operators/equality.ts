import { Temporal } from '../../values/datetime.ts'
import { Decimal } from '../../values/decimal.ts'
import {
  isElementKey,
  jsonEquals,
  jsonHash,
  JsonKeys,
  NO_CHILDREN,
  sameChildren,
  sameItems,
  sameSidecars,
} from '../../values/json-equality.ts'
import { jsonValue } from '../../values/json-numbers.ts'
import { asNumeric, integerPair } from '../../values/numeric.ts'
import {
  compareQuantities,
  hasComparator,
  integerEqualityKey,
  isFhirQuantityType,
  quantitiesEquivalent,
  quantityEqualityKeys,
  quantityOperand,
  quantityOperands,
} from '../../values/quantity.ts'
import { compareTemporal, temporalEqualityKey } from '../../values/temporal-compare.ts'
import {
  isInteger32,
  SYSTEM_BOOLEAN,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  systemTypeOf,
  type TypedValue,
  typeLocalName,
} from '../../values/typed-value.ts'
import type { BinaryOperatorTable } from './index.ts'

// `equality-properties.test.ts` holds the laws of `=` and `~`. When a rule here
// changes, add a literal to its `ITEMS` or a spelling to `respelled`.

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
  const integers = integerPair(a, b)
  if (integers) {
    return integers[0] === integers[1]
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
  const quantityPair = quantityOperands(a, b)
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
 * `union()`, and tree walks such as `repeat()` still work on data that holds one.
 */
export function itemEquals(a: TypedValue, b: TypedValue): boolean {
  if (hasComparator(a) || hasComparator(b)) {
    return isComplex(a) && isComplex(b) && jsonEquals(a.value, b.value)
  }
  return pairEquals(a, b) === true
}

/**
 * Items for `=` (`itemEquals`) lookups, in insertion order. `=` is not
 * transitive (an untyped object deep-equals a FHIR Quantity that equals another
 * by unit conversion), so a lookup index keeps every item; only deduplication
 * drops one, through `add`.
 *
 * Strings, Booleans, and temporals, which equal only items of their own kind,
 * are looked up by text. An item that `=` compares as JSON is looked up among
 * those of its hash, and a number or a quantity among the `amounts`. A FHIR
 * Quantity is in both: it equals an untyped object of the same JSON.
 */
export class EqualityIndex {
  readonly items: TypedValue[] = []
  /** The texts (`textOf`) of the items of each kind: two of a kind are equal exactly when their texts are. */
  private readonly strings = new Set<string>()
  private readonly booleans = new Set<string>()
  private readonly temporals = new Set<string>()
  private readonly amounts = new ItemGroup(amountKeys)
  private byHash: Map<number, ItemGroup> | undefined
  private jsonKeys: KeysOf | undefined

  constructor(items: Iterable<TypedValue> = []) {
    for (const item of items) {
      this.insert(item)
    }
  }

  /** True when an item `=` to this one is present. */
  has(item: TypedValue): boolean {
    const texts = this.textsOfKind(item)
    return texts === undefined ? this.holds(item, itemHash(item)) : texts.has(textOf(item))
  }

  /** Inserts the item unless an item `=` to it is present; true when inserted. */
  add(item: TypedValue): boolean {
    const texts = this.textsOfKind(item)
    if (texts !== undefined) {
      const text = textOf(item)
      if (texts.has(text)) {
        return false
      }
      texts.add(text)
    } else {
      const hash = itemHash(item)
      if (this.holds(item, hash)) {
        return false
      }
      this.store(item, hash)
    }
    this.items.push(item)
    return true
  }

  /** Inserts the item without looking for an equal one. */
  insert(item: TypedValue): void {
    const texts = this.textsOfKind(item)
    if (texts !== undefined) {
      texts.add(textOf(item))
    } else {
      this.store(item, itemHash(item))
    }
    this.items.push(item)
  }

  private holds(item: TypedValue, hash: number | undefined): boolean {
    return (
      (hash !== undefined && this.byHash?.get(hash)?.has(item) === true) ||
      (isAmount(item, hash) && this.amounts.has(item))
    )
  }

  private store(item: TypedValue, hash: number | undefined): void {
    if (isAmount(item, hash)) {
      this.amounts.insert(item)
    }
    if (hash === undefined) {
      return
    }
    this.byHash ??= new Map()
    let group = this.byHash.get(hash)
    if (group === undefined) {
      group = new ItemGroup((this.jsonKeys ??= jsonKeyReader()))
      this.byHash.set(hash, group)
    }
    group.insert(item)
  }

  /** The texts of the items of this one's kind; undefined for a kind that text does not decide. */
  private textsOfKind(item: TypedValue): Set<string> | undefined {
    if (item.value === undefined) {
      return undefined
    }
    if (item.value instanceof Temporal) {
      return this.temporals
    }
    const plain = plainSystemType(item)
    return plain === undefined ? undefined : plain === SYSTEM_STRING ? this.strings : this.booleans
  }
}

/**
 * How many comparisons a group makes before it reads keys: about what the keys of
 * a few items cost. The limit is on the total, not on the items, because many
 * lookups in a short list also cost more than its keys. A group of one item does
 * not count them: one comparison costs less than one key.
 * `src/testing/equality-index.ts` reads it, so that the tests of the keys pass it.
 */
export const MAX_COMPARISONS = 36

/** The keys of an item in a group: two equal items share one. Undefined for an item to compare with every other. */
type KeysOf = (item: TypedValue) => readonly (string | number)[] | undefined

/**
 * Items that are compared one by one at first. After `MAX_COMPARISONS`, an item is
 * compared only with those that share a key with it, or that have none.
 *
 * The keys are exact. A second hash in their place would let data that is made to
 * collide put every item under one key, and take seconds for 8,000 short texts.
 */
class ItemGroup {
  /** In insertion order while they are compared one by one, then by key. */
  private held: TypedValue[] | Map<string | number | undefined, TypedValue[]> = []
  private comparisons = 0
  private readonly keysOf: KeysOf
  /** The last item looked up, with its keys: `EqualityIndex.add` inserts it next. */
  private last: { readonly item: TypedValue; readonly keys: ReturnType<KeysOf> } | undefined

  constructor(keysOf: KeysOf) {
    this.keysOf = keysOf
  }

  has(item: TypedValue): boolean {
    if (Array.isArray(this.held)) {
      const items = this.held
      if (items.length > 1) {
        this.comparisons += items.length
      }
      if (this.comparisons <= MAX_COMPARISONS) {
        return items.some(other => itemEquals(other, item))
      }
      this.held = new Map()
      for (const other of items) {
        this.insert(other)
      }
    }
    const { held } = this
    const keys = this.keysOf(item)
    this.last = { item, keys }
    const holdsEqual = (sharing: TypedValue[] | undefined): boolean =>
      sharing?.some(other => itemEquals(other, item)) === true
    return keys === undefined
      ? [...held.values()].some(holdsEqual)
      : keys.some(key => holdsEqual(held.get(key))) || holdsEqual(held.get(undefined))
  }

  insert(item: TypedValue): void {
    const { held } = this
    if (Array.isArray(held)) {
      held.push(item)
      return
    }
    const keys = this.last?.item === item ? this.last.keys : this.keysOf(item)
    for (const key of keys ?? [undefined]) {
      const sharing = held.get(key)
      if (sharing === undefined) {
        held.set(key, [item])
      } else {
        sharing.push(item)
      }
    }
  }
}

/** True for an item that `=` may compare as a number or a quantity: any item without a hash, and a FHIR Quantity. */
function isAmount(item: TypedValue, hash: number | undefined): boolean {
  return hash === undefined || (item.value !== undefined && isFhirQuantityType(typeLocalName(item.type)))
}

/**
 * Keys that decide `=` between two amounts, which are numbers and quantities: two
 * of them are equal exactly when they share one. Only a duration has more than
 * one. A number takes the key of a Quantity with unit '1', which it equals. None
 * for an item that is no amount, a FHIR Quantity with a comparator included.
 */
function amountKeys(item: TypedValue): readonly string[] {
  // Of the amounts, only an Integer holds a JavaScript number.
  if (typeof item.value === 'number' && isInteger32(item.value)) {
    return [integerEqualityKey(item.value)]
  }
  const quantity = hasComparator(item) ? undefined : quantityOperand(item)
  return quantity === undefined ? [] : quantityEqualityKeys(quantity)
}

/** The text that decides `=` between two Strings, two Booleans, or two temporals. */
function textOf({ value }: TypedValue): string {
  return value instanceof Temporal ? temporalEqualityKey(value) : String(value)
}

/** The JSON that `itemEquals` compares: a complex item's value, or a valueless primitive's children. */
function comparedJson(item: TypedValue): unknown {
  return item.value === undefined ? (item.primitiveElement ?? NO_CHILDREN) : item.value
}

/** Keys of the JSON that `itemEquals` compares, for the groups of one index. */
function jsonKeyReader(): KeysOf {
  const json = new JsonKeys()
  return item => {
    const key = json.of(comparedJson(item))
    return key === undefined ? undefined : [key]
  }
}

/** The hash of an item that `itemEquals` may compare as JSON; undefined for any other. */
function itemHash(item: TypedValue): number | undefined {
  return item.value === undefined || isComplex(item) ? jsonHash(comparedJson(item)) : undefined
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
  const quantityPair = quantityOperands(a, b)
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
