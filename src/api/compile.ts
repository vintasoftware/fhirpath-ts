import type { CustomFunctionSignature } from '../analyzer/signatures.ts'
import { type AsyncServices, resolveSuspensions } from '../engine/async.ts'
import {
  COLUMN_FUNCTIONS,
  COLUMN_NAMES,
  type ColumnNames,
  contextOver,
  declaredTable,
  EMPTY_TABLE,
  envCollections,
  type EnvDeclarations,
  type EvaluationContext,
  type HostExpressionFunction,
  type HostFunction,
  hostFunctionTable,
  type HostNativeFunction,
  type HostSingleFunction,
  type HostTables,
  isReservedVariableName,
  type NameTable,
  type NarrativeSanitizer,
  normalizeEnvKeys,
  overlaid,
  type RegexEngine,
  scopeFor,
  type TypedCollections,
  typedOrJsonCollection,
} from '../engine/context.ts'
import { evaluateNode } from '../engine/evaluator.ts'
import { FhirPathTypeError } from '../errors.ts'
import { brandTyped, elementOrigin, isTypedValue } from '../fhir/element-origin.ts'
import type { ReferenceResolver } from '../fhir/reference-resolver.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode } from '../parser/ast.ts'
import { parse } from '../parser/parser.ts'
import { printExpression } from '../parser/printer.ts'
import type { TerminologyProvider } from '../terminology/provider.ts'
import type {
  CheckedFhirpathOptionValues,
  DeclaredRootInput,
  EmptyFhirpathTypeContext,
  FhirpathInput,
  FhirpathResultForContext,
  FhirpathTypeContextOf,
  FhirpathTypeDeclarations,
  FhirTypeName,
} from '../typed/infer.ts'
import { copyEnv } from '../values/json-numbers.ts'
import { type TypedValue, unwrapAll } from '../values/typed-value.ts'
import { LruCache } from './cache.ts'
import { assertStrictExpression } from './strict.ts'

/**
 * A native or expression-defined FHIRPath function. Native functions receive
 * evaluated JavaScript values. Expression functions take no arguments, keep
 * FHIRPath types, and use the call focus with the caller's `%context` and
 * environment. A signature lets the analyzer check either form. Built-in names
 * cannot be replaced.
 */
export type SingleCustomFunction =
  | (HostNativeFunction & {
      signature?: CustomFunctionSignature
      expression?: never
      criteria?: never
      /** Only an expression body reads `%name`; a native `fn` gets plain values. */
      env?: never
      envTypes?: never
    })
  | {
      expression: AnyExpression
      signature?: CustomFunctionSignature
      /** Environment values available only while this expression body runs. */
      env?: Record<string, unknown>
      /** Declared types of this function-local environment, as for `EvaluateOptions.envTypes`. */
      envTypes?: FhirpathTypeDeclarations
      /** Return one criteria Boolean. An empty body result becomes `false`. */
      criteria?: boolean
      fn?: never
      minArity?: never
      maxArity?: never
    }

/** Same-name functions selected in order by `signature.input.types`. */
export interface OverloadedCustomFunction {
  overloads: readonly SingleCustomFunction[]
  fn?: never
  expression?: never
  signature?: never
  criteria?: never
  env?: never
  envTypes?: never
  minArity?: never
  maxArity?: never
}

export type CustomFunction = SingleCustomFunction | OverloadedCustomFunction

