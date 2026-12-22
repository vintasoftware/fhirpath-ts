/**
 * Shared expression-site rules for the TypeScript and ESTree walkers. This file
 * owns call names, argument shapes, receiver checks, and site context. Walkers
 * provide AST access only. It must not import TypeScript or ESLint at runtime.
 */
import {
  type ColumnFunctionSignature,
  columnSignature,
  type ColumnTypeClaim,
  criteriaSignature,
} from '../api/column-signature.ts'
import { bareEnvironmentName } from '../engine/context.ts'
import { valueKindOfTypeName } from '../values/type-compat.ts'
import { type AnalyzerVariable, PROJECT_ROW_VARIABLES } from './declarations.ts'
import type { SourceVariablePlan } from './source-options.ts'

/**
 * The interface a call's options argument follows. `EvaluateOptions` binds
 * env and vars over the engine's defaults, and its vars expressions run, so
 * they are checked. `AnalyzeOptions` declares env, vars, and `variables` on
 * their own; the analyzer does not report its vars expressions' diagnostics.
 */
export type OptionsType = 'EvaluateOptions' | 'AnalyzeOptions'

/** The supported expression argument shapes: one string, columns, constraints, or DTO variables. */
export type CallSiteShape = 'expression' | 'columns' | 'constraints' | 'dto-vars'

export interface CallSitePolicy {
  /** Which argument holds the expression(s): 0 for expression-first calls, 1 for subject-first helpers. */
  argIndex: number
  shape: CallSiteShape
  /**
   * Required receiver evidence. `any` accepts bare or member calls unless a
   * foreign import owns the name. `engine` requires a package import or local
   * `FhirPathEngine`. `import` requires the called name to come from this package.
   * `dto-field` requires a `this.<name>(...)` call that is the whole initializer
   * of a public instance field of a DTO class (see `dtoClassesOf`). `dto-base`
   * requires an `<engine>.defineDto(...)`/`defineView(...)` call whose receiver
   * is not another package's import (see `isDtoBaseReceiver`).
   */
  receiver: 'any' | 'engine' | 'import' | 'dto-field' | 'dto-base'
  /**
   * The argument that names the type the expression runs against, when the call
   * takes one: `fhirpath('status', 'MedicationRequest')` declares it at index 1,
   * `fp.defineView('Condition', { vars })` at index 0. A site with a declared root is
   * analyzed against it, which is the only way a walker can check a relative
   * expression — see `analyzeSite`.
   */
  rootArg?: number
  /**
   * The root is this property of the object literal at `rootArg`:
   * `analyzeExpression(expr, { inputType: 'Patient' })`.
   */
  rootProperty?: string
  /**
   * The root comes from the enclosing DTO class: its own
   * `extends fp.defineDto('Condition')` clause, or a base class in the same file.
   * A class whose fhirType the source cannot name (a root-generic factory) is
   * analyzed without an input type.
   */
  rootFromClass?: true
  /**
   * The argument the expressions run against: `fp.first(expr, condition)` at
   * index 1, `fp.test(condition, expr)` at index 0. A walker that knows that
   * argument's type passes it as `InputTypeEvidence`, and `inputRoot` decides
   * whether it fixes the root.
   */
  inputArg?: number
  /**
   * The call runs its expressions on each item of an array input (`filter`,
   * `project`, `checkConstraints`). Without it, an array is the root collection
   * itself, which no single input type describes.
   */
  inputEach?: true
  /** The options argument whose inline declarations are visible to the expression (see `OptionsType`). */
  options?: { arg: number; type: OptionsType }
  /** The call supplies projection-only `%rowIndex` and `%rowTotal`. */
  rowVariables?: true
  /**
   * A DTO member site. Its `%variables` are never judged — they come from the
   * DTO's own `vars`/`env`, from a base class, or from the projecting call, none
   * of which a source walker can see in full — and an unresolved function is
   * reported only when it misspells a column of the same file. `analyzeDto`
   * checks all of it properly.
   */
  dto?: true
  /** Declares a zero-argument function named after the field it initializes. */
  declaresField?: 'column' | 'criteria'
}

/**
 * `analyzeExpression(expr, options)` and `analyzeExpressionDetailed`: the root is
 * the `inputType` option, and the options declare variables as an engine call's
 * do, plus `variables`. A vars expression's own diagnostics are not reported.
 */
const ANALYZER_CALL: CallSitePolicy = {
  argIndex: 0,
  shape: 'expression',
  receiver: 'any',
  rootArg: 1,
  rootProperty: 'inputType',
  options: { arg: 1, type: 'AnalyzeOptions' },
}

