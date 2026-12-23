import { mergeEnvKeys, type NameTable, withoutNames } from '../engine/context.ts'
import { FhirPathTypeError } from '../errors.ts'
import { type JsonElement, jsonElement, toFhirJson } from '../fhir/fhir-json.ts'
import type { ModelProvider } from '../model/provider.ts'
// Through the r4 entry, not the generated file: the declarations of a project that
// imports only the root entry, such as one whose engine comes from another package,
// then name R4 types as `fhirpath-ts/r4` exports. Without it, TypeScript finds no
// exported name (TS2742).
import type { R4TypeOf } from '../r4/index.ts'
import type {
  DeclaredRootInput,
  EmptyFhirpathTypeContext,
  FhirpathInput,
  FhirpathResultForContext,
  FhirpathRootOf,
  FhirpathTypeContextOf,
  FhirTypeName,
  MergeFhirpathTypeContexts,
} from '../typed/infer.ts'
import { criteriaBoolean } from '../values/collection.ts'
import type { TypedValue } from '../values/typed-value.ts'
import { type BundleLike, isBundle, toSubjects } from './bundle.ts'
import {
  type AnyExpression,
  type AsyncEvaluateOptions,
  CompiledExpression,
  type Compiler,
  createCachedCompiler,
  type CustomFunction,
  type declaredRoot,
  type Declaring,
  envTable,
  type EvaluateOptions,
  type InferredExpressionResult,
  type PromisedAsyncOptions,
  type SingleCustomFunction,
  snapshotEnv,
  snapshotFunctions,
  snapshotRecord,
  snapshotTypes,
} from './compile.ts'
import { type ConstraintCheckResult, evaluateConstraints, type FhirConstraint } from './constraints.ts'
import {
  assertInputMatchesDto,
  assertRegistrable,
  type BaseConstraint,
  type BaseFields,
  createDtoBase,
  type DtoBaseClass,
  type DtoBaseOptions,
  dtoCallOptions,
  type DtoClass,
  type DtoContext,
  dtoDefinition,
  type DtoDefinitionOptions,
  dtoEnv,
  type DtoOptions,
  type DtoProjection,
  type DtoProjectionInput,
  isDtoClass,
  orderedVars,
  type RegisteredDtoClass,
  type RegisteredOptions,
  subjectMatchesDto,
  withDtos,
} from './dto.ts'
import {
  planColumns,
  planFixedColumns,
  type PlannedColumns,
  type Projection,
  type ProjectionColumns,
  type ProjectOptions,
  type ProjectOptionsFor,
  projectRows,
  rowRecord,
} from './project.ts'
import { toTyped, type ToTypedOptions } from './to-typed.ts'
import { CompiledXFhirQuery } from './x-fhir-query.ts'

/**
 * What `evaluate()` and its siblings accept as input: one value, which an
 * expression that starts at a resource type holds to that type, or an array,
 * evaluated as one collection. A Bundle is one resource, as in FHIRPath; the
 * per-resource methods (`filter`, `project`, `checkConstraints`) read its
 * entries instead.
 */
export type EngineInput<Expr extends string = string> = FhirpathInput<Expr> | readonly unknown[]

/** Per-call options that declare a result type when inference returns `unknown`. Runtime code ignores `type`. */
export type TypedEvaluateOptions<T extends keyof R4TypeOf> = EvaluateOptions & { type: T }

/**
 * Literal text or a compatible compiled expression accepted by engine
 * evaluation methods. `Root` is the type the compiled expression declares, or
 * `'opaque'` when it declares none, read from its `declaredRoot` member.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- engine methods infer their own input and result
export type EngineExpression<Expr extends string, Root extends string = any> =
  | Expr
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the input and result follow from Root
  | (CompiledExpression<Expr, any, any, any> & { readonly [declaredRoot]?: Root })

/** The root an engine call infers from its input: the resource type of the value or of an array's items. */
export type EngineInputRoot<Input> = FhirpathRootOf<Input>

/**
 * The root `project()` infers for each row. It reads a Bundle as its entries,
 * whose types the Bundle type does not name, so a Bundle stays opaque.
 */
type ProjectionInputRoot<Input> = Input extends { readonly resourceType: 'Bundle' } ? 'opaque' : FhirpathRootOf<Input>

/** The inferred result returned by an engine or bound expression call. */
export type EngineResult<Expr extends string, Input, Defaults, Options> = EngineRootResult<
  Expr,
  EngineInputRoot<Input>,
  Defaults,
  Options
>

/** The inferred result of an engine call on a known root, with the engine's and the call's declarations. */
export type EngineRootResult<Expr extends string, Root extends string, Defaults, Options> = FhirpathResultForContext<
  Expr,
  Root,
  MergeFhirpathTypeContexts<FhirpathTypeContextOf<Defaults>, FhirpathTypeContextOf<Options>>
>

