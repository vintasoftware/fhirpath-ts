import { FhirPathAsyncRequiredError, FhirPathRuntimeError, FhirPathTypeError } from '../errors.ts'
import { declaredItems } from '../fhir/declared-type.ts'
import {
  ancestors,
  isResourceJson,
  isTypedValue,
  noOwningResource,
  owningResource,
  rootResourceOf,
} from '../fhir/element-origin.ts'
import { functions as builtinFunctions } from '../functions/registry.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode } from '../parser/ast.ts'
import { terminologyServiceValue } from '../terminology/provider.ts'
import type { ValueDeclaration } from '../values/declared-value.ts'
import { isCopiedArray } from '../values/json-numbers.ts'
import { SYSTEM_STRING, toCollection, type TypedValue } from '../values/typed-value.ts'
import type { AsyncServices } from './async.ts'
import { BUILTIN_CONSTANTS, builtInConstant } from './built-in-constants.ts'

/**
 * The runtime side of a native host-supplied function: arity and implementation.
 * The API layer's CustomFunction (api/compile.ts) adds the optional analyzer
 * signature; this module only needs what evaluation uses.
 */
export interface HostNativeFunction {
  /** Inclusive argument count range, checked before invocation. Defaults: 0 to unlimited. */
  minArity?: number
  maxArity?: number
  /**
   * Model type names the call's focus must be able to hold, spelled as the
   * caller wrote them. Either a local name or a canonical one works, because
   * `unsatisfiedInput` (values/type-compat.ts) canonicalizes the names it
   * compares. Leave this out to accept any focus, which is what every function
   * that does not declare `signature.input.types` does.
   */
  inputTypes?: readonly string[]
  /**
   * The API form's declaration. Evaluation reads `input.types` alone, which
   * means what `inputTypes` means and wins over it (see `declaredInputTypes`).
   */
  signature?: { input?: { types?: readonly string[] } }
  /**
   * The implementation. `input` is the unwrapped input collection; each
   * argument is eagerly evaluated against `$this` — the enclosing context
   * item, like built-in value arguments — and arrives as an unwrapped
   * collection. Neither holds a primitive with only an id or extension. Return a plain value, an array of plain values, or undefined
   * for empty — the engine converts back to its typed representation.
   */
  fn: (input: unknown[], ...args: unknown[][]) => unknown
}

/**
 * The runtime side of an expression-defined function (CustomFunction's
 * `expression` form, pre-parsed by the API layer). Zero arguments; the body
 * evaluates as if spliced at the call site, with the call's input as focus.
 */
export interface HostExpressionFunction {
  /**
   * The host's declaration, which identifies the function while it runs. Each
   * function table converts its declarations anew, and same-name overloads
   * share a name, so neither this object nor the name can.
   */
  declaration: object
  ast: AstNode
  /** See HostNativeFunction.inputTypes. Same meaning, checked the same way. */
  inputTypes?: readonly string[]
  /**
   * Environment variables the body reads that the caller does not supply, laid
   * over the caller's env for the length of the call and gone again after it
   * (see `bodyContext`). This is how a DTO's `env` reaches its own column
   * bodies without being published to every expression the engine evaluates.
   * The function's declarations type its own values and those it reads from the
   * caller's env, so a body reads one type whoever calls it.
   */
  env?: (callerEnv: NameTable<TypedValue[]>, model: ModelProvider | undefined) => NameTable<TypedValue[]>
  /** The bare names the function's own `env` binds, which hide a caller's variable of the same name. */
  envNames?: ReadonlySet<string>
  /**
   * Host functions the body calls, laid over the caller's the same way as `env`.
   * A DTO column carries its defining engine's functions here, so a caller's
   * function of the same name cannot change what the column's type describes.
   */
  functions?: NameTable<HostFunction>
  /**
   * Start the body with no variables, where it would otherwise see the
   * caller's. A DTO column sets it: its type was inferred from its DTO's own
   * bindings, which a caller's `vars` or `defineVariable()` would hide.
   */
  ownVariables?: boolean
  /**
   * Apply the criteria rule to the body's result, so the function always returns
   * exactly one Boolean. That rule is `criteriaBoolean`: singleton
   * evaluation, with an empty result read as false. It is what makes a DTO
   * criteria column mean the same thing whether it is projected or called from
   * an expression.
   */
  criteria?: boolean
}