export interface EvaluateOptions {
  /** Run the static analyzer before evaluation and throw on every error diagnostic. Defaults to false. */
  strict?: boolean
  /** Environment variables (`%name`), keyed with or without the leading `%`. */
  env?: Record<string, unknown>
  /**
   * Declared types of environment values. A JSON value takes the declared type,
   * and a value that does not fit it throws.
   */
  envTypes?: FhirpathTypeDeclarations
  /**
   * FHIRPath bindings evaluated against the input in declaration order. They
   * keep FHIRPath types and may use `%context`, `env`, and earlier variables.
   * During projection they run once per row. A `TypedValue[]` binds directly.
   */
  vars?: Record<string, AnyExpression | readonly TypedValue[]>
  /** Types for pre-resolved vars, or explicit overrides for expression vars. */
  varTypes?: FhirpathTypeDeclarations
  model?: ModelProvider
  /** Clock for `now()`, `today()`, and `timeOfDay()`. Defaults to the current time. */
  now?: Date
  /**
   * Sink for trace(name, ...) calls. No default logging: traced values may contain
   * patient data, so sending them anywhere is an explicit choice.
   */
  trace?: (name: string, values: TypedValue[]) => void
  /** Host functions by name. Pass the same declarations to `AnalyzeOptions.functions`. */
  functions?: Record<string, CustomFunction>
  /**
   * Regex engine for matches()/matchesFull()/replaceMatches(). The default is
   * the built-in RegExp, which backtracks and cannot be timed out — supply a
   * linear-time engine (e.g. an RE2 binding) when evaluating untrusted
   * expressions (see README, Security).
   */
  regex?: RegexEngine
  /**
   * HTML sanitizer for htmlChecks(). The FHIR narrative rules are not a
   * sanitizer; when this is set, htmlChecks() also returns false for a narrative
   * the sanitizer would change. Strongly recommended when narrative is rendered
   * as HTML (see README, Narrative checking).
   */
  narrativeSanitizer?: NarrativeSanitizer
}

type AsyncOnlyOption = Exclude<keyof AsyncEvaluateOptions, keyof EvaluateOptions>
const ASYNC_ONLY_OPTIONS = Object.keys({ terminology: true, resolver: true, syncWhenPossible: true } satisfies Record<
  AsyncOnlyOption,
  true
>) as AsyncOnlyOption[]

/** What `evaluateAsync()` and `evaluateTypedAsync()` take: the sync options plus host services. */
export interface AsyncEvaluateOptions extends EvaluateOptions {
  /** Terminology operations for `memberOf()`, `subsumes()`, `subsumedBy()`, `weight()`, and `%terminologies`. */
  terminology?: TerminologyProvider
  /** Fallback for references absent from the local resource or Bundle. Fragment misses stay local. */
  resolver?: ReferenceResolver
  /**
   * Return the result itself, not a Promise, when the evaluation needs no
   * service, and throw its error the same way. An evaluation that calls a
   * service still returns a Promise. Defaults to false.
   */
  syncWhenPossible?: boolean
}

/**
 * Async options that keep the result a Promise: `syncWhenPossible` absent or
 * false. Options typed wider, which may hold `true`, give the result or a
 * Promise of it.
 */
export type PromisedAsyncOptions = AsyncEvaluateOptions & { syncWhenPossible?: false }

type CheckedOptionKeys<Options, Accepted> = string extends keyof Options
  ? unknown
  : keyof EvaluateOptions extends keyof Options
    ? unknown
    : Record<Exclude<keyof Options, keyof Accepted>, never>

/**
 * Keeps literal option declarations for inference and rejects unknown literal
 * keys. Named extensions of the accepted options and index-signature records
 * remain assignable.
 */
export type Declaring<Options extends object, Accepted extends EvaluateOptions = EvaluateOptions> = Accepted &
  Options &
  CheckedFhirpathOptionValues<Options> &
  CheckedOptionKeys<Options, Accepted>

/** Sentinel selecting built-in result inference instead of an explicit TResult. */
export interface InferredExpressionResult {
  readonly __inferredExpressionResult: unique symbol
}

/** The result of a compiled expression after applying its per-call static declarations. */
export type CompiledExpressionResult<
  Expr extends string,
  TResult extends unknown[] | InferredExpressionResult,
  Root extends string,
  Options,
> = TResult extends InferredExpressionResult
  ? FhirpathResultForContext<Expr, Root, FhirpathTypeContextOf<Options>>
  : Extract<TResult, unknown[]>

/**
 * Keys the root a compiled expression declares, a type-only member engine
 * methods read. Read through a member, the root compares covariantly on every
 * supported compiler, so a union of rooted expressions passes as one argument.
 */
export declare const declaredRoot: unique symbol