/** Call names that take FHIRPath expressions, and where/how/on-what they take them. */
export const CALL_SITES: ReadonlyMap<string, CallSitePolicy> = new Map([
  // Expression-first: the low-level API and the evaluate family of FhirPathEngine.
  // `fhirpath`/`compile` take the type the expression runs against as their
  // second argument, which is what makes an expression held in a `const` — and
  // evaluated somewhere else entirely — checkable.
  ['fhirpath', { argIndex: 0, shape: 'expression', receiver: 'any', rootArg: 1 }],
  ['compile', { argIndex: 0, shape: 'expression', receiver: 'any', rootArg: 1 }],
  [
    'evaluateAsync',
    { argIndex: 0, shape: 'expression', receiver: 'any', inputArg: 1, options: { arg: 2, type: 'EvaluateOptions' } },
  ],
  [
    'evaluate',
    { argIndex: 0, shape: 'expression', receiver: 'any', inputArg: 1, options: { arg: 2, type: 'EvaluateOptions' } },
  ],
  [
    'evaluateTyped',
    { argIndex: 0, shape: 'expression', receiver: 'any', inputArg: 1, options: { arg: 2, type: 'EvaluateOptions' } },
  ],
  [
    'first',
    { argIndex: 0, shape: 'expression', receiver: 'engine', inputArg: 1, options: { arg: 2, type: 'EvaluateOptions' } },
  ],
  ['analyzeExpression', ANALYZER_CALL],
  ['analyzeExpressionDetailed', ANALYZER_CALL],
  // `new CompiledExpression(expr, type)` builds what compile() returns.
  ['CompiledExpression', { argIndex: 0, shape: 'expression', receiver: 'import', rootArg: 1 }],
  // Subject-first FhirPathEngine helpers: the expression(s) come second.
  [
    'test',
    { argIndex: 1, shape: 'expression', receiver: 'engine', inputArg: 0, options: { arg: 2, type: 'EvaluateOptions' } },
  ],
  [
    'filter',
    {
      argIndex: 1,
      shape: 'expression',
      receiver: 'engine',
      inputArg: 0,
      inputEach: true,
      options: { arg: 2, type: 'EvaluateOptions' },
    },
  ],
  [
    'project',
    {
      argIndex: 1,
      shape: 'columns',
      receiver: 'engine',
      inputArg: 0,
      inputEach: true,
      options: { arg: 2, type: 'EvaluateOptions' },
      rowVariables: true,
    },
  ],
  [
    'checkConstraints',
    {
      argIndex: 1,
      shape: 'constraints',
      receiver: 'any',
      inputArg: 0,
      inputEach: true,
      options: { arg: 2, type: 'EvaluateOptions' },
    },
  ],
  // DTO declarations: the expression of a `name = this.column(...)` field, and
  // the `vars` a DTO binds per row.
  [
    'column',
    {
      argIndex: 0,
      shape: 'expression',
      receiver: 'dto-field',
      rootFromClass: true,
      dto: true,
      declaresField: 'column',
    },
  ],
  [
    'criteria',
    {
      argIndex: 0,
      shape: 'expression',
      receiver: 'dto-field',
      rootFromClass: true,
      dto: true,
      declaresField: 'criteria',
    },
  ],
  ['defineDto', { argIndex: 1, shape: 'dto-vars', receiver: 'dto-base', rootArg: 0, dto: true }],
  ['defineView', { argIndex: 1, shape: 'dto-vars', receiver: 'dto-base', rootArg: 0, dto: true }],
])

/** The engine methods whose result a DTO or view class extends; the first argument fixes its fhirType. */
export const DTO_BASE_NAMES: ReadonlySet<string> = new Set(['defineDto', 'defineView'])

/** The engine method that returns a derived engine with DTOs registered. */
export const REGISTER_NAME = 'register'

/** The tag name whose no-substitution template holds a FHIRPath expression. */
export const TAG_NAME = 'fhirpath'

/** Imports from this package (any subpath) are the real FHIRPath API, never foreign. */
export const PACKAGE_PREFIX = 'fhirpath-ts'

/** The engine class name: `new FhirPathEngine(...)` locals are trusted bindings. */
export const ENGINE_CLASS_NAME = 'FhirPathEngine'

/**
 * Name bindings a walker collects from a source file before extracting sites.
 * Files without imports (scripts, snippets) have all sets empty: `receiver: 'any'`
 * names are then always checked, `receiver: 'engine'` names only via a
 * `new FhirPathEngine(...)` local.
 */
export interface SourceBindings {
  /**
   * Local names bound by imports from modules other than this package
   * (`compile` from handlebars is not a FHIRPath entry point).
   */
  foreign: ReadonlySet<string>
  /** Package imports and locals created with `new FhirPathEngine()` or derived by `register()`. */
  trusted: ReadonlySet<string>
  /**
   * Names imported from relative paths, whether or not `localImports` trusts
   * them. A project's own engine usually arrives this way in a view module.
   */
  relative?: ReadonlySet<string>
  /**
   * Trusted names also declared for another purpose. Trust is file-wide, so a
   * rebound name is skipped to prevent false positives in another scope.
   */
  rebound: ReadonlySet<string>
}

/** Receiver facts a walker proves from the AST or, with a compiler, from types. */
export interface ReceiverEvidence {
  /** The receiver resolves to this package's FhirPathEngine declaration. */
  engine?: true
  /** The call is `this.<name>(...)`, the whole initializer of a public field of a DTO class. */
  dtoField?: true
  /**
   * The called method is declared only by another package (`page.evaluate`
   * from a browser driver, `document.evaluate` from the DOM library), so the
   * call is not this API whatever its receiver's name.
   */
  foreignMethod?: true
}

/**
 * Whether a call site should be checked, given its policy and the file's
 * bindings. `receiverRoot` is the leftmost identifier of a member-expression
 * callee (`Handlebars` in `Handlebars.compile(...)`, `db` in
 * `db.clients.first(...)`), or undefined for a bare-identifier callee or a
 * non-identifier root (`this`, a call result).
 */
