/**
 * The functions and operators that the interpreter and a precompiled build
 * (`src/precompiled`) both run, so the order of evaluation and of errors is
 * written once. `shared-rules.ts` says what each one takes.
 *
 * Each takes the runtime's `Representation`, the input or the left operand, and
 * the rest as functions, which it calls when the result needs them. Every
 * export stands alone, so a bundle keeps only the ones its columns call.
 *
 * A function belongs here when it reads its items only through a
 * `Representation`. One that reads a type or navigates, such as `=`,
 * `toString()`, or `extension()`, is written twice, with its rule in
 * `src/precompile/expression.ts`.
 */
import { FhirPathRuntimeError } from '../errors.ts'

type Tri = boolean | undefined

/** How a runtime reads and builds its items. An `expected` text starts the error for a value of another type. */
export interface Representation<Item> {
  /** A Boolean, a String, or an Integer. */
  item(value: boolean | string | number): Item
  /** The one item as a Boolean: any item that is not one is true. Undefined when there is none, as for the next two. */
  boolean(items: readonly Item[]): Tri
  string(items: readonly Item[], expected: string): string | undefined
  integer(items: readonly Item[]): number | undefined
  /** The sign of the comparison of two single items; undefined when it has no answer. */
  compare(left: readonly Item[], right: readonly Item[]): number | undefined
  /** `=` between two items. */
  equals(a: Item, b: Item): boolean
  /** The items without the duplicates that `=` finds. */
  distinct(items: readonly Item[]): Item[]
  forEach(items: readonly Item[], step: (item: Item, index: number) => void): void
}

/** An argument or a right operand. One that binds `$this` takes it, and the index of an iteration. */
export type Argument<Item> = (focus: Item[], index?: number) => Item[]
type Read<Item> = () => Item[]

function wrap<T>(as: Representation<T>, value: Tri): T[] {
  return value === undefined ? [] : [as.item(value)]
}

// Logic

/** A logic operator from its truth table. The right operand runs only when the left one does not decide the result. */
function logic<T>(as: Representation<T>, table: (a: Tri, b: Tri) => Tri, left: T[], right: Read<T>): T[] {
  const a = as.boolean(left)
  const result = table(a, true)
  const decided = result === table(a, false) && result === table(a, undefined)
  return wrap(as, decided ? result : table(a, as.boolean(right())))
}

export const and = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] =>
  logic(as, (a, b) => (a === false || b === false ? false : a === true && b === true ? true : undefined), left, right)
export const or = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] =>
  logic(as, (a, b) => (a === true || b === true ? true : a === false && b === false ? false : undefined), left, right)
export const xor = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] =>
  logic(as, (a, b) => (a === undefined || b === undefined ? undefined : a !== b), left, right)
export const implies = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] =>
  logic(as, (a, b) => (a === false ? true : a === true ? b : b === true ? true : undefined), left, right)

export function not<T>(as: Representation<T>, items: T[]): T[] {
  const value = as.boolean(items)
  return wrap(as, value === undefined ? undefined : !value)
}

// Membership and order

/** `in`: whether the single left item is among the right items. */
export function isIn<T>(as: Representation<T>, left: T[], right: Read<T>): T[] {
  const among = right()
  if (left.length > 1) {
    throw new FhirPathRuntimeError("The left operand of 'in' must have at most one item")
  }
  return left.length === 0 ? [] : [as.item(among.some(item => as.equals(left[0] as T, item)))]
}

/** `contains`: whether the single right item is among the left items. */
export const has = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => isIn(as, right(), () => left)

function ordered<T>(as: Representation<T>, left: T[], right: Read<T>, test: (sign: number) => boolean): T[] {
  const sign = as.compare(left, right())
  return sign === undefined ? [] : [as.item(test(sign))]
}

export const lt = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => ordered(as, left, right, s => s < 0)
export const gt = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => ordered(as, left, right, s => s > 0)
export const le = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => ordered(as, left, right, s => s <= 0)
export const ge = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => ordered(as, left, right, s => s >= 0)

// Collections

export const distinct = <T>(as: Representation<T>, items: T[]): T[] => as.distinct(items)
/** The `|` operator and `union()`. */
export const union = <T>(as: Representation<T>, left: T[], right: Read<T>): T[] => as.distinct([...left, ...right()])
export const first = <T>(_as: Representation<T>, items: T[]): T[] => items.slice(0, 1)
export const last = <T>(_as: Representation<T>, items: T[]): T[] => items.slice(-1)
export const tail = <T>(_as: Representation<T>, items: T[]): T[] => items.slice(1)
export const empty = <T>(as: Representation<T>, items: T[]): T[] => [as.item(items.length === 0)]
export const count = <T>(as: Representation<T>, items: T[]): T[] => [as.item(items.length)]

export function single<T>(_as: Representation<T>, items: T[]): T[] {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`single() expects at most one item, found ${items.length}`)
  }
  return items
}

export function skip<T>(as: Representation<T>, items: T[], argument: Read<T>): T[] {
  const size = as.integer(argument())
  return size === undefined ? [] : items.slice(Math.max(size, 0))
}

export function take<T>(as: Representation<T>, items: T[], argument: Read<T>): T[] {
  const size = as.integer(argument())
  return size === undefined ? [] : items.slice(0, Math.max(size, 0))
}

