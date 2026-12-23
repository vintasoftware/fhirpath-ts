/**
 * Declares DTO classes without the engine, links each one to the columns the
 * build compiled for it, and projects rows. See `index.ts` for what the entry
 * point stands in for.
 *
 * The checks the engine makes when a class is defined (lineage, registrable
 * shape, rebinding, column placement) ran in the build, on the engine itself.
 */
import { columnShaper, type PathColumn, type RowPosition } from '../api/column-shape.ts'
import { projectInput, type RowReader, type SubjectCheck, subjectCheck } from '../api/rows.ts'
import { builtInConstant } from '../engine/built-in-constants.ts'
import { FhirPathTypeError, type ProjectionRowError } from '../errors.ts'
import { isTypedValue } from '../fhir/element-origin.ts'
import { fitDeclaration, holdsSystemType, type ValueDeclaration } from '../values/declared-value.ts'
import { copyEnv } from '../values/json-numbers.ts'
import { SYSTEM_DECIMAL } from '../values/typed-value.ts'
import { collection, type Items, plain, unsigned } from './helpers.ts'

/** What a compiled column reads besides its focus. */
export interface CompiledContext {
  /** The row's root, as a collection: `%context`, and `%resource` and `%rootResource` when it is a resource. */
  r: readonly unknown[]
  /** The DTO's `vars` for this row, in declaration order. */
  v: Items[]
  /** The projecting call's `env`, as collections. */
  e: Readonly<Record<string, unknown[]>>
  /** `%rowIndex`. */
  i: number
  /** `%rowTotal`. */
  t: number
}

export type CompiledColumn = (focus: Items, context: CompiledContext) => Items

/** What a class's compiled columns close over; the runtime supplies it once per class. */
export interface CompiledLinks {
  /** The class's column env (`DtoDefinition.columnEnv`), as collections. */
  e: Readonly<Record<string, unknown[]>>
  /** The defining engine's functions, as its options gave them. */
  f: Readonly<Record<string, unknown>>
  /** The compiled columns of the DTO registered at this position on the defining engine. */
  d(position: number): Readonly<Record<string, CompiledColumn>>
}

/**
 * Which objects a type takes: `resource` says that each one must state a
 * `resourceType`, and `only` or `except` lists the `resourceType` values the
 * type takes or refuses besides its own name.
 */
export type DeclaredRoot =
  { resource: boolean; only: readonly string[] } | { resource: boolean; except: readonly string[] }

/** A `callerEnv` declaration, with what fits each type it names: the values of a System type, or objects. */
export interface CompiledDeclaration extends ValueDeclaration {
  fits: readonly (string | (DeclaredRoot & { type: string }))[]
}

/** One class's compiled output: what the build appends to the class's module. */
export interface CompiledDto {
  /** Which subjects the class projects. */
  root: DeclaredRoot
  /** The declarations of its `callerEnv` names, inherited ones included. */
  callerEnv?: Readonly<Record<string, CompiledDeclaration>>
  /** The class's vars, inherited ones included, in the order they bind. */
  vars: readonly (readonly [name: string, read: CompiledColumn])[]
  /** Every column of the class, inherited ones included. */
  columns: Readonly<Record<string, CompiledColumn>>
}

interface EngineOptions {
  env?: Record<string, unknown>
  functions?: Record<string, unknown>
  [option: string]: unknown
}

interface DtoOptions {
  base?: DtoClass
  env?: Record<string, unknown>
  vars?: Record<string, unknown>
  callerEnv?: readonly string[] | Record<string, unknown>
  [option: string]: unknown
}

type DtoKind = 'dto' | 'view'
type DtoClass = (new () => object) & { readonly fhirType: string; readonly name: string }
type ColumnSpec = PathColumn | { test: string }

interface Base {
  engine: FhirPathEngine
  kind: DtoKind
  fhirType: string
  /** The class's own env over its base's, with bare names. */
  env: Record<string, unknown>
  /** The names its base's `callerEnv` and its own declare, bare. */
  callerEnv: string[]
}

/** A name without its leading `%`s, as the engine's `bareEnvironmentName` gives it. */
function bareName(name: string): string {
  let start = 0
  while (name.charCodeAt(start) === 37) {
    start++
  }
  return start === 0 ? name : name.slice(start)
}

function bareKeys(record: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, value] of Object.entries(record ?? {})) {
    out[bareName(name)] = value
  }
  return out
}

/**
 * Environment variables a precompiled projection cannot replace per call,
 * besides the built-in constants: the columns were compiled for the projected
 * JSON. A class that declares one in `callerEnv` was compiled for the declared
 * value.
 */