export function isCheckedCall(
  policy: CallSitePolicy,
  calleeName: string,
  receiverRoot: string | undefined,
  bindings: SourceBindings,
  evidence: ReceiverEvidence = {}
): boolean {
  if (policy.receiver === 'dto-field') {
    return evidence.dtoField === true
  }
  if (policy.receiver === 'dto-base') {
    return isDtoBaseReceiver(receiverRoot, bindings)
  }
  if (policy.receiver === 'import') {
    return receiverRoot === undefined && bindings.trusted.has(calleeName) && !bindings.rebound.has(calleeName)
  }
  if (evidence.engine === true) {
    return true
  }
  if (evidence.foreignMethod === true) {
    return false
  }
  if (policy.receiver === 'engine') {
    return receiverRoot !== undefined && bindings.trusted.has(receiverRoot) && !bindings.rebound.has(receiverRoot)
  }
  return !bindings.foreign.has(receiverRoot ?? calleeName)
}

/**
 * Whether `<receiver>.defineDto(...)`/`defineView(...)` is this package's engine
 * method. The engine is usually the project's own, imported from a relative
 * path or built in the same file, so only another package's import rules it out.
 */
export function isDtoBaseReceiver(receiverRoot: string | undefined, bindings: SourceBindings): boolean {
  return (
    receiverRoot !== undefined && (!bindings.foreign.has(receiverRoot) || bindings.relative?.has(receiverRoot) === true)
  )
}

/** Whether `const name = <receiver>.register(...)` derives an engine from a trusted one. */
export function derivesEngine(methodName: string, receiverRoot: string | undefined, bindings: SourceBindings): boolean {
  return (
    methodName === REGISTER_NAME &&
    receiverRoot !== undefined &&
    bindings.trusted.has(receiverRoot) &&
    !bindings.rebound.has(receiverRoot)
  )
}

/** Checks a `fhirpath` tag unless its bare name or namespace comes from another package. */
export function isCheckedTag(receiverRoot: string | undefined, bindings: SourceBindings): boolean {
  return !bindings.foreign.has(receiverRoot ?? TAG_NAME)
}

/**
 * Whether `new className(...)` yields a trusted binding: any class imported from
 * this package counts, and the bare `FhirPathEngine` name also counts in files
 * whose imports don't claim it — so import-less snippets stay checkable.
 */
export function constructsEngine(className: string, bindings: SourceBindings): boolean {
  return bindings.trusted.has(className) || (className === ENGINE_CLASS_NAME && !bindings.foreign.has(className))
}

/** Which import sources count as the real FHIRPath API rather than a foreign module. */
export interface LocalModuleOptions {
  /** Import-source prefixes that are the FHIRPath API. Defaults to `['fhirpath-ts']`. */
  packages?: readonly string[]
  /**
   * Also treat relative imports (`./`, `../`) as the FHIRPath API. Off by default
   * (a consumer's relative `compile` is not FHIRPath); turn it on so the package
   * can dogfood the rule on its own source, which imports its API relatively.
   */
  localImports?: boolean
}

/**
 * Whether an import specifier's module is foreign (not the FHIRPath API). By
 * default only `fhirpath-ts` (any subpath) is local; `options` widens that to
 * extra package prefixes and/or relative imports.
 */
export function isForeignModule(moduleSpecifier: string, options: LocalModuleOptions = {}): boolean {
  const packages = options.packages ?? [PACKAGE_PREFIX]
  if (packages.some(prefix => moduleSpecifier.startsWith(prefix))) {
    return false
  }
  if (options.localImports === true && moduleSpecifier.startsWith('.')) {
    return false
  }
  return true
}

/** An extracted expression literal: the AST node (for reporting) and its text. */
export interface ExpressionEntry<N> {
  node: N
  expression: string
}

/**
 * What a site tells `analyzeSite` about itself, beyond the expression text: the
 * type the expression runs against, and whether it is a DTO member. Both walkers
 * produce this shape so `analyzeSite` cannot be handed two different vocabularies.
 */
export interface SiteContext {
  /** The type the expression is analyzed against, when the site fixes one. */
  inputType?: string
  /**
   * `inputType` is the type of the call's own input argument, not a declared
   * root. The call runs the expression, so its variables are checked as at a
   * site without a root.
   */
  inputFromArgument?: true
  /** A DTO member site, whose findings are weighed differently (see `CallSitePolicy.dto`). */
  dto?: true
  /** Inline per-call environment and row-variable declarations visible to this site. */
  variables?: Readonly<Record<string, SiteVariable>>
  /** Ordered per-call vars, kept separate so loaded engine defaults can be merged without losing runtime order. */
  variablePlan?: SiteVariablePlan
  /**
   * The call binds variables the source cannot name: a computed key, a spread,
   * or a non-literal env/vars object. An unresolved `%variable` at such a site
   * may exist at runtime, so it is a coverage gap rather than an error — see
   * `analyzeSite`.
   */
  openVariables?: true
  /** Host function names the call's own `functions` option declares. */
  callFunctions?: readonly string[]
  /** The call's options may declare host functions the source cannot name. */
  openFunctions?: true
}

/** Analyzer facts a source literal can declare; ordering requires runtime knowledge. */
export type SiteVariable = Pick<AnalyzerVariable, 'types' | 'single' | 'targets'>

/** The vars state at one expression: declarations apply as each value runs, then to the completed scope. */
export type SiteVariablePlan = SourceVariablePlan