/**
 * A parsed expression, reusable across inputs. Create via `compile()` or the
 * `fhirpath` tag: literal expressions carry inferred result and input types for
 * the supported subset (see src/typed/infer.ts), everything else is unknown[].
 *
 * `TInput`/`TResult` default to the built-in inference but can be overridden,
 * e.g. with `@medplum/fhirtypes` types, for full type-level fidelity with
 * another FHIR type package: `compile<'Patient.name', Patient, HumanName[]>(...)`.
 */
export class CompiledExpression<
  Expr extends string = string,
  TInput = FhirpathInput<Expr>,
  TResult extends unknown[] | InferredExpressionResult = InferredExpressionResult,
  Root extends string = 'opaque',
> {
  readonly source: Expr
  readonly ast: AstNode
  /**
   * The type the expression declares it runs against, or `undefined`. Strict
   * evaluation analyzes the expression against it, as the static checkers do.
   * With a model, evaluation checks typed input against it, and takes JSON only
   * under a resource root.
   */
  readonly inputType: FhirTypeName | undefined
  declare readonly [declaredRoot]?: Root

  /**
   * `inputType` declares the root for engine methods, strict evaluation, and
   * the static checkers.
   * Prefer `compile(expression, type)`, which also types the input of this
   * expression's own `evaluate()`.
   */
  constructor(source: Expr, inputType?: Root & FhirTypeName) {
    this.source = source
    this.ast = parse(source)
    this.inputType = inputType
  }

  /** Evaluate and unwrap results to plain JS values. */
  evaluate<const Options extends object = EmptyFhirpathTypeContext>(
    input?: TInput | readonly TypedValue[],
    options?: Declaring<Options>
  ): CompiledExpressionResult<Expr, TResult, Root, Options> {
    return unwrapAll(this.evaluateTyped(input, options)) as CompiledExpressionResult<Expr, TResult, Root, Options>
  }

  /**
   * Evaluate keeping the internal typed representation (types, Decimal,
   * Temporal) and each value's ancestry. The results are valid input for a
   * later evaluation, which then runs at those elements.
   */
  evaluateTyped(input?: TInput | readonly TypedValue[], options?: EvaluateOptions): TypedValue[] {
    const root = this.root(input, options)
    return brandTyped(evaluateNode(this.ast, new ContextFactory(options).create(root), root))
  }

  /**
   * Evaluate with asynchronous services and unwrap the result. With
   * `syncWhenPossible`, an evaluation that needs no service returns its
   * result directly.
   */
  evaluateAsync<const Options extends object = EmptyFhirpathTypeContext>(
    input?: TInput | readonly TypedValue[],
    options?: Declaring<Options, PromisedAsyncOptions>
  ): Promise<CompiledExpressionResult<Expr, TResult, Root, Options>>
  evaluateAsync<const Options extends object = EmptyFhirpathTypeContext>(
    input?: TInput | readonly TypedValue[],
    options?: Declaring<Options, AsyncEvaluateOptions>
  ):
    | CompiledExpressionResult<Expr, TResult, Root, Options>
    | Promise<CompiledExpressionResult<Expr, TResult, Root, Options>>
  evaluateAsync(input?: unknown, options?: AsyncEvaluateOptions): unknown[] | Promise<unknown[]> {
    return settle(options, () => mapResult(this.typedAsync(input, options), unwrapAll))
  }

  /** Retain FHIR types while awaiting provider results. */
  evaluateTypedAsync(input?: TInput | readonly TypedValue[], options?: PromisedAsyncOptions): Promise<TypedValue[]>
  evaluateTypedAsync(
    input?: TInput | readonly TypedValue[],
    options?: AsyncEvaluateOptions
  ): TypedValue[] | Promise<TypedValue[]>
  evaluateTypedAsync(input?: unknown, options?: AsyncEvaluateOptions): TypedValue[] | Promise<TypedValue[]> {
    return settle(options, () => this.typedAsync(input, options))
  }

  /**
   * The evaluation with services: the result when no service was needed, a
   * Promise otherwise. Traces are reported once, after the run that completed.
   */
  private typedAsync(input: unknown, options: AsyncEvaluateOptions | undefined): TypedValue[] | Promise<TypedValue[]> {
    const root = this.root(input, options)
    let traces: [string, TypedValue[]][] = []
    const contextFor = new ContextFactory({
      ...options,
      now: options?.now ?? new Date(),
      trace: (name, values) => {
        if (options?.trace) traces.push([name, values])
      },
    })
    const result = resolveSuspensions(cache => {
      traces = []
      return evaluateNode(
        this.ast,
        contextFor.create(root, undefined, { cache, terminology: options?.terminology, resolver: options?.resolver }),
        root
      )
    })
    return mapResult(result, values => {
      for (const [name, traced] of traces) options?.trace?.(name, traced)
      return brandTyped(values)
    })
  }

  /** The input as the root collection, checked against the declared root and, under `strict`, analyzed. */
  private root(input: unknown, options: AsyncEvaluateOptions | undefined): TypedValue[] {
    const root = inputCollection(input)
    if (this.inputType !== undefined) assertDeclaredRoot(root, this.inputType, options?.model)
    assertStrictExpression(this.ast, root, options, this.inputType)
    return root
  }

  /** The canonical form of the expression. */
  toString(): string {
    return printExpression(this.ast)
  }
}

