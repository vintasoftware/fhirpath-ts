/**
 * The rules for a host value that has a declaration, shared by the engine and
 * the precompiled runtime. This module needs no model.
 */
import { FhirPathTypeError } from '../errors.ts'
import { isInteger32, SYSTEM_BOOLEAN, SYSTEM_DECIMAL, SYSTEM_INTEGER, SYSTEM_LONG } from './typed-value.ts'

/** The fields of a declaration (`FhirpathTypeDeclaration`) that a value must fit. */
export interface ValueDeclaration {
  type: string | readonly string[]
  collection?: boolean
}

/**
 * Whether a JSON primitive is a value of a primitive System type. For a date,
 * date-time, or time this checks only that the value is text.
 */
export function holdsSystemType(value: unknown, system: string): boolean {
  switch (system) {
    case SYSTEM_BOOLEAN:
      return typeof value === 'boolean'
    case SYSTEM_INTEGER:
      return typeof value === 'number' && isInteger32(value)
    case SYSTEM_LONG:
      return typeof value === 'bigint' || Number.isSafeInteger(value)
    case SYSTEM_DECIMAL:
      return Number.isFinite(value)
    default:
      return typeof value === 'string'
  }
}

/**
 * The items of the env value `%name`, each as `fit` types it for the
 * declaration. Throws when the value does not fit: `fit` gives undefined, or
 * there are several items where the declaration allows one. The error names the
 * types, never the value.
 */
export function fitDeclaration<Item>(
  name: string,
  items: readonly Item[],
  { type, collection }: ValueDeclaration,
  fit: (item: Item) => Item | undefined
): Item[] {
  if (items.length > 1 && collection !== true) {
    throw new FhirPathTypeError(
      `The env value %${name} holds ${items.length} items, but its declaration allows one; add 'collection: true'`
    )
  }
  return items.map(item => {
    const fitted = fit(item)
    if (fitted === undefined) {
      throw new FhirPathTypeError(`The env value %${name} does not fit its declared type ${[type].flat().join(' | ')}`)
    }
    return fitted
  })
}