/** One class of a file, as a walker reads its heritage clause. */
export interface ClassHeritage {
  /** The class's own name, when it has one. */
  name: string | undefined
  /** Its own `extends` clause is an `<engine>.defineDto(...)` or `<engine>.defineView(...)` call. */
  extendsDtoBase: boolean
  /** The leftmost identifier of that call's receiver. */
  dtoBaseReceiver: string | undefined
  /** The fhirType that call names, when it is a string literal. */
  ownRoot: string | undefined
  /** The name of the class it extends, when that clause is a plain identifier. */
  baseName: string | undefined
  /** The function named by an `extends factory(...)` clause. */
  baseCall: string | undefined
  /** It extends some other expression, such as a member call. */
  extendsOther: boolean
}

/**
 * A function of the file that returns a class: `function keyedRow() { … return Row }`,
 * `const keyedRow = t => defineDto(t)`, or one returning a class expression.
 * `builds` reads what it returns as if it were an `extends` clause.
 */
export interface ClassFactory {
  name: string
  builds: ClassHeritage
}

/** What the source proves about a DTO class: it is one, and maybe its fhirType. */
export interface DtoClassFact {
  root: string | undefined
}

/** What the source proves about one class of the file. */
export type DtoClassResolver = (heritage: ClassHeritage | undefined) => DtoClassFact | undefined

/**
 * Resolves the file's DTO classes: a class extending an engine's `defineDto(...)`
 * or `defineView(...)`, or extending a class or a factory call of the same file
 * that leads to one, through any number of steps. A factory hides the root its
 * caller passes, so a class it builds has none. A base named by two classes of
 * the file, a cycle, or an imported base stays unresolved, because the source
 * cannot prove what it is. A class's own clause is read from the class itself,
 * so a class whose own name the file declares twice still resolves.
 */
export function dtoClassesOf(
  classes: readonly ClassHeritage[],
  bindings: SourceBindings,
  factories: readonly ClassFactory[] = []
): DtoClassResolver {
  const byName = new Map<string, ClassHeritage>()
  const ambiguous = new Set<string>()
  for (const cls of classes) {
    if (cls.name === undefined) {
      continue
    }
    if (byName.has(cls.name)) {
      ambiguous.add(cls.name)
    }
    byName.set(cls.name, cls)
  }
  const built = new Map<string, ClassHeritage | undefined>()
  for (const factory of factories) {
    // Two functions under one name are as unprovable as two classes.
    built.set(factory.name, built.has(factory.name) ? undefined : factory.builds)
  }
  const factOf = (cls: ClassHeritage, seen: Set<string>): DtoClassFact | undefined => {
    const own = ownDtoFact(cls, bindings)
    if (own !== undefined) {
      return own
    }
    const call = cls.baseCall
    if (call !== undefined) {
      const builds = built.get(call)
      if (builds === undefined || seen.has(`${call}()`)) {
        return undefined
      }
      seen.add(`${call}()`)
      // The factory's caller chooses the fhirType, which the factory hides.
      return factOf(builds, seen) === undefined ? undefined : { root: undefined }
    }
    const base = cls.baseName
    if (base === undefined || ambiguous.has(base) || seen.has(base)) {
      return undefined
    }
    const declaration = byName.get(base)
    if (declaration === undefined) {
      return undefined
    }
    seen.add(base)
    return factOf(declaration, seen)
  }
  return heritage =>
    heritage === undefined ? undefined : factOf(heritage, new Set(heritage.name === undefined ? [] : [heritage.name]))
}

/** A class whose own clause calls an engine's `defineDto` or `defineView`. */
function ownDtoFact(cls: ClassHeritage, bindings: SourceBindings): DtoClassFact | undefined {
  return cls.extendsDtoBase && isDtoBaseReceiver(cls.dtoBaseReceiver, bindings) ? { root: cls.ownRoot } : undefined
}

/**
 * Tests whether a class the source did not prove to be a DTO could still be one:
 * it extends a factory call, an untrusted `defineDto`, or a class from another
 * module, directly or through classes of the same file. A class whose chain of
 * same-file bases ends at nothing cannot. When the file declares a base name
 * twice, either declaration may be the base.
 */
export function mayBeUnprovenDtoOf(
  classes: readonly ClassHeritage[]
): (heritage: ClassHeritage | undefined) => boolean {
  const byName = new Map<string, ClassHeritage[]>()
  for (const cls of classes) {
    if (cls.name !== undefined) {
      byName.set(cls.name, [...(byName.get(cls.name) ?? []), cls])
    }
  }
  const mayBe = (heritage: ClassHeritage, seen: Set<ClassHeritage>): boolean => {
    if (heritage.baseName === undefined) {
      return heritage.extendsDtoBase || heritage.baseCall !== undefined || heritage.extendsOther
    }
    const bases = byName.get(heritage.baseName)
    if (bases === undefined) {
      return true
    }
    seen.add(heritage)
    // A cycle throws when its classes are defined, so it builds no DTO.
    return bases.some(base => !seen.has(base) && mayBe(base, seen))
  }
  return heritage => heritage !== undefined && mayBe(heritage, new Set())
}

/**
 * What a compiler proves about a call's input argument (`CallSitePolicy.inputArg`):
 * every value it can hold carries this one `resourceType` literal, either
 * directly or as the items of an array.
 */
export interface InputTypeEvidence {
  resourceType: string
  array: boolean
}

/**
 * The root an input argument fixes, following the engine's input rules: one
 * resource is the root, a Bundle included, and an array fixes its item type
 * only for a call that runs per item. A per-item call reads a Bundle as its
 * entries, whose types the Bundle type does not name, so that Bundle fixes
 * none. This matches `EngineInputRoot` and `project()`'s root.
 */
