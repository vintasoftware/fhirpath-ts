/**
 * What compiled DTO columns call (see `src/precompile`). A collection is an
 * array of the JSON values themselves, with two exceptions: a number whose
 * text `parseFhirJson()` kept is the interpreter's `Decimal`, and
 * `toQuantity()` gives a `SystemQuantity`. `plain()` turns both into what a
 * row holds, and a native host function receives.
 *
 * Each helper is the interpreter's function or operator: it takes the input or
 * the left operand, and the rest as functions, which it calls when the
 * interpreter evaluates them. It gives what the interpreter gives, and throws
 * the same error class. Messages name functions and counts, never a value. The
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
import type { CompiledContext } from './runtime.ts'

export type Items = readonly unknown[]
/** An argument or a right operand. */
export type Read = () => Items
/** An argument that runs for each item. */
type Each = (item: Items, index: number) => Items
type Tri = boolean | undefined

// Navigation

const isAbsent = (value: unknown): boolean => value === undefined || value === null

/**
 * One element of each item, arrays flattened. An item writes a choice element
 * under one of several keys: `key`, or else one of `others`. `read` gives what
 * an object or an array holds at a key.
 */
function navigate(
  items: Items,
  key: string,
  others: readonly string[] | undefined,
  read: (holder: object, key: string | number) => unknown
): Items {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    let value = read(item, key)
    for (let index = 0; others !== undefined && isAbsent(value) && index < others.length; index++) {
      value = read(item, others[index] as string)
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        const element = read(value, index)
        if (!isAbsent(element)) {
          out.push(element)
        }
      }
    } else if (!isAbsent(value)) {
      out.push(value)
    }
  }
  return out
}

const property = (holder: object, key: string | number): unknown => (holder as Record<string | number, unknown>)[key]

/** An element of each item. */
export const nav = (items: Items, key: string, others?: readonly string[]): Items =>
  navigate(items, key, others, property)

/** A decimal is never negative zero in the interpreter, which holds it as a `Decimal`. */
export const unsigned = (value: unknown): unknown => (value === 0 ? 0 : value)

/**
 * `nav()` for an element that may be a decimal. The interpreter reads the value
 * under the key `decimal` with the text `parseFhirJson()` kept, and a value
 * under any other key as it is. Only an element of one type repeats.
 */
export const decimals = (items: Items, key: string, others?: readonly string[], decimal = key): Items =>
  navigate(items, key, others, (holder, name) =>
    name === decimal || typeof name === 'number' ? unsigned(jsonValue(holder, name)) : property(holder, name)
  )

/** The items whose `resourceType` is `type`: `ofType()` on a resource-typed focus. */
export const ofResourceType = (items: Items, type: string): Items =>
  items.filter(item => (item as { resourceType?: unknown } | null)?.resourceType === type)

/** `extension(url)` on complex values. */
export function extension(items: Items, url: Read): Items {
  const wanted = string('extension', url(), 'url argument')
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

function plainItem(item: unknown): unknown {
  if (item instanceof Decimal) {
    return item.toNumber()
  }
  return item instanceof SystemQuantity ? { value: item.value.toNumber(), unit: item.unit } : item
}

/** The items as a row holds them and a native host function receives them, in an array of their own. */
export const plain = (items: Items): unknown[] => items.map(plainItem)

export function collection(value: unknown): unknown[] {
  if (isAbsent(value)) {
    return []
  }
  return Array.isArray(value) ? value.flatMap(collection) : [value]
}

interface NativeFunction {
  fn(input: unknown[], ...args: unknown[][]): unknown
}

/**
 * A call to a native host function, from its declaration. Of several overloads,
 * `chosen` is the one the focus types select; an empty focus takes the first.
 */
export function native(entry: unknown, chosen: number, input: Items, ...args: Read[]): Items {
  const { overloads } = entry as { overloads?: readonly NativeFunction[] }
  const declared = overloads === undefined ? entry : overloads[input.length > 0 ? chosen : 0]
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
  return value === undefined || typeof value === 'boolean' ? value : true
}

const boolean = (value: Tri): Items => (value === undefined ? [] : [value])

/** The one item as a String. `expected` is the message for any other value. */
function stringOr(items: Items, expected: string): string | undefined {
  const value = singleton(items)
  if (value !== undefined && typeof value !== 'string') {
    throw new FhirPathTypeError(expected)
  }
  return value
}

const string = (name: string, items: Items, what: string): string | undefined =>
  stringOr(items, `${name}() expects a String ${what}`)

/** The one item as an Integer. */
function integer(items: Items): number | undefined {
  const value = singleton(items)
  if (value !== undefined && typeof value !== 'number') {
    throw new FhirPathRuntimeError('Expected a value of type System.Integer')
  }
  return value
}

/** The one Boolean of a criteria column: false when the result is empty. */
export const criteria = (items: Items): Items => [truth(items) === true]

// Logic

/** A logic operator from its truth table. The right operand runs only when the left one does not decide the result. */
function logic(table: (a: Tri, b: Tri) => Tri, left: Items, right: Read): Items {
  const a = truth(left)
  const result = table(a, true)
  const decided = result === table(a, false) && result === table(a, undefined)
  return boolean(decided ? result : table(a, truth(right())))
}

export const and = (left: Items, right: Read): Items =>
  logic((a, b) => (a === false || b === false ? false : a === true && b === true ? true : undefined), left, right)
export const or = (left: Items, right: Read): Items =>
  logic((a, b) => (a === true || b === true ? true : a === false && b === false ? false : undefined), left, right)
export const xor = (left: Items, right: Read): Items =>
  logic((a, b) => (a === undefined || b === undefined ? undefined : a !== b), left, right)
export const implies = (left: Items, right: Read): Items =>
  logic((a, b) => (a === false ? true : a === true ? b : b === true ? true : undefined), left, right)

function negated(value: Tri): Items {
  return boolean(value === undefined ? undefined : !value)
}

export const not = (items: Items): Items => negated(truth(items))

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
  return a === b || (typeof a !== 'string' && (compareDecimals(a, b) === 0 || jsonEquals(a, b)))
}