const RESERVED_CALL_ENV: ReadonlySet<string> = new Set(['context', 'resource', 'rootResource'])

/**
 * Env values as the collections `%name` reads. The engine reads a typed value,
 * such as an `evaluateTyped()` result, with its type and ancestry. A compiled
 * column reads JSON only, so a typed value is refused here by name.
 */
function collections(env: Record<string, unknown>, callerEnv?: readonly string[]): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {}
  for (const [name, value] of Object.entries(env)) {
    const bare = bareName(name)
    if (callerEnv?.includes(bare) === false && (RESERVED_CALL_ENV.has(bare) || builtInConstant(bare) !== undefined)) {
      throw new FhirPathTypeError(`The env value %${bare} cannot be overridden on a precompiled class`)
    }
    const items = collection(value)
    if (items.some(isTypedValue)) {
      throw new FhirPathTypeError(
        `The env value %${bare} holds a typed value, which a precompiled class does not read; pass JSON`
      )
    }
    out[bare] = items
  }
  return out
}

const NO_ENV: Readonly<Record<string, unknown[]>> = Object.freeze({})

/** The options each `defineDto()`/`defineView()` base was created with. */
const bases = new WeakMap<object, Base>()
/** The compiled output the build attached to each class. */
const compiled = new WeakMap<object, (links: CompiledLinks) => CompiledDto>()
/** Classes ready to project. */
const plans = new WeakMap<object, Plan>()
/** Each class's linked columns, which a call from another class reads without planning the class. */
const links = new WeakMap<object, CompiledDto>()
/** The markers made so far for each class being read; see `DtoBase.column`. */
const collecting = new Map<object, ColumnMarker[]>()

class ColumnMarker {
  readonly spec: ColumnSpec

  constructor(spec: ColumnSpec) {
    this.spec = spec
  }
}

/** Records a column of the class being read. */
function mark(instance: object, spec: ColumnSpec): ColumnMarker | undefined {
  const found = collecting.get(instance.constructor)
  if (found === undefined) {
    return undefined
  }
  const marker = new ColumnMarker(spec)
  found.push(marker)
  return marker
}

/** The instance side of every DTO and view. */
export class DtoBase {
  get fhirType(): string {
    return (this.constructor as unknown as { readonly fhirType: string }).fhirType
  }

  // Every row constructs the class, and then no class is being read: the common call returns at once.
  protected column(path: string, options?: Record<string, unknown>): unknown {
    return collecting.size === 0 ? undefined : mark(this, { ...options, path } as ColumnSpec)
  }

  protected criteria(test: string): unknown {
    return collecting.size === 0 ? undefined : mark(this, { test })
  }
}

function baseOf(cls: object): Base | undefined {
  for (let current: unknown = cls; typeof current === 'function'; current = Object.getPrototypeOf(current)) {
    const base = bases.get(current)
    if (base !== undefined) {
      return base
    }
  }
  return undefined
}

function createDtoBase(engine: FhirPathEngine, kind: DtoKind, fhirType: string, options: DtoOptions = {}): DtoClass {
  const parent = (options.base ?? DtoBase) as typeof DtoBase
  const base = class extends parent {
    static from(this: DtoClass, input: unknown, options?: ProjectOptions): unknown {
      return project(this, input, options)
    }
  }
  Object.defineProperty(base, 'name', { value: `${fhirType}${kind === 'dto' ? 'Dto' : 'View'}` })
  Object.defineProperty(base, 'fhirType', { value: fhirType, enumerable: true })
  const inherited = options.base === undefined ? undefined : baseOf(options.base)
  const given = options.callerEnv ?? []
  bases.set(base, {
    engine,
    kind,
    fhirType,
    // Copied when the class is defined, as the engine snapshots a DTO's env.
    env: { ...inherited?.env, ...bareKeys(options.env === undefined ? undefined : copyEnv(options.env)) },
    callerEnv: [inherited?.callerEnv ?? [], Array.isArray(given) ? given : Object.keys(given)].flat().map(bareName),
  })
  return base as unknown as DtoClass
}

/** A copy of each function declaration, so a later change to the caller's object does not reach a compiled call. */
function copyFunctions(functions: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {}
  for (const [name, declared] of Object.entries(functions)) {
    const entry = declared as { overloads?: readonly object[] }
    copy[name] =
      entry.overloads === undefined
        ? { ...entry }
        : { ...entry, overloads: entry.overloads.map(overload => ({ ...overload })) }
  }
  return copy
}