export function inputRoot(policy: CallSitePolicy, evidence: InputTypeEvidence | undefined): string | undefined {
  if (evidence === undefined) {
    return undefined
  }
  if (policy.inputEach !== true) {
    return evidence.array ? undefined : evidence.resourceType
  }
  return !evidence.array && evidence.resourceType === 'Bundle' ? undefined : evidence.resourceType
}

/**
 * The context a call site's expressions carry, per its policy. The root is named
 * by one of the call's own arguments (`fhirpath(expr, 'Patient')`,
 * `fp.defineView('Condition', …)`), by the enclosing DTO class, which the walker
 * resolves (see `dtoClassesOf`) and passes as `classRoot`, or by the type of the
 * input argument, which only a walker with a compiler can pass as
 * `inputEvidence`. Mapping a policy to a context is a decision, so it happens
 * here rather than once per walker — the two drifted while each had its own copy.
 */
export function siteContext<N>(
  policy: CallSitePolicy,
  argumentAt: (index: number) => N | undefined,
  classRoot: string | undefined,
  ast: ExpressionAst<N>,
  variables: Readonly<Record<string, SiteVariable>> | undefined,
  inputEvidence?: InputTypeEvidence
): SiteContext {
  const rootArgument = policy.rootArg === undefined ? undefined : argumentAt(policy.rootArg)
  const rootNode =
    rootArgument === undefined || policy.rootProperty === undefined
      ? rootArgument
      : finalProperty(rootArgument, policy.rootProperty, ast)
  const declared =
    rootNode !== undefined ? ast.string(rootNode)?.expression : policy.rootFromClass === true ? classRoot : undefined
  const fromArgument = declared === undefined ? inputRoot(policy, inputEvidence) : undefined
  const inputType = declared ?? fromArgument
  return {
    ...(policy.dto === true && { dto: true as const }),
    ...(inputType !== undefined && { inputType }),
    ...(fromArgument !== undefined && { inputFromArgument: true as const }),
    ...(variables !== undefined && Object.keys(variables).length > 0 && { variables }),
  }
}

export interface OptionScopes<N> {
  env: Record<string, SiteVariable>
  vars: Record<string, SiteVariable>
  /** Final declarations only, without value-only names. */
  varDeclarations: Record<string, SiteVariable>
  /** The site inherits the engine's default varTypes: a closed EvaluateOptions object without varTypes. */
  inheritsVarDeclarations: boolean
  /**
   * The options bind variables whose names the source cannot enumerate before
   * any var expression runs: an open `env`/`envTypes` object, or an unresolved
   * options write that may supply either one.
   */
  openBeforeVars: boolean
  /** Whether the completed env/vars/type declarations may bind additional names. */
  openAfterVars: boolean
  /** Final ordered `vars` entries, or one coverage gap when their order is dynamic. */
  expressions: (ExpressionCandidate<N> & { name?: string })[]
  /** The host function names the `functions` option declares. */
  functions: string[]
  /** The options may declare host functions the source cannot name. */
  openFunctions: boolean
}

/**
 * Parse one literal options object into environment and ordered var scopes,
 * and the names of its `functions`. The `variables` names of an `AnalyzeOptions` are declared untyped and win
 * over env and vars declarations of the same name, as the analyzer gives them
 * priority. Only `EvaluateOptions` inherit the engine's default `varTypes`.
 */
export function optionScopes<N>(
  options: N,
  ast: ExpressionAst<N>,
  type: OptionsType = 'EvaluateOptions'
): OptionScopes<N> | undefined {
  const analyzer = type === 'AnalyzeOptions'
  const properties = ast.properties(options)
  if (properties === undefined) {
    return undefined
  }
  const lastUnknown = properties.findLastIndex(property => property.name === undefined)
  const envValues = finalKnownProperty(properties, 'env', lastUnknown)
  const envDeclarations = finalKnownProperty(properties, 'envTypes', lastUnknown)
  const varValues = finalKnownProperty(properties, 'vars', lastUnknown)
  const varDeclarations = finalKnownProperty(properties, 'varTypes', lastUnknown)
  const declaredValues = analyzer ? finalKnownProperty(properties, 'variables', lastUnknown) : undefined
  const functionValues = finalKnownProperty(properties, 'functions', lastUnknown)
  const functionProperties = functionValues === undefined ? [] : ast.properties(functionValues)
  const varsProperties = varValues === undefined ? [] : ast.properties(varValues)
  const envScope = variablesFromPair(envValues, envDeclarations, ast)
  const varScope = variablesFromPair(varValues, varDeclarations, ast)
  const declared = normalizedObjectWrites(declaredValues, ast)
  const untyped: Record<string, SiteVariable> = Object.fromEntries(declared.names.map(name => [name, {}]))
  const unknownOptions = lastUnknown >= 0
  // env/envTypes exist while var bodies run. vars/varTypes only finish binding
  // after those bodies have run, so an unknown varTypes name must not hide a
  // real error inside a var expression.
  const openBeforeVars =
    envScope.valuesOpen ||
    envScope.declarationsOpen ||
    declared.open ||
    (unknownOptions &&
      (envValues === undefined || envDeclarations === undefined || (analyzer && declaredValues === undefined)))
  const dynamicVars = varsProperties === undefined || varsProperties.some(property => property.name === undefined)
  return {
    env: { ...envScope.variables, ...untyped },
    vars: varScope.variables,
    varDeclarations: Object.fromEntries(Object.entries(varScope.declarations).filter(([name]) => !(name in untyped))),
    inheritsVarDeclarations: !analyzer && !unknownOptions && varDeclarations === undefined,
    openBeforeVars,
    openAfterVars:
      openBeforeVars ||
      dynamicVars ||
      varScope.declarationsOpen ||
      (unknownOptions && (varValues === undefined || varDeclarations === undefined)),
    expressions:
      varValues === undefined
        ? []
        : dynamicVars
          ? [{ node: varValues, uncheckable: 'dynamic-vars' as const }]
          : finalVarExpressions(varsProperties, ast),
    functions: (functionProperties ?? []).flatMap(property => (property.name === undefined ? [] : [property.name])),
    openFunctions:
      functionProperties === undefined ||
      functionProperties.some(property => property.name === undefined) ||
      (unknownOptions && functionValues === undefined),
  }
}