/**
 * What an engine call accepts for an expression with declared root `Root`: the
 * `RootedInput` that `engine.compile(expression, type)` accepts. Without a
 * declared root, the expression text decides.
 */
type EngineCallInput<Expr extends string, Root extends string> = Root extends 'opaque'
  ? EngineInput<Expr>
  : RootedInput<DeclaredInput<Root>>

/** The input a declared root allows. */
type DeclaredInput<Root extends string> = Root extends FhirTypeName ? DeclaredRootInput<Root> : never

/**
 * One item `filter()` tests: what the expression's declared root allows, or
 * else what its text allows as a single input.
 */
type FilterItem<Expr extends string, Root extends string> = Root extends 'opaque'
  ? FhirpathInput<Expr>
  : DeclaredInput<Root>

/** A Bundle `filter()` reads as its entries: any Bundle, or one of the declared root's type. */
type FilterBundle<Root extends string> = Root extends 'opaque' ? BundleLike : EntriesBundle<DeclaredInput<Root>>

/** A Bundle whose entry resources are `Input`. */
type EntriesBundle<Input> = {
  readonly resourceType: 'Bundle'
  readonly entry?: readonly { readonly resource?: Input }[]
}

/** The result of an engine call: inferred on the expression's declared root, or else on the input's. */
type EngineCallResult<Expr extends string, Root extends string, Input, Defaults, Options> = EngineRootResult<
  Expr,
  Root extends 'opaque' ? EngineInputRoot<Input> : Root,
  Defaults,
  Options
>

/** What an expression with a declared root accepts: a value of its input type, or an array of them. */
export type RootedInput<Input> = Input | readonly Input[] | readonly TypedValue[]

/**
 * What `engine.compile(expression, type)` returns: the same `BoundExpression`,
 * typed against its declared root instead of each call's input.
 */
export interface RootedBoundExpression<Expr extends string, Defaults extends object, Root extends FhirTypeName, Input> {
  readonly expression: CompiledExpression<Expr, Input, InferredExpressionResult, Root>
  readonly source: Expr
  evaluate<T extends keyof R4TypeOf>(
    input: RootedInput<Input> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T][]
  evaluate<const Options extends object = EmptyFhirpathTypeContext>(
    input?: RootedInput<Input>,
    options?: Declaring<Options>
  ): EngineRootResult<Expr, Root, Defaults, Options>
  evaluateTyped(input?: RootedInput<Input>, options?: EvaluateOptions): TypedValue[]
  first<T extends keyof R4TypeOf>(
    input: RootedInput<Input> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T] | undefined
  first<const Options extends object = EmptyFhirpathTypeContext>(
    input?: RootedInput<Input>,
    options?: Declaring<Options>
  ): EngineRootResult<Expr, Root, Defaults, Options>[number] | undefined
  test(input: RootedInput<Input>, options?: EvaluateOptions): boolean
  toString(): string
}

/** The merged static declarations visible while project() evaluates a row. */
export type EngineProjectionContext<Defaults, Options> = MergeFhirpathTypeContexts<
  MergeFhirpathTypeContexts<FhirpathTypeContextOf<Defaults>, FhirpathTypeContextOf<Options>>,
  {
    env: {
      rowIndex: { type: 'System.Integer' }
      rowTotal: { type: 'System.Integer' }
    }
  }
>

/** The inferred row returned by project(), including its built-in row variables. */
export type EngineProjection<Columns extends ProjectionColumns, Input, Defaults, Options> = Projection<
  Columns,
  ProjectionInputRoot<Input>,
  EngineProjectionContext<Defaults, Options>
>

/** What columns of a DTO or view defined on an engine see: the engine's context, then the DTO's own. */
export type EngineDtoContext<Defaults, Options> = MergeFhirpathTypeContexts<
  EngineColumnContext<FhirpathTypeContextOf<Defaults>>,
  DtoContext<Options>
>

/**
 * The engine declarations a column body can rely on: env, which its definition
 * fixes, and functions. Engine `vars` are left out: a column reads them only on
 * its class's rows, because a call to a registered column binds no variable.
 */
type EngineColumnContext<Context> = Context extends { env: infer Env; functions: infer Functions }
  ? { env: Env; vars: EmptyFhirpathTypeContext; functions: Functions }
  : never

/**
 * The base class `engine.defineView(root, options)` returns, with `Fields` for
 * the columns a function adds on top. Write it as the return type of a function
 * that builds a shared view base, when exported classes extend its result and
 * the project emits declarations.
 */
export type ViewBaseClass<
  Engine,
  Root extends string,
  Options = EmptyFhirpathTypeContext,
  Fields extends object = object,
> =
  Engine extends FhirPathEngine<infer Defaults>
    ? DtoBaseClass<Root, EngineDtoContext<Defaults, Options>, Fields, 'view', DtoContext<Options>>
    : never

/** What `dtoOptions` reuses across calls: a DTO's merged `functions` and, when it declares any, `vars`. */
interface DtoTables {
  readonly functions: Record<string, CustomFunction>
  readonly vars: Record<string, AnyExpression | readonly TypedValue[]> | undefined
}

