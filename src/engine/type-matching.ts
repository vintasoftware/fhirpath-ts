import { FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import {
  resolveByInput,
  SYSTEM_TYPE_LOCAL_NAMES,
  type UnsatisfiedInput,
  unsatisfiedInput,
} from '../values/type-compat.ts'
import { OBJECT_TYPE, systemTypeOf, type TypedValue, typeLocalName } from '../values/typed-value.ts'
import { declaredInputTypes, type EvaluationContext, type HostFunction, type HostSingleFunction } from './context.ts'

// `Quantity` is left out: FHIR's Quantity is a complex type whose subtypes
// (Age, Duration, ...) `as` and `ofType` return, as `is` does.
const SYSTEM_PRIMITIVE_NAMES_LOWER = new Set(
  [...SYSTEM_TYPE_LOCAL_NAMES].filter(name => name !== 'Quantity').map(name => name.toLowerCase())
)

/** Answers of isSystemAmbiguousName by name; type names come from expressions, so a cap bounds them. */
const ambiguousNames = new Map<string, boolean>()
const MAX_AMBIGUOUS_NAMES = 4096

/** True when an unqualified name may mean a System primitive and requires exact `as`/`ofType` matching. */
function isSystemAmbiguousName(name: string): boolean {
  let ambiguous = ambiguousNames.get(name)
  if (ambiguous === undefined) {
    ambiguous = SYSTEM_PRIMITIVE_NAMES_LOWER.has(name.toLowerCase())
    if (ambiguousNames.size < MAX_AMBIGUOUS_NAMES) {
      ambiguousNames.set(name, ambiguous)
    }
  }
  return ambiguous
}

/** Does an item satisfy a type specifier, for the `is`, `ofType`, or `as` test? See `typeMatches`. */
export function itemMatchesType(
  context: EvaluationContext,
  item: TypedValue,
  parts: string[],
  mode: 'is' | 'ofType' | 'as'
): boolean {
  return typeMatches(context.model, item.type, parts, mode, systemName => convertsTo(item, systemName))
}

/**
 * Does a value of `type` satisfy a type specifier? Resolution order per spec
 * "Models": the model's types first, then the System namespace. `is` always
 * walks subtypes; `ofType` and `as` do too, except when the requested name
 * aliases a System primitive, where the official inheritance tests pin an exact
 * match instead (see isSystemAmbiguousName).
 *
 * `as` also casts: a FHIR primitive with a value matches the System type it
 * converts to (FHIR R4 FHIRPath page: `Patient.name.given.as(System.string)` is
 * valid). Only `as` calls `converts`, which says whether the value does. `is`
 * and `ofType` keep the type identity, so a FHIR string is not a System.String
 * there (testType14). The analyzer's type guards ask `is` by type alone.
 */
export function typeMatches(
  model: ModelProvider | undefined,
  type: string,
  parts: string[],
  mode: 'is' | 'ofType' | 'as',
  converts: (systemName: string) => boolean
): boolean {
  const exact = mode !== 'is'
  const cast = mode === 'as'
  if (parts.length === 2 && parts[0] === 'System') {
    // System type names are case-sensitive, so `System.STRING` is not `System.String`
    // (the lowercase fallback in matchesSystemType is only for unqualified names).
    const systemName = parts[1] as string
    if (systemName === 'Any') {
      return type.startsWith('System.')
    }
    return type === `System.${systemName}` || (cast && converts(systemName))
  }
  if (parts.length === 2) {
    if (model && parts[0] === model.namespace) {
      const typeName = parts[1] as string
      const canonical = model.resolveType(typeName)
      if (canonical === undefined) {
        return false
      }
      return exact && isSystemAmbiguousName(typeName) ? type === canonical : model.isSubtypeOf(type, canonical)
    }
    return type === parts.join('.')
  }
  const name = parts[0] as string
  const canonical = model?.resolveType(name)
  if (model && canonical !== undefined) {
    // The model's own names win, for System values too: `1 is integer` asks for
    // FHIR.integer, `1 is Integer` (a name the model does not define) for System.Integer.
    return exact && isSystemAmbiguousName(name) ? type === canonical : model.isSubtypeOf(type, canonical)
  }
  // A name the model does not define falls back to the System namespace.
  if (type.startsWith('System.')) {
    return matchesSystemType(type, name)
  }
  if (cast && SYSTEM_TYPE_LOCAL_NAMES.has(name) && converts(name)) {
    return true
  }
  // Dynamic fallback: resource and complex types match on their local name. The
  // internal Object marker never answers a type question — `ofType(Object)` is not
  // a way to select untyped values.
  return type !== OBJECT_TYPE && typeLocalName(type) === name
}

/**
 * Selects a host function by focus type. Same-name overloads use registration
 * order. If none accepts the focus, one error lists all accepted input types.
 */
export function resolveHostCall(
  name: string,
  host: HostFunction,
  context: EvaluationContext,
  input: TypedValue[]
): HostSingleFunction {
  if (!('overloads' in host)) {
    // `unsatisfiedInput` handles an undeclared input too. Returning first is
    // what stops the many host functions that declare no types from walking the
    // focus at all.
    const declared = declaredInputTypes(host)
    if (declared === undefined) {
      return host
    }
    const unsatisfied = unsatisfiedInput(context.model, declared, focusTypes(input))
    if (unsatisfied === undefined) {
      return host
    }
    throw wrongFocus(name, unsatisfied)
  }
  const resolution = resolveByInput(
    context.model,
    host.overloads,
    declaredInputTypes,
    input.map(item => item.type)
  )
  if ('resolved' in resolution) {
    return resolution.resolved
  }
  throw wrongFocus(name, resolution.unsatisfied)
}

function wrongFocus(name: string, { wanted, found }: UnsatisfiedInput): FhirPathTypeError {
  return new FhirPathTypeError(
    `Function '${name}' expects ${wanted.join(' | ')} as input, but the focus is ${found.join(' | ')}`
  )
}

/** The focus's type names, read one at a time. A valid call stops at the first item that fits. */
function* focusTypes(input: TypedValue[]): Iterable<string> {
  for (const item of input) {
    yield item.type
  }
}

/**
 * Throws for a type name the model and the System namespace both lack, as
 * `ofType()`, `as()`, and the `as` operator do. Without a model there is no
 * authority on type names, so none is refused.
 */
export function requireKnownType(context: EvaluationContext, subject: string, parts: string[]): void {
  if (context.model && !isKnownTypeName(context, parts)) {
    throw new FhirPathRuntimeError(`${subject} received an unknown type name '${parts.join('.')}'`)
  }
}

/** True when a type name resolves in the model or the System namespace. */
function isKnownTypeName(context: EvaluationContext, parts: string[]): boolean {
  if (parts.length === 2) {
    return parts[0] === 'System'
      ? SYSTEM_TYPE_LOCAL_NAMES.has(parts[1] as string)
      : context.model !== undefined &&
          parts[0] === context.model.namespace &&
          context.model.resolveType(parts[1] as string) !== undefined
  }
  const name = parts[0] as string
  if (context.model?.resolveType(name) !== undefined) {
    return true
  }
  return SYSTEM_TYPE_LOCAL_NAMES.has(name)
}

/** True when a FHIR primitive with a value converts to `System.<systemName>`. */
function convertsTo(item: TypedValue, systemName: string): boolean {
  return item.value !== undefined && systemTypeOf(item) === `System.${systemName}`
}

function matchesSystemType(type: string, name: string): boolean {
  if (name === 'Any') {
    return true
  }
  const local = typeLocalName(type)
  if (local === name) {
    return true
  }
  // Lowercase FHIR spellings (`boolean`, `dateTime`) reach the System twin.
  return local.toLowerCase() === name.toLowerCase()
}