/**
 * Parse an expression once for reuse. Unlike `evaluate()`, does not touch the
 * parse cache. A second argument declares the type the expression runs against,
 * so a relative path infers like a DTO column and the static checkers analyze it
 * against that type — see `fhirpath`, which takes the same declaration.
 */
export function compile<
  const Expr extends string,
  const Root extends FhirTypeName,
  TResult extends unknown[] | InferredExpressionResult = InferredExpressionResult,
>(expression: Expr, inputType: Root): CompiledExpression<Expr, DeclaredRootInput<Root>, TResult, Root>
export function compile<
  const Expr extends string,
  TInput = FhirpathInput<Expr>,
  TResult extends unknown[] | InferredExpressionResult = InferredExpressionResult,
>(expression: Expr): CompiledExpression<Expr, TInput, TResult>
export function compile(
  expression: string,
  inputType?: FhirTypeName
): CompiledExpression<string, unknown, InferredExpressionResult, string> {
  // Explicit type arguments: inferring `Root` from a wide `FhirTypeName` doubles the check time.
  return new CompiledExpression<string, unknown, InferredExpressionResult, string>(expression, inputType)
}

/** `map` applied to a result now, or once it settles. */
function mapResult<T, U>(result: T | Promise<T>, map: (value: T) => U): U | Promise<U> {
  return result instanceof Promise ? result.then(map) : map(result)
}

/**
 * An async entry point's result: as `run` gives it under `syncWhenPossible`,
 * and otherwise always a Promise, which also turns a thrown error into a
 * rejection.
 */
function settle<T>(options: AsyncEvaluateOptions | undefined, run: () => T | Promise<T>): T | Promise<T> {
  return options?.syncWhenPossible === true ? run() : new Promise<T>(resolve => resolve(run()))
}

/** An expression as text or already compiled, with any literal, input, result, and root types. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- accepts every CompiledExpression specialization
export type AnyExpression = string | CompiledExpression<any, any, any, any>

/**
 * The root collection for an input: typed values as they are, JSON wrapped.
 * Keeping typed values keeps their FHIR types and ancestry.
 */
function inputCollection(input: unknown): TypedValue[] {
  const collection = typedOrJsonCollection(input)
  if (collection === undefined) {
    throw new FhirPathTypeError('The input mixes typed values and JSON; pass one or the other')
  }
  return collection
}

/**
 * A declared root checks typed input, which states its type, and never
 * converts JSON. A root other than a resource refuses JSON: the static types
 * read `%resource` from the root's path, while JSON has no owning resource. A
 * contained resource is refused under a resource root: its `%rootResource` is
 * its container, while the static types read `%rootResource` as the root.
 */