/** DTO tables by engine and DTO class (see `dtoOptions`). */
const dtoTables = new WeakMap<FhirPathEngine, WeakMap<DtoClass, DtoTables>>()

/** Engines created during the current recording session. */
let session: FhirPathEngine[] | undefined

/**
 * Records engines created while project modules are imported. Call the returned
 * function to close the session and read its engines. Only one session is active
 * at a time, and closing it releases the recorded engine references.
 */
export function recordEngines(): () => readonly FhirPathEngine[] {
  const open: FhirPathEngine[] = []
  session = open
  return () => {
    if (session === open) {
      session = undefined
    }
    return open
  }
}

function recordEngine(engine: FhirPathEngine): void {
  session?.push(engine)
}

/**
 * What a `FhirPathEngine` takes at construction: the `EvaluateOptions` it binds
 * as per-call defaults, plus settings that belong to the engine itself.
 */
export interface EngineOptions extends EvaluateOptions {
  /**
   * Max number of distinct expression texts this engine keeps parsed, in its own
   * LRU (not shared with other engines or the free `evaluate()`). Defaults to 500;
   * 0 disables reuse. Expressions passed via `compile()` bypass it.
   *
   * Read once, at construction: unlike the `EvaluateOptions` fields, this is not
   * part of `defaults` and a per-call `options` argument cannot change it.
   */
  cacheSize?: number
}

/** Passed by `register()` to the engine it derives. */
interface Derivation {
  parent: FhirPathEngine
  dtos: readonly DtoClass[]
  compile: Compiler
}

/** Set only while `register()` constructs a derived engine. */
let deriving: Derivation | undefined

/** The engine's model, which `what` needs. */
function engineModel(model: ModelProvider | undefined, what: string): ModelProvider {
  if (model === undefined) {
    throw new FhirPathTypeError(`${what} needs an engine with a model`)
  }
  return model
}

/**
 * A FHIRPath engine with shared model and evaluation defaults. Per-call values
 * replace defaults, while `env`, `envTypes`, `vars`, `varTypes`, and
 * `functions` merge by name. The engine copies its defaults when it is constructed (see `snapshotEnv` and
 * `snapshotFunctions`), so a later change to the records, env arrays, or
 * function declarations passed in has no effect. Keep an engine for reuse
 * because its parse cache is private to that instance.
 */
export class FhirPathEngine<const Defaults extends object = EmptyFhirpathTypeContext> {
  /**
   * The per-call options bound at construction, with registered DTO columns in
   * `functions`. The engine freezes this object and its `env`, `functions`,
   * and `vars` records, and the type refuses a write to any of them.
   */
  readonly defaults: Readonly<Omit<EvaluateOptions, 'env' | 'functions' | 'vars'>> & {
    readonly env?: Readonly<NonNullable<EvaluateOptions['env']>>
    readonly functions?: Readonly<NonNullable<EvaluateOptions['functions']>>
    readonly vars?: Readonly<NonNullable<EvaluateOptions['vars']>>
  }
  /**
   * The DTO classes registered on this engine and the engines it derives from,
   * in order. Kept so tooling can check them against this engine's own model,
   * functions and env — see `analyzeEngineDtos` in `fhirpath-ts/analyzer`.
   */
  readonly dtos: readonly DtoClass[]
  /** The engine `register()` derived this one from. */
  private readonly parent: FhirPathEngine | undefined
  /** The snapshotted base defaults (without registered DTOs), which a derived engine reuses. */
  private readonly baseDefaults: EvaluateOptions
  private readonly compileCached: Compiler

  constructor(options: Declaring<Defaults, EngineOptions> = {} as Declaring<Defaults, EngineOptions>) {
    const derivation = deriving
    deriving = undefined
    const { cacheSize, ...rawDefaults } = options
    this.parent = derivation?.parent
    // A derived engine shares its parent's parse cache, since its options are the same.
    this.compileCached = derivation?.compile ?? createCachedCompiler(cacheSize)
    this.dtos = derivation?.dtos ?? []
    const base = this.precompiled(rawDefaults as EvaluateOptions)
    if (base.env !== undefined) base.env = snapshotEnv(base.env)
    if (base.functions !== undefined) base.functions = snapshotFunctions(base.functions, base.model)
    if (base.vars !== undefined) base.vars = snapshotRecord(base.vars)
    if (base.envTypes !== undefined) {
      base.envTypes = snapshotTypes(base.envTypes)
      // Reports a default that does not fit its declaration here, not at the first evaluation.
      if (base.env !== undefined) envTable(base.env, base.envTypes, base.model)
    }
    this.baseDefaults = Object.freeze(base)
    const built = withDtos(this.baseDefaults, this.dtos, this.compileCached)
    if (built !== this.baseDefaults && built.functions !== undefined) {
      built.functions = snapshotFunctions(built.functions, base.model)
    }
    this.defaults = built === this.baseDefaults ? this.baseDefaults : Object.freeze(built)
    recordEngine(this.untyped())
  }

