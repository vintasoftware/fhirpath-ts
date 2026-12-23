/**
 * What compiled DTO columns call (see `src/precompile`). A collection is an
 * array of the JSON values themselves: the compiler has already decided, from
 * the analyzer's types, which helper is right for each operand, so nothing here
 * reads a model. Each helper gives what the interpreter's function or operator
 * of the same name gives for those types, and throws the same error class.
 * Messages name functions and counts, never a value.
 *
 * A decimal is the exception to "the JSON values themselves": `decimals()`
 * reads one whose text `parseFhirJson()` kept as the interpreter's `Decimal`,
 * and any other as its number. The compiler gives `sameDecimal` and
 * `orderDecimal` to the helpers that compare such values, and `numbers()`
 * turns them back where the interpreter does: in a row and in what a native
 * host function receives.
 *
 * Every export stands alone, so a bundle keeps only the helpers its columns
 * use, and `Decimal` only when a kept decimal can reach one of them
 * (`Unit.carry` in `src/precompile/expression.ts`).
 */
import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { isResourceJson, noOwningResource } from '../fhir/element-origin.ts'
import { Decimal } from '../values/decimal.ts'
import { jsonEquals } from '../values/json-equality.ts'
import { jsonValue } from '../values/json-numbers.ts'
import type { CompiledContext } from './runtime.ts'

type Items = readonly unknown[]
type Tri = boolean | undefined

function push(out: unknown[], value: unknown): void {
  if (value === undefined || value === null) {
    return
  }
  if (Array.isArray(value)) {
    for (const element of value) {
      if (element !== undefined && element !== null) {
        out.push(element)
      }
    }
  } else {
    out.push(value)
  }
}

/** One element of each item, arrays flattened. */
export function nav(items: Items, name: string): unknown[] {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item === 'object' && item !== null) {
      push(out, (item as Record<string, unknown>)[name])
    }
  }
  return out
}

/** A decimal is never negative zero in the interpreter, which holds it as a `Decimal`. */
export function unsigned(value: unknown): unknown {
  return value === 0 ? 0 : value
}

/**
 * `nav()` for a decimal element. A number whose text `parseFhirJson()` kept
 * reads as the Decimal of that text, which is how the interpreter reads the
 * element (`jsonValue`); any other number stays as it is.
 */
export function decimals(items: Items, name: string): unknown[] {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    const value = (item as Record<string, unknown>)[name]
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index++) {
        push(out, unsigned(jsonValue(value, index)))
      }
    } else {
      push(out, unsigned(jsonValue(item, name)))
    }
  }
  return out
}

/** A number as the interpreter compares it: a kept decimal, or the Decimal of a JSON number. */
function decimalOf(value: unknown): Decimal | undefined {
  return value instanceof Decimal ? value : typeof value === 'number' ? Decimal.fromNumber(value) : undefined
}

/**
 * `=` between two values, where either may be a kept decimal. Two values with
 * no kept decimal compare as every other helper compares them.
 */
export function sameDecimal(a: unknown, b: unknown): boolean {
  if (!(a instanceof Decimal) && !(b instanceof Decimal)) {
    return jsonEquals(a, b)
  }
  const left = decimalOf(a)
  const right = decimalOf(b)
  return left !== undefined && right !== undefined && left.equals(right)
}

/** The sign of a comparison between two numbers, where either may be a kept decimal. */
export function orderDecimal(a: unknown, b: unknown): number {
  if (a instanceof Decimal || b instanceof Decimal) {
    const left = decimalOf(a)
    const right = decimalOf(b)
    if (left !== undefined && right !== undefined) {
      return left.compare(right)
    }
  }
  return natural(a, b)
}

/** The items as a row holds them and a native host function receives them: a kept decimal as its number. */
export function numbers(items: Items): unknown[] {
  return items.map(item => (item instanceof Decimal ? item.toNumber() : item))
}

/**
 * An element that items store under different keys, as a choice is: the first
 * of `keys` each item holds. `decimals` are the keys that may hold a decimal.
 */
export function choice(items: Items, keys: readonly string[], decimals: readonly string[] = []): unknown[] {
  const out: unknown[] = []
  for (const item of items) {
    if (typeof item !== 'object' || item === null) {
      continue
    }
    for (const key of keys) {
      const value = (item as Record<string, unknown>)[key]
      if (value !== undefined && value !== null) {
        push(out, decimals.includes(key) ? unsigned(value) : value)
        break
      }
    }
  }
  return out
}

