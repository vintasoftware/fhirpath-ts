import { FhirPathTypeError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import { Decimal } from '../values/decimal.ts'
import { fitDeclaration, holdsSystemType, type ValueDeclaration } from '../values/declared-value.ts'
import { CALENDAR_DURATION_UNITS } from '../values/quantity.ts'
import { canonicalFocusType } from '../values/type-compat.ts'
import {
  PRIMITIVE_FOR_SYSTEM,
  SYSTEM_DATE,
  SYSTEM_DATETIME,
  SYSTEM_DECIMAL,
  SYSTEM_QUANTITY,
  SYSTEM_TIME,
  systemTypeOfName,
  toTypedChild,
  type TypedValue,
} from '../values/typed-value.ts'
import { isTypedValue } from './element-origin.ts'
import { convertSingle, typedJson } from './model-navigation.ts'

const PARSED_TYPES: ReadonlySet<string> = new Set([SYSTEM_DATE, SYSTEM_DATETIME, SYSTEM_TIME])

/**
 * A JSON value as the canonical type `type`, or undefined when it is not one. A
 * resource keeps the type it states, which must be `type` or derive from it.
 * Any other object becomes a `type`; its elements are not checked. A FHIR type
 * other than a primitive needs the model.
 */
export function jsonAsType(value: unknown, type: string, model: ModelProvider | undefined): TypedValue | undefined {
  const system = systemTypeOfName(type)
  if (system === SYSTEM_QUANTITY) {
    return systemQuantity(value)
  }
  if (system !== undefined) {
    // `toTypedValue` reads a number with kept text, such as `2.0`, as a Decimal. Only a decimal keeps that text.
    const raw = value instanceof Decimal && system !== SYSTEM_DECIMAL ? value.toNumber() : value
    if (!(raw instanceof Decimal) && !holdsSystemType(raw, system)) {
      return undefined
    }
    const primitive = type === system ? (PRIMITIVE_FOR_SYSTEM[system] as string) : type.slice(type.indexOf('.') + 1)
    const typed = convertSingle(raw, undefined, primitive) as TypedValue
    // Text the type does not parse stays a string.
    return PARSED_TYPES.has(system) && typeof typed.value === 'string' ? undefined : { ...typed, type }
  }
  if (model === undefined || typeof value !== 'object' || Array.isArray(value) || value instanceof Decimal) {
    return undefined
  }
  const typed = typedJson(value, type.slice(model.namespace.length + 1), model)
  return typed !== undefined && model.isSubtypeOf(typed.type, type) ? typed : undefined
}

/** `{ value, unit }`, the plain form in which an evaluation returns a System.Quantity, as that Quantity. */
function systemQuantity(json: unknown): TypedValue | undefined {
  if (typeof json !== 'object' || json === null) {
    return undefined
  }
  const { unit } = json as { unit?: unknown }
  const value = toTypedChild(json, 'value').value
  const amount = typeof value === 'number' ? Decimal.fromNumber(value) : value
  return !(amount instanceof Decimal) || typeof unit !== 'string'
    ? undefined
    : { type: SYSTEM_QUANTITY, value: { value: amount, unit, calendar: CALENDAR_DURATION_UNITS.has(unit) } }
}

/**
 * The items an env value binds under its declaration: JSON takes the first
 * declared type it fits, and a typed value keeps its own type, which must be a
 * declared one or derive from it. Without a model a FHIR type cannot be
 * checked, so a declaration that names one changes nothing.
 */
export function declaredItems(
  name: string,
  items: TypedValue[],
  declaration: ValueDeclaration,
  model: ModelProvider | undefined
): TypedValue[] {
  const names = [declaration.type].flat()
  if (model === undefined && !names.every(type => type.startsWith('System.'))) {
    return items
  }
  const types = names.map(type => {
    const canonical = model === undefined ? type : canonicalFocusType(model, type)
    const system = canonical?.startsWith('System.') === true
    if (canonical === undefined || (system && canonical !== SYSTEM_QUANTITY && !(canonical in PRIMITIVE_FOR_SYSTEM))) {
      throw new FhirPathTypeError(`The env value %${name} is declared as an unknown type '${type}'`)
    }
    return canonical
  })
  return fitDeclaration(name, items, declaration, item => {
    const { type: stated, value } = item
    if (isTypedValue(item)) {
      return types.some(type => stated === type || model?.isSubtypeOf(stated, type) === true) ? item : undefined
    }
    for (const type of types) {
      const typed = jsonAsType(value, type, model)
      if (typed !== undefined) {
        return typed
      }
    }
    return undefined
  })
}
