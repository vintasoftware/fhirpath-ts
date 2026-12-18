import { childValue } from '../fhir/element-origin.ts'
import { readModelProperty } from '../fhir/model-navigation.ts'
import { rootTypeMatches } from '../values/type-compat.ts'
import { toTypedChild, type TypedValue } from '../values/typed-value.ts'
import type { EvaluationContext } from './context.ts'

/**
 * Evaluate a bare identifier against the input. The spec's root rule ("Models") applies
 * first: an identifier naming the item's own type yields the item itself, which is
 * how `Patient.name` works when the context is a Patient.
 */
export function navigateIdentifier(context: EvaluationContext, name: string, input: TypedValue[]): TypedValue[] {
  if (input.length === 1) {
    return navigateItem(context, name, input[0] as TypedValue)
  }
  const results: TypedValue[] = []
  for (const item of input) {
    for (const child of navigateItem(context, name, item)) {
      results.push(child)
    }
  }
  return results
}

/** What `name` gives for one item, as a new array the caller may keep or change. */
function navigateItem(context: EvaluationContext, name: string, item: TypedValue): TypedValue[] {
  if (rootTypeMatches(context.model, item.type, name)) {
    return [item]
  }
  if (context.model && inNamespace(item.type, context.model.namespace)) {
    const modelRead = readModelProperty(context.model, item, name)
    if (modelRead !== undefined) {
      return modelRead
    }
    // Unknown model elements navigate to empty. Strict evaluation runs the
    // analyzer before reaching this point, including for choice-key misuse.
    // Types the model has never heard of (custom resourceTypes) still read
    // like raw JSON.
    return name === 'resourceType' ||
      (context.model.listElements !== undefined && context.model.listElements(item.type) === undefined)
      ? getProperty(item, name)
      : []
  }
  if (context.model) {
    return readModelProperty(context.model, item, name) ?? getProperty(item, name)
  }
  return getProperty(item, name)
}

/** True for a type name qualified by `namespace`, such as `FHIR.Patient` in `FHIR`. */
function inNamespace(type: string, namespace: string): boolean {
  return type.length > namespace.length && type.charCodeAt(namespace.length) === 46 && type.startsWith(namespace)
}

/** Read one child element from a complex value, flattening arrays. Missing → empty. */
export function getProperty(item: TypedValue, name: string): TypedValue[] {
  const value = item.value
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return []
  }
  // Own properties only: `Patient.constructor` or `x.toString` must be empty, not
  // an inherited member leaking off Object.prototype.
  if (!Object.hasOwn(value, name)) {
    return []
  }
  const child = (value as Record<string, unknown>)[name]
  if (child === undefined || child === null) {
    return []
  }
  if (Array.isArray(child)) {
    const results: TypedValue[] = []
    for (const [index, element] of child.entries()) {
      if (element !== null && element !== undefined) {
        results.push(childValue(toTypedChild(child, index), item, name, index))
      }
    }
    return results
  }
  return [childValue(toTypedChild(value, name), item, name)]
}
