import { FhirPathEngine } from '../api/engine.ts'
// Through the root entry, not '../model/provider.ts': the declarations of a
// project that imports only this entry then name engine and DTO types as
// `fhirpath-ts` exports. Without it, TypeScript finds no exported name (TS2742).
import type { ElementInfo, ModelProvider } from '../index.ts'
import { R4_CODE_SYSTEMS } from './generated/code-systems-data.ts'
import { R4_PRIMITIVE_PATTERNS } from './generated/primitive-patterns.ts'
import { R4_RESOURCES_COMPACT } from './generated/resources-data.ts'
import { R4_DATA_TYPES_COMPACT } from './generated/types-data.ts'
import { CompactTypeTable, type GeneratedElement, type GeneratedType } from './model-data.ts'

// One canonical FHIR-primitive → System map lives in values/typed-value.ts;
// re-exported here because the model subpath is where consumers look for it.
export { FHIR_PRIMITIVE_TO_SYSTEM as PRIMITIVE_TO_SYSTEM } from '../values/typed-value.ts'
/** The R4 types a result or a column holds, such as `HumanName`, which a project's declarations name. */
export type * from './generated/type-maps.ts'
export type { GeneratedElement, GeneratedType } from './model-data.ts'

const NAMESPACE = 'FHIR'
const PREFIX = `${NAMESPACE}.`

const RESOURCES = new CompactTypeTable(R4_RESOURCES_COMPACT)
const DATA_TYPES = new CompactTypeTable(R4_DATA_TYPES_COMPACT)

function lookupType(name: string): GeneratedType | undefined {
  return RESOURCES.get(name) ?? DATA_TYPES.get(name)
}

function localName(canonical: string): string {
  return canonical.startsWith(PREFIX) ? canonical.slice(PREFIX.length) : canonical
}

/** The longest base chain the walks follow: a guard against a cycle, far above the generated tables' depth. */
const MAX_DEPTH = 64

/**
 * Walk a type and its ancestors for an element. Backbone elements are typed by
 * their path (`Patient.contact`), which is itself a key in the generated tables.
 */
function findElement(typeName: string, element: string): GeneratedElement | undefined {
  let current: string | undefined = typeName
  for (let depth = 0; current !== undefined && depth < MAX_DEPTH; depth++) {
    const definition = lookupType(current)
    if (!definition) {
      return undefined
    }
    // Own keys only, so `Patient.constructor` is an unknown element, not Object's.
    const found: GeneratedElement | undefined = Object.hasOwn(definition.e, element) ? definition.e[element] : undefined
    if (found) {
      return found
    }
    current = definition.b
  }
  return undefined
}

/**
 * Element lookups already answered, by type as given and element name. Only
 * elements the model has are kept, so the entries are bounded by the model
 * however many unknown names the data or expressions use. Callers read the
 * shared ElementInfo and never change it.
 */
const elementInfos = new Map<string, Map<string, ElementInfo>>()

function elementInfo(type: string, element: string): ElementInfo | undefined {
  const known = elementInfos.get(type)?.get(element)
  if (known !== undefined) {
    return known
  }
  if (elementNames.get(type)?.has(element) === false) {
    return undefined
  }
  const found = findElement(localName(type), element)
  if (!found) {
    return undefined
  }
  const info: ElementInfo = {
    types: found.t,
    isCollection: found.a === 1,
    isChoice: found.c === 1,
    ...(found.r !== undefined && { referenceTargets: found.r }),
    ...(found.m === 1 && { isRequired: true }),
  }
  let byName = elementInfos.get(type)
  if (byName === undefined) {
    byName = new Map()
    elementInfos.set(type, byName)
  }
  byName.set(element, info)
  return info
}

/** Each known type's chain of local names, itself first, built on first use. */
const baseChains = new Map<string, readonly string[]>()

