import type { Temporal } from './datetime.ts'
import { Decimal } from './decimal.ts'
import { jsonValue } from './json-numbers.ts'

export const SYSTEM_BOOLEAN = 'System.Boolean'
export const SYSTEM_STRING = 'System.String'
export const SYSTEM_INTEGER = 'System.Integer'
export const SYSTEM_LONG = 'System.Long'
export const SYSTEM_DECIMAL = 'System.Decimal'
export const SYSTEM_DATE = 'System.Date'
export const SYSTEM_DATETIME = 'System.DateTime'
export const SYSTEM_TIME = 'System.Time'
export const SYSTEM_QUANTITY = 'System.Quantity'

/** Placeholder type for plain objects when no model knows better. */
export const OBJECT_TYPE = 'Object'

/** A minimal Quantity value; unit algebra and UCUM conversion land in the quantity phase. */
export interface QuantityValue {
  value: Decimal
  unit: string
  /** True for calendar duration units (`4 days`), false for UCUM strings (`4 'd'`). */
  calendar: boolean
}

/**
 * A value paired with its type name, e.g. `System.Integer` or `FHIR.Patient`.
 * Runtime representations: Boolean → boolean, String → string, Integer → number,
 * Long → bigint, Decimal → Decimal, Date/DateTime/Time → Temporal,
 * Quantity → QuantityValue, complex types → raw JSON.
 */
export interface TypedValue {
  type: string
  value: unknown
  /** For FHIR primitives navigated with a model: the `_field` sibling (id/extension). */
  primitiveElement?: unknown
}

/** FHIR primitive type names to their System twins (FHIR spec "types" page). */
export const FHIR_PRIMITIVE_TO_SYSTEM: Readonly<Record<string, string>> = {
  boolean: 'System.Boolean',
  integer: 'System.Integer',
  positiveInt: 'System.Integer',
  unsignedInt: 'System.Integer',
  integer64: 'System.Long',
  decimal: 'System.Decimal',
  date: 'System.Date',
  dateTime: 'System.DateTime',
  instant: 'System.DateTime',
  time: 'System.Time',
  string: 'System.String',
  code: 'System.String',
  id: 'System.String',
  markdown: 'System.String',
  uri: 'System.String',
  url: 'System.String',
  canonical: 'System.String',
  oid: 'System.String',
  uuid: 'System.String',
  base64Binary: 'System.String',
  xhtml: 'System.String',
}

/**
 * The FHIR primitive named after each System type: a System.String fills a
 * `string` choice, and an element the model types as a System type is written as
 * these primitives.
 */
export const PRIMITIVE_FOR_SYSTEM: Readonly<Record<string, string>> = {
  'System.Boolean': 'boolean',
  'System.String': 'string',
  'System.Integer': 'integer',
  'System.Long': 'integer64',
  'System.Decimal': 'decimal',
  'System.Date': 'date',
  'System.DateTime': 'dateTime',
  'System.Time': 'time',
}

/**
 * The System type a value behaves as: System types answer themselves, FHIR
 * primitives answer their twin (`FHIR.code` → `System.String`), everything else
 * undefined. Operators dispatch on this so FHIR-typed primitives keep working.
 */
export function systemTypeOf(item: TypedValue): string | undefined {
  return systemTypeOfName(item.type)
}

/**
 * Answers already worked out for a type name. Operators ask these questions
 * of every item they compare, and the names repeat, so each name is answered
 * once. Data can name types without end (`FHIR.<resourceType>`), so past the
 * cap a name is answered without being kept.
 */
const MAX_CACHED_TYPES = 4096
const systemTypes = new Map<string, string | null>()
const localNames = new Map<string, string>()

/**
 * The System type a type name behaves as, by the same rule as systemTypeOf().
 * Only a primitive's own name has one: `code`, or `FHIR.code` with the namespace
 * of its model. A backbone type is named by its path, so
 * `FHIR.SubstanceSpecification.code` has none. Resolve an element type from
 * `ModelProvider.getElement` first: without a namespace, its path reads as one.
 */
export function systemTypeOfName(type: string): string | undefined {
  const known = systemTypes.get(type)
  if (known !== undefined) {
    return known ?? undefined
  }
  const system = type.startsWith('System.') ? type : FHIR_PRIMITIVE_TO_SYSTEM[type.slice(type.indexOf('.') + 1)]
  if (systemTypes.size < MAX_CACHED_TYPES) {
    systemTypes.set(type, system ?? null)
  }
  return system
}

/** The local part of a qualified type name: `System.Boolean` → `Boolean`. */
export function typeLocalName(type: string): string {
  const known = localNames.get(type)
  if (known !== undefined) {
    return known
  }
  const separator = type.lastIndexOf('.')
  const local = separator === -1 ? type : type.slice(separator + 1)
  if (localNames.size < MAX_CACHED_TYPES) {
    localNames.set(type, local)
  }
  return local
}