  /**
   * Returns a new engine with each DTO's columns added as FHIRPath functions.
   * This engine does not change. Each DTO must come from `defineDto()` on this
   * engine or one it derives from, and hold only columns and methods.
   */
  register<const Added extends readonly RegisteredDtoClass[]>(
    ...dtos: Added
  ): FhirPathEngine<RegisteredOptions<Defaults, Added>> {
    for (const dto of dtos) {
      if (!this.derivesFrom(assertRegistrable(dto).engine)) {
        throw new FhirPathTypeError(
          `${dto.name} was defined on another engine; register it on the engine whose defineDto() created it, or on one derived from that engine`
        )
      }
    }
    deriving = { parent: this.untyped(), dtos: [...this.dtos, ...dtos], compile: this.compileCached }
    return new FhirPathEngine(this.baseDefaults as Declaring<Defaults, EngineOptions>) as unknown as FhirPathEngine<
      RegisteredOptions<Defaults, Added>
    >
  }

  /**
   * Defines a DTO base for one FHIR type. Columns infer against this engine's
   * env, typed functions, and registered DTOs, then the DTO's own options.
   * Pass the class to `register()` to call its columns from any expression.
   */
  defineDto<const Root extends FhirTypeName, const Options extends DtoOptions = EmptyFhirpathTypeContext>(
    fhirType: Root,
    options?: Options & { base?: never }
  ): DtoBaseClass<Root, EngineDtoContext<Defaults, Options>, object, 'dto', DtoContext<Options>>
  defineDto<const Root extends FhirTypeName, const Options extends DtoBaseOptions>(
    fhirType: Root,
    options: Options & BaseConstraint<'dto', Root, Options>
  ): DtoBaseClass<Root, EngineDtoContext<Defaults, Options>, BaseFields<Options['base']>, 'dto', DtoContext<Options>>
  defineDto(fhirType: string, options?: DtoDefinitionOptions): DtoBaseClass<string, object> {
    this.assertBaseLineage('defineDto', fhirType, options)
    return createDtoBase(this.untyped(), 'dto', fhirType, options)
  }

  /**
   * Defines a view base for one FHIR type: a projected row that may also hold
   * getters, methods, and plain fields. Columns infer like `defineDto()` columns
   * and may convert values with `as` or `choices`.
   */
  defineView<const Root extends FhirTypeName, const Options extends DtoOptions = EmptyFhirpathTypeContext>(
    fhirType: Root,
    options?: Options & { base?: never }
  ): DtoBaseClass<Root, EngineDtoContext<Defaults, Options>, object, 'view', DtoContext<Options>>
  defineView<const Root extends FhirTypeName, const Options extends DtoBaseOptions>(
    fhirType: Root,
    options: Options & BaseConstraint<'view', Root, Options>
  ): DtoBaseClass<Root, EngineDtoContext<Defaults, Options>, BaseFields<Options['base']>, 'view', DtoContext<Options>>
  defineView(fhirType: string, options?: DtoDefinitionOptions): DtoBaseClass<string, object> {
    this.assertBaseLineage('defineView', fhirType, options)
    return createDtoBase(this.untyped(), 'view', fhirType, options)
  }

  /** A `base` was typed on its engine's context, so this engine must be that engine or derive from it. */
  private assertBaseLineage(call: string, fhirType: string, options: DtoDefinitionOptions | undefined): void {
    if (
      options?.base !== undefined &&
      isDtoClass(options.base) &&
      !this.derivesFrom(dtoDefinition(options.base).engine)
    ) {
      throw new FhirPathTypeError(
        `${call}('${fhirType}'): base ${options.base.name} was defined on another engine; define the class on that engine or one derived from it`
      )
    }
  }

  /**
   * This engine without its declaration types. Relating two engine types makes
   * TypeScript compare every member, so internal bookkeeping stores this form.
   */
  private untyped(): FhirPathEngine {
    return this as unknown as FhirPathEngine
  }

  /** Whether this engine is `engine` or was derived from it through `register()`. */
  private derivesFrom(engine: FhirPathEngine): boolean {
    for (let current: FhirPathEngine | undefined = this.untyped(); current !== undefined; current = current.parent) {
      if (current === engine) {
        return true
      }
    }
    return false
  }

  /** Compile (LRU-cached by expression text) and evaluate in one call; typed like `compile().evaluate()`. */
  evaluate<const Expr extends string, T extends keyof R4TypeOf, Root extends string = 'opaque'>(
    expression: EngineExpression<Expr, Root>,
    // Only the expression infers `Expr`; `FhirpathInput` would read the input's `resourceType` back into it.
    input: NoInfer<EngineCallInput<Expr, Root>> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T][]
  evaluate<
    const Expr extends string,
    Root extends string = 'opaque',
    const Input extends EngineCallInput<Expr, Root> | undefined = undefined,
    const Options extends object = EmptyFhirpathTypeContext,
  >(
    expression: EngineExpression<Expr, Root>,
    input?: Input,
    options?: Declaring<Options>
  ): EngineCallResult<Expr, Root, Input, Defaults, Options>
  evaluate(expression: AnyExpression, input?: unknown, options?: EvaluateOptions): unknown[] {
    return this.compileCached(expression).evaluate(input, this.merged(options))
  }

