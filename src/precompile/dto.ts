/**
 * Compiles a loaded DTO class into the JavaScript a precompiled build runs
 * instead of the engine (`src/precompiled`). Each var and column is analyzed
 * exactly as `analyzeDto` analyzes it (`forEachDtoExpression`) and translated
 * by `compileExpression`.
 *
 * The output for a class is the source of one function, `links => CompiledDto`.
 * A class that extends a `base` holds only what differs from the base's
 * compiled output, and inherits the rest at runtime.
 */
import {
  analyzeAstStates,
  type AnalyzeOptions,
  type AnalyzerDiagnostic,
  type DeclaredFunction,
  type DeclaredVariable,
  type NodeStates,
  type SingleDeclaredFunction,
} from '../analyzer/analyze.ts'
import { checkDtoExpression, type DtoExpression, forEachDtoExpression } from '../analyzer/analyze-dto.ts'
import { createCachedCompiler, type CustomFunction, type SingleCustomFunction } from '../api/compile.ts'
import { columnFunctionTable, columnOrigin, type DtoClass, type DtoDefinition, dtoDefinition } from '../api/dto.ts'
import { envCollection, normalizeEnvKeys } from '../engine/context.ts'
import type { SourceSpan } from '../errors.ts'
import { functions as builtInFunctions } from '../functions/registry.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode } from '../parser/ast.ts'
import { canonicalFocusType, unsatisfiedInput } from '../values/type-compat.ts'
import {
  SYSTEM_BOOLEAN,
  SYSTEM_DECIMAL,
  SYSTEM_INTEGER,
  SYSTEM_QUANTITY,
  SYSTEM_STRING,
  systemTypeOfName,
  typeLocalName,
} from '../values/typed-value.ts'
import {
  compileCriteria,
  compileExpression,
  type HostCall,
  mayBeDecimal,
  type Unit,
  Unsupported,
  type Value,
} from './expression.ts'

/** The local name a compiled module binds each runtime helper to. */
export const HELPER_PREFIX = '$fp_'

/** One expression the compiler did not translate. */
export interface UnsupportedExpression {
  dto: string
  /** The column field name, `vars.<name>` for a DTO var, or undefined for the class itself. */
  member: string | undefined
  expression: string | undefined
  reason: string
  span: SourceSpan | undefined
}

export interface CompiledClass {
  /** The source of the function `defineCompiled()` takes for this class. */
  code: string
  /** The `fhirpath-ts/precompiled` exports the code calls, each bound as `HELPER_PREFIX + name`. */
  helpers: string[]
  /** The code of every var and column the class has, inherited ones included, by member name. */
  members: ReadonlyMap<string, string>
  /**
   * The columns whose values may hold a kept decimal (see `decimals` in
   * `src/precompiled/helpers.ts`), inherited ones included. A row holds such a
   * column's numbers; a call to it gets the values as it read them.
   */
  kept: ReadonlySet<string>
  /** The columns whose values may hold a `System.Quantity` from `toQuantity()`, unwrapped in rows. */
  quantities: ReadonlySet<string>
  /** How many vars the class has, its base's included. */
  vars: number
  /** The classes that must be compiled too for this one to run: its base and the DTOs its columns call. */
  needs: DtoClass[]
}

export interface ClassResult {
  compiled: CompiledClass | undefined
  unsupported: UnsupportedExpression[]
}

interface Refusal {
  reason: string
  span: SourceSpan | undefined
}

/** One var or column as the checker reads it: its node states, or why it has none. */
type Analyzed = {
  expression: DtoExpression
  /** What the checker says the expression yields. */
  result: { types: string[] | undefined; single: boolean | undefined; ordered: boolean | undefined }
} & ({ ast: AstNode; states: Map<AstNode, NodeStates> } | { ast?: undefined; refusal: Refusal })

/**
 * Analyzes one member with `checkDtoExpression`, the check `analyzeDto` runs.
 * `reporter` names the analysis in a refusal: the checker's, which
 * `fhirpath-check` repeats, or the compiler's own reading of the types JSON
 * values have at run time. That second reading leaves out the declared column
 * type, which describes the checker's types.
 */
function analyzeMember(
  expression: DtoExpression,
  reporter: 'the checker' | 'with the types JSON values have, the checker'
): Analyzed {
  const { column: _column, ...withoutColumn } = expression
  const checked = checkDtoExpression(reporter === 'the checker' ? expression : withoutColumn)
  const error = checked.diagnostics.find(diagnostic => diagnostic.severity === 'error')
  if (checked.ast === undefined) {
    // Only a syntax error leaves no tree; its message stands alone, as the parser's.
    return {
      expression,
      result: checked.result,
      refusal: { reason: (error as AnalyzerDiagnostic).message, span: undefined },
    }
  }
  return error === undefined
    ? { expression, result: checked.result, ast: checked.ast, states: checked.states as Map<AstNode, NodeStates> }
    : {
        expression,
        result: checked.result,
        refusal: { reason: `${reporter} reports: ${error.message}`, span: error.span },
      }
}