function assertDeclaredRoot(root: TypedValue[], inputType: string, model: ModelProvider | undefined): void {
  const declared = model?.resolveType(inputType)
  if (model === undefined || declared === undefined) return
  const resourceRoot = model.isSubtypeOf(declared, `${model.namespace}.Resource`)
  if (!root.some(isTypedValue)) {
    if (root.length > 0 && !resourceRoot) {
      throw new FhirPathTypeError(
        `A ${declared} root takes typed input, which knows its owning resource; type the value with toTyped(value, '${inputType}', { in: resource })`
      )
    }
    return
  }
  for (const item of root) {
    if (!model.isSubtypeOf(item.type, declared)) {
      throw new FhirPathTypeError(`The input is ${item.type}, but the expression declares its root as ${declared}`)
    }
    if (resourceRoot && elementOrigin(item)?.name === 'contained') {
      throw new FhirPathTypeError(
        `The input is a contained resource, whose %rootResource is its container, but the expression declares its root as ${declared}`
      )
    }
  }
}

/** A pre-resolved `vars` value; Array.isArray alone cannot exclude readonly arrays for the checker. */
export function isResolvedCollection<T>(value: T | readonly TypedValue[]): value is readonly TypedValue[] {
  return Array.isArray(value)
}

/** Bind planned vars into a fresh context, in declaration order; each may read the ones before it. */
function bindVars(context: EvaluationContext, vars: readonly PlannedVar[]): void {
  for (const [name, value] of vars) {
    if (isReservedVariableName(context, name)) {
      throw new FhirPathTypeError(`Cannot override the environment variable %${name} with a var`)
    }
    context.variables.set(
      name,
      isResolvedCollection(value) ? [...value] : evaluateNode(value, scopeFor(context, value), context.root)
    )
  }
}

/** One `vars` entry taken apart at factory time: a parsed body, or a pre-resolved collection. */
type PlannedVar = readonly [name: string, value: AstNode | readonly TypedValue[]]

/** Take a `vars` record apart once — keys normalize, string bodies parse — keeping declaration order. */
function planVars(vars: Record<string, AnyExpression | readonly TypedValue[]>): PlannedVar[] {
  return Object.entries(normalizeEnvKeys(vars)).map(([name, value]) => {
    if (typeof value === 'string') {
      return [name, parse(value)] as const
    }
    return [name, isResolvedCollection(value) ? value : value.ast] as const
  })
}

/**
 * Option records that are snapshotted and frozen once built: an engine's own
 * defaults (`env`, `vars`, `functions`) and a DTO's `columnEnv` / tables.
 * `ContextFactory` and `envTable` keep derived tables keyed by these records;
 * any record owned by a caller (such as per-call options) is read afresh on
 * every call.
 */
const fixedRecords = new WeakSet<object>()

/** Freezes a record built by the engine or a DTO definition and marks it fixed. */
export function snapshotRecord<T extends object>(record: T): T {
  fixedRecords.add(Object.freeze(record))
  return record
}

/**
 * Snapshots an `env` record (`copyEnv`) so later changes to the caller's record
 * or to an array in it do not reach the engine or DTO. Other values, such as
 * resources or branded `TypedValue`s, keep their identity.
 */
export function snapshotEnv(env: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return fixedRecords.has(env) ? (env as Record<string, unknown>) : snapshotRecord(copyEnv(env))
}

/**
 * Snapshots a `functions` record: each caller-supplied declaration (native,
 * expression, or overload set), its `signature`, and any local `env` are copied
 * and frozen so later mutations to the caller's objects do not affect the
 * engine. Internal DTO column functions, and declarations another engine already
 * copied, keep their identity, by which the evaluator finds recursion. A local
 * `env` value that does not fit its declaration throws here.
 */
export function snapshotFunctions(
  functions: Readonly<Record<string, CustomFunction>>,
  model: ModelProvider | undefined
): Record<string, CustomFunction> {
  if (fixedRecords.has(functions)) {
    return functions as Record<string, CustomFunction>
  }
  const copy: Record<string, CustomFunction> = {}
  for (const [name, fn] of Object.entries(functions)) {
    copy[name] =
      'overloads' in fn
        ? Object.freeze({
            overloads: Object.freeze(fn.overloads.map(overload => snapshotSingleFunction(overload, model))),
          })
        : snapshotSingleFunction(fn, model)
  }
  return snapshotRecord(copy)
}

