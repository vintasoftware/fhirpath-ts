import { FhirPathRuntimeError } from '../errors.ts'
import { SYSTEM_BOOLEAN, SYSTEM_INTEGER, systemTypeOf, type TypedValue } from './typed-value.ts'

/** The types a singleton is read as: the two the function arguments and conditions ask for. */
type ExpectedType = typeof SYSTEM_BOOLEAN | typeof SYSTEM_INTEGER

/**
 * Singleton evaluation of collections, spec "Singleton Evaluation of Collections":
 * 1. one item of the expected type → the item;
 * 2. one item, expected type Boolean → `true`;
 * 3. empty → empty (undefined here);
 * 4. more than one item → error.
 */
export function singleton(collection: readonly TypedValue[], expectedType?: ExpectedType): TypedValue | undefined {
  if (collection.length === 0) {
    return undefined
  }
  if (collection.length > 1) {
    throw new FhirPathRuntimeError(`Expected a collection with at most one item, but found ${collection.length}`)
  }
  const item = collection[0] as TypedValue
  if (expectedType === undefined || matchesExpectedType(item, expectedType)) {
    return item
  }
  if (expectedType === SYSTEM_BOOLEAN) {
    return { type: SYSTEM_BOOLEAN, value: true }
  }
  throw new FhirPathRuntimeError(`Expected a value of type ${expectedType}, but found ${item.type}`)
}

/**
 * The single item of a collection when it has a value. A primitive present
 * only through its `_field` sibling has none, so arithmetic and the math
 * functions read it as empty, as the comparison operators do.
 */
export function valuedSingleton(collection: readonly TypedValue[]): TypedValue | undefined {
  const item = singleton(collection)
  return item?.value === undefined ? undefined : item
}

/** A FHIR primitive satisfies the System type it converts to: `boolean` is a Boolean, `positiveInt` an Integer. */
function matchesExpectedType(item: TypedValue, expectedType: ExpectedType): boolean {
  return systemTypeOf(item) === expectedType
}

/**
 * Singleton evaluation coerced to a boolean, applying the implicit-true rule.
 * Empty returns undefined, which the three-valued logic operators need as an
 * answer distinct from false. Do not turn it into `false` here; see
 * `criteriaBoolean`.
 */
export function booleanSingleton(collection: readonly TypedValue[]): boolean | undefined {
  const item = singleton(collection, SYSTEM_BOOLEAN)
  return item === undefined ? undefined : (item.value as boolean)
}

/**
 * Returns one criteria Boolean. FHIRPath's singleton evaluation of collections applies;
 * FHIR constraints add that an empty result does not satisfy the criteria, so
 * empty becomes `false`. Other Boolean functions keep their own item rules.
 */
export function criteriaBoolean(collection: readonly TypedValue[]): boolean {
  return booleanSingleton(collection) ?? false
}

export function wrapBoolean(value: boolean | undefined): TypedValue[] {
  return value === undefined ? [] : [{ type: SYSTEM_BOOLEAN, value }]
}
