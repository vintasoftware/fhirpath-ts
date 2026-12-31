import type { ElementInfo, ModelProvider } from '../model/provider.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { jsonValue } from '../values/json-numbers.ts'
import {
  FHIR_PRIMITIVE_TO_SYSTEM,
  isResource,
  OBJECT_TYPE,
  toTypedValue,
  type TypedValue,
} from '../values/typed-value.ts'
import { childValue } from './element-origin.ts'

export function isFhirPrimitiveType(typeName: string): boolean {
  return FHIR_PRIMITIVE_TO_SYSTEM[typeName] !== undefined
}

/**
 * Names built from model names, kept so each read reuses one string instead of
 * concatenating a new one. The model bounds what reaches them; the cap keeps a
 * model that names types without end from growing them without end.
 */
const MAX_CACHED_NAMES = 4096

function cachedName(cache: Map<string, string>, name: string, build: (name: string) => string): string {
  const known = cache.get(name)
  if (known !== undefined) {
    return known
  }
  const built = build(name)
  if (cache.size < MAX_CACHED_NAMES) {
    cache.set(name, built)
  }
  return built
}

const siblingKeys = new Map<string, string>()
const fhirTypeNames = new Map<string, string>()

/** The JSON key of a primitive's `_field` sibling: `_birthDate` for `birthDate`. */
function siblingKey(key: string): string {
  return cachedName(siblingKeys, key, name => `_${name}`)
}

/** The canonical name of a model type: `FHIR.HumanName` for `HumanName`. */
function fhirTypeName(typeName: string): string {
  return cachedName(fhirTypeNames, typeName, name => `FHIR.${name}`)
}

/** One type of a choice element with the JSON keys it is written under: `valueQuantity` and `_valueQuantity`. */
interface ChoiceKey {
  type: string
  key: string
  sibling: string
}

/** The choice keys of each element info, for the element name they were built for. */
const choiceKeyCache = new WeakMap<ElementInfo, { name: string; keys: readonly ChoiceKey[] }>()

function choiceKeys(info: ElementInfo, name: string): readonly ChoiceKey[] {
  const cached = choiceKeyCache.get(info)
  if (cached?.name === name) {
    return cached.keys
  }
  const keys = info.types.map(type => {
    const key = name + type.charAt(0).toUpperCase() + type.slice(1)
    return { type, key, sibling: `_${key}` }
  })
  choiceKeyCache.set(info, { name, keys })
  return keys
}

/** The JSON keys that can hold an element, `_field` siblings included. */
export function jsonKeysOf(info: ElementInfo | undefined, name: string): readonly string[] {
  return info?.isChoice === true
    ? choiceKeys(info, name).flatMap(({ key, sibling }) => [key, sibling])
    : [name, siblingKey(name)]
}

/**
 * Read one element with model knowledge: choice elements resolve their suffixed
 * JSON key, primitives parse into System values (dates become Temporal, decimals
 * become Decimal) and carry their `_field` sibling for extension/id access.
 * Undefined when the model does not know the element. Each item records where
 * it was read (see `elementOrigin`).
 */
export function readModelProperty(model: ModelProvider, item: TypedValue, name: string): TypedValue[] | undefined {
  const metadata = readPrimitiveMetadata(item, name)
  if (metadata !== undefined) {
    return metadata
  }
  const info = model.getElement(item.type, name)
  if (!info) {
    return undefined
  }
  const container = item.value
  if (typeof container !== 'object' || container === null || Array.isArray(container)) {
    return []
  }
  const record = container as Record<string, unknown>
  if (info.isChoice) {
    for (const { type: typeName, key, sibling: siblingName } of choiceKeys(info, name)) {
      const raw = record[key]
      if (raw !== undefined && raw !== null) {
        return convertValues(raw, record[siblingName], typeName, item, name, key)
      }
      // A choice primitive may be present through its `_field` sibling alone,
      // e.g. { _valueString: { extension: [...] } } with no valueString.
      const sibling = record[siblingName]
      if (sibling !== undefined && sibling !== null && isFhirPrimitiveType(typeName)) {
        return convertValues(undefined, sibling, typeName, item, name, key)
      }
    }
    return []
  }
  const raw = record[name]
  if (raw === undefined || raw === null) {
    // A primitive may be present through its `_field` sibling alone.
    const sibling = record[siblingKey(name)]
    if (sibling !== undefined && sibling !== null && isFhirPrimitiveType(info.types[0] as string)) {
      return convertValues(undefined, sibling, info.types[0] as string, item, name, name)
    }
    return []
  }
  return convertValues(raw, record[siblingKey(name)], info.types[0] as string, item, name, name)
}