  /** Like `evaluate()`, keeping the internal typed representation (types, Decimal, Temporal). */
  evaluateTyped<const Expr extends string, Root extends string = 'opaque'>(
    expression: EngineExpression<Expr, Root>,
    // Only the expression infers `Expr`; `FhirpathInput` would read the input's `resourceType` back into it.
    input?: NoInfer<EngineCallInput<Expr, Root>>,
    options?: EvaluateOptions
  ): TypedValue[]
  evaluateTyped(expression: AnyExpression, input?: unknown, options?: EvaluateOptions): TypedValue[] {
    return this.compileCached(expression).evaluateTyped(input, this.merged(options))
  }

  /**
   * `evaluateTyped()` with asynchronous services: `options.terminology` and
   * `options.resolver`, which engine defaults do not hold. With
   * `syncWhenPossible`, an evaluation that needs no service returns its
   * result directly.
   */
  evaluateTypedAsync<const Expr extends string, Root extends string = 'opaque'>(
    expression: EngineExpression<Expr, Root>,
    input?: NoInfer<EngineCallInput<Expr, Root>>,
    options?: PromisedAsyncOptions
  ): Promise<TypedValue[]>
  evaluateTypedAsync<const Expr extends string, Root extends string = 'opaque'>(
    expression: EngineExpression<Expr, Root>,
    input?: NoInfer<EngineCallInput<Expr, Root>>,
    options?: AsyncEvaluateOptions
  ): TypedValue[] | Promise<TypedValue[]>
  evaluateTypedAsync(
    expression: AnyExpression,
    input?: unknown,
    options?: AsyncEvaluateOptions
  ): TypedValue[] | Promise<TypedValue[]> {
    return this.compileCached(expression).evaluateTypedAsync(input, this.merged(options))
  }

  /**
   * Type a JSON value as `type` for use as an element context: pass the result
   * as the input of `evaluate()` and its siblings. With `{ in: resource }`, the
   * value is found by object identity inside that resource and keeps its
   * ancestry, so `%resource`, `resolve()`, `weight()`, and `pathname()` see the
   * resource around it. Without it, `%resource` and `%rootResource` throw when
   * read. Throws when the value is not of `type`, or is missing from or
   * repeated in the resource.
   */
  toTyped(value: unknown, type: FhirTypeName, options?: ToTypedOptions): TypedValue[] {
    return toTyped(value, type, this.defaults.model, options)
  }

  /**
   * The FHIR JSON of a typed value written to an element of type `type`, such
   * as `dateTime`, `Reference`, or `Patient.contact`: the reverse of
   * `toTyped()`. The value must fit the type, its format, and its range, and
   * a FHIRPath Quantity becomes a UCUM Quantity. A complex value is copied.
   * Throws a FhirPathTypeError that names the types, never the value.
   */
  toFhirJson(value: TypedValue, type: FhirTypeName): unknown {
    return toFhirJson(engineModel(this.defaults.model, 'toFhirJson()'), value, type)
  }

  /**
   * An x-fhir-query with each embedded expression evaluated on `input` and
   * replaced by its search form, as `compileXFhirQuery(query).evaluate()`
   * gives it with this engine's defaults. Embedded expressions parse through
   * this engine's cache.
   */
  evaluateXFhirQuery(query: string, input?: unknown, options?: EvaluateOptions): string {
    return new CompiledXFhirQuery(query, this.compileCached).evaluate(input, this.merged(options))
  }

  /**
   * The element that the JSON property `key` of a value of type `type` is, or
   * undefined when the type has none: `effectiveDateTime` on `Observation` is
   * the choice element `effective` with type `dateTime`.
   */
  jsonElement(type: string, key: string): JsonElement | undefined {
    return jsonElement(engineModel(this.defaults.model, 'jsonElement()'), type, key)
  }

  /**
   * Parse once for reuse, with this engine's defaults bound. Does not touch the
   * parse cache. A second argument declares the type the expression runs
   * against, as for the package-root `compile()`: a relative expression infers
   * against it, the input must be that type or an array of it, and the static
   * checkers and strict evaluation analyze the expression against it. It is not
   * checked against the data.
   */
  compile<const Expr extends string, const Root extends FhirTypeName>(
    expression: Expr,
    inputType: Root
  ): RootedBoundExpression<Expr, Defaults, Root, DeclaredRootInput<Root>>
  compile<const Expr extends string>(expression: Expr): BoundExpression<Expr, Defaults>
  compile(expression: string, inputType?: FhirTypeName): BoundExpression<string, Defaults> {
    // One runtime BoundExpression serves both overloads. A rooted expression's
    // types live in RootedBoundExpression, so the class holds it untyped.
    const compiled = new CompiledExpression<string, unknown, InferredExpressionResult, string>(expression, inputType)
    return new BoundExpression(this, compiled as CompiledExpression<string>)
  }

