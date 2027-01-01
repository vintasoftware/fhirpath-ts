/** Shared, conservative type compatibility for runtime dispatch and static checks. */
import type { ModelProvider } from '../model/provider.ts'
import { isFhirQuantityType } from './quantity.ts'
import { FHIR_PRIMITIVE_TO_SYSTEM, OBJECT_TYPE, systemTypeOfName, typeLocalName } from './typed-value.ts'

/** System type names recognized by type specifiers and uppercase root selectors. */
export const SYSTEM_TYPE_LOCAL_NAMES: ReadonlySet<string> = new Set([
  'Any',
  'Boolean',
  'String',
  'Integer',
  'Long',
  'Decimal',
  'Date',
  'DateTime',
  'Time',
  'Quantity',
])

/** The canonical System type for an exact local name. */
export function resolveSystemTypeName(name: string): string | undefined {
  return SYSTEM_TYPE_LOCAL_NAMES.has(name) ? `System.${name}` : undefined
}

/**
 * Runtime root rule: only an uppercase identifier can name a type. A lowercase
 * one (`code`, `id`, `url`) is always an element, even where a primitive type
 * has that name.
 */
export function isTypeIdentifier(name: string): boolean {
  const first = name.charCodeAt(0)
  return first >= 65 && first <= 90
}

/** Runtime root rule: an uppercase name matches an item's own type or a model supertype. */
export function rootTypeMatches(model: ModelProvider | undefined, itemType: string, name: string): boolean {
  if (!isTypeIdentifier(name)) {
    return false
  }
  if (itemType !== OBJECT_TYPE && typeLocalName(itemType) === name) {
    return true
  }
  const canonical = model?.resolveType(name)
  return canonical !== undefined && model?.isSubtypeOf(itemType, canonical) === true
}

/** Behavior families used by the static checks. */
export type ValueKind = 'Boolean' | 'String' | 'Numeric' | 'Temporal' | 'Quantity' | 'Complex'

/**
 * The behavior family of each System type. The type layer reads this table
 * through the generated metadata, so a System type has one kind in both.
 */
export const SYSTEM_VALUE_KINDS = {
  'System.Boolean': 'Boolean',
  'System.String': 'String',
  'System.Integer': 'Numeric',
  'System.Long': 'Numeric',
  'System.Decimal': 'Numeric',
  'System.Date': 'Temporal',
  'System.DateTime': 'Temporal',
  'System.Time': 'Temporal',
  'System.Quantity': 'Quantity',
} as const satisfies Readonly<Record<string, ValueKind>>

export function valueKindOfTypeName(canonical: string): ValueKind {
  const system = systemTypeOfName(canonical)
  const kind: ValueKind | undefined =
    system === undefined ? undefined : SYSTEM_VALUE_KINDS[system as keyof typeof SYSTEM_VALUE_KINDS]
  if (kind !== undefined) {
    return kind
  }
  return canonical === 'FHIR.Quantity' || typeLocalName(canonical) === 'Quantity' ? 'Quantity' : 'Complex'
}

/**
 * `type` and every other type of its value kind: what a value may be when only
 * its kind is known. Dispatch runs a column on any type of its root's kind
 * (`typesOverlap`), and a column's `type` is checked by kind. A complex type
 * stands for itself. Names are local for FHIR types, so a caller with a model
 * resolves them.
 */
export function typesOfSameKind(type: string): string[] {
  const kind = valueKindOfTypeName(type)
  if (kind === 'Complex') {
    return [type]
  }
  const names = [...Object.keys(FHIR_PRIMITIVE_TO_SYSTEM), 'Quantity', ...Object.keys(SYSTEM_VALUE_KINDS)]
  return [type, ...names.filter(name => name !== type && valueKindOfTypeName(name) === kind)]
}

/**
 * The kind of one value of a type, as an operator reads the value. The
 * evaluator reads every FHIR specialization of Quantity (`Age`, `Duration`,
 * `SimpleQuantity`, ...) as a quantity (`isFhirQuantityType`), where
 * `valueKindOfTypeName` answers for type compatibility and treats only
 * `Quantity` itself as one.
 */
export function itemKindOfTypeName(canonical: string): ValueKind {
  return isFhirQuantityType(typeLocalName(canonical)) ? 'Quantity' : valueKindOfTypeName(canonical)
}

/**
 * The item kind (`itemKindOfTypeName`) shared by every known candidate type.
 * The static checks of operators and function inputs read it, so a Quantity
 * profile gets the diagnostics a Quantity does.
 */
export function commonItemKind(types: readonly string[] | undefined): ValueKind | undefined {
  if (types === undefined || types.length === 0) {
    return undefined
  }
  let found: ValueKind | undefined
  for (const type of types) {
    const next = itemKindOfTypeName(type)
    if (found !== undefined && found !== next) {
      return undefined
    }
    found = next
  }
  return found
}

/**
 * A type list for a message. A column's root or claim lists its whole value
 * kind (`typesOfSameKind`), which reads as the first type and the kind's name.
 */
export function describeTypes(types: readonly string[]): string {
  const kind = types.length > 3 ? commonItemKind(types) : undefined
  const whole =
    kind !== undefined && Object.entries(SYSTEM_VALUE_KINDS).every(([name, of]) => of !== kind || types.includes(name))
  return whole && kind !== 'Complex' ? `${types[0]} or another ${kind} type` : types.join(' | ')
}

/**
 * Resolves a focus type through its full name, then its name after the first
 * segment. The runtime writes that segment as `FHIR` whatever the model's
 * namespace, and the rest of a backbone type is its whole path
 * (`Patient.contact`). Unknown names return undefined so callers can skip
 * claims the model cannot support.
 */