function snapshotSingleFunction(fn: SingleCustomFunction, model: ModelProvider | undefined): SingleCustomFunction {
  // A DTO column function is the engine's own frozen object, and `columnOrigin` reads it by identity.
  if (COLUMN_FUNCTIONS in fn || fixedRecords.has(fn)) {
    return fn
  }
  const copy = {
    ...fn,
    ...(fn.signature !== undefined && { signature: frozenCopy(fn.signature) }),
    ...('env' in fn && fn.env !== undefined && { env: snapshotEnv(fn.env) }),
    ...('envTypes' in fn && fn.envTypes !== undefined && { envTypes: snapshotTypes(fn.envTypes) }),
  } as SingleCustomFunction & { env?: Record<string, unknown>; envTypes?: FhirpathTypeDeclarations }
  if (copy.env !== undefined) envTable(copy.env, copy.envTypes, model)
  return snapshotRecord(copy)
}

/** Snapshots a record of declarations once, so the engines that share it share the env table it types. */
export function snapshotTypes<T>(types: Readonly<Record<string, T>>): Record<string, T> {
  return fixedRecords.has(types) ? types : snapshotRecord(normalizeEnvKeys(frozenCopy(types)))
}

/** A frozen deep copy of declaration data: plain objects, arrays, and primitives. Data it made is kept. */
function frozenCopy<T>(data: T): T {
  if (typeof data !== 'object' || data === null || fixedRecords.has(data)) {
    return data
  }
  const copy = Array.isArray(data)
    ? data.map(frozenCopy)
    : Object.fromEntries(Object.entries(data).map(([key, value]) => [key, frozenCopy(value)]))
  return snapshotRecord(copy) as T
}

/** Host function records already converted from fixed `functions` records. */
const hostRecords = new WeakMap<object, Record<string, HostFunction>>()
/** Checked function tables, by the host record they were built from (only records in `hostRecords`). */
const functionTables = new WeakMap<object, NameTable<HostFunction>>()
/** Var plans already made from fixed `vars` records. */
const varPlans = new WeakMap<object, PlannedVar[]>()
interface EnvTable {
  types: EnvDeclarations | undefined
  model: ModelProvider | undefined
  table: NameTable<TypedValue[]>
}

/** The last env table built from each fixed `env` record, with the declarations and model that typed its values. */
const envTables = new WeakMap<object, EnvTable>()

function hostRecordOf(functions: Record<string, CustomFunction>): Record<string, HostFunction> {
  const known = hostRecords.get(functions)
  if (known !== undefined) {
    return known
  }
  const host = toHostFunctions(functions)
  if (fixedRecords.has(functions)) {
    hostRecords.set(functions, host)
  }
  return host
}

function varPlanOf(vars: Record<string, AnyExpression | readonly TypedValue[]>): PlannedVar[] {
  const known = varPlans.get(vars)
  if (known !== undefined) {
    return known
  }
  const plan = planVars(vars)
  if (fixedRecords.has(vars)) {
    varPlans.set(vars, plan)
  }
  return plan
}

/**
 * An `env` record as the collections a context binds, typed by its
 * declarations. The table of a snapshotted record (an engine's defaults, a
 * DTO's `columnEnv`, or an engine function's local `env`) is kept, so
 * evaluations and the columns of one DTO share it. A caller's own record, of
 * values or of declarations, is read afresh on every call.
 */
export function envTable(
  env: Record<string, unknown>,
  types: EnvDeclarations | undefined,
  model: ModelProvider | undefined
): NameTable<TypedValue[]> {
  const known = envTables.get(env)
  if (known !== undefined && known.types === types && known.model === model) {
    return known.table
  }
  const table = envCollections(env, types, model)
  if (fixedRecords.has(env) && (types === undefined || fixedRecords.has(types))) {
    envTables.set(env, { types, model, table })
  }
  return table
}