  /** The first result, or undefined when the expression comes up empty. */
  first<const Expr extends string, T extends keyof R4TypeOf, Root extends string = 'opaque'>(
    expression: EngineExpression<Expr, Root>,
    // Only the expression infers `Expr`; `FhirpathInput` would read the input's `resourceType` back into it.
    input: NoInfer<EngineCallInput<Expr, Root>> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T] | undefined
  first<
    const Expr extends string,
    Root extends string = 'opaque',
    const Input extends EngineCallInput<Expr, Root> | undefined = undefined,
    const Options extends object = EmptyFhirpathTypeContext,
  >(
    expression: EngineExpression<Expr, Root>,
    input?: Input,
    options?: Declaring<Options>
  ): EngineCallResult<Expr, Root, Input, Defaults, Options>[number] | undefined
  first(expression: AnyExpression, input?: unknown, options?: EvaluateOptions): unknown {
    return this.evaluate(expression, input, options)[0]
  }

  /**
   * Boolean criteria evaluation, the semantics FHIR invariants, Subscription
   * criteria, and `enableWhen` share. A single boolean returns itself, a single
   * non-boolean item returns true, and more than one item is an error, which is
   * the spec's singleton evaluation of collections. Empty returns false, which is the criteria
   * convention layered on top of it; see `criteriaBoolean`. The input is
   * typed as for `evaluate()`.
   */
  test<const Expr extends string, Root extends string = 'opaque'>(
    // Only the expression infers `Expr`; `FhirpathInput` would read the input's `resourceType` back into it.
    input: NoInfer<EngineCallInput<Expr, Root>> | undefined,
    expression: EngineExpression<Expr, Root>,
    options?: EvaluateOptions
  ): boolean
  test(input: unknown, expression: AnyExpression, options?: EvaluateOptions): boolean {
    return criteriaBoolean(this.evaluateTyped(expression, input, options))
  }

  /**
   * The items (or Bundle entry resources) whose criteria hold, by `test()`
   * semantics. An item that is itself a Bundle is one resource. Each item is
   * typed as a single `evaluate()` input; a Bundle's entries are typed only
   * against a declared root.
   */
  filter<
    const Expr extends string,
    Root extends string = 'opaque',
    // An item type parameter constrained by FilterItem costs about 9k API surface instantiations.
    Input extends readonly FilterItem<Expr, Root>[] | FilterBundle<Root> = never,
  >(
    input: Input,
    expression: EngineExpression<Expr, Root>,
    options?: EvaluateOptions
  ): Input extends readonly (infer Item)[] ? Item[] : unknown[]
  filter(
    input: readonly unknown[] | EntriesBundle<unknown>,
    expression: AnyExpression,
    options?: EvaluateOptions
  ): unknown[] {
    const compiled = this.compileCached(expression)
    const merged = this.merged(options)
    return toSubjects(input)
      .map(subject => subject.value)
      .filter(value => criteriaBoolean(compiled.evaluateTyped(value, merged)))
  }

  /**
   * Projects each resource into a flat row. Columns return one optional value
   * unless `collection: true` is set. `%rowIndex` and `%rowTotal` are available
   * in every column. All columns compile before any row is read. A DTO accepts
   * its `DtoInput`: a value carrying the root's `resourceType` and the paths of
   * its required columns. A Bundle is accepted as a whole only by a DTO without
   * required columns, since its entries are checked at runtime and a required
   * path never is; a DTO with one refuses it, and the caller reads the entries
   * with `ofType()` and narrows them.
   */
  project<C extends DtoClass, const Input extends DtoProjectionInput<C>>(
    input: Input,
    dto: C,
    options?: ProjectOptionsFor<Input>
  ): DtoProjection<C, Input>
  project<
    const Input extends readonly unknown[] | BundleLike,
    const Columns extends ProjectionColumns,
    const Options extends object = EmptyFhirpathTypeContext,
  >(
    input: Input,
    columns: Columns,
    options?: Declaring<Options, ProjectOptions>
  ): EngineProjection<Columns, Input, Defaults, Options>[]
  project<
    const Input,
    const Columns extends ProjectionColumns,
    const Options extends object = EmptyFhirpathTypeContext,
  >(input: Input, columns: Columns, options?: Declaring<Options>): EngineProjection<Columns, Input, Defaults, Options>
  project(input: unknown, columns: ProjectionColumns | DtoClass, projectOptions?: ProjectOptions): unknown {
    const { onRowError, ...options } = projectOptions ?? {}
    if (typeof columns === 'function') {
      this.assertProjectable(columns)
      if (onRowError === undefined) {
        // Without a handler, a subject of the wrong type fails the call before any option merges or column plans.
        assertInputMatchesDto(input, columns)
      }
    }
    const rows =
      typeof columns === 'function'
        ? this.projectDto(input, columns, options, onRowError)
        : this.projectColumns(input, columns, options, onRowError)
    return Array.isArray(input) || isBundle(input) ? rows : rows[0]
  }