/**
 * The System types that the engine gives JSON primitives (`toTypedValue`). A
 * whole number is `System.Integer` and a fractional number is `System.Decimal`,
 * so a declared `decimal` or `System.Decimal` maps to both. Objects with a
 * `resourceType` get that resource type; any other object has no type.
 */
const JSON_SYSTEM_TYPES: ReadonlySet<string> = new Set([SYSTEM_BOOLEAN, SYSTEM_STRING, SYSTEM_INTEGER, SYSTEM_DECIMAL])

/**
 * Maps a declared FHIR primitive or System type on a JSON `callerEnv` (or
 * `envTypes`) variable to the type(s) `toTypedValue` actually produces at
 * runtime. For `callerEnv`, `decimal` / `System.Decimal` widens to
 * `System.Integer | System.Decimal` because whole JSON numbers are Integer.
 */
function jsonRuntimeTypes(
  types: readonly string[],
  model: ModelProvider,
  resources: ReadonlySet<string>,
  widenDecimal: boolean
): string[] {
  const mapped: string[] = []
  for (const raw of types) {
    const type = model.resolveType(raw) ?? raw
    if (resources.has(type)) {
      mapped.push(type)
      continue
    }
    const system = systemTypeOfName(type)
    if (system === SYSTEM_DECIMAL && widenDecimal) {
      mapped.push(SYSTEM_INTEGER, SYSTEM_DECIMAL)
    } else if (system !== undefined && system !== SYSTEM_DECIMAL && JSON_SYSTEM_TYPES.has(system)) {
      mapped.push(system)
    } else {
      mapped.push(type)
    }
  }
  return [...new Set(mapped)]
}

/** The types `%name` has where an expression is analyzed with `options`. */
function externalTypes(name: string, options: AnalyzeOptions): string[] | undefined {
  const span = { start: 0, end: 0, line: 1, column: 1 }
  return analyzeAstStates({ kind: 'external', name, span }, options).result.types
}

/** The names that read the subject the engine projects; a called column reads its caller's. */
const SUBJECT_NAMES: ReadonlySet<string> = new Set(['context', 'resource', 'rootResource'])

/**
 * A type that a value of the static `types` may hold and `fits` refuses, if
 * there is one. Every check that a value fits a declaration, or stays within
 * the types some code was compiled for, asks this one question. A static type
 * stands for itself and its subtypes (`possible`). A value the checker gives
 * no type may hold any type, so the answer is the text that stands for one.
 */
function typeOutside(
  possible: Unit['possible'],
  types: readonly string[] | undefined,
  fits: (type: string) => boolean
): string | undefined {
  return types === undefined ? 'a value of unknown type' : possible(types).find(type => !fits(type))
}

/** The `fits` of a value that must hold only what a value of the static types `covering` may hold. */
function coveredBy(possible: Unit['possible'], covering: readonly string[]): (type: string) => boolean {
  const covered = new Set(possible(covering))
  return type => covered.has(type)
}

/** Whether a function's declared input types take a focus of these types. */
function accepts(model: ModelProvider | undefined, fn: SingleCustomFunction, focus: readonly string[]): boolean {
  return unsatisfiedInput(model, fn.signature?.input?.types, focus) === undefined
}

/**
 * The names a column reads from the context the engine runs it in, directly or
 * through a column it may call. A column another class calls runs in that
 * class's context, and its code was compiled for its own class's.
 */
interface ContextUse {
  /** `context`, `resource`, and `rootResource`, as it reads them. */
  subjects: Set<string>
  /** The caller env names it reads. */
  callerEnv: Set<string>
  /** The names it binds with `defineVariable()`, which the engine refuses where an env value has them. */
  defined: Set<string>
  /** The vars of its DTO it reads, which a called column does not see. */
  vars: Set<string>
  /** The columns it calls; the engine refuses a call to a function that is running. */
  calls: Set<SingleCustomFunction>
}

const BUILTIN_CONSTANTS: Readonly<Record<string, string>> = {
  ucum: 'http://unitsofmeasure.org',
  sct: 'http://snomed.info/sct',
  loinc: 'http://loinc.org',
}