/** The items whose `resourceType` is `type`: `ofType()` on a resource-typed focus. */
export function ofResourceType(items: Items, type: string): unknown[] {
  return items.filter(item => (item as { resourceType?: unknown } | null)?.resourceType === type)
}

/** What a native host function returned, as a collection. */
export function collection(value: unknown): unknown[] {
  if (value === undefined || value === null) {
    return []
  }
  return Array.isArray(value) ? value.flatMap(collection) : [value]
}

/** The one item of a collection; undefined when it is empty. */
export function single(items: Items): unknown {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`Expected a collection with at most one item, but found ${items.length}`)
  }
  return items[0]
}

/** Singleton evaluation as a Boolean: empty is undefined, one Boolean is itself, any other one item is true. */
export function truth(items: Items): Tri {
  if (items.length === 0) {
    return undefined
  }
  const value = single(items)
  return typeof value === 'boolean' ? value : true
}

/** `truth()` of exactly one item. */
export function truthOf(value: unknown): boolean {
  return typeof value === 'boolean' ? value : true
}

/** What a criteria gives for one item: a Boolean, or a collection still to be read as one. */
type Criteria = (item: unknown, index: number) => boolean | Items

/**
 * `exists(criteria)`. The engine runs the criteria on every item, so one that
 * throws does so whatever the earlier items gave. It reads each result as a
 * Boolean before it goes to the next item, and only until one is true.
 */
export function anyTrue(items: Items, criteria: Criteria): boolean {
  let found = false
  items.forEach((item, index) => {
    const result = criteria(item, index)
    found = found || (typeof result === 'boolean' ? result : truth(result) === true)
  })
  return found
}

/** `all(criteria)`; see `anyTrue`. */
export function allTrue(items: Items, criteria: Criteria): boolean {
  let all = true
  items.forEach((item, index) => {
    const result = criteria(item, index)
    all = all && (typeof result === 'boolean' ? result : truth(result) === true)
  })
  return all
}

/** A three-valued Boolean as a collection. */
export function tri(value: Tri): unknown[] {
  return value === undefined ? [] : [value]
}

export function not(value: Tri): Tri {
  return value === undefined ? undefined : !value
}

export function and(left: Tri, right: () => Tri): Tri {
  if (left === false) {
    return false
  }
  const other = right()
  if (other === false) {
    return false
  }
  return left === true && other === true ? true : undefined
}

export function or(left: Tri, right: () => Tri): Tri {
  if (left === true) {
    return true
  }
  const other = right()
  if (other === true) {
    return true
  }
  return left === false && other === false ? false : undefined
}

export function xor(left: Tri, right: () => Tri): Tri {
  if (left === undefined) {
    return undefined
  }
  const other = right()
  return other === undefined ? undefined : left !== other
}

export function implies(left: Tri, right: () => Tri): Tri {
  if (left === false) {
    return true
  }
  const other = right()
  if (left === true) {
    return other
  }
  return other === true ? true : undefined
}

/** How two items compare for equality. The compiler passes `sameDecimal` where an operand is a decimal. */
type Same = (a: unknown, b: unknown) => boolean

const identical: Same = (a, b) => a === b

/** `=` between collections of strings, booleans, and numbers. */
export function equal(left: Items, right: Items, same: Same = identical): Tri {
  if (left.length === 0 || right.length === 0) {
    return undefined
  }
  if (left.length !== right.length) {
    return false
  }
  for (let index = 0; index < left.length; index++) {
    if (!same(left[index], right[index])) {
      return false
    }
  }
  return true
}

/** `=` between a collection and one string, boolean, or number. */
export function equalTo(items: Items, value: unknown, same: Same = identical): Tri {
  if (items.length === 0) {
    return undefined
  }
  return items.length === 1 && same(items[0], value)
}

/** `=` between collections that may hold complex values. */
export function deepEqualAll(left: Items, right: Items): Tri {
  if (left.length === 0 || right.length === 0) {
    return undefined
  }
  return left.length === right.length && left.every((item, index) => jsonEquals(item, right[index]))
}

/** Duplicate elimination with `=` semantics, for strings, booleans, numbers, and complex values. */
export function distinct(items: Items, same?: Same): unknown[] {
  const out: unknown[] = []
  if (same !== undefined) {
    for (const item of items) {
      if (!out.some(other => same(other, item))) {
        out.push(item)
      }
    }
    return out
  }
  const seen = new Set<unknown>()
  const objects: unknown[] = []
  for (const item of items) {
    if (typeof item === 'object') {
      if (objects.some(other => jsonEquals(other, item))) {
        continue
      }
      objects.push(item)
    } else if (seen.has(item)) {
      continue
    } else {
      seen.add(item)
    }
    out.push(item)
  }
  return out
}