export function canonicalFocusType(model: ModelProvider, raw: string): string | undefined {
  if (raw.startsWith('System.')) {
    return raw
  }
  return model.resolveType(raw) ?? model.resolveType(raw.slice(raw.indexOf('.') + 1))
}

/** True when every `type` value is a `base` value, including FHIR-primitive → System subtyping. */
function typeSatisfies(model: ModelProvider, type: string, base: string): boolean {
  if (type === base || model.isSubtypeOf(type, base)) {
    return true
  }
  return base.startsWith('System.') && systemTypeOfName(type) === base
}

/**
 * Returns whether one value may have both types. Compatible value kinds and
 * either direction of the model hierarchy count. The model check must still run
 * when kinds differ because `SimpleQuantity` and `Quantity` use different kinds.
 */
export function typesOverlap(model: ModelProvider, a: string, b: string): boolean {
  const kind = valueKindOfTypeName(a)
  if (kind !== 'Complex' && kind === valueKindOfTypeName(b)) {
    return true
  }
  return typeSatisfies(model, a, b) || typeSatisfies(model, b, a)
}

/**
 * The proof that a call is on the wrong focus: `wanted` lists the declared
 * types and `found` lists the focus types, both as canonical names with
 * duplicates removed. Callers report those two lists and add nothing of their
 * own.
 */
export interface UnsatisfiedInput {
  wanted: string[]
  found: string[]
}

/**
 * Returns proof only when every known focus type is incompatible with every
 * declared input type. Missing models, unknown types, empty focus, and any
 * matching type remain allowed. Runtime dispatch and the analyzer share this
 * decision and report it in their own way.
 */
export function unsatisfiedInput(
  model: ModelProvider | undefined,
  declared: readonly string[] | undefined,
  focus: Iterable<string>
): UnsatisfiedInput | undefined {
  if (model === undefined || declared === undefined) {
    return undefined
  }
  const checks = declaredInput(model, declared)
  if (checks.wanted.length === 0) {
    return undefined
  }
  let found: Set<string> | undefined
  for (const type of focus) {
    const canonical = checks.unfit(type)
    if (canonical === undefined) {
      return undefined
    }
    ;(found ??= new Set()).add(canonical)
  }
  return found === undefined ? undefined : { wanted: [...checks.wanted], found: [...found] }
}

/**
 * One declared input type list against one model: its canonical types, and
 * for each focus type seen so far, its canonical name when it fits none of
 * them. Runtime dispatch asks this of every call of a host function, with the
 * same few focus types, so the answers are kept by model and declaration.
 */
class DeclaredInput {
  readonly wanted: readonly string[]
  /** The declared list as it was read, so a list changed in place is read again. */
  readonly declared: readonly string[]
  readonly #model: ModelProvider
  readonly #unfit = new Map<string, string | null>()

  constructor(model: ModelProvider, declared: readonly string[]) {
    this.#model = model
    this.declared = [...declared]
    this.wanted = declared
      .map(type => canonicalFocusType(model, type))
      .filter((type): type is string => type !== undefined)
  }

  /** Whether `declared` still lists what this was built from. */
  matches(declared: readonly string[]): boolean {
    if (declared.length !== this.declared.length) {
      return false
    }
    for (let index = 0; index < declared.length; index++) {
      if (declared[index] !== this.declared[index]) {
        return false
      }
    }
    return true
  }

  /** The canonical focus type when it fits no declared type; undefined when it fits one or is unknown. */
  unfit(type: string): string | undefined {
    const known = this.#unfit.get(type)
    if (known !== undefined) {
      return known ?? undefined
    }
    const model = this.#model
    const canonical = canonicalFocusType(model, type)
    const unfit =
      canonical === undefined || this.wanted.some(want => typesOverlap(model, canonical, want)) ? undefined : canonical
    // Focus types come from the data, so only a bounded number are kept.
    if (this.#unfit.size < MAX_FOCUS_TYPES) {
      this.#unfit.set(type, unfit ?? null)
    }
    return unfit
  }
}

const MAX_FOCUS_TYPES = 256
const declaredInputs = new WeakMap<ModelProvider, WeakMap<readonly string[], DeclaredInput>>()

function declaredInput(model: ModelProvider, declared: readonly string[]): DeclaredInput {
  let byDeclared = declaredInputs.get(model)
  if (byDeclared === undefined) {
    byDeclared = new WeakMap()
    declaredInputs.set(model, byDeclared)
  }
  let checks = byDeclared.get(declared)
  if (checks === undefined || !checks.matches(declared)) {
    checks = new DeclaredInput(model, declared)
    byDeclared.set(declared, checks)
  }
  return checks
}

/** Either the declaration a call resolves to, or the proof that none of them fits. */
export type InputResolution<T> = { resolved: T } | { unsatisfied: UnsatisfiedInput }

/**
 * Selects the first same-name declaration accepted by the focus. If none fits,
 * the result combines their expected and found types into one error. A focus of
 * unknown type selects the first declaration; registration prevents ambiguous
 * known focus types. A call on an empty focus is empty when there are several
 * declarations, so its callers do not use the answer then.
 */
export function resolveByInput<T>(
  model: ModelProvider | undefined,
  candidates: readonly T[],
  declaredTypesOf: (candidate: T) => readonly string[] | undefined,
  focus: readonly string[]
): InputResolution<T> {
  const misses: UnsatisfiedInput[] = []
  for (const candidate of candidates) {
    const miss = unsatisfiedInput(model, declaredTypesOf(candidate), focus)
    if (miss === undefined) {
      return { resolved: candidate }
    }
    misses.push(miss)
  }
  return {
    unsatisfied: {
      wanted: [...new Set(misses.flatMap(miss => miss.wanted))],
      found: [...new Set(misses.flatMap(miss => miss.found))],
    },
  }
}