/**
 * Symbol marking a DTO column's expression function with its defining engine's
 * function table. Also signals to the evaluator and analyzer that the column
 * body starts with no variables (`ownVariables`). It is a symbol, not a public
 * field, because the type layer does not model a function table for each function.
 */
export const COLUMN_FUNCTIONS: unique symbol = Symbol('fhirpath-ts.columnFunctions')

/**
 * Symbol marking a DTO column's expression function with its class's bare
 * var names (its own `vars`, its engine's `vars` and `varTypes`) and
 * `callerEnv` names (`ColumnNames`). A call to the column binds no var, and its
 * caller supplies each `callerEnv` name; the analyzer reads them to report
 * such a name at the call.
 */
export const COLUMN_NAMES: unique symbol = Symbol('fhirpath-ts.columnNames')

/** What `COLUMN_NAMES` holds. */
export interface ColumnNames {
  readonly vars: readonly string[]
  readonly callerEnv: readonly string[]
}

/** One host-supplied function, in either form. */
export type HostSingleFunction = HostNativeFunction | HostExpressionFunction

/**
 * Several functions registered under one name, told apart by the focus each was
 * written for. A call runs the first whose `inputTypes` the focus satisfies (see
 * `resolveHostCall`), and none of several on an empty focus, so two DTOs may both
 * declare a `displayText` column as long as a CodeableConcept can never be a
 * Coding. Every member must declare `inputTypes` for that to mean anything, which
 * is what `withDtos` (api/dto.ts) checks before it builds one.
 */
export interface HostOverloadedFunction {
  overloads: readonly HostSingleFunction[]
}

export type HostFunction = HostSingleFunction | HostOverloadedFunction

/**
 * The focus types a host function declares, or undefined when it takes any
 * focus. A native function is the caller's own object, so its declaration is
 * read on every call, like its `fn`.
 */
export function declaredInputTypes(host: HostSingleFunction): readonly string[] | undefined {
  return 'ast' in host ? host.inputTypes : (host.signature?.input?.types ?? host.inputTypes)
}

/**
 * A pluggable regular-expression engine for matches()/matchesFull()/
 * replaceMatches(). The default is the built-in RegExp, which backtracks and
 * cannot be timed out synchronously — hosts evaluating untrusted expressions
 * can supply a linear-time engine (e.g. an RE2 binding) here instead.
 */
export interface RegexEngine {
  /**
   * Compile `pattern` with `flags` (a subset of 's', 'g', 'i', and 'm'; matchesFull
   * wraps the pattern in `^(?:...)$` before compiling). Throw on invalid
   * patterns — the engine converts that to the spec's type error.
   */
  compile(
    pattern: string,
    flags: string
  ): {
    test(subject: string): boolean
    /**
     * Replace every match (the 'g' flag is passed for replaceMatches).
     * `substitution` uses String.prototype.replace syntax (`$1`, `$<name>`, `$&`,
     * `$$`); the engine has already rewritten PCRE-style `${name}` references.
     */
    replace(subject: string, substitution: string): string
  }
}

/**
 * An HTML sanitizer that htmlChecks() consults after the FHIR narrative rules
 * pass. The FHIR rules do not make a narrative safe to render as HTML, so hosts
 * that render narrative should supply one (see README, Narrative checking).
 */
export interface NarrativeSanitizer {
  /** True when the sanitizer would keep `xhtml` unchanged. */
  accepts(xhtml: string): boolean
}

/**
 * The defineVariable() bindings one expression chain sees: its own, then those
 * of the chains it is nested in. A child scope reads its parent's bindings
 * through a link instead of a copy, which gives the same answers because
 * evaluation is nested: a chain defines a variable only after the operands,
 * arguments, and frames it forked have finished, so no child reads its parent
 * after the parent changed.
 */
