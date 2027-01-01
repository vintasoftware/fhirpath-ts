import { childValue, elementOrigin } from '../fhir/element-origin.ts'
import { readModelChildren, readPrimitiveMetadata } from '../fhir/model-navigation.ts'
import type { ModelProvider } from '../model/provider.ts'
import { toTypedChild, type TypedValue } from '../values/typed-value.ts'
import { registerFunction } from './registry.ts'

/**
 * All immediate child nodes of an item. `resourceType` is a JSON discriminator, not
 * an element, and `_field` keys are primitive-extension metadata handled elsewhere.
 */
export function childrenOf(item: TypedValue, model?: ModelProvider): TypedValue[] {
  const value = item.value
  if (typeof value !== 'object' || value === null) {
    // A primitive's children are its element id and extensions (FHIR spec).
    return ['id', 'extension'].flatMap(name => readPrimitiveMetadata(item, name) ?? [])
  }
  // With a model, children keep their element types (so `code as Coding` works
  // downstream) and elements present only through a _field sibling still appear.
  if (model && item.type.startsWith(`${model.namespace}.`)) {
    const elements = model.listElements?.(item.type)
    if (elements !== undefined) {
      return readModelChildren(model, item, elements)
    }
  }
  const result: TypedValue[] = []
  for (const [key, child] of Object.entries(value)) {
    if (key === 'resourceType' || key.startsWith('_') || child === null || child === undefined) {
      continue
    }
    if (Array.isArray(child)) {
      for (const [index, element] of child.entries()) {
        if (element !== null && element !== undefined) {
          result.push(childValue(toTypedChild(child, index), item, key, index))
        }
      }
    } else {
      result.push(childValue(toTypedChild(value, key), item, key))
    }
  }
  return result
}

registerFunction('children', {
  minArity: 0,
  maxArity: 0,
  evaluate: (context, input) => input.flatMap(item => childrenOf(item, context.model)),
})

/**
 * Whether `descendants()` reads the children of an item: a primitive has some
 * only in its `_field` sibling, and an object inside itself, which host code can
 * build and JSON cannot hold, has had its children read. `seen` holds the
 * objects met before this one, so plain JSON never costs a walk up the ancestors.
 */
function hasUnreadChildren(item: TypedValue, seen: Set<unknown>): boolean {
  const { value } = item
  if (typeof value !== 'object' || value === null) {
    return item.primitiveElement !== undefined
  }
  if (!seen.has(value)) {
    seen.add(value)
    return true
  }
  for (let origin = elementOrigin(item); origin !== undefined; origin = elementOrigin(origin.parent)) {
    if (origin.parent.value === value) {
      return false
    }
  }
  return true
}

registerFunction('descendants', {
  minArity: 0,
  maxArity: 0,
  evaluate: (context, input) => {
    // Every node, level by level, equal nodes included: see "Deviations from the
    // specification" in docs/conformance.md.
    const descendants: TypedValue[] = []
    const seen = new Set<unknown>(input.map(item => item.value))
    let parents = input
    while (parents.length > 0) {
      const next: TypedValue[] = []
      for (const parent of parents) {
        for (const child of childrenOf(parent, context.model)) {
          descendants.push(child)
          if (hasUnreadChildren(child, seen)) {
            next.push(child)
          }
        }
      }
      parents = next
    }
    return descendants
  },
})