/** The `|` operator and `union()`. */
export function union(left: Items, right: Items, same?: Same): unknown[] {
  return distinct([...left, ...right], same)
}

/** `first()` of a union: no item is compared, because the first one always stays. */
export function firstOf(left: Items, right: Items): unknown[] {
  return (left.length > 0 ? left : right).slice(0, 1)
}

/** `in`: whether the single left item is among the right items. */
export function isIn(left: Items, right: Items, same: Same = jsonEquals): Tri {
  if (left.length === 0) {
    return undefined
  }
  if (left.length > 1) {
    throw new FhirPathRuntimeError("The left operand of 'in' must have at most one item")
  }
  const item = left[0]
  return right.some(other => same(other, item))
}

/** `contains`: whether the single right item is among the left items. */
export function has(left: Items, right: Items, same: Same = jsonEquals): Tri {
  return isIn(right, left, same)
}

/** The sign of a comparison between two values. The compiler passes `orderDecimal` where an operand is a decimal. */
type Order = (a: unknown, b: unknown) => number

/** The order of two strings or two JSON numbers. */
function natural(a: unknown, b: unknown): number {
  return (a as string) < (b as string) ? -1 : (a as string) > (b as string) ? 1 : 0
}

/** The sign of a comparison between two singletons of one kind, strings or numbers; undefined when either is empty. */
function compare(left: Items, right: Items, order: Order): number | undefined {
  const a = single(left)
  const b = single(right)
  return a === undefined || b === undefined ? undefined : order(a, b)
}

export function lt(left: Items, right: Items, order: Order = natural): Tri {
  const sign = compare(left, right, order)
  return sign === undefined ? undefined : sign < 0
}

export function gt(left: Items, right: Items, order: Order = natural): Tri {
  const sign = compare(left, right, order)
  return sign === undefined ? undefined : sign > 0
}

export function le(left: Items, right: Items, order: Order = natural): Tri {
  const sign = compare(left, right, order)
  return sign === undefined ? undefined : sign <= 0
}

export function ge(left: Items, right: Items, order: Order = natural): Tri {
  const sign = compare(left, right, order)
  return sign === undefined ? undefined : sign >= 0
}

function stringOperand(operator: string, items: Items): string | undefined {
  const value = single(items)
  if (value !== undefined && typeof value !== 'string') {
    throw new FhirPathTypeError(`Operator '${operator}' expects strings`)
  }
  return value as string | undefined
}

/** `&`: an empty operand reads as `''`. */
export function concat(left: Items, right: Items): string {
  return (stringOperand('&', left) ?? '') + (stringOperand('&', right) ?? '')
}

/** `+` between strings: an empty operand gives empty. */
export function plus(left: Items, right: Items): unknown[] {
  const a = stringOperand('+', left)
  const b = stringOperand('+', right)
  return a === undefined || b === undefined ? [] : [a + b]
}

/** The single String a string function reads; undefined when the collection is empty. */
export function stringOf(name: string, items: Items, what = 'input'): string | undefined {
  const value = single(items)
  if (value !== undefined && typeof value !== 'string') {
    throw new FhirPathTypeError(`${name}() expects a String ${what}`)
  }
  return value as string | undefined
}

/** A function of one String: empty input gives empty. */
export function onString(name: string, items: Items, body: (value: string) => unknown): unknown[] {
  const value = stringOf(name, items)
  return value === undefined ? [] : [body(value)]
}

/** A function of one String and one String argument: either one empty gives empty. */
export function onStrings(
  name: string,
  items: Items,
  argument: () => Items,
  body: (value: string, argument: string) => unknown
): unknown[] {
  const value = stringOf(name, items)
  if (value === undefined) {
    return []
  }
  const other = stringOf(name, argument(), 'argument')
  return other === undefined ? [] : [body(value, other)]
}

/** `length()`: characters are Unicode scalar values, so a surrogate pair is one. */
export function length(value: string): number {
  return Array.from(value).length
}