  /** `project()` with plain columns, planned on every call since the caller owns the record. */
  private projectColumns(
    input: unknown,
    columns: ProjectionColumns,
    options: EvaluateOptions,
    onRowError: ProjectOptions['onRowError']
  ): Record<string, unknown>[] {
    const merged = this.merged(options)
    const planned = planColumns(columns, this.compileCached)
    return projectRows(input, planned, merged, onRowError && { onRowError }).map(values => rowRecord(planned, values))
  }

  /** `project()` with a DTO: its columns plan once per compiler, and each row becomes a class instance. */
  private projectDto(
    input: unknown,
    dto: DtoClass,
    options: EvaluateOptions,
    onRowError: ProjectOptions['onRowError']
  ): unknown[] {
    const { merged, env } = this.dtoOptions(dto, options)
    const definition = dtoDefinition(dto)
    const planned = planFixedColumns(definition.columns, this.compileCached)
    return (
      projectRows(
        input,
        planned,
        merged,
        onRowError && { onRowError, checkSubject: subjectMatchesDto(dto) },
        env,
        definition
      )
        // Materialize each row as a class instance, so the DTO's own methods
        // and getters see the projected values. The instance already holds
        // every column field, so the writes keep its fast property layout.
        .map(values => {
          const row = new dto() as unknown as Record<string, unknown>
          for (let index = 0; index < planned.length; index++) {
            row[(planned[index] as PlannedColumns[number])[0]] = values[index]
          }
          return row
        })
    )
  }

  /**
   * The options a DTO projection evaluates with, `merged(dtoCallOptions(dto,
   * options))`, by one of two routes. A call that passes `functions` or `vars`,
   * or evaluates strictly, takes that merge as it is. Any other call reuses the `functions` and `vars` built for
   * this engine and DTO, and reads its env from `env`, the table the merge
   * would give; `merged.env` is then not read.
   */
  private dtoOptions(
    dto: DtoClass,
    options: EvaluateOptions
  ): { merged: AsyncEvaluateOptions; env?: () => NameTable<TypedValue[]> } {
    const merged: AsyncEvaluateOptions = { ...this.defaults, ...options }
    // Strict evaluation analyzes each column against the merged env record.
    if ('functions' in options || 'vars' in options || merged.strict === true) {
      return { merged: this.mergedForDto(dto, options) }
    }
    const { functions, vars } = this.dtoTables(dto)
    merged.functions = functions
    if (vars !== undefined) {
      merged.vars = vars
    }
    return { merged, env: dtoEnv(dto, options, merged.model) }
  }

  /**
   * `merged(dtoCallOptions(dto, options))`, with the vars in the order they can
   * be bound. No `varTypes` entry types a var of the DTO's own: the merge by name
   * brings the engine's back, so they are dropped after it.
   */
  private mergedForDto(dto: DtoClass, options: EvaluateOptions): AsyncEvaluateOptions {
    const merged = this.merged(dtoCallOptions(dto, options, this.compileCached))
    const { vars } = dtoDefinition(dto)
    if (vars !== undefined && merged.vars !== undefined) {
      merged.vars = orderedVars(merged.vars, vars, merged.functions ?? {}, this.compileCached)
      merged.varTypes = withoutNames(merged.varTypes, vars)
    }
    return merged
  }

  /** The `functions` and `vars` a DTO projects with when the call passes neither, built once per engine and DTO. */
  private dtoTables(dto: DtoClass): DtoTables {
    let byDto = dtoTables.get(this.untyped())
    if (byDto === undefined) {
      byDto = new WeakMap()
      dtoTables.set(this.untyped(), byDto)
    }
    let tables = byDto.get(dto)
    if (tables === undefined) {
      const merged = this.mergedForDto(dto, {})
      tables = {
        functions: snapshotFunctions(merged.functions ?? {}, merged.model),
        vars: dtoDefinition(dto).vars === undefined ? undefined : snapshotRecord(merged.vars ?? {}),
      }
      byDto.set(dto, tables)
    }
    return tables
  }

  /**
   * Evaluates FHIR constraint expressions. Arrays and Bundles add the resource
   * index to each issue. Expression errors become failed issues. This is not full
   * profile validation.
   */
  checkConstraints(
    input: unknown,
    constraints: readonly FhirConstraint[],
    options?: EvaluateOptions
  ): ConstraintCheckResult {
    return evaluateConstraints(input, constraints, this.merged(options), this.compileCached)
  }