/** Final values in Object.entries order when every vars key is statically known. */
function finalVarExpressions<N>(
  properties: readonly ExpressionProperty<N>[],
  ast: ExpressionAst<N>
): (ExpressionCandidate<N> & { name: string })[] {
  return finalNormalizedEntries(properties).flatMap(({ name, value: node }) => {
    const entry = ast.string(node)
    return [{ node, name, ...(entry !== undefined && { expression: entry.expression }) }]
  })
}

/** Runtime entries after Object.entries(), bare-name normalization, and Object.entries() again. */
function finalNormalizedEntries<N>(properties: readonly ExpressionProperty<N>[]): { name: string; value: N }[] {
  const raw: Record<string, N> = Object.create(null)
  for (const property of properties) {
    if (property.name !== undefined) {
      raw[property.name] = property.value
    }
  }
  const normalized: Record<string, N> = Object.create(null)
  for (const [rawName, value] of Object.entries(raw)) {
    normalized[bareEnvironmentName(rawName)] = value
  }
  return Object.entries(normalized).map(([name, value]) => ({ name, value }))
}

/** Known names and provably final values of one normalized host map. */
function normalizedObjectWrites<N>(
  node: N | undefined,
  ast: ExpressionAst<N>
): {
  names: string[]
  final: { name: string; value: N }[]
  open: boolean
} {
  if (node === undefined) {
    return { names: [], final: [], open: false }
  }
  const properties = ast.properties(node)
  if (properties === undefined) {
    return { names: [], final: [], open: true }
  }
  const names = [
    ...new Set(
      properties.flatMap(property => (property.name === undefined ? [] : [bareEnvironmentName(property.name)]))
    ),
  ]
  const open = properties.some(property => property.name === undefined)
  // An unknown raw key can establish either `%x` or `x` first. Overwriting a
  // property does not move that insertion position, so no normalized value is
  // provably final once the map is open.
  const final = open ? [] : finalNormalizedEntries(properties)
  return { names, final, open }
}

function variablesFromPair<N>(
  values: N | undefined,
  declared: N | undefined,
  ast: ExpressionAst<N>
): {
  variables: Record<string, SiteVariable>
  declarations: Record<string, SiteVariable>
  valuesOpen: boolean
  declarationsOpen: boolean
} {
  const valueWrites = normalizedObjectWrites(values, ast)
  const declarationWrites = normalizedObjectWrites(declared, ast)
  const variables = Object.fromEntries(valueWrites.names.map(name => [name, {}]))
  const declarations: Record<string, SiteVariable> = {}
  for (const { name, value } of declarationWrites.final) {
    const declaration = typeDeclaration(value, ast)
    if (declaration !== undefined) {
      declarations[name] = declaration
    }
  }
  return {
    variables: { ...variables, ...declarations },
    declarations,
    valuesOpen: valueWrites.open,
    declarationsOpen: declarationWrites.open,
  }
}

/** The value of an object literal's property, when no later unknown write can replace it. */
function finalProperty<N>(node: N, name: string, ast: ExpressionAst<N>): N | undefined {
  const properties = ast.properties(node)
  return properties === undefined
    ? undefined
    : finalKnownProperty(
        properties,
        name,
        properties.findLastIndex(property => property.name === undefined)
      )
}

/** Last named property after an unknown write that could replace its value. */
function finalKnownProperty<N>(
  properties: readonly ExpressionProperty<N>[] | undefined,
  name: string,
  after: number
): N | undefined {
  let value: N | undefined
  for (const property of properties?.slice(after + 1) ?? []) {
    if (property.name === name) {
      value = property.value
    }
  }
  return value
}

function typeDeclaration<N>(node: N, ast: ExpressionAst<N>): SiteVariable | undefined {
  const properties = ast.properties(node)
  if (properties === undefined) {
    return undefined
  }
  const lastUnknown = properties.findLastIndex(property => property.name === undefined)
  const typeNode = finalKnownProperty(properties, 'type', lastUnknown)
  const types = typeNode === undefined ? undefined : literalStrings(typeNode, ast)
  if (types === undefined || types.length === 0) {
    return undefined
  }
  const collectionNode = finalKnownProperty(properties, 'collection', lastUnknown)
  const collection = collectionNode === undefined ? (lastUnknown < 0 ? false : undefined) : ast.boolean(collectionNode)
  const targetsNode = finalKnownProperty(properties, 'targets', lastUnknown)
  const targets = targetsNode === undefined ? undefined : literalStrings(targetsNode, ast)
  return {
    types,
    ...(collection !== undefined && { single: !collection }),
    ...(targets !== undefined && targets.length > 0 && { targets }),
  }
}