function property(name: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`
}

/** Compiles DTO classes, each once; a class's base and the DTOs its columns call are compiled on the way. */
export class DtoCompiler {
  private readonly results = new Map<DtoClass, ClassResult>()
  private readonly active = new Set<DtoClass>()
  private readonly parseCache = createCachedCompiler(0)
  /** Each class's members as the compiler reads them, once every column is analyzed. */
  private readonly analyses = new Map<DtoClass, ReadonlyMap<string, Analyzed>>()
  /** The classes being analyzed: a column another member calls is analyzed when it is first asked for. */
  private readonly analyzing = new Map<DtoClass, (column: string) => Analyzed | undefined>()
  /** The DTOs whose columns each class calls. */
  private readonly called = new Map<DtoClass, Set<DtoClass>>()

  compile(cls: DtoClass): ClassResult {
    const cached = this.results.get(cls)
    if (cached !== undefined) {
      return cached
    }
    this.active.add(cls)
    let result: ClassResult
    try {
      result = this.compileClass(cls)
    } finally {
      this.active.delete(cls)
    }
    this.results.set(cls, result)
    return result
  }

  private compileClass(cls: DtoClass): ClassResult {
    const definition = dtoDefinition(cls)
    const unsupported: UnsupportedExpression[] = []
    const refuseClass = (reason: string): ClassResult => ({
      compiled: undefined,
      unsupported: [{ dto: cls.name, member: undefined, expression: undefined, reason, span: undefined }],
    })
    const { model } = definition.engine.defaults
    if (model === undefined) {
      return refuseClass('its engine has no model, so its columns have no types to compile from')
    }
    const rootType = model.resolveType(definition.fhirType)
    const resourceType = model.resolveType('Resource')
    const listSubtypes = model.subtypesOf?.bind(model)
    if (rootType === undefined || resourceType === undefined || listSubtypes === undefined) {
      return refuseClass(
        `its model does not give the type hierarchy the subject check reads: ${definition.fhirType}, Resource, and subtypesOf()`
      )
    }
    // The model lists the subtypes of every type it resolves or lists.
    const subtypesOf = (type: string): readonly string[] => listSubtypes(type) as readonly string[]
    // A System type has no subtypes, whatever the model answers for its local name.
    const possible: Unit['possible'] = types =>
      types.flatMap(type => (type.startsWith('System.') ? [type] : [type, ...(listSubtypes(type) ?? [])]))
    if (Object.keys(definition.engine.defaults.vars ?? {}).length > 0) {
      return refuseClass("its engine declares 'vars', which are read against the caller's root")
    }
    const base = definition.base === undefined ? undefined : this.compile(definition.base)
    if (base !== undefined && base.compiled === undefined) {
      return refuseClass(`its base ${(definition.base as DtoClass).name} is not compiled`)
    }
    const varNames = Object.keys(normalizeEnvKeys(definition.vars))
    const helpers = new Set<string>()
    const constants = new Map<string, string>()
    const members = new Map<string, string>()
    const kept = new Set<string>()
    const quantities = new Set<string>()
    const keptVars: boolean[] = []
    const resources = new Set(possible([resourceType]))
    for (const analyzed of this.analyze(cls).values()) {
      const { expression } = analyzed
      const position = expression.member.startsWith('vars.') ? varNames.indexOf(expression.member.slice(5)) : -1
      const { code, refusal, carried } = this.compileMember(cls, definition, model, analyzed, {
        helpers,
        constants,
        boundVars: expression.column === undefined ? position : varNames.length,
        varNames,
        keptVars,
        possible,
        resources,
      })
      if (code === undefined) {
        unsupported.push({ dto: cls.name, member: expression.member, expression: expression.expression, ...refusal })
      } else {
        members.set(expression.member, code)
      }
      if (expression.column === undefined) {
        keptVars[position] = carried
      } else if (!('test' in expression.column)) {
        if (carried) {
          kept.add(expression.member)
        }
        if (analyzed.result.types?.includes(SYSTEM_QUANTITY) === true) {
          quantities.add(expression.member)
        }
      }
    }
    for (const name of varNames) {
      if (!members.has(`vars.${name}`) && !unsupported.some(entry => entry.member === `vars.${name}`)) {
        unsupported.push({
          dto: cls.name,
          member: `vars.${name}`,
          expression: undefined,
          reason: 'a var bound to typed values has no expression to compile',
          span: undefined,
        })
      }
    }
    if (unsupported.length > 0) {
      return { compiled: undefined, unsupported }
    }
    // The runtime puts a class's vars after its base's, so the base's must compile to the same code here.
    const inheritedVars = base?.compiled?.vars ?? 0
    for (const name of varNames.slice(0, inheritedVars)) {
      if (base?.compiled?.members.get(`vars.${name}`) !== members.get(`vars.${name}`)) {
        return refuseClass(`the inherited var '${name}' compiles differently than on its base`)
      }
    }
    const ownVars = varNames.slice(inheritedVars).map(name => members.get(`vars.${name}`) as string)
    const ownColumns = Object.keys(definition.columns).filter(
      name => base?.compiled?.members.get(name) !== members.get(name)
    )
    // A row holds plain JS values: numbers for kept decimals, `{ value, unit }` for System.Quantity.
    const ownRowNames = [...new Set([...kept, ...quantities])].filter(
      name =>
        ownColumns.includes(name) ||
        base?.compiled?.kept.has(name) !== kept.has(name) ||
        base?.compiled?.quantities.has(name) !== quantities.has(name)
    )
    const rowUnwrap = (name: string): string => {
      let expr = `$.s()${property(name)}(a, c)`
      if (quantities.has(name)) {
        helpers.add('plainQuantity')
        expr = `${HELPER_PREFIX}plainQuantity(${expr})`
      }
      if (kept.has(name)) {
        helpers.add('numbers')
        expr = `${HELPER_PREFIX}numbers(${expr})`
      }
      return `(a, c) => ${expr}`
    }
    const declarations = ['E = $.e', 'F = $.f', ...[...constants].map(([source, name]) => `${name} = ${source}`)]
    const parts = [
      `root: ${JSON.stringify(rootOf(definition.resource, subtypesOf(rootType), subtypesOf(resourceType)))}`,
      ...(ownVars.length > 0 ? [`vars: [\n${ownVars.join(',\n')}\n]`] : []),
      `columns: {\n${ownColumns.map(name => `${JSON.stringify(name)}: ${members.get(name)}`).join(',\n')}\n}`,
      ...(ownRowNames.length > 0
        ? [`rows: {\n${ownRowNames.map(name => `${JSON.stringify(name)}: ${rowUnwrap(name)}`).join(',\n')}\n}`]
        : []),
    ]
    return {
      compiled: {
        code: `$ => {\nconst ${declarations.join(', ')};\nreturn {\n${parts.join(',\n')}\n};\n}`,
        helpers: [...helpers].sort(),
        members,
        kept,
        quantities,
        vars: varNames.length,
        needs: [...(definition.base === undefined ? [] : [definition.base]), ...(this.called.get(cls) ?? [])],
      },
      unsupported,
    }
  }

  /**
   * Each var and column of a class as the compiler reads it, in the checker's
   * order. A member the checker refuses keeps the checker's refusal. Every
   * other member is analyzed with the types the engine gives JSON values
   * (`runtimeOptions`), so a type the compiler reads is one the data has.
   * This is the compiler's only reading of a class, for its own code and for
   * every call into it.
   */
  private analyze(cls: DtoClass): ReadonlyMap<string, Analyzed> {
    const done = this.analyses.get(cls)
    if (done !== undefined) {
      return done
    }
    // The checker's reading, only to refuse what it reports.
    const checked = new Map<string, Analyzed>()
    forEachDtoExpression(cls, undefined, expression => {
      const analyzed = analyzeMember(expression, 'the checker')
      checked.set(expression.member, analyzed)
      return analyzed.result
    })
    const definition = dtoDefinition(cls)
    const read = (expression: DtoExpression): Analyzed => {
      const checker = checked.get(expression.member) as Analyzed
      return checker.ast === undefined
        ? checker
        : analyzeMember(
            { ...expression, options: this.runtimeOptions(definition, expression.options, checker.states) },
            'with the types JSON values have, the checker'
          )
    }
    const vars = new Map<string, Analyzed>()
    const columns = new Map<string, DtoExpression>()
    const results = new Map<string, Analyzed>()
    const running = new Set<string>()
    // A column is analyzed when a member that calls it first asks for its
    // result; a call cycle, which the engine refuses, reads no result.
    const column = (name: string): Analyzed | undefined => {
      const found = results.get(name)
      const expression = columns.get(name)
      if (found !== undefined || expression === undefined || running.has(name)) {
        return found
      }
      running.add(name)
      const analyzed = read(expression)
      running.delete(name)
      results.set(name, analyzed)
      return analyzed
    }
    this.analyzing.set(cls, column)
    try {
      forEachDtoExpression(cls, undefined, expression => {
        if (expression.column !== undefined) {
          columns.set(expression.member, expression)
          // Nothing reads a column's result here: only a var's types the later members.
          return { types: undefined, single: undefined, ordered: undefined }
        }
        const analyzed = read(expression)
        vars.set(expression.member, analyzed)
        return analyzed.result
      })
      const members = new Map(vars)
      for (const name of columns.keys()) {
        members.set(name, column(name) as Analyzed)
      }
      this.analyses.set(cls, members)
      return members
    } finally {
      this.analyzing.delete(cls)
    }
  }

  /** A column as the compiler reads it, also while its class is being analyzed. */
  private analyzedColumn(origin: { dto: DtoClass; column: string }): Analyzed | undefined {
    const column = this.analyzing.get(origin.dto)
    return column === undefined ? this.analyze(origin.dto).get(origin.column) : column(origin.column)
  }

  /**
   * An expression's analysis options with the types JSON values have at run
   * time: a `callerEnv` or `envTypes` primitive declaration becomes the System
   * type `toTypedValue` gives its JSON value (`FHIR.string` is a
   * `System.String`), and a DTO column the expression calls yields what its
   * body yields, not its `type` or `enum` option. Only the functions the
   * checker saw called (`states`) are rewritten, so a column's analysis asks
   * for the columns it calls and no others.
   */
  private runtimeOptions(
    definition: DtoDefinition,
    options: AnalyzeOptions,
    states: ReadonlyMap<AstNode, NodeStates>
  ): AnalyzeOptions {
    const { model } = options
    const callerNames = new Set(definition.callerEnvNames)
    const declaredEnvNames = new Set(Object.keys(normalizeEnvKeys(definition.engine.defaults.envTypes)))
    let variables = options.variables
    if (variables !== undefined && model !== undefined) {
      const resourceType = model.resolveType('Resource')
      const resources = new Set(
        resourceType === undefined ? [] : [resourceType, ...(model.subtypesOf?.(resourceType) ?? [])]
      )
      const next: Record<string, DeclaredVariable> = {}
      for (const [name, variable] of Object.entries(variables)) {
        next[name] =
          variable.types !== undefined && (callerNames.has(name) || declaredEnvNames.has(name))
            ? { ...variable, types: jsonRuntimeTypes(variable.types, model, resources, callerNames.has(name)) }
            : variable
      }
      variables = next
    }
    let functions = options.functions
    if (functions !== undefined) {
      const next: Record<string, DeclaredFunction> = { ...functions }
      for (const node of states.keys()) {
        if (node.kind !== 'call') {
          continue
        }
        const name = node.name
        const entry = functions[name]
        if (entry !== undefined) {
          next[name] =
            'overloads' in entry
              ? { overloads: entry.overloads.map(candidate => this.runtimeFunction(candidate)) }
              : this.runtimeFunction(entry)
        }
      }
      functions = next
    }
    return { ...options, ...(variables !== undefined && { variables }), ...(functions !== undefined && { functions }) }
  }

  private runtimeFunction<T extends SingleDeclaredFunction>(candidate: T): T {
    const origin = columnOrigin(candidate)
    if (origin === undefined || candidate.criteria === true || candidate.signature?.result === undefined) {
      return candidate
    }
    const yielded = this.analyzedColumn(origin)?.result.types
    if (yielded === undefined) {
      return candidate
    }
    return {
      ...candidate,
      signature: {
        ...candidate.signature,
        result: { ...candidate.signature.result, types: yielded },
      },
    }
  }

  private compileMember(
    cls: DtoClass,
    definition: DtoDefinition,
    model: ModelProvider,
    analyzed: Analyzed,
    shared: {
      helpers: Set<string>
      constants: Map<string, string>
      boundVars: number
      varNames: string[]
      /** By var position: whether the var may hold a kept decimal. */
      keptVars: readonly boolean[]
      possible: Unit['possible']
      /** The model's resource types. */
      resources: ReadonlySet<string>
    }
  ): {
    code?: string
    refusal: Refusal
    /** Whether the member's values may hold a kept decimal. */
    carried: boolean
  } {
    if (analyzed.ast === undefined) {
      return { refusal: analyzed.refusal, carried: false }
    }
    const { ast, states, expression, result } = analyzed
    const declared: string[] = []
    let locals = 0
    // A column called on decimals gets them as its caller read them.
    let carried = mayBeDecimal(shared.possible, states.get(ast)?.input.types)
    const unit: Unit = {
      model,
      possible: shared.possible,
      states,
      helper: name => {
        shared.helpers.add(name)
        return HELPER_PREFIX + name
      },
      local: prefix => `${prefix}${++locals}`,
      declare: name => {
        declared.push(name)
      },
      constant: source => {
        let name = shared.constants.get(source)
        if (name === undefined) {
          name = `K${shared.constants.size + 1}`
          shared.constants.set(source, name)
        }
        return name
      },
      external: (node, types) => this.external(definition, node, types, shared, unit),
      host: (node, call) => this.host(cls, definition, model, node, call, shared.possible, analyzed),
      carried: () => carried,
      carry: () => {
        carried = true
      },
    }
    try {
      const column = expression.column
      const body =
        column !== undefined && 'test' in column ? compileCriteria(ast, unit, 'a') : compileExpression(ast, unit, 'a')
      const code =
        declared.length === 0 ? `(a, c) => ${body}` : `(a, c) => {\nlet ${declared.join(', ')};\nreturn ${body};\n}`
      const kept = carried && mayBeDecimal(shared.possible, result.types)
      return { code, refusal: { reason: '', span: undefined }, carried: kept }
    } catch (error) {
      /* v8 ignore next 3 -- the compiler throws nothing else */
      if (!(error instanceof Unsupported)) {
        throw error
      }
      const reason = `the compiler does not translate ${error.message}`
      return { refusal: { reason, span: error.span }, carried: false }
    }
  }

  /** `%name`, in the order the runtime resolves it: vars, row variables, the column env, the caller's env, built-ins. */
  private external(
    definition: DtoDefinition,
    { name, span }: AstNode & { kind: 'external' },
    types: readonly string[] | undefined,
    shared: {
      boundVars: number
      varNames: string[]
      keptVars: readonly boolean[]
      possible: Unit['possible']
      resources: ReadonlySet<string>
    },
    unit: Unit
  ): Value {
    const position = shared.varNames.indexOf(name)
    if (position !== -1 && position < shared.boundVars) {
      if (shared.keptVars[position] === true) {
        unit.carry()
      }
      return { items: `c.v[${position}]` }
    }
    if (name === 'rowIndex') {
      return { one: 'c.i' }
    }
    if (name === 'rowTotal') {
      return { one: 'c.t' }
    }
    // The checker types an env name from its declaration when it has one, and
    // the engine types the value itself (`toTypedValue`), so a declaration
    // holds only where the two agree.
    if (definition.columnEnv !== undefined && Object.hasOwn(definition.columnEnv, name)) {
      if (types !== undefined) {
        // The value is at hand, so each item is read for the type it has.
        const fits = coveredBy(shared.possible, types)
        const held = envCollection(name, definition.columnEnv[name]).find(item => !fits(item.type))
        if (held !== undefined) {
          throw new Unsupported(
            `%${name}, declared as ${types.join(' | ')}, which holds a value of type ${held.type}`,
            span
          )
        }
      }
      return { items: `E${property(name)}` }
    }
    if (definition.callerEnvNames.includes(name)) {
      // The build does not see a caller's value, only its declaration.
      const declared = types?.find(type => !JSON_SYSTEM_TYPES.has(type) && !shared.resources.has(type))
      if (declared !== undefined) {
        throw new Unsupported(`%${name}, declared as ${declared}, a type the engine does not give a JSON value`, span)
      }
      return { items: `${unit.helper('callerEnv')}(c.e, ${JSON.stringify(name)})` }
    }
    if (name === 'context' || name === 'resource' || name === 'rootResource') {
      return { items: 'c.r' }
    }
    const constant = BUILTIN_CONSTANTS[name]
    if (constant !== undefined) {
      return { one: JSON.stringify(constant) }
    }
    if (name.startsWith('vs-')) {
      return { one: JSON.stringify(`http://hl7.org/fhir/ValueSet/${name.slice(3)}`) }
    }
    if (name.startsWith('ext-')) {
      return { one: JSON.stringify(`http://hl7.org/fhir/StructureDefinition/${name.slice(4)}`) }
    }
    throw new Unsupported(`%${name}, which the class does not bind`, span)
  }

  /** The declaration a host call runs, chosen from the focus types as the runtime chooses from the focus. */
  private host(
    cls: DtoClass,
    definition: DtoDefinition,
    model: ModelProvider,
    node: AstNode & { kind: 'call' },
    states: NodeStates,
    possible: Unit['possible'],
    /** The member the call is in. */
    current: Analyzed
  ): HostCall {
    const focus = states.input.types
    const table = columnFunctionTable(cls, this.parseCache)
    const entry: CustomFunction | undefined = table[node.name]
    /* v8 ignore next 3 -- the checker reports a function the engine does not declare */
    if (entry === undefined) {
      throw new Unsupported(`the function '${node.name}', which the class's engine does not declare`, node.span)
    }
    const candidates: readonly SingleCustomFunction[] = 'overloads' in entry ? entry.overloads : [entry]
    let chosen = 0
    if (candidates.length > 1) {
      const fitting = candidates.filter(candidate => accepts(model, candidate, focus ?? []))
      if (fitting.length !== 1 || focus === undefined || focus.length === 0) {
        throw new Unsupported(`'${node.name}()' on a focus that does not select one of its declarations`, node.span)
      }
      chosen = candidates.indexOf(fitting[0] as SingleCustomFunction)
    }
    const isNative = (candidate: SingleCustomFunction): boolean => 'fn' in candidate && candidate.fn !== undefined
    const declaration = candidates[chosen] as SingleCustomFunction
    const declared = declaration.signature?.input?.types
    if (declared !== undefined) {
      // The engine reads the types of the items and throws when none fits the
      // declaration, so the call compiles only when every type an item may have fits.
      if (typeOutside(possible, focus, type => accepts(model, declaration, [type])) !== undefined) {
        throw new Unsupported(
          `'${node.name}()' on a focus that may hold a type other than ${declared.join(' | ')}; narrow it with ofType()`,
          node.span
        )
      }
      // A column's body is compiled for its root type and the subtypes of it.
      // The engine also runs it on another type of the same kind, such as a
      // `string` column on a `uri` or an `integer` column on a decimal, where
      // the compiled body would answer for the wrong type.
      if (!isNative(declaration)) {
        const roots = declared.map(type => canonicalFocusType(model, type)).filter(type => type !== undefined)
        const outside = typeOutside(possible, focus, coveredBy(possible, roots))
        if (outside !== undefined) {
          throw new Unsupported(
            `'${node.name}()' on ${outside}, which the column's root ${declared.join(' | ')} does not cover`,
            node.span
          )
        }
      }
    }
    // The checker types the call from the declaration the focus selects: from
    // its `type` or `enum` option when it has one, else from its body. The
    // engine returns what the body it runs yields, and an empty focus runs the
    // name's first declaration, so the call's types must cover each of those.
    const typed = states.result.types
    const reference = (index: number): HostCall => {
      const candidate = candidates[index] as SingleCustomFunction
      if (isNative(candidate)) {
        return { kind: 'native', fn: `F${property(node.name)}${'overloads' in entry ? `.overloads[${index}]` : ''}.fn` }
      }
      const origin = columnOrigin(candidate)
      if (origin === undefined) {
        throw new Unsupported(`'${node.name}()', an expression-defined function that is not a DTO column`, node.span)
      }
      if (typed !== undefined && (index !== chosen || candidate.signature?.result !== undefined)) {
        // A criteria yields the Boolean the engine makes of its body.
        const yielded = candidate.criteria === true ? [SYSTEM_BOOLEAN] : this.analyzedColumn(origin)?.result.types
        const outside = typeOutside(possible, yielded, coveredBy(possible, typed))
        if (outside !== undefined) {
          throw new Unsupported(
            index === chosen
              ? `'${node.name}()', a column declared as ${typed.join(' | ')} whose expression yields ${outside}`
              : `'${node.name}()' as ${typed.join(' | ')}: an empty focus runs the name's first declaration, which yields ${outside}`,
            node.span
          )
        }
      }
      const use = this.contextUse(origin)
      // The engine keeps the functions that are running, and throws at a call
      // to one of them; compiled code would recurse.
      if (use.calls.has(candidate)) {
        throw new Unsupported(
          `'${node.name}()', a column that calls '${node.name}()' again, directly or through another column; the engine refuses a function that calls itself`,
          node.span
        )
      }
      // The engine runs a called column with no variables, where compiled code would read the projection's.
      const [read] = use.vars
      if (read !== undefined) {
        throw new Unsupported(
          `'${node.name}()', a column that reads %${read}, a var its DTO binds only when it projects`,
          node.span
        )
      }
      if (origin.dto === cls) {
        return { kind: 'column', fn: `$.s()${property(origin.column)}` }
      }
      const registered = definition.engine.dtos.indexOf(origin.dto)
      /* v8 ignore next 3 -- the table holds the class's own columns and those of its engine's registered DTOs */
      if (registered === -1) {
        throw new Unsupported(`'${node.name}()', a column of a DTO its engine did not register`, node.span)
      }
      if (!this.active.has(origin.dto) && this.compile(origin.dto).compiled === undefined) {
        throw new Unsupported(`'${node.name}()', a column of ${origin.dto.name}, which is not compiled`, node.span)
      }
      const context = this.contextOutside(definition, possible, current.expression.options, origin, use)
      if (context !== undefined) {
        throw new Unsupported(`'${node.name}()', ${context}`, node.span)
      }
      const called = this.called.get(cls) ?? new Set()
      this.called.set(cls, called.add(origin.dto))
      return { kind: 'column', fn: `$.d(${registered})${property(origin.column)}` }
    }
    const call = reference(chosen)
    if (chosen === 0) {
      return call
    }
    // An empty focus has no type to select by, so the runtime takes the first declaration.
    const first = reference(0)
    // An engine's native functions come before the columns its DTOs register, so only a column can follow a native one.
    if (first.kind !== call.kind) {
      throw new Unsupported(`'${node.name}()', whose first declaration is a native function of another type`, node.span)
    }
    return { ...call, onEmpty: first.fn }
  }

  /**
   * Why another class's column, called from a member read with `options`,
   * would run in a context its code was not compiled for, if it would. The
   * engine runs the column with the caller's `%context`, `%resource`,
   * `%rootResource`, and env (`docs/api.md#dtos`).
   */
  private contextOutside(
    definition: DtoDefinition,
    possible: Unit['possible'],
    options: AnalyzeOptions,
    origin: { dto: DtoClass; column: string },
    use: ContextUse
  ): string | undefined {
    const own = (this.analyzedColumn(origin) as Analyzed).expression.options
    for (const name of [...use.subjects, ...use.callerEnv]) {
      if (use.callerEnv.has(name) && !definition.callerEnvNames.includes(name)) {
        return `a column that reads %${name} from its caller's env, which this class does not take from its caller`
      }
      // A column calls another class's column only where its types cover that
      // column's, so the types it was compiled for cover the columns it calls.
      const compiled = externalTypes(name, own)
      if (compiled !== undefined) {
        const outside = typeOutside(possible, externalTypes(name, options), coveredBy(possible, compiled))
        if (outside !== undefined) {
          return `a column compiled for %${name} as ${compiled.join(' | ')}, which here may hold ${outside}`
        }
      }
    }
    const bound = [...use.defined].find(name => Object.hasOwn(definition.columnEnv ?? {}, name))
    return bound === undefined
      ? undefined
      : `a column that binds %${bound} with defineVariable(), a name this class's env binds`
  }

  /** What a column reads from its context and the columns it calls, through every column it may call. */
  private contextUse(origin: { dto: DtoClass; column: string }): ContextUse {
    const use: ContextUse = {
      subjects: new Set(),
      callerEnv: new Set(),
      defined: new Set(),
      vars: new Set(),
      calls: new Set(),
    }
    const seen = new Set<Analyzed>()
    const visit = (dto: DtoClass, column: string): void => {
      const analyzed = this.analyzedColumn({ dto, column })
      if (analyzed?.ast === undefined || seen.has(analyzed)) {
        return
      }
      seen.add(analyzed)
      const definition = dtoDefinition(dto)
      const varNames = Object.keys(normalizeEnvKeys(definition.vars))
      const table = columnFunctionTable(dto, this.parseCache)
      // The checker records every node of an expression it reports no error for.
      for (const [node, states] of analyzed.states) {
        if (node.kind === 'external' && varNames.includes(node.name)) {
          use.vars.add(node.name)
        } else if (node.kind === 'external' && SUBJECT_NAMES.has(node.name)) {
          use.subjects.add(node.name)
        } else if (node.kind === 'external' && definition.callerEnvNames.includes(node.name)) {
          use.callerEnv.add(node.name)
        } else if (node.kind === 'call' && node.name === 'defineVariable') {
          const [name] = node.args
          if (name?.kind === 'string') {
            use.defined.add(name.value)
          }
        } else if (node.kind === 'call' && !builtInFunctions.has(node.name)) {
          // The declarations the focus may select, and the first, which an empty focus runs.
          const entry = table[node.name]
          const focus = states.input.types
          const candidates = entry === undefined ? [] : 'overloads' in entry ? entry.overloads : [entry]
          for (const [index, candidate] of candidates.entries()) {
            const called = columnOrigin(candidate)
            const runs =
              index === 0 || focus === undefined || accepts(definition.engine.defaults.model, candidate, focus)
            if (called !== undefined && runs) {
              use.calls.add(candidate)
              visit(called.dto, called.column)
            }
          }
        }
      }
    }
    visit(origin.dto, origin.column)
    return use
  }
}

/**
 * Which subjects a class projects, as the runtime's subject check reads it (see
 * `CompiledDto.root`): the subtypes of its type, or the resources that are not
 * one, whichever list is shorter.
 */
function rootOf(
  resource: boolean,
  subtypes: readonly string[],
  resources: readonly string[]
): { resource: boolean; only: string[] } | { resource: boolean; except: string[] } {
  const accepted = new Set(subtypes)
  const except = resources.filter(type => !accepted.has(type)).map(typeLocalName)
  return subtypes.length > 0 && except.length <= subtypes.length
    ? { resource, except }
    : { resource, only: subtypes.map(typeLocalName) }
}