/** A type and its bases by local name; just the name for a type the model does not know. */
function baseChain(name: string): readonly string[] {
  const known = baseChains.get(name)
  if (known !== undefined) {
    return known
  }
  if (!lookupType(name)) {
    return [name]
  }
  const chain: string[] = []
  let current: string | undefined = name
  for (let depth = 0; current !== undefined && depth < MAX_DEPTH && !chain.includes(current); depth++) {
    chain.push(current)
    current = lookupType(current)?.b
  }
  baseChains.set(name, chain)
  return chain
}

/**
 * Each known type's element names, by type as given. Only types the model has
 * are kept, so the model bounds the entries. `children()` and a read of an
 * unknown element ask for the list of every item.
 */
const elementLists = new Map<string, readonly string[]>()
/** The same names as sets, which tell an unknown element without a walk up the bases. */
const elementNames = new Map<string, ReadonlySet<string>>()

/** Canonical names of known types, so resolving one does not build a new string each time. */
const canonicalNames = new Map<string, string>()

let subtypes: Map<string, string[]> | undefined

/** Each type's subtypes by local name, built on first use: only the analyzer's error path reads it. */
function subtypeIndex(): Map<string, string[]> {
  if (subtypes === undefined) {
    subtypes = new Map()
    for (const name of [...RESOURCES.names(), ...DATA_TYPES.names()]) {
      const visited = new Set<string>([name])
      for (let base = lookupType(name)?.b; base !== undefined && !visited.has(base); base = lookupType(base)?.b) {
        visited.add(base)
        const list = subtypes.get(base) ?? []
        list.push(`${PREFIX}${name}`)
        subtypes.set(base, list)
      }
    }
  }
  return subtypes
}

/** The generated R4 model: type resolution, element lookup, and the type hierarchy. */
export const r4Model: ModelProvider = {
  namespace: NAMESPACE,

  resolveType(name: string): string | undefined {
    const known = canonicalNames.get(name)
    if (known !== undefined) {
      return known
    }
    if (!lookupType(name)) {
      return undefined
    }
    const canonical = `${PREFIX}${name}`
    canonicalNames.set(name, canonical)
    return canonical
  },

  getElement: elementInfo,

  listElements(type: string): readonly string[] | undefined {
    const known = elementLists.get(type)
    if (known !== undefined) {
      return known
    }
    let current: string | undefined = localName(type)
    if (!lookupType(current)) {
      return undefined
    }
    const names: string[] = []
    const seen = new Set<string>()
    const visited = new Set<string>()
    while (current !== undefined && !visited.has(current)) {
      visited.add(current)
      const definition = lookupType(current)
      if (!definition) {
        break
      }
      for (const name of Object.keys(definition.e)) {
        if (!seen.has(name)) {
          seen.add(name)
          names.push(name)
        }
      }
      current = definition.b
    }
    // The tables carry each inherited element only on the type that declares
    // it, so the walk yields own elements before inherited ones; sorting gives
    // callers one stable order independent of where an element is declared.
    const list = Object.freeze(names.sort())
    elementLists.set(type, list)
    elementNames.set(type, new Set(list))
    return list
  },

  valuePattern(type: string): string | undefined {
    const name = localName(type)
    return Object.hasOwn(R4_PRIMITIVE_PATTERNS, name) ? R4_PRIMITIVE_PATTERNS[name] : undefined
  },

  boundCodeSystem(type: string, element: string): string | undefined {
    const index = findElement(localName(type), element)?.s
    return index === undefined ? undefined : R4_CODE_SYSTEMS[index]
  },

  subtypesOf(type: string): readonly string[] | undefined {
    const name = localName(type)
    return lookupType(name) ? (subtypeIndex().get(name) ?? []) : undefined
  },

  isSubtypeOf(type: string, base: string): boolean {
    return baseChain(localName(type)).includes(localName(base))
  },
}

/** A ready-made engine with the R4 model bound: `r4.evaluate('Patient.name.given', patient)`. */
export const r4 = new FhirPathEngine({ model: r4Model })
