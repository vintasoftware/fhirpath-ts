/**
 * What compiled DTO columns call (see `src/precompile`). A collection is an
 * array of the JSON values themselves, with three exceptions: a number whose
 * text `parseFhirJson()` kept is the interpreter's `Decimal`, `toQuantity()`
 * gives a `SystemQuantity`, and a primitive without a value is an `Absent`.
 * `plain()` turns them into what a row holds, and a native host function
 * receives.
 *
 * Most functions and operators are the interpreter's own
 * (`src/values/shared-functions.ts`), which read and build these values through
 * `json`. The helpers here are the ones the interpreter writes for its items
 * alone. Each takes the input or the left operand, and the rest as functions,
 * which it calls when the interpreter evaluates them. It gives what the
 * interpreter gives, and throws the same error class. Messages name functions
 * and counts, never a value. The
 * compiler has already proved from the analyzer's types that a JSON value shows
 * what the helper reads of it, so nothing here reads a model.
 *
 * Every export stands alone, so a bundle keeps only the helpers its columns use.
 */
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { isResourceJson, noOwningResource } from '../fhir/element-origin.ts'
import { Decimal } from '../values/decimal.ts'
import { jsonEquals } from '../values/json-equality.ts'
import { jsonValue } from '../values/json-numbers.ts'
import type { Representation } from '../values/shared-functions.ts'
import type { CompiledContext } from './runtime.ts'

export type Items = readonly unknown[]
/** An argument or a right operand. */
export type Read = () => Items
type Tri = boolean | undefined

// Navigation

/**
 * A primitive without a value, present only through its `_name` sibling, which
 * holds its `id` and extensions, such as a data-absent-reason. It counts as an
 * item, and every helper that reads a value reads it as empty.
 */
export class Absent {
  readonly children: unknown
  /** Whether the element is a Boolean: an item of any other type is true where a Boolean is expected. */
  readonly boolean: boolean

  constructor(children: unknown, boolean: boolean) {
    this.children = children
    this.boolean = boolean
  }
}

/** Reads what an object or an array holds at a key. */
type Reader = (holder: object, key: string | number) => unknown

const property: Reader = (holder, key) => (holder as Record<string | number, unknown>)[key]

const isMissing = (value: unknown): value is undefined | null => value === undefined || value === null

/** What an item holds under `key`, or else under one of `others`: the keys of a choice element. */
function valueAt(item: object, key: string, others: readonly string[] | undefined, read: Reader): unknown {
  let value = read(item, key)
  for (let index = 0; others !== undefined && isMissing(value) && index < others.length; index++) {
    value = read(item, others[index] as string)
  }
  return value
}

/** A complex element of each item, arrays flattened. */
export function nav(items: Items, key: string, others?: readonly string[]): Items {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const value = valueAt(item, key, others, property)
    if (Array.isArray(value)) {
      for (const element of value) {
        if (!isMissing(element)) {
          out.push(element)
        }
      }
    } else if (!isMissing(value)) {
      out.push(value)
    }
  }
  return out
}

/** Each `_name` key, built once: a new string would be slow to look up. */
const siblingKeys = new Map<string, string>()

function siblingKey(key: string): string {
  let sibling = siblingKeys.get(key)
  if (sibling === undefined) {
    sibling = `_${key}`
    siblingKeys.set(key, sibling)
  }
  return sibling
}

function readPrimitives(
  items: Items,
  key: string,
  others: readonly string[] | undefined,
  boolean: string | undefined,
  read: Reader
): Items {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const value = valueAt(item, key, others, read)
    if (!isMissing(value) && !Array.isArray(value)) {
      out.push(value)
      continue
    }
    // Only an element without a value, or one that repeats, needs its sibling. The
    // lookup would slow every other read.
    let name = key
    let sibling = property(item, siblingKey(name))
    for (let index = 0; others !== undefined && isMissing(sibling) && index < others.length; index++) {
      name = others[index] as string
      sibling = property(item, siblingKey(name))
    }
    if (isMissing(value) && isMissing(sibling)) {
      continue
    }
    const values: unknown[] = isMissing(value) ? [] : value
    const siblings: unknown[] = Array.isArray(sibling) ? sibling : isMissing(value) ? [sibling] : []
    // The two arrays align by index, and either may be the longer one.
    for (let index = 0; index < values.length || index < siblings.length; index++) {
      const element = read(values, index)
      if (!isMissing(element)) {
        out.push(element)
      } else if (!isMissing(siblings[index])) {
        out.push(new Absent(siblings[index], name === boolean))
      }
    }
  }
  return out
}