/** The engine a precompiled build declares DTOs on. */
export class FhirPathEngine {
  /** The DTO classes registered on this engine and the engines it derives from, in order. */
  readonly dtos: readonly DtoClass[]
  private readonly options: EngineOptions

  constructor(options: EngineOptions = {}, dtos: readonly DtoClass[] = []) {
    // Copied when the engine is constructed, as the engine snapshots its defaults.
    this.options = {
      ...options,
      ...(options.env !== undefined && { env: copyEnv(options.env) }),
      ...(options.functions !== undefined && { functions: copyFunctions(options.functions) }),
    }
    this.dtos = dtos
  }

  register(...dtos: DtoClass[]): FhirPathEngine {
    return new FhirPathEngine(this.options, [...this.dtos, ...dtos])
  }

  defineDto(fhirType: string, options?: DtoOptions): DtoClass {
    return createDtoBase(this, 'dto', fhirType, options)
  }

  defineView(fhirType: string, options?: DtoOptions): DtoClass {
    return createDtoBase(this, 'view', fhirType, options)
  }

  /** The DTO form of the engine's `project()`: the class's `from()`. */
  project(input: unknown, cls: DtoClass, options?: ProjectOptions): unknown {
    if (typeof cls !== 'function' || baseOf(cls) === undefined) {
      throw engineOnly('project() with columns')
    }
    return project(cls, input, options)
  }

  /** The engine's own env and functions, which a compiled column reads through its links. */
  linkValues(): { env: Record<string, unknown>; functions: Record<string, unknown> } {
    return { env: bareKeys(this.options.env), functions: this.options.functions ?? {} }
  }
}

function engineOnly(what: string): FhirPathTypeError {
  return new FhirPathTypeError(
    `${what} needs the engine, which a precompiled module does not have; ` +
      "call it from a module outside the precompile plugin's 'dtos', with its own engine import"
  )
}

// A precompiled engine evaluates nothing. Each engine method that would says so by name.
for (const method of [
  'evaluate',
  'evaluateTyped',
  'evaluateTypedAsync',
  'evaluateXFhirQuery',
  'first',
  'test',
  'filter',
  'checkConstraints',
  'compile',
  'toTyped',
  'toFhirJson',
  'jsonElement',
]) {
  Object.defineProperty(FhirPathEngine.prototype, method, {
    value: () => {
      throw engineOnly(`${method}()`)
    },
  })
}

/**
 * Stands in for the R4 model a DTO module passes to its engine. Compiled
 * columns already hold what the model decided, so nothing reads it.
 */
export const r4Model: object = Object.freeze({})

/** Stands in for the bound R4 engine of `fhirpath-ts/r4`. */
export const r4: FhirPathEngine = new FhirPathEngine({ model: r4Model })

/**
 * Attaches a class's compiled columns. The build appends this call to every
 * module that binds the class, so a second call brings the same columns.
 */
export function defineCompiled(cls: object, build: (links: CompiledLinks) => CompiledDto): void {
  if (baseOf(cls) === undefined) {
    // The class runs on the engine: the module that constructed its engine was not redirected to this runtime.
    throw new FhirPathTypeError(
      `${(cls as DtoClass).name} was precompiled, but its engine was constructed outside the precompiled modules; ` +
        "add the module that calls new FhirPathEngine() to the precompile plugin's 'dtos'"
    )
  }
  compiled.set(cls, build)
}

interface PlannedColumn {
  name: string
  read: CompiledColumn
  /** Absent for a criteria column, whose single Boolean is the value. */
  shape: ((values: unknown[], at: RowPosition) => unknown) | undefined
}

interface Plan {
  cls: DtoClass
  columns: PlannedColumn[]
  vars: CompiledDto['vars']
  check: SubjectCheck
  callerEnv: CompiledDto['callerEnv']
}

/**
 * The class's linked columns, built once. A call to a registered class's
 * column reads only these, so the class's tables are copied at its own first
 * projection (`planOf`), as the engine does.
 */
function linked(cls: DtoClass): CompiledDto {
  const cached = links.get(cls)
  if (cached !== undefined) {
    return cached
  }
  const build = compiled.get(cls)
  if (build === undefined) {
    throw new FhirPathTypeError(
      `${cls.name} has no precompiled columns; export it from a module the precompile plugin's 'dtos' match, or build without the plugin`
    )
  }
  const { engine, env } = baseOf(cls) as Base
  const values = engine.linkValues()
  const built = build({
    e: collections({ ...values.env, ...env }),
    f: values.functions,
    d: position => linked(engine.dtos[position] as DtoClass).columns,
  })
  links.set(cls, built)
  return built
}