/** `substring(start[, length])`. */
export function substring(items: Items, start: () => Items, count?: () => Items): unknown[] {
  const text = stringOf('substring', items)
  if (text === undefined) {
    return []
  }
  const characters = Array.from(text)
  const from = single(start())
  if (typeof from !== 'number' || from < 0 || from >= characters.length) {
    return []
  }
  const size = count === undefined ? undefined : single(count())
  return [
    (typeof size === 'number' ? characters.slice(from, from + Math.max(0, size)) : characters.slice(from)).join(''),
  ]
}

/** `join([separator])`. */
export function join(items: Items, separator?: () => Items): unknown[] {
  if (items.length === 0) {
    return []
  }
  const glue = separator === undefined ? '' : (stringOf('join', separator(), 'argument') ?? '')
  for (const item of items) {
    if (typeof item !== 'string') {
      throw new FhirPathTypeError('join() expects a collection of strings')
    }
  }
  return [items.join(glue)]
}

/** A number as FHIRPath prints it: plain digits, never exponent notation. */
function numberText(value: number): string {
  const text = String(value)
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text)
  if (match === null) {
    return text
  }
  const [, sign, whole = '', fraction = '', exponent] = match
  const shift = Number(exponent)
  const digits = whole + fraction
  const point = whole.length + shift
  if (point <= 0) {
    return `${sign}0.${'0'.repeat(-point)}${digits}`
  }
  // A double prints a positive exponent only from 1e21, past the 17 digits it holds.
  return `${sign}${digits}${'0'.repeat(point - digits.length)}`
}

/** `toString()` of one string, boolean, or number. */
export function text(items: Items): unknown[] {
  const value = single(items)
  if (value === undefined) {
    return []
  }
  return [typeof value === 'number' ? numberText(value) : String(value)]
}

/** `iif()`: `$this` is the input, and only the chosen branch runs. */
export function iif(
  items: Items,
  criterion: (focus: Items) => Tri,
  whenTrue: (focus: Items) => unknown[],
  otherwise?: (focus: Items) => unknown[]
): unknown[] {
  if (items.length > 1) {
    throw new FhirPathRuntimeError('iif() expects a collection with at most one item as input')
  }
  if (criterion(items) === true) {
    return whenTrue(items)
  }
  return otherwise === undefined ? [] : otherwise(items)
}

/** `select()`: every item's projection, in order. */
export function select(items: Items, project: (item: unknown, index: number) => Items): unknown[] {
  const out: unknown[] = []
  for (let index = 0; index < items.length; index++) {
    for (const value of project(items[index], index)) {
      out.push(value)
    }
  }
  return out
}

/** `single()`. */
export function only(items: Items): Items {
  if (items.length > 1) {
    throw new FhirPathRuntimeError(`single() expects at most one item, found ${items.length}`)
  }
  return items
}

/** The count `skip()` and `take()` read; undefined when the argument is empty. */
function count(items: Items): number | undefined {
  const value = single(items)
  if (value !== undefined && typeof value !== 'number') {
    throw new FhirPathRuntimeError('Expected a value of type System.Integer')
  }
  return value as number | undefined
}

export function skip(items: Items, argument: Items): Items {
  const size = count(argument)
  if (size === undefined) {
    return []
  }
  return size <= 0 ? items : items.slice(size)
}

export function take(items: Items, argument: Items): Items {
  const size = count(argument)
  return size === undefined || size <= 0 ? [] : items.slice(0, size)
}

/** `extension(url)` on complex values. */
export function extension(items: Items, url: Items): unknown[] {
  const wanted = single(url)
  if (wanted === undefined) {
    return []
  }
  if (typeof wanted !== 'string') {
    throw new FhirPathTypeError('extension() expects a String url argument')
  }
  const out: unknown[] = []
  for (const item of items) {
    const extensions = (item as { extension?: unknown } | null)?.extension
    if (Array.isArray(extensions)) {
      for (const candidate of extensions) {
        if ((candidate as { url?: unknown } | null)?.url === wanted) {
          out.push(candidate)
        }
      }
    }
  }
  return out
}

/** The engine's refusal of a `defineVariable()` name that the projecting call's env binds. */
export function definable(env: Readonly<Record<string, unknown[]>>, name: string): void {
  if (Object.hasOwn(env, name)) {
    throw new FhirPathTypeError(`Cannot override the environment variable %${name}`)
  }
}

/** `%name` from the projecting call's env. Without one, `%context` is the row's root, and so are `%resource` and `%rootResource` of a resource. */
export function callerEnv({ e, r }: CompiledContext, name: string): readonly unknown[] {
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