export class VariableScope {
  /** The nearest enclosing scope that held a binding, or hid one, when this one was made. */
  readonly #outer: VariableScope | undefined
  /** Names of the enclosing scopes that this scope does not see. */
  readonly #hidden: ReadonlySet<string> | undefined
  #own: Map<string, TypedValue[]> | undefined

  constructor(parent?: VariableScope, hidden?: ReadonlySet<string>) {
    const skipped = parent !== undefined && parent.#own === undefined && parent.#hidden === undefined
    this.#outer = skipped ? parent.#outer : parent
    this.#hidden = hidden
  }

  get(name: string): TypedValue[] | undefined {
    return this.#own?.get(name) ?? (this.#hidden?.has(name) === true ? undefined : this.#outer?.get(name))
  }

  has(name: string): boolean {
    return this.get(name) !== undefined
  }

  /** Binds `name` in this scope only; enclosing scopes never see it. */
  set(name: string, value: TypedValue[]): void {
    ;(this.#own ??= new Map()).set(name, value)
  }
}

/** What an evaluation looks names up in: its `env` and its host `functions`. */
export interface NameTable<Value> {
  get(name: string): Value | undefined
  has(name: string): boolean
}

/**
 * One table's entries over another's: the answers of `new Map([...under,
 * ...over])` without the copy. Neither table holds an undefined value.
 */
class Overlay<Value> implements NameTable<Value> {
  readonly over: NameTable<Value>
  readonly under: NameTable<Value>

  constructor(over: NameTable<Value>, under: NameTable<Value>) {
    this.over = over
    this.under = under
  }

  get(name: string): Value | undefined {
    return this.over.get(name) ?? this.under.get(name)
  }