function takes(type: string, root: DeclaredRoot, resourceType: string): boolean {
  return (
    resourceType === type || ('only' in root ? root.only.includes(resourceType) : !root.except.includes(resourceType))
  )
}

/** The call's env with each declared value checked, as `declaredItems` checks it on the engine. */
function declaredEnv(
  env: CompiledContext['e'],
  declared: Readonly<Record<string, CompiledDeclaration>>
): CompiledContext['e'] {
  const typed = Object.entries(env).map(([name, items]) => {
    const declaration = Object.hasOwn(declared, name) ? declared[name] : undefined
    if (declaration === undefined) {
      return [name, items]
    }
    const fit = (item: unknown): unknown => {
      const found = declaration.fits.find(type => {
        if (typeof type === 'string') return holdsSystemType(item, type)
        if (typeof item !== 'object') return false
        const { resourceType } = item as { resourceType?: unknown }
        return typeof resourceType === 'string' ? takes(type.type, type, resourceType) : !type.resource
      })
      // The engine holds a decimal as a `Decimal`, which is never negative zero.
      return found === undefined ? undefined : found === SYSTEM_DECIMAL ? unsigned(item) : item
    }
    return [name, fitDeclaration(name, items, declaration, fit)]
  })
  return Object.fromEntries(typed) as CompiledContext['e']
}

function planOf(cls: DtoClass): Plan {
  const cached = plans.get(cls)
  if (cached !== undefined) {
    return cached
  }
  const { root, callerEnv, vars, columns: compiledColumns } = linked(cls)
  // Constructing the class once reads each column's options, as the engine does.
  const found: ColumnMarker[] = []
  collecting.set(cls, found)
  let instance: object
  try {
    instance = new cls()
  } finally {
    collecting.delete(cls)
  }
  const columns: PlannedColumn[] = []
  for (const [name, value] of Object.entries(instance)) {
    if (value instanceof ColumnMarker) {
      const read = compiledColumns[name]
      if (read === undefined) {
        throw new FhirPathTypeError(
          `${cls.name} column '${name}' was not precompiled; rebuild after changing the class`
        )
      }
      columns.push({ name, read, shape: 'test' in value.spec ? undefined : columnShaper(name, value.spec) })
    }
  }
  const check = subjectCheck(cls, root.resource, resourceType => takes(cls.fhirType, root, resourceType))
  const plan: Plan = { cls, columns, vars, check, callerEnv }
  plans.set(cls, plan)
  return plan
}

/** What `from()` reads of the engine's projection options. */
interface ProjectOptions {
  env?: Record<string, unknown>
  onRowError?: (error: ProjectionRowError) => 'skip' | 'stop'
  [option: string]: unknown
}

function assertSupportedOptions(options: ProjectOptions | undefined): void {
  if (options === undefined) {
    return
  }
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && key !== 'env' && key !== 'onRowError') {
      throw new FhirPathTypeError(
        `Option '${key}' needs the engine, which a precompiled class does not support; remove it or build without precompileDtos()`
      )
    }
  }
}

function rowReader(plan: Plan, options: ProjectOptions | undefined): RowReader {
  // As on the engine, an env that does not fit fails the projection, not each row.
  const passed = options?.env === undefined ? NO_ENV : collections(options.env, (baseOf(plan.cls) as Base).callerEnv)
  const env = plan.callerEnv === undefined ? passed : declaredEnv(passed, plan.callerEnv)
  return (subject, at, reading) => {
    const items = collection(subject)
    // The engine types the subject of a decimal DTO as a decimal, which is never negative zero.
    const root = plan.cls.fhirType === 'decimal' ? items.map(unsigned) : items
    const context: CompiledContext = { r: root, v: [], e: env, i: at.index, t: at.total }
    for (const [name, read] of plan.vars) {
      // The engine refuses a var that the call's env names as it binds that var.
      if (env !== NO_ENV && Object.hasOwn(env, name)) {
        throw new FhirPathTypeError(`Cannot override the environment variable %${name} with a var`)
      }
      context.v.push(read(root, context))
    }
    // A class instance, so the DTO's own methods and getters see the projected values.
    const row = new plan.cls() as Record<string, unknown>
    for (const { name, read, shape } of plan.columns) {
      reading.column = name
      const values = plain(read(root, context))
      row[name] = shape === undefined ? values[0] : shape(values, at)
    }
    return row
  }
}

function project(cls: DtoClass, input: unknown, options: ProjectOptions | undefined): unknown {
  assertSupportedOptions(options)
  const plan = planOf(cls)
  return projectInput(input, plan.check, options?.onRowError, () => rowReader(plan, options))
}