  /** A DTO projects on the engine that defined it or one derived from it: its column types came from that engine. */
  private assertProjectable(dto: DtoClass): void {
    if (!this.derivesFrom(dtoDefinition(dto).engine)) {
      throw new FhirPathTypeError(
        `project(): ${dto.name} was defined on another engine; project it with that engine or one derived from it`
      )
    }
  }

  /**
   * Replaces scalar defaults and merges `env`, `envTypes`, `vars`, `varTypes`,
   * and `functions` by name. Per-call entries win. Environment keys are normalized with or without `%`.
   */
  private merged(options?: AsyncEvaluateOptions): AsyncEvaluateOptions {
    if (!options) {
      return this.defaults
    }
    const precompiled = this.precompiled(options)
    const merged = { ...this.defaults, ...precompiled }
    // Copied as the defaults are, so the rows and items of one call share the values it converts.
    if (precompiled.env ?? precompiled.envTypes) {
      merged.env = snapshotEnv(mergeEnvKeys(this.defaults.env, precompiled.env))
      merged.envTypes = snapshotTypes(mergeEnvKeys(this.defaults.envTypes, precompiled.envTypes))
    }
    if (this.defaults.varTypes && precompiled.varTypes) {
      merged.varTypes = mergeEnvKeys(this.defaults.varTypes, precompiled.varTypes)
    }
    if (this.defaults.vars && precompiled.vars) {
      merged.vars = mergeEnvKeys(this.defaults.vars, precompiled.vars)
    }
    if (this.defaults.functions && precompiled.functions) {
      merged.functions = { ...this.defaults.functions, ...precompiled.functions }
    }
    return merged
  }

  /**
   * `vars` expressions and expression-function bodies given as strings parse
   * through this engine's LRU here, once per call at most — so per-row
   * evaluation inside project() never re-parses them.
   */
  private precompiled(options: AsyncEvaluateOptions): AsyncEvaluateOptions {
    const out = { ...options }
    if (options.vars) {
      out.vars = Object.fromEntries(
        Object.entries(options.vars).map(([name, value]) => [
          name,
          typeof value === 'string' ? this.compileCached(value) : value,
        ])
      )
    }
    if (options.functions) {
      out.functions = Object.fromEntries(
        Object.entries(options.functions).map(([name, fn]) => [name, this.precompiledFunction(fn)])
      )
    }
    return out
  }

  /** One entry of `functions`, with any string body parsed — reaching into an overload set for each member. */
  private precompiledFunction(fn: CustomFunction): CustomFunction {
    return 'overloads' in fn
      ? { overloads: fn.overloads.map(overload => this.precompiledBody(overload)) }
      : this.precompiledBody(fn)
  }

  private precompiledBody(fn: SingleCustomFunction): SingleCustomFunction {
    return 'expression' in fn && typeof fn.expression === 'string'
      ? { ...fn, expression: this.compileCached(fn.expression) }
      : fn
  }
}

/** A compiled expression carrying an engine's defaults, so `evaluate(input)` needs nothing else. */
export class BoundExpression<Expr extends string = string, Defaults extends object = EmptyFhirpathTypeContext> {
  readonly expression: CompiledExpression<Expr>
  private readonly engine: FhirPathEngine<Defaults>

  constructor(engine: FhirPathEngine<Defaults>, expression: CompiledExpression<Expr>) {
    this.engine = engine
    this.expression = expression
  }

  get source(): Expr {
    return this.expression.source
  }

  evaluate<T extends keyof R4TypeOf>(
    input: EngineInput<Expr> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T][]
  evaluate<
    const Input extends EngineInput<Expr> | undefined = undefined,
    const Options extends object = EmptyFhirpathTypeContext,
  >(input?: Input, options?: Declaring<Options>): EngineResult<Expr, Input, Defaults, Options>
  evaluate(input?: EngineInput<Expr>, options?: EvaluateOptions): unknown {
    return this.engine.evaluate(this.expression, input, options)
  }

  evaluateTyped(input?: EngineInput<Expr>, options?: EvaluateOptions): TypedValue[] {
    return this.engine.evaluateTyped(this.expression, input, options)
  }

  first<T extends keyof R4TypeOf>(
    input: EngineInput<Expr> | undefined,
    options: TypedEvaluateOptions<T>
  ): R4TypeOf[T] | undefined
  first<
    const Input extends EngineInput<Expr> | undefined = undefined,
    const Options extends object = EmptyFhirpathTypeContext,
  >(input?: Input, options?: Declaring<Options>): EngineResult<Expr, Input, Defaults, Options>[number] | undefined
  first(input?: EngineInput<Expr>, options?: EvaluateOptions): unknown {
    return this.engine.first(this.expression, input, options)
  }

  test(input: EngineInput<Expr> | undefined, options?: EvaluateOptions): boolean {
    return this.engine.test(input, this.expression, options)
  }

  /** The canonical form of the expression. */
  toString(): string {
    return this.expression.toString()
  }
}