// Iteration

export function where<T>(as: Representation<T>, items: T[], test: Argument<T>): T[] {
  const out: T[] = []
  as.forEach(items, (item, index) => {
    if (as.boolean(test([item], index)) === true) {
      out.push(item)
    }
  })
  return out
}

export function select<T>(as: Representation<T>, items: T[], project: Argument<T>): T[] {
  const out: T[] = []
  as.forEach(items, (item, index) => {
    for (const value of project([item], index)) {
      out.push(value)
    }
  })
  return out
}

/**
 * `exists()`, also with criteria. The criteria run on every item, so one that
 * throws does so whatever the earlier items gave. Each result is read as a
 * Boolean before the next item runs, and only until one is true.
 */
export function exists<T>(as: Representation<T>, items: T[], test?: Argument<T>): T[] {
  if (test === undefined) {
    return [as.item(items.length > 0)]
  }
  let found = false
  as.forEach(items, (item, index) => {
    const result = test([item], index)
    found = found || as.boolean(result) === true
  })
  return [as.item(found)]
}

/** `all(criteria)`; see `exists`. */
export function all<T>(as: Representation<T>, items: T[], test: Argument<T>): T[] {
  let every = true
  as.forEach(items, (item, index) => {
    const result = test([item], index)
    every = every && as.boolean(result) === true
  })
  return [as.item(every)]
}

/** `iif()`: `$this` is the input, and only the chosen branch runs. */
export function iif<T>(
  as: Representation<T>,
  items: T[],
  criterion: Argument<T>,
  whenTrue: Argument<T>,
  otherwise?: Argument<T>
): T[] {
  if (items.length > 1) {
    throw new FhirPathRuntimeError('iif() expects a collection with at most one item as input')
  }
  return as.boolean(criterion(items)) === true ? whenTrue(items) : (otherwise?.(items) ?? [])
}

// Strings

/** `&`: an empty operand reads as `''`. */
export function concat<T>(as: Representation<T>, left: T[], right: Read<T>): T[] {
  const other = right()
  const expected = "Operator '&' expects strings"
  return [as.item((as.string(left, expected) ?? '') + (as.string(other, expected) ?? ''))]
}

/** A function of one String: an empty input gives empty. */
function onString<T>(
  as: Representation<T>,
  name: string,
  items: T[],
  body: (value: string) => string | number | undefined
): T[] {
  const value = as.string(items, `${name}() expects a String input`)
  const result = value === undefined ? undefined : body(value)
  return result === undefined ? [] : [as.item(result)]
}

/** A test of one String against one String argument: either one empty gives empty. */
function testStrings<T>(
  as: Representation<T>,
  name: string,
  items: T[],
  argument: Read<T>,
  test: (value: string, other: string) => boolean
): T[] {
  const value = as.string(items, `${name}() expects a String input`)
  const other = value === undefined ? undefined : as.string(argument(), `${name}() expects a String argument`)
  return value === undefined || other === undefined ? [] : [as.item(test(value, other))]
}

export const lower = <T>(as: Representation<T>, items: T[]): T[] =>
  onString(as, 'lower', items, value => value.toLowerCase())
export const upper = <T>(as: Representation<T>, items: T[]): T[] =>
  onString(as, 'upper', items, value => value.toUpperCase())
export const trim = <T>(as: Representation<T>, items: T[]): T[] => onString(as, 'trim', items, value => value.trim())
/** Characters are Unicode scalar values, so a surrogate pair is one. */
export const length = <T>(as: Representation<T>, items: T[]): T[] =>
  onString(as, 'length', items, value => Array.from(value).length)
export const startsWith = <T>(as: Representation<T>, items: T[], prefix: Read<T>): T[] =>
  testStrings(as, 'startsWith', items, prefix, (value, other) => value.startsWith(other))
export const endsWith = <T>(as: Representation<T>, items: T[], suffix: Read<T>): T[] =>
  testStrings(as, 'endsWith', items, suffix, (value, other) => value.endsWith(other))
export const contains = <T>(as: Representation<T>, items: T[], part: Read<T>): T[] =>
  testStrings(as, 'contains', items, part, (value, other) => value.includes(other))

/** `substring()`. An empty length means "to the end", as no length does. */
export function substring<T>(as: Representation<T>, items: T[], start: Read<T>, size?: Read<T>): T[] {
  return onString(as, 'substring', items, value => {
    const characters = Array.from(value)
    const from = as.integer(start())
    if (from === undefined || from < 0 || from >= characters.length) {
      return undefined
    }
    const taken = size === undefined ? undefined : as.integer(size())
    return characters.slice(from, taken === undefined ? undefined : from + Math.max(0, taken)).join('')
  })
}

/** `join()`. An empty input gives empty, not an empty string. */
export function join<T>(as: Representation<T>, items: T[], separator?: Read<T>): T[] {
  if (items.length === 0) {
    return []
  }
  const glue = separator === undefined ? undefined : as.string(separator(), 'join() expects a String argument')
  const parts = items.map(item => as.string([item], 'join() expects a collection of strings'))
  return [as.item(parts.filter(part => part !== undefined).join(glue ?? ''))]
}