/** True for a whole number in FHIRPath's 32-bit Integer range. */
export function isInteger32(value: number): boolean {
  return Number.isInteger(value) && value >= -2147483648 && value <= 2147483647
}

/** Wrap a raw JSON value, inferring System types where possible. */
export function toTypedValue(value: unknown): TypedValue {
  if (typeof value === 'boolean') {
    return { type: SYSTEM_BOOLEAN, value }
  }
  if (typeof value === 'string') {
    return { type: SYSTEM_STRING, value }
  }
  if (typeof value === 'bigint') {
    return { type: SYSTEM_LONG, value }
  }
  if (typeof value === 'number') {
    // A whole number outside the 32-bit Integer range reads as a Decimal.
    if (isInteger32(value)) {
      return { type: SYSTEM_INTEGER, value }
    }
    const decimal = Decimal.fromNumber(value)
    // NaN/Infinity have no FHIRPath representation; keep them opaque so operations
    // against them fail with a clean type error instead of a raw TypeError.
    return decimal === undefined ? { type: OBJECT_TYPE, value } : { type: SYSTEM_DECIMAL, value: decimal }
  }
  if (value instanceof Decimal) {
    return { type: SYSTEM_DECIMAL, value }
  }
  if (isResource(value)) {
    return { type: resourceTypeName(value.resourceType), value }
  }
  return { type: OBJECT_TYPE, value }
}

const resourceTypeNames = new Map<string, string>()

/**
 * `FHIR.<resourceType>`, one string per resource type, so each wrapped resource
 * shares it rather than building its own. The data names the types, so a cap
 * bounds how many are kept.
 */
function resourceTypeName(resourceType: string): string {
  let name = resourceTypeNames.get(resourceType)
  if (name === undefined) {
    name = `FHIR.${resourceType}`
    if (resourceTypeNames.size < MAX_CACHED_TYPES) {
      resourceTypeNames.set(resourceType, name)
    }
  }
  return name
}

/**
 * Wrap the JSON value at `holder[key]`, as `toTypedValue` does. A number
 * `parseFhirJson` read reads from its text (`jsonValue`), so `2.0` is the
 * Decimal 2.0. An element read from a typed value also goes through
 * `childValue()`: without it, `resolve()`, `weight()`, and `pathname()` lose its
 * resource, also when a later call takes the result in `vars`.
 */
export function toTypedChild(holder: object, key: string | number): TypedValue {
  return toTypedValue(jsonValue(holder, key))
}

/** JSON that states its own type through `resourceType`. */
export function isResource(value: unknown): value is { resourceType: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { resourceType?: unknown }).resourceType === 'string'
  )
}

/** Wrap an input (single value, array, or undefined) as a collection. */
export function toCollection(value: unknown): TypedValue[] {
  if (value === undefined || value === null) {
    return []
  }
  if (Array.isArray(value)) {
    const collection: TypedValue[] = []
    appendCollection(collection, value)
    return collection
  }
  return [toTypedValue(value)]
}

/**
 * Appends the items of `values` as `toCollection` wraps them, flattening nested
 * arrays. Each item is read with `jsonValue`, so a number `parseFhirJson` read
 * keeps its text.
 */
function appendCollection(collection: TypedValue[], values: readonly unknown[]): void {
  for (let index = 0; index < values.length; index++) {
    const value = jsonValue(values, index)
    if (Array.isArray(value)) {
      appendCollection(collection, value)
    } else if (value !== undefined && value !== null) {
      collection.push(toTypedValue(value))
    }
  }
}

/**
 * Unwrap a collection for the public API. A FHIR primitive with only an id or
 * extension (`_birthDate` without `birthDate`) has no plain value, so it gives
 * no item; `evaluateTyped()` keeps it.
 */
export function unwrapAll(collection: readonly TypedValue[]): unknown[] {
  const values: unknown[] = []
  for (const item of collection) {
    if (item.value !== undefined) {
      values.push(unwrap(item))
    }
  }
  return values
}

/** Unwrap one item: internal value objects become plain JS values. */
function unwrap(typed: TypedValue): unknown {
  const value = typed.value
  if (value instanceof Decimal) {
    return value.toNumber()
  }
  if (isTemporal(value)) {
    return value.toString()
  }
  if (isQuantity(typed)) {
    const quantity = value as QuantityValue
    return { value: quantity.value.toNumber(), unit: quantity.unit }
  }
  return value
}

function isTemporal(value: unknown): value is Temporal {
  return typeof value === 'object' && value !== null && 'kind' in value && 'toLiteralString' in value
}

function isQuantity(typed: TypedValue): boolean {
  return typed.type === SYSTEM_QUANTITY
}