/**
 * Prepares options once, then creates an evaluation context for each root
 * (`create`). Variables bind in order. `create`'s `extraEnv` holds
 * call-specific values, such as projection row numbers, and replaces matching
 * option values. `env`, when given, builds the env table in place of
 * `options.env` (see `dtoEnv` in `dto.ts`).
 */
export class ContextFactory implements HostTables {
  readonly #options: EvaluateOptions | undefined
  readonly #host: Record<string, HostFunction> | undefined
  readonly #buildEnv: () => NameTable<TypedValue[]>
  readonly #vars: PlannedVar[] | undefined
  #asyncOnly: AsyncOnlyOption | undefined
  // Built on the first root and kept for the rest; a table that fails to build
  // is built again, so each root reports its error.
  #envTable: NameTable<TypedValue[]> | undefined
  #functionTable: NameTable<HostFunction> | undefined

  constructor(options: EvaluateOptions | undefined, env?: () => NameTable<TypedValue[]>) {
    this.#options = options
    this.#host = options?.functions === undefined ? undefined : hostRecordOf(options.functions)
    const { env: optionEnv, envTypes, model } = options ?? {}
    this.#buildEnv = env ?? (() => (optionEnv === undefined ? EMPTY_TABLE : envTable(optionEnv, envTypes, model)))
    this.#vars = options?.vars === undefined ? undefined : varPlanOf(options.vars)
    // The types keep these options to the async entry points; an untyped caller
    // that passes one to a sync evaluation would otherwise see it ignored.
    if (options !== undefined) {
      for (const key of ASYNC_ONLY_OPTIONS) {
        if ((options as AsyncEvaluateOptions)[key] !== undefined) {
          this.#asyncOnly = key
          break
        }
      }
    }
    this.#functionTable = this.#host && functionTables.get(this.#host)
  }