/** `nav()` for an element that is, or may be, a primitive. `boolean` is the key that holds a Boolean. */
export const primitives = (items: Items, key: string, others?: readonly string[], boolean?: string): Items =>
  readPrimitives(items, key, others, boolean, property)

/** A decimal is never negative zero in the interpreter, which holds it as a `Decimal`. */
export const unsigned = (value: unknown): unknown => (value === 0 ? 0 : value)

/**
 * `primitives()` for an element that may be a decimal. The interpreter reads the
 * value under the key `decimal` with the text `parseFhirJson()` kept, and a value
 * under any other key as it is. Only an element of one type repeats.
 */
export const decimals = (
  items: Items,
  key: string,
  others?: readonly string[],
  decimal = key,
  boolean?: string
): Items =>
  readPrimitives(items, key, others, boolean, (holder, name) =>
    name === decimal || typeof name === 'number' ? unsigned(jsonValue(holder, name)) : property(holder, name)
  )

/** The items whose `resourceType` is `type`: `ofType()` on a resource-typed focus. */
export const ofResourceType = (items: Items, type: string): Items =>
  items.filter(item => (item as { resourceType?: unknown } | null)?.resourceType === type)

/** `extension(url)` on complex values. */
export function extension(items: Items, url: Read): Items {
  const wanted = json.string(url(), 'extension() expects a String url argument')
  // Unlike navigation, the interpreter reads only an array here.
  const extended = items.filter(item => Array.isArray((item as { extension?: unknown } | null)?.extension))
  return wanted === undefined
    ? []
    : nav(extended, 'extension').filter(candidate => (candidate as { url?: unknown }).url === wanted)
}

// Rows and native host functions

/** The `System.Quantity` that `toQuantity()` builds. */
export class SystemQuantity {
  readonly value: Decimal
  readonly unit: string
  readonly calendar: boolean

  constructor(value: Decimal, unit: string, calendar: boolean) {
    this.value = value
    this.unit = unit
    this.calendar = calendar
  }
}

/**
 * An item as a row holds it; undefined for a primitive without a value. Every
 * column goes through here, so every bundle holds `Decimal`. Leaving it out where
 * no column can hold one saves about 1 KiB, and needs a proof at every rule of the
 * compiler.
 */
function plainItem(item: unknown): unknown {
  if (typeof item !== 'object') {
    return item
  }
  if (item instanceof Decimal) {
    return item.toNumber()
  }
  if (item instanceof SystemQuantity) {
    return { value: item.value.toNumber(), unit: item.unit }
  }
  return item instanceof Absent ? undefined : item
}

/**
 * The items as a row holds them and a native host function receives them, in an
 * array of their own. A primitive without a value gives none.
 */
export function plain(items: Items): unknown[] {
  const values = items.map(plainItem)
  return values.includes(undefined) ? values.filter(value => value !== undefined) : values
}

export function collection(value: unknown): unknown[] {
  if (isMissing(value)) {
    return []
  }
  return Array.isArray(value) ? value.flatMap(collection) : [value]
}

interface NativeFunction {
  fn(input: unknown[], ...args: unknown[][]): unknown
}

/**
 * A call to a native host function, from its declaration. Of several overloads,
 * `chosen` is the one the focus types select; an empty focus selects none.
 */
export function native(entry: unknown, chosen: number, input: Items, ...args: Read[]): Items {
  const { overloads } = entry as { overloads?: readonly NativeFunction[] }
  if (overloads !== undefined && overloads.length > 1 && input.length === 0) {
    return []
  }
  const declared = overloads === undefined ? entry : overloads[chosen]
  return collection((declared as NativeFunction).fn(plain(input), ...args.map(read => plain(read()))))
}

// Singleton evaluation

/** The one item of a collection; undefined when it is empty. */
export function singleton(items: Items): unknown {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`Expected a collection with at most one item, but found ${items.length}`)
  }
  return items[0]
}

/** The one item as a Boolean: any item that is not one is true. */
function truth(items: Items): Tri {
  const value = singleton(items)
  if (value === undefined || typeof value === 'boolean') {
    return value
  }
  return value instanceof Absent && value.boolean ? undefined : true
}

/** The one Boolean of a criteria column: false when the result is empty. */
export const criteria = (items: Items): Items => [truth(items) === true]

// Equality and order

/** A number as the interpreter compares and prints it. */
export function decimalOf(value: unknown): Decimal | undefined {
  return value instanceof Decimal ? value : typeof value === 'number' ? Decimal.fromNumber(value) : undefined
}

/** The sign of the comparison of two numbers when either is a `Decimal`; undefined for any other pair. */
function compareDecimals(a: unknown, b: unknown): number | undefined {
  if (!(a instanceof Decimal) && !(b instanceof Decimal)) {
    return undefined
  }
  const left = decimalOf(a)
  const right = decimalOf(b)
  return left === undefined || right === undefined ? undefined : left.compare(right)
}