/** `id` and `extension` on an already-navigated primitive come from its `_field` sibling. */
export function readPrimitiveMetadata(item: TypedValue, name: string): TypedValue[] | undefined {
  if (item.primitiveElement === undefined || (name !== 'id' && name !== 'extension')) {
    return undefined
  }
  const metadata = item.primitiveElement as Record<string, unknown>
  const value = metadata[name]
  if (value === undefined || value === null) {
    return []
  }
  if (name === 'id') {
    return [childValue({ type: 'FHIR.string', value }, item, name)]
  }
  if (!Array.isArray(value)) {
    return [childValue({ type: 'FHIR.Extension', value }, item, name)]
  }
  return value.map((extension, index) => childValue({ type: 'FHIR.Extension', value: extension }, item, name, index))
}

function convertValues(
  raw: unknown,
  sibling: unknown,
  typeName: string,
  parent: TypedValue,
  name: string,
  jsonKey: string
): TypedValue[] {
  if (Array.isArray(raw) || Array.isArray(sibling)) {
    // The value and _name arrays align by index and either may be the longer one:
    // a tail entry present only in _name is still an element (with extensions).
    const values = Array.isArray(raw) ? raw : []
    const siblings = Array.isArray(sibling) ? sibling : []
    const result: TypedValue[] = []
    for (let index = 0; index < Math.max(values.length, siblings.length); index++) {
      const converted = convertSingle(exactRaw(values, index, values[index], typeName), siblings[index], typeName)
      if (converted) {
        result.push(childValue(converted, parent, name, index))
      }
    }
    return result
  }
  const converted = convertSingle(exactRaw(parent.value as object, jsonKey, raw, typeName), sibling, typeName)
  return converted ? [childValue(converted, parent, name)] : []
}

/**
 * A JSON value the host says is a `type`, typed as navigation types an element.
 * A resource states its own type and keeps it, and a type the model does not
 * define gives none. Undefined when the value is absent.
 */
export function typedJson(value: unknown, type: string, model: ModelProvider): TypedValue | undefined {
  const canonical = model.resolveType(type)
  return canonical === undefined || isResource(value)
    ? toTypedValue(value)
    : convertSingle(value, undefined, canonical.slice(model.namespace.length + 1))
}

/**
 * One element from its JSON value and `_field` sibling, typed by its model type
 * name. Undefined when both are absent.
 */
export function convertSingle(raw: unknown, sibling: unknown, typeName: string): TypedValue | undefined {
  if ((raw === undefined || raw === null) && (sibling === undefined || sibling === null)) {
    return undefined
  }
  // A primitive's `value` element carries its System type directly.
  if (typeName.startsWith('System.')) {
    return raw === undefined || raw === null ? undefined : { type: typeName, value: raw }
  }
  const systemType = FHIR_PRIMITIVE_TO_SYSTEM[typeName]
  if (systemType === undefined) {
    // Complex, backbone, or resource element.
    if (raw === undefined || raw === null) {
      return undefined
    }
    if (typeName === 'Resource' || typeName === 'DomainResource') {
      return toTypedValue(raw)
    }
    return { type: fhirTypeName(typeName), value: raw }
  }
  // FHIR primitives keep their FHIR type (the official type() and is() tests rely
  // on it) while the value itself parses into the System representation.
  const value = parsePrimitive(raw, systemType)
  // A decimal no Decimal holds, such as the Infinity JSON.parse reads for
  // 1e999, stays opaque, as it does without a model (toTypedValue).
  const opaque = systemType === 'System.Decimal' && value !== undefined && !(value instanceof Decimal)
  const typed: TypedValue = { type: opaque ? OBJECT_TYPE : fhirTypeName(typeName), value }
  if (sibling !== undefined && sibling !== null) {
    typed.primitiveElement = sibling
  }
  return typed
}

/** `raw`, the value at `holder[key]`; for a decimal element, as `jsonValue` reads it, so `1.50` keeps its precision. */
function exactRaw(holder: object, key: string | number, raw: unknown, typeName: string): unknown {
  return FHIR_PRIMITIVE_TO_SYSTEM[typeName] === 'System.Decimal' ? jsonValue(holder, key) : raw
}

function parsePrimitive(raw: unknown, systemType: string): unknown {
  if (raw === undefined || raw === null) {
    return undefined
  }
  switch (systemType) {
    case 'System.Date': {
      return typeof raw === 'string' ? (Temporal.parseDate(raw) ?? raw) : raw
    }
    case 'System.DateTime': {
      return typeof raw === 'string' ? (Temporal.parseDateTime(raw) ?? raw) : raw
    }
    case 'System.Time': {
      return typeof raw === 'string' ? (Temporal.parseTime(raw) ?? raw) : raw
    }
    case 'System.Decimal': {
      if (raw instanceof Decimal) {
        return raw
      }
      const parsed = typeof raw === 'number' ? Decimal.fromNumber(raw) : Decimal.fromString(String(raw))
      return parsed ?? raw
    }
    /* v8 ignore next 3 -- R4 has no integer64 elements; kept for R5 model reuse */
    case 'System.Long': {
      return typeof raw === 'number' ? BigInt(raw) : raw
    }
    default:
      return raw
  }
}