function equals(left: Items, right: Items): Tri {
  if (left.length === 0 || right.length === 0) {
    return undefined
  }
  return left.length === right.length && left.every((item, index) => same(item, right[index]))
}

export const equal = (left: Items, right: Read): Items => boolean(equals(left, right()))
export const notEqual = (left: Items, right: Read): Items => negated(equals(left, right()))

/** `in`: whether the single left item is among the right items. */
export function isIn(left: Items, right: Read): Items {
  const among = right()
  if (left.length > 1) {
    throw new FhirPathRuntimeError("The left operand of 'in' must have at most one item")
  }
  return left.length === 0 ? [] : [among.some(item => same(item, left[0]))]
}

/** `contains`: whether the single right item is among the left items. */
export const has = (left: Items, right: Read): Items => isIn(right(), () => left)

/** An ordering operator, from the sign of the comparison of two strings or two numbers. */
function compare(left: Items, right: Read, test: (sign: number) => boolean): Items {
  const other = right()
  const a = singleton(left)
  const b = singleton(other)
  if (a === undefined || b === undefined) {
    return []
  }
  const sign = compareDecimals(a, b) ?? ((a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0)
  return [test(sign)]
}

export const lt = (left: Items, right: Read): Items => compare(left, right, sign => sign < 0)
export const gt = (left: Items, right: Read): Items => compare(left, right, sign => sign > 0)
export const le = (left: Items, right: Read): Items => compare(left, right, sign => sign <= 0)
export const ge = (left: Items, right: Read): Items => compare(left, right, sign => sign >= 0)

// Collections

/** Duplicate elimination with `=` semantics. */
export function distinct(items: Items): Items {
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

/** The `|` operator and `union()`. */
export const union = (left: Items, right: Read): Items => distinct([...left, ...right()])

/** `first()` of a union, from the first item of each operand: nothing is compared, because the first item always stays. */
export function firstOf(left: Items, right: Read): Items {
  const other = right()
  return left.length > 0 ? left : other
}

export const combine = (items: Items, other: Read): Items => [...items, ...other()]
export const first = (items: Items): Items => items.slice(0, 1)
export const last = (items: Items): Items => items.slice(-1)
export const tail = (items: Items): Items => items.slice(1)
export const empty = (items: Items): Items => [items.length === 0]
export const count = (items: Items): Items => [items.length]

export function single(items: Items): Items {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`single() expects at most one item, found ${items.length}`)
  }
  return items
}

/** The indexer. */
export function at(items: Items, index: Read): Items {
  const position = integer(index())
  return position === undefined || position < 0 ? [] : items.slice(position, position + 1)
}

export function skip(items: Items, argument: Read): Items {
  const size = integer(argument())
  return size === undefined ? [] : items.slice(Math.max(size, 0))
}

export function take(items: Items, argument: Read): Items {
  const size = integer(argument())
  return size === undefined ? [] : items.slice(0, Math.max(size, 0))
}