/** `=` between two items. A string or an identical value needs no walk. */
function same(a: unknown, b: unknown): boolean {
  if (a === b || typeof a === 'string') {
    return a === b
  }
  // Two primitives without a value compare by their ids and extensions, and equal no other item.
  if (a instanceof Absent || b instanceof Absent) {
    return a instanceof Absent && b instanceof Absent && jsonEquals(a.children, b.children)
  }
  return compareDecimals(a, b) === 0 || jsonEquals(a, b)
}

function equals(left: Items, right: Items): Tri {
  if (left.length === 0 || right.length === 0) {
    return undefined
  }
  return left.length === right.length && left.every((item, index) => same(item, right[index]))
}

export function equal(left: Items, right: Read): Items {
  const value = equals(left, right())
  return value === undefined ? [] : [value]
}
export function notEqual(left: Items, right: Read): Items {
  const value = equals(left, right())
  return value === undefined ? [] : [!value]
}

/** Duplicate elimination with `=` semantics. */
function distinct(items: Items): unknown[] {
  const out: unknown[] = []
  const seen = new Set<unknown>()
  for (const item of items) {
    // A string equals only the same string, so the set decides for one.
    if (!seen.has(item) && (typeof item === 'string' || !out.some(other => same(other, item)))) {
      seen.add(item)
      out.push(item)
    }
  }
  return out
}

/** The values of compiled columns, as the shared functions read and build them. */
export const json: Representation<unknown> = {
  item: value => value,
  boolean: truth,
  string: (items, expected) => {
    const value = singleton(items)
    if (value === undefined || typeof value === 'string') {
      return value
    }
    if (value instanceof Absent) {
      return undefined
    }
    throw new FhirPathTypeError(expected)
  },
  integer: items => {
    const value = singleton(items)
    if (value === undefined || typeof value === 'number') {
      return value
    }
    if (value instanceof Absent) {
      return undefined
    }
    throw new FhirPathRuntimeError('Expected a value of type System.Integer')
  },
  // The compiler orders two strings or two numbers only.
  compare: (left, right) => {
    const a = singleton(left)
    const b = singleton(right)
    return a === undefined || b === undefined || a instanceof Absent || b instanceof Absent
      ? undefined
      : (compareDecimals(a, b) ?? ((a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0))
  },
  equals: same,
  distinct,
  forEach: (items, step) => items.forEach(step),
}

// Collections

/** `first()` of a union, from the first item of each operand: nothing is compared, because the first item always stays. */
export function firstOf(left: Items, right: Read): Items {
  const other = right()
  return left.length > 0 ? left : other
}

export const combine = (items: Items, other: Read): Items => [...items, ...other()]

/** The indexer. */
export function at(items: Items, index: Read): Items {
  const item = items[json.integer(index()) ?? -1]
  return item === undefined ? [] : [item]
}

// Strings

/** `+` between strings: an empty operand gives empty. */
export function plus(left: Items, right: Read): Items {
  const other = right()
  const expected = "Operator '+' expects strings"
  const a = json.string(left, expected)
  const b = json.string(other, expected)
  return a === undefined || b === undefined ? [] : [a + b]
}

/** `toString()`. A number prints as a `Decimal` does, in plain digits. */
export function toString(items: Items): Items {
  const value = singleton(items)
  if (value === undefined || value instanceof Absent) {
    return []
  }
  // Only a number with an exponent prints differently, so the others need no Decimal.
  const text = String(value)
  return [typeof value === 'number' && text.includes('e') ? String(Decimal.fromNumber(value)) : text]
}

// Variables

/** The engine's refusal of a `defineVariable()` name that the projecting call's env binds. */
export function definable(env: Readonly<Record<string, unknown[]>>, name: string): void {
  if (Object.hasOwn(env, name)) {
    throw new FhirPathTypeError(`Cannot override the environment variable %${name}`)
  }
}

/** `%name` from the projecting call's env. Without one, `%context` is the row's root, and so are `%resource` and `%rootResource` of a resource. */
export function callerEnv({ e, r }: CompiledContext, name: string): Items {
  const value = e[name]
  if (value !== undefined) {
    return value
  }
  if (name === 'context') {
    return r
  }
  if (name !== 'resource' && name !== 'rootResource') {
    throw new FhirPathTypeError(`Undefined environment variable %${name}`)
  }
  if (!r.every(isResourceJson)) {
    throw new FhirPathTypeError(noOwningResource(name))
  }
  return r
}