  has(name: string): boolean {
    return this.over.has(name) || this.under.has(name)
  }
}

/** `over`'s entries over `under`'s; `under` itself when `over` is absent, adds nothing, or already lies on top. */
export function overlaid<Value>(under: NameTable<Value>, over: NameTable<Value> | undefined): NameTable<Value> {
  if (
    over === undefined ||
    over === EMPTY_TABLE ||
    under === over ||
    (under instanceof Overlay && under.over === over)
  ) {
    return under
  }
  return new Overlay(over, under)
}

/** A record's entries as a table, read in place. */
export function recordTable<Value>(record: Readonly<Record<string, Value>>): NameTable<Value> {
  const has = (name: string) => Object.hasOwn(record, name)
  return { has, get: name => (has(name) ? record[name] : undefined) }
}

/** By declared name, what each collection of a caller's env became under the declaration. */
export type TypedCollections = Map<string, WeakMap<TypedValue[], TypedValue[]>>

/**
 * `env` with each declared name typed when it is read. A name `env` does not
 * bind stays unbound. `typed` keeps the result by the collection, not by `env`:
 * each row of a projection has an env of its own, over the same collections.
 */
export function declaredTable(
  env: NameTable<TypedValue[]>,
  types: EnvDeclarations,
  model: ModelProvider | undefined,
  typed: TypedCollections
): NameTable<TypedValue[]> {
  return {
    has: name => env.has(name),
    get: name => {
      const items = env.get(name)
      const declaration = types[name]
      if (items === undefined || declaration === undefined) {
        return items
      }
      let known = typed.get(name)
      if (known === undefined) {
        known = new WeakMap()
        typed.set(name, known)
      }
      let read = known.get(items)
      if (read === undefined) {
        read = declaredItems(name, items, declaration, model)
        known.set(items, read)
      }
      return read
    },
  }
}

/** The table with no entries, which `overlaid` skips. */
export const EMPTY_TABLE: NameTable<never> = new Map<string, never>()

/** `$this` / `$index` / `$total` bindings; iteration functions push one frame per element. */
export interface Frame {
  parent: Frame | undefined
  thisValue: TypedValue[]
  index: number | undefined
  total: TypedValue[] | undefined
  /**
   * The function, such as `sort`, whose argument leaves `$index` undefined
   * because it does not visit the items in order. Outer frames' `$index`
   * stays hidden too.
   */
  hidesIndex?: string
}

/** An expression-defined function on the call stack, by its `HostExpressionFunction.declaration`. */
interface RunningFunction {
  readonly declaration: object
  readonly caller: RunningFunction | undefined
}

/** Whether a body of this declaration is running. */
export function isRunning(context: EvaluationContext, declaration: object): boolean {
  for (let running = context.running; running !== undefined; running = running.caller) {
    if (running.declaration === declaration) {
      return true
    }
  }
  return false
}

export interface EvaluationContext {
  /** Host services and their answer cache; present only under `evaluateAsync()`. */
  async: AsyncServices | undefined
  /** The original input node: `%context`. */
  root: TypedValue[]
  /**
   * Where `pathname()` paths start: the derived `%rootResource` for typed
   * input, and the input items otherwise. An `env` override of
   * `%rootResource` does not move it.
   */
  pathAnchors: () => ReadonlySet<TypedValue>
  /** The host's environment variables by name (without the `%`). Values are collections. */
  env: NameTable<TypedValue[]>
  /**
   * The environment variables the evaluation binds itself, which `env` overrides.
   * A function body's declarations type the host's values only.
   */
  seeded: NameTable<TypedValue[]>
  model: ModelProvider | undefined
  /** Fixed evaluation clock so now()/today()/timeOfDay() are stable within one evaluation. */
  now: Date
  /**
   * Sink for trace(). Default is a no-op: traced values may contain patient data,
   * so writing them to console or log files is the caller's deliberate choice.
   */
  trace: (name: string, values: TypedValue[]) => void
  /**
   * Variables from defineVariable(), seeded with the call's `vars` bindings.
   * The scope is local to one expression chain: dots thread it along, while
   * operator operands, function arguments, and iteration frames evaluate in a
   * child scope (see scopeFor). `definesVariables` must count every function that
   * writes to it, or a binding leaks into the operands and arguments beside it.
   */
  variables: VariableScope
  /** Host-supplied functions by name; never contains a built-in name (`hostFunctionTable` rejects overrides). */
  functions: NameTable<HostFunction>
  /**
   * The expression-defined functions whose bodies this context runs in, the
   * innermost first, so a definition that reaches itself — directly or through
   * another definition — fails as recursion instead of overflowing the stack.
   */
  running: RunningFunction | undefined
  /** Regex engine for the matches() family; undefined means the built-in RegExp. */
  regex: RegexEngine | undefined
  /** Sanitizer htmlChecks() also requires to accept the narrative; undefined means none. */
  narrativeSanitizer: NarrativeSanitizer | undefined
  frame: Frame
}

/**
 * Names a host variable or `defineVariable()` can never take: the environment
 * variables `SeededEnv` binds, and `%terminologies`, which a terminology
 * provider binds. They stay reserved when nothing binds them, such as
 * `%resource` for unattached input or `%terminologies` without a provider. The
 * static analyzer protects the same names, so keep this list next to the code
 * that seeds them.
 */
export const RESERVED_VARIABLE_NAMES: ReadonlySet<string> = new Set([
  ...BUILTIN_CONSTANTS.keys(),
  'context',
  'resource',
  'rootResource',
  'terminologies',
])

/** True for a name a variable cannot take: a bound environment value or a reserved name. */
export function isReservedVariableName(context: EvaluationContext, name: string): boolean {
  return context.env.has(name) || RESERVED_VARIABLE_NAMES.has(name)
}

/**
 * The canonical key used for environment and variable maps: the name without
 * its leading `%`. Every leading `%` goes, so a key reads the same however
 * many merges normalize it: `%%x` and `%x` both name `x`.
 */
export function bareEnvironmentName(name: string): string {
  let start = 0
  while (name.charCodeAt(start) === 37) {
    start++
  }
  return start === 0 ? name : name.slice(start)
}

/**
 * Env records accept variable names with or without the leading `%`
 * (`{ '%loinc': … }` or `{ loinc: … }`). Normalize to bare names — the form the
 * context binds — so code that merges or overrides env records treats both
 * spellings as one namespace. Later entries win on the same bare name. The
 * record inherits nothing, so a name such as `toString` reads as absent.
 */
export function normalizeEnvKeys<T>(env: Readonly<Record<string, T>> | undefined): Record<string, T> {
  return normalizedRecord(Object.entries(env ?? {}))
}

function normalizedRecord<T>(entries: readonly (readonly [string, T])[]): Record<string, T> {
  const normalized = Object.create(null) as Record<string, T>
  for (const [name, value] of entries) {
    normalized[bareEnvironmentName(name)] = value
  }
  return normalized
}

/**
 * The entries `Object.entries(normalizeEnvKeys(env))` gives. Entries whose
 * names have no `%` to strip are already that.
 */
export function normalizedEntries<T>(env: Readonly<Record<string, T>>): readonly (readonly [string, T])[] {
  const entries = Object.entries(env)
  for (const [name] of entries) {
    if (name.charCodeAt(0) === 37) {
      return Object.entries(normalizedRecord(entries))
    }
  }
  return entries
}

/**
 * A value as a collection: typed values as they are, so they keep their FHIR
 * types and ancestry, and JSON wrapped. Undefined when an array mixes the two;
 * the caller names the value in its error.
 */
export function typedOrJsonCollection(value: unknown): TypedValue[] | undefined {
  if (isTypedValue(value)) return [value]
  if (!Array.isArray(value) || !value.some(isTypedValue)) return toCollection(value)
  return value.every(isTypedValue) ? [...value] : undefined
}

/** Declarations of env values by name. An undefined one is no declaration, and hides one it is merged over. */
export type EnvDeclarations = Readonly<Record<string, ValueDeclaration | undefined>>

interface BoundArray {
  declaration: ValueDeclaration | undefined
  model: ModelProvider | undefined
  collection: TypedValue[]
}

/**
 * The last collection made of each array `copyEnv` made. An engine's and a DTO's
 * `env` hold such arrays, which may be large, and each call that adds a name of
 * its own binds them again. Never keep the collection of a caller's own array,
 * frozen or not: its objects can change, and the next call may be about another
 * patient.
 */
const boundArrays = new WeakMap<object, BoundArray>()

/**
 * The collection `%name` binds for an env value: typed values as they are, JSON
 * wrapped. A declaration types JSON as the declared type, and a value that does
 * not fit it throws. Every env value the engine binds goes through here.
 */
export function envCollection(
  name: string,
  value: unknown,
  declaration?: ValueDeclaration,
  model?: ModelProvider
): TypedValue[] {
  const fixed = isCopiedArray(value) && Object.isFrozen(declaration) ? value : undefined
  const known = fixed && boundArrays.get(fixed)
  if (known !== undefined && known.declaration === declaration && known.model === model) {
    return known.collection
  }
  const items = typedOrJsonCollection(value)
  if (items === undefined) {
    throw new FhirPathTypeError(`The env value %${name} mixes typed values and JSON; pass one or the other`)
  }
  const collection = declaration === undefined ? items : declaredItems(name, items, declaration, model)
  if (fixed !== undefined) {
    boundArrays.set(fixed, { declaration, model, collection })
  }
  return collection
}

/**
 * An env record as the collections a context binds: names normalized, values
 * as `envCollection` gives them. The one conversion from the host's env shape
 * into the engine's, used both to seed a context and to build a function's own
 * overlay.
 */
export function envCollections(
  env: Record<string, unknown>,
  types: EnvDeclarations | undefined,
  model: ModelProvider | undefined
): NameTable<TypedValue[]> {
  const collections = new Map<string, TypedValue[]>()
  const declared = normalizeEnvKeys(types)
  for (const [name, value] of normalizedEntries(env)) {
    collections.set(name, envCollection(name, value, declared[name], model))
  }
  return collections.size === 0 ? EMPTY_TABLE : collections
}

/** Merge two env-shaped records per name: both key spellings normalize first, and `override` wins. */
export function mergeEnvKeys<T>(
  base: Record<string, T> | undefined,
  override: Record<string, T> | undefined
): Record<string, T> {
  return Object.assign(normalizeEnvKeys(base), normalizeEnvKeys(override))
}

/** The entries of an env-shaped record, names normalized, that `bound` has no entry for. */
export function withoutNames<T>(
  record: Readonly<Record<string, T>> | undefined,
  bound: object | undefined
): Record<string, T> {
  const names = new Set(Object.keys(bound ?? {}).map(bareEnvironmentName))
  return Object.fromEntries(Object.entries(normalizeEnvKeys(record)).filter(([name]) => !names.has(name)))
}

/**
 * The host's tables, given on demand: a caller that keeps them across
 * evaluations builds them once, and a table that cannot be built reports its
 * error when `contextOver` asks for it.
 */
export interface HostTables {
  /** The host's environment values, names normalized, over the seeded `%context` and `%resource`. */
  env(): NameTable<TypedValue[]>
  /** Host functions, checked by `hostFunctionTable`. */
  functions(): NameTable<HostFunction>
}

/** The settings `contextOver` builds a context from. */
export interface ContextSettings {
  root: TypedValue[]
  tables: HostTables
  /** Values laid over the host's env, such as projection row numbers. */
  extraEnv?: NameTable<TypedValue[]> | undefined
  model?: ModelProvider | undefined
  async?: AsyncServices | undefined
  now?: Date | undefined
  trace?: ((name: string, values: TypedValue[]) => void) | undefined
  regex?: RegexEngine | undefined
  narrativeSanitizer?: NarrativeSanitizer | undefined
}

/** The default trace sink, which drops what it is given. */
function ignoreTrace(): void {}

/** A fresh evaluation context over the host's tables, which the caller may have kept. */
export function contextOver(settings: ContextSettings): EvaluationContext {
  const resources = contextResources(settings.root)
  const seeded = new SeededEnv(settings.root, resources.owner)
  const env = overlaid(settings.tables.env(), settings.extraEnv)
  if (settings.async?.terminology !== undefined) {
    if (env.has('terminologies'))
      throw new FhirPathTypeError('Cannot override %terminologies when a terminology provider is configured')
    seeded.terminologies = [terminologyServiceValue]
  }
  return {
    root: settings.root,
    pathAnchors: resources.anchors,
    async: settings.async,
    env,
    seeded,
    model: settings.model,
    now: settings.now ?? new Date(),
    trace: settings.trace ?? ignoreTrace,
    variables: new VariableScope(),
    functions: settings.tables.functions(),
    running: undefined,
    regex: settings.regex,
    narrativeSanitizer: settings.narrativeSanitizer,
    frame: { parent: undefined, thisValue: settings.root, index: undefined, total: undefined },
  }
}

/**
 * The environment values every context binds before the host's: the
 * `%ucum`, `%sct`, and `%loinc` constants, `%context`, `%resource` and
 * `%rootResource` when the input has an owner, and `%terminologies` when a
 * provider is configured. The constants are built on first read, once per
 * context.
 */
class SeededEnv implements NameTable<TypedValue[]> {
  readonly #root: TypedValue[]
  readonly #owner: { resource: TypedValue[]; rootResource: TypedValue[] } | undefined
  #constants: Map<string, TypedValue[]> | undefined
  terminologies: TypedValue[] | undefined