function literalStrings<N>(node: N, ast: ExpressionAst<N>): string[] | undefined {
  const one = ast.string(node)?.expression
  if (one !== undefined) {
    return [one]
  }
  const elements = ast.elements(node)
  if (elements === undefined) {
    return undefined
  }
  const strings = elements.map(element => ast.string(element)?.expression)
  return strings.every(value => value !== undefined) ? strings : undefined
}

/**
 * The AST accessors a walker provides so shape extraction can be written once.
 * Each returns undefined when the node is not of the asked-for kind, which the
 * extractor treats as "dynamic, skip" — so spreads, shorthands, computed values,
 * and variables all fall out of the same rule in both walkers.
 */
export interface ExpressionAst<N> {
  /** The node as a string literal entry, or undefined when it is not one. */
  string(node: N): ExpressionEntry<N> | undefined
  /** The node's value as a `true`/`false` literal, or undefined when it is not one. */
  boolean(node: N): boolean | undefined
  /**
   * The properties of an object literal in source order, including shorthand
   * properties whose value is the identifier itself, or undefined when the node
   * is not an object literal. `name` is the property's statically-known key —
   * a plain or computed string literal, or an identifier — and undefined for
   * other computed keys. A spread carries `spread: true`, no name, and the
   * spread expression as its value.
   */
  properties(node: N): ExpressionProperty<N>[] | undefined
  /** The elements of an array literal, or undefined when the node is not one. */
  elements(node: N): N[] | undefined
}

/** One object-literal write as exposed by either source walker. */
export interface ExpressionProperty<N> {
  name: string | undefined
  value: N
  spread?: true
}

/** One expression-shaped node, whether or not its value is a static string. */
export interface ExpressionCandidate<N> {
  node: N
  expression?: string
  /** The node contains expressions, but their final names/order cannot be proven. */
  uncheckable?: 'dynamic-vars'
}

/** One call expression paired with the source facts visible at that exact point. */
export interface ContextualExpressionCandidate<N> extends ExpressionCandidate<N> {
  context: SiteContext
  source: 'argument' | 'option-var'
}

/**
 * Expand one supported call into every expression-shaped node and its context.
 * EvaluateOptions vars bind in declaration order after env. Project vars also
 * see the row variables, and project columns see the completed var scope.
 * A construct that binds names the source cannot list marks the relevant scope
 * open. Dynamic `vars` keys also make the final expression values and
 * Object.entries order unknowable: a later spread can overwrite an earlier
 * value while retaining its original key position. Such var bodies become one
 * explicit coverage gap instead of producing false diagnostics.
 */
export function callExpressionCandidates<N>(
  policy: CallSitePolicy,
  argumentAt: (index: number) => N | undefined,
  classRoot: string | undefined,
  ast: ExpressionAst<N>,
  inputEvidence?: InputTypeEvidence
): ContextualExpressionCandidate<N>[] {
  const argument = argumentAt(policy.argIndex)
  if (argument === undefined) {
    return []
  }
  const options = policy.options === undefined ? undefined : argumentAt(policy.options.arg)
  const scopes = options === undefined ? undefined : optionScopes(options, ast, policy.options?.type)
  const openBeforeVars = options !== undefined && (scopes === undefined || scopes.openBeforeVars)
  const openAfterVars = options !== undefined && (scopes === undefined || scopes.openAfterVars)
  const openFunctions = options !== undefined && (scopes === undefined || scopes.openFunctions)
  const base: SiteContext = {
    ...siteContext(
      policy,
      argumentAt,
      classRoot,
      ast,
      {
        ...scopes?.env,
        ...(policy.rowVariables === true && PROJECT_ROW_VARIABLES),
      },
      inputEvidence
    ),
    ...(scopes !== undefined && scopes.functions.length > 0 && { callFunctions: scopes.functions }),
    ...(openFunctions && { openFunctions: true as const }),
  }
  const values = scopes?.expressions.flatMap(entry => (entry.name === undefined ? [] : [entry.name])) ?? []
  const plan =
    options === undefined
      ? undefined
      : {
          values,
          declarations: scopes?.varDeclarations ?? {},
          inheritsDeclarations: scopes?.inheritsVarDeclarations ?? false,
        }
  const context: SiteContext = {
    ...base,
    ...(plan !== undefined && { variablePlan: plan }),
    ...(openAfterVars && { openVariables: true }),
  }
  const candidates: ContextualExpressionCandidate<N>[] = expressionCandidates(argument, policy.shape, ast).map(
    candidate => ({
      ...candidate,
      context,
      source: 'argument' as const,
    })
  )
  if (scopes === undefined || policy.options?.type !== 'EvaluateOptions') {
    return candidates
  }
  for (const entry of scopes.expressions) {
    candidates.push({
      node: entry.node,
      ...(entry.expression !== undefined && { expression: entry.expression }),
      ...(entry.uncheckable !== undefined && { uncheckable: entry.uncheckable }),
      context: {
        ...base,
        variablePlan: {
          values,
          declarations: scopes.varDeclarations,
          inheritsDeclarations: scopes.inheritsVarDeclarations,
          ...(entry.name !== undefined && { before: entry.name }),
        },
        ...(openBeforeVars && { openVariables: true as const }),
      },
      source: 'option-var',
    })
  }
  return candidates
}

