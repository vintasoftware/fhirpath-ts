import { childValue, elementOrigin } from '../fhir/element-origin.ts'
import { jsonKeysOf, readModelProperty, readPrimitiveMetadata } from '../fhir/model-navigation.ts'
import type { ModelProvider } from '../model/provider.ts'
import { toTypedChild, type TypedValue } from '../values/typed-value.ts'
import { registerFunction } from './registry.ts'

/** Where each JSON key of a type puts its element in `listElements` order: `valueString` and `_valueString` at `value`. */
type KeyPositions = ReadonlyMap<string, readonly number[]>

/**
 * The key positions of each type, with the element list they were built from.
 * They belong to one model: a model spread from another returns the same lists
 * and may give an element other types, so other keys.
 */
const positionsByModel = new WeakMap<
  ModelProvider,
  Map<string, { elements: readonly string[]; positions: KeyPositions }>
>()

function keyPositions(model: ModelProvider, type: string, elements: readonly string[]): KeyPositions {
  let byType = positionsByModel.get(model)
  if (byType === undefined) {
    byType = new Map()
    positionsByModel.set(model, byType)
  }
  let known = byType.get(type)
  if (known?.elements !== elements) {
    const built = new Map<string, number[]>()
    elements.forEach((element, position) => {
      for (const key of jsonKeysOf(model.getElement(type, element), element)) {
        const known = built.get(key)
        if (known === undefined) {
          built.set(key, [position])
        } else {
          known.push(position)
        }
      }
    })
    known = { elements, positions: built }
    byType.set(type, known)
  }
  return known.positions
}

/**
 * The elements of a type that a JSON value may hold, in the model's order. A
 * plain object names them by its own keys, which are few where a type may have
 * dozens of elements and `Extension.value[x]` alone has 50 keys. Any other
 * object, such as a class instance with getters, is asked for every element.
 */
function presentElements(
  model: ModelProvider,
  type: string,
  elements: readonly string[],
  value: object
): Iterable<string> {
  const prototype: unknown = Object.getPrototypeOf(value)
  if (!Object.isFrozen(elements) || (prototype !== Object.prototype && prototype !== null)) {
    return elements
  }
  const positions = keyPositions(model, type, elements)
  const present: number[] = []
  for (const key of Object.getOwnPropertyNames(value)) {
    for (const position of positions.get(key) ?? []) {
      if (!present.includes(position)) {
        present.push(position)
      }
    }
  }
  return present.sort((a, b) => a - b).map(position => elements[position] as string)
}

/**
 * All immediate child nodes of an item. `resourceType` is a JSON discriminator, not
 * an element, and `_field` keys are primitive-extension metadata handled elsewhere.
 */
export function childrenOf(item: TypedValue, model?: ModelProvider): TypedValue[] {
  const value = item.value
  if (typeof value !== 'object' || value === null) {
    // A primitive's children are its element id and extensions (FHIR spec).
    return item.primitiveElement === undefined
      ? []
      : ['id', 'extension'].flatMap(name => readPrimitiveMetadata(item, name) ?? [])
  }
  // With a model, children keep their element types (so `code as Coding` works
  // downstream) and elements present only through a _field sibling still appear.
  if (model && item.type.startsWith(`${model.namespace}.`)) {
    const elements = model.listElements?.(item.type)
    if (elements !== undefined) {
      const typed: TypedValue[] = []
      for (const element of presentElements(model, item.type, elements, value)) {
        for (const child of readModelProperty(model, item, element) ?? []) {
          typed.push(child)
        }
      }
      return typed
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
 * Whether an object is inside itself, which JSON never is and an object that
 * host code built can be. `seen` holds the objects met before this one, so
 * plain JSON never costs a walk up the ancestors.
 */
function isInsideItself(item: TypedValue, seen: Set<unknown>): boolean {
  const { value } = item
  if (typeof value !== 'object' || value === null) {
    return false
  }
  if (!seen.has(value)) {
    seen.add(value)
    return false
  }
  for (let origin = elementOrigin(item); origin !== undefined; origin = elementOrigin(origin.parent)) {
    if (origin.parent.value === value) {
      return true
    }
  }
  return false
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
      const children = parents.flatMap(item => childrenOf(item, context.model))
      for (const child of children) {
        descendants.push(child)
      }
      parents = children.filter(child => !isInsideItself(child, seen))
    }
    return descendants
  },
})