  constructor(root: TypedValue[], owner: { resource: TypedValue[]; rootResource: TypedValue[] } | undefined) {
    this.#root = root
    this.#owner = owner
  }

  get(name: string): TypedValue[] | undefined {
    switch (name) {
      case 'context':
        return this.#root
      case 'resource':
        return this.#owner?.resource
      case 'rootResource':
        return this.#owner?.rootResource
      case 'terminologies':
        return this.terminologies
      default:
        return BUILTIN_CONSTANTS.has(name) ? this.constants().get(name) : undefined
    }
  }

  has(name: string): boolean {
    return this.get(name) !== undefined
  }

  private constants(): Map<string, TypedValue[]> {
    if (this.#constants === undefined) {
      this.#constants = new Map()
      for (const [name, url] of BUILTIN_CONSTANTS) {
        this.#constants.set(name, [{ type: SYSTEM_STRING, value: url }])
      }
    }
    return this.#constants
  }
}

/**
 * Host functions by name, checked: a host function may not take a built-in's
 * name. An empty record gives an empty table.
 */
export function hostFunctionTable(functions: Record<string, HostFunction>): NameTable<HostFunction> {
  const hostFunctions = new Map<string, HostFunction>()
  for (const [name, fn] of Object.entries(functions)) {
    // Overriding a built-in would silently change spec behavior — fail loudly.
    if (builtinFunctions.has(name)) {
      throw new FhirPathTypeError(`Cannot override the built-in function '${name}'`)
    }
    hostFunctions.set(name, fn)
  }
  return hostFunctions.size === 0 ? EMPTY_TABLE : hostFunctions
}

/**
 * `%resource` and `%rootResource` for an input, which is all typed values or
 * all JSON. A JSON resource is its own `%resource`. Typed input reads them from
 * its ancestry: `%resource` is the owning resource, so a Bundle entry's resource
 * and not the Bundle, and `%rootResource` is the container of a contained one.
 * JSON without a `resourceType` and unattached typed input have neither. Strict
 * evaluation reads the same answer.
 */
export function contextResources(root: TypedValue[]): {
  owner: { resource: TypedValue[]; rootResource: TypedValue[] } | undefined
  anchors: () => ReadonlySet<TypedValue>
} {
  if (!root.some(isTypedValue)) {
    const owned = root.every(item => isResourceJson(item.value))
    return { owner: owned ? { resource: root, rootResource: root } : undefined, anchors: once(() => new Set(root)) }
  }
  const owners = root.map(owningResource)
  const owner = owners[0]
  if (owners.every(found => found === undefined)) {
    return { owner: undefined, anchors: once(() => new Set(root.map(topAncestor))) }
  }
  if (owner === undefined || owners.some(found => found?.value !== owner.value)) {
    throw new FhirPathTypeError('The typed input items have different owning resources; evaluate each one separately')
  }
  const rootResource = rootResourceOf(owner)
  return { owner: { resource: [owner], rootResource: [rootResource] }, anchors: once(() => new Set([rootResource])) }
}

/** Builds a value on the first call and keeps it: most evaluations never ask, and `pathname()` may ask for every item. */
function once<Value extends object>(build: () => Value): () => Value {
  let built: Value | undefined
  return () => (built ??= build())
}

function topAncestor(value: TypedValue): TypedValue {
  let top = value
  for (const node of ancestors(value)) top = node
  return top
}

/**
 * The context an expression function's body runs in: `$this` bound to the
 * call's input, its own environment and functions laid over the caller's, and
 * a defineVariable() scope of its own. The scope sees the caller's variables,
 * except those the function's own `env` binds, whose value the function's result
 * type came from. A function with `ownVariables` starts with none.
 */
export function bodyContext(
  context: EvaluationContext,
  input: TypedValue[],
  host: HostExpressionFunction
): EvaluationContext {
  return {
    ...context,
    running: { declaration: host.declaration, caller: context.running },
    env: host.env === undefined ? context.env : host.env(context.env, context.model),
    functions: overlaid(context.functions, host.functions),
    frame: { parent: context.frame, thisValue: input, index: undefined, total: undefined },
    variables: host.ownVariables === true ? new VariableScope() : new VariableScope(context.variables, host.envNames),
  }
}

/** A context whose defineVariable() scope is detached from the parent chain. */
function forkVariables(context: EvaluationContext): EvaluationContext {
  return { ...context, variables: new VariableScope(context.variables) }
}

/**
 * The context to evaluate `node` in as its own defineVariable() scope: a fork
 * when the node can define a variable, `context` itself otherwise. A node with
 * no defineVariable() call writes nothing to its scope, and a fork reads what
 * its parent holds when the fork is made, so the fork would change nothing.
 * Iteration frames and function bodies still get their own scope.
 */
export function scopeFor(context: EvaluationContext, node: AstNode): EvaluationContext {
  return definesVariables(node) ? forkVariables(context) : context
}

/** Whether a node or any node under it calls defineVariable(), by node. */
const definingNodes = new WeakMap<AstNode, boolean>()

function definesVariables(node: AstNode): boolean {
  let defines = definingNodes.get(node)
  if (defines === undefined) {
    defines = childNodes(node).some(definesVariables) || (node.kind === 'call' && node.name === 'defineVariable')
    definingNodes.set(node, defines)
  }
  return defines
}

export function childNodes(node: AstNode): readonly AstNode[] {
  switch (node.kind) {
    case 'dot':
    case 'binary':
      return [node.left, node.right]
    case 'indexer':
      return [node.target, node.index]
    case 'call':
      return node.args
    case 'unary':
    case 'typeOp':
      return [node.operand]
    case 'instance':
      return node.elements.map(element => element.value)
    case 'null':
    case 'boolean':
    case 'string':
    case 'number':
    case 'date':
    case 'dateTime':
    case 'time':
    case 'quantity':
    case 'identifier':
    case 'special':
    case 'external':
      return []
    /* v8 ignore start -- exhaustive fallback, unreachable for real ASTs */
    default: {
      const unreachable: never = node
      throw new FhirPathRuntimeError(`Unhandled node ${String(unreachable)}`)
    }
    /* v8 ignore stop */
  }
}

/** The value bound to `%name`, or undefined when nothing binds it. */
export function lookupEnvironmentVariable(context: EvaluationContext, name: string): TypedValue[] | undefined {
  return context.variables.get(name) ?? context.env.get(name) ?? context.seeded.get(name)
}

/** Resolve `%name`; referencing an undefined environment variable is an error (spec "Environment variables"). */
export function resolveEnvironmentVariable(context: EvaluationContext, name: string): TypedValue[] {
  const value = lookupEnvironmentVariable(context, name)
  if (value !== undefined) {
    return value
  }
  const constant = builtInConstant(name)
  if (constant !== undefined) {
    return [{ type: SYSTEM_STRING, value: constant }]
  }
  if (name === 'resource' || name === 'rootResource') {
    throw new FhirPathTypeError(noOwningResource(name))
  }
  // Only a provider binds the spec's terminology service (see contextOver).
  if (name === 'terminologies') throw missingTerminology(context, '%terminologies')
  throw new FhirPathTypeError(`Undefined environment variable %${name}`)
}

/**
 * The error for a terminology need without a provider: a synchronous
 * evaluation needs `evaluateAsync()`; an asynchronous one needs
 * `options.terminology`.
 */
export function missingTerminology(context: EvaluationContext, what: string): FhirPathRuntimeError {
  return context.async === undefined
    ? new FhirPathAsyncRequiredError(`${what} needs evaluateAsync() with options.terminology`)
    : new FhirPathRuntimeError(`${what} needs options.terminology`)
}

/** Run `body` with a frame binding `$this` (and optionally `$index` / `$total`, or hiding `$index`). */
export function withFrame<T>(
  context: EvaluationContext,
  frame: { thisValue: TypedValue[]; index?: number; total?: TypedValue[]; hidesIndex?: string },
  body: (context: EvaluationContext) => T
): T {
  const child: Frame = {
    parent: context.frame,
    thisValue: frame.thisValue,
    index: frame.index,
    total: frame.total,
  }
  if (frame.hidesIndex !== undefined) {
    child.hidesIndex = frame.hidesIndex
  }
  return body({ ...context, frame: child, variables: new VariableScope(context.variables) })
}