/** Canonical traversal of every supported expression container. */
export function expressionCandidates<N>(
  argument: N,
  shape: CallSiteShape,
  ast: ExpressionAst<N>
): ExpressionCandidate<N>[] {
  if (shape === 'expression') {
    const entry = ast.string(argument)
    return [{ node: argument, ...(entry !== undefined && { expression: entry.expression }) }]
  }
  if (shape === 'columns') {
    // A non-object may be a DTO class, which holds no source expressions. A
    // spread holds no column literal of its own.
    return (ast.properties(argument) ?? []).flatMap(({ value, spread }) => {
      if (spread === true) {
        return []
      }
      const entry = ast.string(value)
      if (entry !== undefined) {
        return [{ node: value, expression: entry.expression }]
      }
      const nested = ast.properties(value)
      if (nested === undefined) {
        return [{ node: value }]
      }
      return nested.flatMap(property => {
        if (property.name !== 'path' && property.name !== 'test') {
          return []
        }
        const nestedEntry = ast.string(property.value)
        return [{ node: property.value, ...(nestedEntry !== undefined && { expression: nestedEntry.expression }) }]
      })
    })
  }
  if (shape === 'dto-vars') {
    const vars = (ast.properties(argument) ?? []).filter(({ name }) => name === 'vars')
    return vars.flatMap(({ value }) => {
      const properties = ast.properties(value)
      return properties === undefined
        ? [{ node: value }]
        : properties.flatMap(property => {
            if (property.spread === true) {
              return []
            }
            const entry = ast.string(property.value)
            return [{ node: property.value, ...(entry !== undefined && { expression: entry.expression }) }]
          })
    })
  }
  const elements = ast.elements(argument)
  if (elements === undefined) {
    return [{ node: argument }]
  }
  return elements.flatMap(element => {
    const properties = ast.properties(element)
    if (properties === undefined) {
      return [{ node: element }]
    }
    return properties.flatMap(property => {
      if (property.name !== 'expression') {
        return []
      }
      const entry = ast.string(property.value)
      return [{ node: property.value, ...(entry !== undefined && { expression: entry.expression }) }]
    })
  })
}

/**
 * What a DTO column declares as a function: every column field of a
 * registered DTO becomes a zero-argument expression function named by the field
 * (see `withDtos`), so a walker that reads a file's columns can resolve the
 * calls between them. Shaped to be assignable to the analyzer's
 * `DeclaredFunction`.
 */
export interface DeclaredColumnFunction {
  minArity: 0
  maxArity: 0
  signature?: ColumnFunctionSignature
}

/** One field name of a file, with every class that declares it (see `declaredColumnOverloads`). */
export type FileColumnFunction = DeclaredColumnFunction | { overloads: readonly DeclaredColumnFunction[] }

/**
 * Builds a DTO column's function declaration from literal source options and a
 * visible class root. Unknown roots omit the input claim. Dynamic options omit
 * the result claim.
 */
export function columnFunctionDeclaration<N>(
  kind: 'column' | 'criteria',
  options: N | undefined,
  ast: ExpressionAst<N>,
  hostType: string | undefined
): DeclaredColumnFunction {
  const declaration: DeclaredColumnFunction = { minArity: 0, maxArity: 0 }
  if (kind === 'criteria') {
    // A criteria takes no options object. Its result is a single Boolean
    // whatever the expression returns, because the rule lives on the function.
    return { ...declaration, signature: criteriaSignature(hostType) }
  }
  const { type, ...claim } = columnClaim(options, ast)
  // A column may claim a type its expression only relates to, such as `Medication`
  // for `contained`. A primitive claim still gives the value kind; a complex one
  // proves nothing without the expression's own type.
  const proven = type !== undefined && valueKindOfTypeName(type) === 'Complex' ? undefined : type
  const signature = columnSignature({ ...claim, type: proven }, hostType)
  return signature === undefined ? declaration : { ...declaration, signature }
}

/** Keeps every same-name column declaration as an overload for focus-based analysis. */
export function declaredColumnOverloads(
  seen: FileColumnFunction | undefined,
  next: DeclaredColumnFunction
): FileColumnFunction {
  if (seen === undefined) {
    return next
  }
  return { overloads: [...('overloads' in seen ? seen.overloads : [seen]), next] }
}

/**
 * Reads the type claim a column's options object makes. The answer is an empty
 * claim whenever the source cannot say: no options at all, options that are not
 * an object literal, or a `collection` set from a variable, where a guessed
 * cardinality would be worse than none. All three produce no result claim,
 * which leaves the input type as the only thing the declaration carries.
 */
function columnClaim<N>(options: N | undefined, ast: ExpressionAst<N>): ColumnTypeClaim & { collection?: boolean } {
  const properties = options === undefined ? undefined : ast.properties(options)
  if (properties === undefined) {
    return {}
  }
  const lastUnknown = properties.findLastIndex(property => property.name === undefined)
  if (lastUnknown >= 0) {
    // A spread/computed key can introduce `as` or `choices`; later type and
    // collection writes do not remove those conversion modes. Keep only the
    // independently known input signature.
    return {}
  }
  const named = (name: string): N | undefined => finalKnownProperty(properties, name, lastUnknown)
  const collection = named('collection')
  const isCollection = collection === undefined ? (lastUnknown < 0 ? false : undefined) : ast.boolean(collection)
  if (isCollection === undefined) {
    return {}
  }
  const declaredType = named('type')
  return {
    ...(declaredType !== undefined && { type: ast.string(declaredType)?.expression }),
    ...(named('enum') !== undefined && { enum: true }),
    ...(named('as') !== undefined && { as: true }),
    ...(named('choices') !== undefined && { choices: true }),
    collection: isCollection,
  }
}
