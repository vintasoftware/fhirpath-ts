import type { ModelProvider } from '../model/provider.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { jsonValue } from '../values/json-numbers.ts'
import { FHIR_PRIMITIVE_TO_SYSTEM, OBJECT_TYPE, toTypedValue, type TypedValue } from '../values/typed-value.ts'
import { childValue } from './element-origin.ts'

export function isFhirPrimitiveType(typeName: string): boolean {
  return FHIR_PRIMITIVE_TO_SYSTEM[typeName] !== undefined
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
    for (const typeName of info.types) {
      const key = name + typeName.charAt(0).toUpperCase() + typeName.slice(1)
      if (record[key] !== undefined && record[key] !== null) {
        return convertValues(record[key], record[`_${key}`], typeName, item, name, key)
      }
      // A choice primitive may be present through its `_field` sibling alone,
      // e.g. { _valueString: { extension: [...] } } with no valueString.
      const sibling = record[`_${key}`]
      if (sibling !== undefined && sibling !== null && isFhirPrimitiveType(typeName)) {
        return convertValues(undefined, sibling, typeName, item, name, key)
      }
    }
    return []
  }
  const raw = record[name]
  if (raw === undefined || raw === null) {
    // A primitive may be present through its `_field` sibling alone.
    const sibling = record[`_${name}`]
    if (sibling !== undefined && sibling !== null && isFhirPrimitiveType(info.types[0] as string)) {
      return convertValues(undefined, sibling, info.types[0] as string, item, name, name)
    }
    return []
  }
  return convertValues(raw, record[`_${name}`], info.types[0] as string, item, name, name)
}

/** `id` and `extension` on an already-navigated primitive come from its `_field` sibling. */
function readPrimitiveMetadata(item: TypedValue, name: string): TypedValue[] | undefined {
  if (item.primitiveElement === undefined || (name !== 'id' && name !== 'extension')) {
    return undefined
  }
  const metadata = item.primitiveElement as Record<string, unknown>
  const value = metadata[name]
  if (value === undefined || value === null) {
    return []
  }
  if (name === 'id') {
    return [childValue({ type: 'System.String', value }, item, name)]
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
 * One element from its JSON value and `_field` sibling, typed by its model type
 * name. Undefined when both are absent.
 */
export function convertSingle(raw: unknown, sibling: unknown, typeName: string): TypedValue | undefined {
  if ((raw === undefined || raw === null) && (sibling === undefined || sibling === null)) {
    return undefined
  }
  // Element ids and primitive value elements carry System types directly.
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
    return { type: `FHIR.${typeName}`, value: raw }
  }
  // FHIR primitives keep their FHIR type (the official type() and is() tests rely
  // on it) while the value itself parses into the System representation.
  const value = parsePrimitive(raw, systemType)
  // A decimal no Decimal holds, such as the Infinity JSON.parse reads for
  // 1e999, stays opaque, as it does without a model (toTypedValue).
  const opaque = systemType === 'System.Decimal' && value !== undefined && !(value instanceof Decimal)
  const typed: TypedValue = { type: opaque ? OBJECT_TYPE : `FHIR.${typeName}`, value }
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