  env(): NameTable<TypedValue[]> {
    return (this.#envTable ??= this.#buildEnv())
  }

  functions(): NameTable<HostFunction> {
    return (this.#functionTable ??= this.#host === undefined ? EMPTY_TABLE : this.#checkedFunctions(this.#host))
  }

  #checkedFunctions(host: Record<string, HostFunction>): NameTable<HostFunction> {
    const table = hostFunctionTable(host)
    if (fixedRecords.has(this.#options?.functions as object)) {
      functionTables.set(host, table)
    }
    return table
  }

  create(root: TypedValue[], extraEnv?: NameTable<TypedValue[]>, async?: AsyncServices): EvaluationContext {
    if (async === undefined && this.#asyncOnly !== undefined) {
      throw new FhirPathTypeError(
        `options.${this.#asyncOnly} is only accepted by evaluateAsync() and evaluateTypedAsync()`
      )
    }
    const options = this.#options
    const context = contextOver({
      root,
      tables: this,
      extraEnv,
      model: options?.model,
      async,
      now: options?.now,
      trace: options?.trace,
      regex: options?.regex,
      narrativeSanitizer: options?.narrativeSanitizer,
    })
    if (this.#vars !== undefined) {
      bindVars(context, this.#vars)
    }
    return context
  }
}

/**
 * Converts CustomFunctions to their runtime form. Expression bodies parse to
 * ASTs, and the declared input types come across for the engine to check. The
 * rest of the signature stays in the API layer, which is the analyzer's half.
 */
function toHostFunctions(functions: Record<string, CustomFunction>): Record<string, HostFunction> {
  const host: Record<string, HostFunction> = {}
  for (const [name, custom] of Object.entries(functions)) {
    host[name] =
      'overloads' in custom
        ? { overloads: custom.overloads.map(overload => toHostFunction(name, overload)) }
        : toHostFunction(name, custom)
  }
  return host
}

function toHostFunction(name: string, custom: SingleCustomFunction): HostSingleFunction {
  if ('expression' in custom) {
    if ('fn' in custom) {
      throw new FhirPathTypeError(`Custom function '${name}' declares both 'fn' and 'expression'; use one`)
    }
    return hostExpressionFunction(custom)
  }
  // Engine defaults are frozen copies (`snapshotFunctions`); a per-call declaration is the caller's object, read on every call.
  return custom
}

export { COLUMN_FUNCTIONS, COLUMN_NAMES }

/** An expression function that carries its column function table. */
export type ColumnCustomFunction = Extract<SingleCustomFunction, { expression: AnyExpression }> & {
  [COLUMN_FUNCTIONS]?: Record<string, CustomFunction>
  [COLUMN_NAMES]?: ColumnNames
}

/** The runtime form of an expression-defined CustomFunction: its body, plus what the engine checks around it. */
function hostExpressionFunction(custom: ColumnCustomFunction): HostExpressionFunction {
  const { expression, signature } = custom
  const inputTypes = signature?.input?.types
  const functions = custom[COLUMN_FUNCTIONS]
  return {
    declaration: custom,
    ast: typeof expression === 'string' ? parse(expression) : expression.ast,
    ...(inputTypes !== undefined && { inputTypes }),
    ...((custom.env ?? custom.envTypes) !== undefined && { env: bodyEnv(custom.env, custom.envTypes) }),
    ...(custom.env !== undefined && { envNames: new Set(Object.keys(normalizeEnvKeys(custom.env))) }),
    // Only a DTO column carries its function table.
    ...(functions !== undefined && { functions: functionsOverlay(functions), ownVariables: true }),
    ...(custom.criteria === true && { criteria: true }),
  }
}

/**
 * A function's local `env` over its caller's, both typed by the function's
 * declarations. The local one is converted when a body first runs and kept
 * while the calls use one model, and so is each collection of a caller's, for
 * as long as that collection lives.
 */
function bodyEnv(
  env: Record<string, unknown> = {},
  envTypes: EnvDeclarations | undefined
): NonNullable<HostExpressionFunction['env']> {
  const own = normalizeEnvKeys(env)
  const types = normalizeEnvKeys(envTypes)
  const readsCaller = Object.keys(types).some(name => !Object.hasOwn(own, name))
  let built: (Omit<EnvTable, 'types'> & { typed: TypedCollections }) | undefined
  return (callerEnv, model) => {
    if (built === undefined || built.model !== model) {
      built = { model, table: envTable(env, envTypes, model), typed: new Map() }
    }
    return overlaid(readsCaller ? declaredTable(callerEnv, types, model, built.typed) : callerEnv, built.table)
  }
}

/** Function overlays already built, by the table they were built from. */
const functionOverlays = new WeakMap<object, NameTable<HostFunction>>()

/**
 * A column function table in runtime form, built once per table. The table
 * holds the DTO's own columns, which carry the same table, so the map is cached
 * before its entries convert.
 */
function functionsOverlay(functions: Record<string, CustomFunction>): NameTable<HostFunction> {
  let overlay = functionOverlays.get(functions)
  if (overlay === undefined) {
    const built = new Map<string, HostFunction>()
    functionOverlays.set(functions, built)
    for (const [name, fn] of Object.entries(toHostFunctions(functions))) {
      built.set(name, fn)
    }
    overlay = built
  }
  return overlay
}

/** Default for `EngineOptions.cacheSize`, matching Firely's FhirPathCompilerCache default. */
export const DEFAULT_PARSE_CACHE_SIZE = 500

/**
 * Parses an expression, reusing an earlier parse of the same text while it is
 * still cached. An already-compiled expression passes through untouched.
 */
export type Compiler = (expression: AnyExpression) => CompiledExpression<string>

/**
 * A compiler over its own LRU of `capacity` distinct expression texts (`0`
 * caches nothing). Each owner holds one — every `FhirPathEngine`, and the free
 * `evaluate()` — so parses are never reused across them.
 */
export function createCachedCompiler(capacity: number = DEFAULT_PARSE_CACHE_SIZE): Compiler {
  const cache = new LruCache<CompiledExpression>(capacity)
  return expression => {
    if (typeof expression !== 'string') {
      return expression
    }
    let compiled = cache.get(expression)
    if (!compiled) {
      compiled = new CompiledExpression(expression)
      cache.set(expression, compiled)
    }
    return compiled
  }
}