// Iteration

export const where = (items: Items, test: Each): Items =>
  items.filter((item, index) => truth(test([item], index)) === true)

export function select(items: Items, project: Each): Items {
  const out: unknown[] = []
  for (let index = 0; index < items.length; index++) {
    for (const value of project([items[index]], index)) {
      out.push(value)
    }
  }
  return out
}

/**
 * `exists()`, also with criteria. The engine runs the criteria on every item, so
 * one that throws does so whatever the earlier items gave. It reads each result
 * as a Boolean before it goes to the next item, and only until one is true.
 */
export function exists(items: Items, test?: Each): Items {
  if (test === undefined) {
    return [items.length > 0]
  }
  let found = false
  items.forEach((item, index) => {
    const result = test([item], index)
    found = found || truth(result) === true
  })
  return [found]
}

/** `all(criteria)`; see `exists`. */
export function all(items: Items, test: Each): Items {
  let every = true
  items.forEach((item, index) => {
    const result = test([item], index)
    every = every && truth(result) === true
  })
  return [every]
}

/** `iif()`: `$this` is the input, and only the chosen branch runs. */
export function iif(
  items: Items,
  criterion: (focus: Items) => Items,
  whenTrue: (focus: Items) => Items,
  otherwise?: (focus: Items) => Items
): Items {
  if (items.length > 1) {
    throw new FhirPathRuntimeError('iif() expects a collection with at most one item as input')
  }
  return truth(criterion(items)) === true ? whenTrue(items) : (otherwise?.(items) ?? [])
}

// Strings

/** `&`: an empty operand reads as `''`. */
export function concat(left: Items, right: Read): Items {
  const other = right()
  const expected = "Operator '&' expects strings"
  return [(stringOr(left, expected) ?? '') + (stringOr(other, expected) ?? '')]
}

/** `+` between strings: an empty operand gives empty. */
export function plus(left: Items, right: Read): Items {
  const other = right()
  const expected = "Operator '+' expects strings"
  const a = stringOr(left, expected)
  const b = stringOr(other, expected)
  return a === undefined || b === undefined ? [] : [a + b]
}

/** A function of one String: an empty input gives empty. */
function onString(name: string, items: Items, body: (value: string) => unknown): Items {
  const value = string(name, items, 'input')
  return value === undefined ? [] : [body(value)]
}

/** A function of one String and one String argument: either one empty gives empty. */
function onStrings(name: string, items: Items, argument: Read, body: (a: string, b: string) => unknown): Items {
  const value = string(name, items, 'input')
  const other = value === undefined ? undefined : string(name, argument(), 'argument')
  return value === undefined || other === undefined ? [] : [body(value, other)]
}

export const lower = (items: Items): Items => onString('lower', items, value => value.toLowerCase())
export const upper = (items: Items): Items => onString('upper', items, value => value.toUpperCase())
export const trim = (items: Items): Items => onString('trim', items, value => value.trim())
/** Characters are Unicode scalar values, so a surrogate pair is one. */
export const length = (items: Items): Items => onString('length', items, value => Array.from(value).length)
export const startsWith = (items: Items, prefix: Read): Items =>
  onStrings('startsWith', items, prefix, (value, other) => value.startsWith(other))
export const endsWith = (items: Items, suffix: Read): Items =>
  onStrings('endsWith', items, suffix, (value, other) => value.endsWith(other))
export const contains = (items: Items, part: Read): Items =>
  onStrings('contains', items, part, (value, other) => value.includes(other))

export function substring(items: Items, start: Read, size?: Read): Items {
  const text = string('substring', items, 'input')
  if (text === undefined) {
    return []
  }
  const characters = Array.from(text)
  const from = integer(start())
  if (from === undefined || from < 0 || from >= characters.length) {
    return []
  }
  const taken = size === undefined ? undefined : integer(size())
  return [characters.slice(from, taken === undefined ? undefined : from + Math.max(0, taken)).join('')]
}

export function join(items: Items, separator?: Read): Items {
  if (items.length === 0) {
    return []
  }
  const glue = separator === undefined ? undefined : string('join', separator(), 'argument')
  if (items.some(item => typeof item !== 'string')) {
    throw new FhirPathTypeError('join() expects a collection of strings')
  }
  return [items.join(glue ?? '')]
}

/** `toString()`. A number prints as a `Decimal` does, in plain digits. */
export function toString(items: Items): Items {
  const value = singleton(items)
  if (value === undefined) {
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
