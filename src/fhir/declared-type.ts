import { FhirPathTypeError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import { Temporal } from '../values/datetime.ts'
import { Decimal } from '../values/decimal.ts'
import { fitDeclaration, holdsSystemType, type ValueDeclaration } from '../values/declared-value.ts'
import { CALENDAR_DURATION_UNITS } from '../values/quantity.ts'
import { canonicalFocusType } from '../values/type-compat.ts'
import {
  OBJECT_TYPE,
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
import { elementOrigin } from './element-origin.ts'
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
 * The items an env value binds under its declaration. An item whose type is a
 * declared one, or derives from it, keeps that type. Any other primitive takes
 * the first declared primitive type it fits, unless navigation read it from a
 * resource, and an untyped object takes the declared object type. An object
 * that states no `resourceType` is not a resource, and does not say which of
 * several object types it is. Without a model a FHIR type cannot be checked, so
 * a declaration that names one changes no type.
 */
export function declaredItems(
  name: string,
  items: TypedValue[],
  declaration: ValueDeclaration,
  model: ModelProvider | undefined
): TypedValue[] {
  const names = [declaration.type].flat()
  if (model === undefined && !names.every(type => type.startsWith('System.'))) {
    return fitDeclaration(name, items, declaration, item => item)
  }
  const types = names.map(type => {
    const canonical = model === undefined ? type : canonicalFocusType(model, type)
    const system = canonical?.startsWith('System.') === true
    if (canonical === undefined || (system && canonical !== SYSTEM_QUANTITY && !(canonical in PRIMITIVE_FOR_SYSTEM))) {
      throw new FhirPathTypeError(`The env value %${name} is declared as an unknown type '${type}'`)
    }
    return canonical
  })
  const derives = (type: string, from: string): boolean => type === from || model?.isSubtypeOf(type, from) === true
  const primitives = types.filter(type => type !== SYSTEM_QUANTITY && systemTypeOfName(type) !== undefined)
  const objects = types.filter(type => !primitives.includes(type) && !derives(type, `${model?.namespace}.Resource`))
  return fitDeclaration(name, items, declaration, item => {
    const { type: stated, value } = item
    if (types.some(type => derives(stated, type))) {
      return item
    }
    if (stated === OBJECT_TYPE) {
      if (objects.length > 1) {
        throw new FhirPathTypeError(
          `The env value %${name} does not say which of its declared types it is, ${objects.join(' or ')}; type it with toTyped()`
        )
      }
      return objects[0] === undefined ? undefined : jsonAsType(value, objects[0], model)
    }
    // An element of a resource keeps its own type.
    const system = systemTypeOfName(stated)
    if (system === undefined || system === SYSTEM_QUANTITY || elementOrigin(item) !== undefined) {
      return undefined
    }
    for (const type of primitives) {
      const target = systemTypeOfName(type) as string
      // A computed date fits a dateTime, as its text does.
      const json = value instanceof Temporal && PARSED_TYPES.has(target) ? value.toString() : value
      const typed = target === system ? { type, value } : jsonAsType(json, type, model)
      if (typed !== undefined) {
        return typed
      }
    }
    return undefined
  })
}
