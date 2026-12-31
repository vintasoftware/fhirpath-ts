import '../functions/install.ts'

import { builtInConstant } from '../engine/built-in-constants.ts'
import {
  COLUMN_FUNCTIONS,
  COLUMN_NAMES,
  type ColumnNames,
  EMPTY_TABLE,
  type NameTable,
  normalizeEnvKeys,
  overlaid,
  recordTable,
  RESERVED_VARIABLE_NAMES,
} from '../engine/context.ts'
import {
  acceptingElementType,
  literalValue,
  missingRequiredElements,
  patternedType,
  resolveInstanceType,
  selectorElement,
  valuePatternMessage,
} from '../engine/instance-selector.ts'
import { isKnownTypeName, typeMatches } from '../engine/type-matching.ts'
import { FhirPathSyntaxError, type SourceSpan } from '../errors.ts'
import { noOwningResource } from '../fhir/element-origin.ts'
import { choiceElementOfKey } from '../fhir/fhir-json.ts'
import { compileDateFormat } from '../functions/date-format.ts'
import { intervalKindsMessage, intervalPrecisionMessage, intervalPrecisions } from '../functions/date-intervals.ts'
import { describeArity, functions } from '../functions/registry.ts'
import { sortKeys } from '../functions/sort.ts'
import { invalidRegexFlagMessage, unsupportedConversionMessage } from '../functions/string.ts'
import type { ElementInfo, ModelProvider } from '../model/provider.ts'
import type { AstNode, BinaryOperator } from '../parser/ast.ts'
import { parse } from '../parser/parser.ts'
import type { FhirpathTypeDeclarations } from '../typed/infer.ts'
import type { TemporalKind } from '../values/datetime.ts'
import { integerLiteral } from '../values/numeric.ts'
import { isFhirQuantityType } from '../values/quantity.ts'
import { SHARED_FUNCTIONS, type SharedFunctionRule } from '../values/shared-rules.ts'
import {
  canonicalFocusType,
  commonItemKind,
  describeTypes,
  isTypeIdentifier,
  resolveByInput,
  resolveSystemTypeName,
  rootTypeMatches,
  SYSTEM_TYPE_LOCAL_NAMES,
  typesOfSameKind,
  unsatisfiedInput,
  type ValueKind,
  valueKindOfTypeName,
} from '../values/type-compat.ts'
import { systemTypeOfName, typeLocalName } from '../values/typed-value.ts'
import {
  analyzerEnvironmentVariables,
  type AnalyzerVariable,
  type AnalyzerVariableState,
  evaluationVariables,
  isRuntimeAnalyzerVariable,
  PROJECT_ROW_VARIABLES,
  runtimeAnalyzerEnvironmentVariables,
  VAR_DECLARATION,
  type VarBinding,
  varDeclaration,
} from './declarations.ts'
import type { AnalyzerCheckCode } from './diagnostic-codes.ts'
import {
  applyOperatorResultRule,
  applyTypeOperatorResultRule,
  hasArithmeticResult,
  signedTypes,
} from './operator-rules.ts'
import { bodyOf, certainRecursion, columnFunctions, declarations } from './recursion.ts'
import { hasNestedUnboundedQuantifier } from './regex-safety.ts'
import {
  applyResultRule,
  type CustomFunctionSignature,
  FUNCTION_SIGNATURES,
  type FunctionSignature,
  type InputSpec,
  singleAnd,
  singleState,
  singletonOrder,
  type StaticStateLike,
  unionStates,
  withSingle,
} from './signatures.ts'
import { SOURCE_VARIABLE_DEFAULTS, type SourceVariableDefaults, type SourceVariablePlan } from './source-options.ts'
import { type FocusTypeRules, GUARDED_RIGHT_OPERAND, narrowFocus, typeSpecifierParts } from './type-guards.ts'

export interface AnalyzerDiagnostic {
  severity: 'error' | 'warning'
  /** Unresolved element, function, or variable name, when the diagnostic has one. */
  name?: string
  /** Stable rule identifier, e.g. `unknown-element` or `singleton-required`. */
  code: AnalyzerCheckCode
  message: string
  span: SourceSpan
}

/** A host variable known to the analyzer. Omit its types to keep the value unknown. */
export type DeclaredVariable = AnalyzerVariable

/** A host function declaration. Arity resolves the call; an optional signature checks it. */
export type SingleDeclaredFunction =
  | {
      minArity?: number
      maxArity?: number
      expression?: never
      signature?: CustomFunctionSignature
      criteria?: never
      envTypes?: never
    }
  | {
      /** The body of an expression-defined CustomFunction; its presence pins the arity to 0. */
      expression: unknown
      minArity?: never
      maxArity?: never
      signature?: CustomFunctionSignature
      criteria?: boolean
      env?: Record<string, unknown>
      envTypes?: FhirpathTypeDeclarations
    }

/** Same-name functions selected by the call focus. Unknown focus keeps only their shared claims. */
export interface OverloadedDeclaredFunction {
  overloads: readonly SingleDeclaredFunction[]
  expression?: never
  minArity?: never
  maxArity?: never
  signature?: never
}

export type DeclaredFunction = SingleDeclaredFunction | OverloadedDeclaredFunction

export interface AnalyzeOptions {
  model?: ModelProvider
  /**
   * Type of the input the expression will run against, e.g. `FHIR.Patient` or
   * `Patient`. Several types mean an input of one of them: an element on any
   * one of them is enough.
   */
  inputType?: string | readonly string[]
  /** Host-supplied functions by name — EvaluateOptions.functions can be passed as-is. */
  functions?: Record<string, DeclaredFunction>
  /**
   * Host-supplied environment variables by name (with or without the leading
   * `%`). They win over the declarations derived from `env` and `vars`.
   */
  variables?: Record<string, DeclaredVariable>
  /**
   * The `env` values the expression will be evaluated with, as in
   * `EvaluateOptions`. Each is declared from its type: a typed value's own
   * type, never its content, so a value typed with `toTyped({}, type)` stands
   * for an object that does not exist yet; JSON with a `resourceType` as that
   * resource; other JSON with no type.
   */
  env?: Readonly<Record<string, unknown>>
  /** Explicit types for `env` values, as in `EvaluateOptions`. They win over the values, and need none. */
  envTypes?: FhirpathTypeDeclarations
  /**
   * The `vars` the expression will be evaluated with, as in `EvaluateOptions`.
   * A typed collection is declared from its types; an expression from the
   * result type the analyzer infers for it, with the variables bound before
   * it. A `vars` expression's own diagnostics are not reported.
   */
  vars?: Readonly<Record<string, VarBinding>>
  /** Explicit types for `vars`, as in `EvaluateOptions`. They win over the values. */
  varTypes?: FhirpathTypeDeclarations
  /**
   * Report navigation that remains unchecked because the input or a declared host variable has no type,
   * also through a function that keeps the items.
   */
  reportUnchecked?: boolean
}

/** The `AnalyzeOptions` fields that give evaluation values rather than declarations. */
export type EvaluationValueOption = 'env' | 'envTypes' | 'vars' | 'varTypes'

/** Internal options for an expression of a DTO or view, which projects JSON. */
export interface ProjectedAnalyzeOptions extends AnalyzeOptions {
  /** JSON of an element does not say which resource holds it, so `%resource` and `%rootResource` are unavailable on one. */
  projected?: boolean
  /**
   * The class, its base, or its engine may bind any name, out of sight. A name
   * without a declaration is then unknown, also one with a built-in meaning,
   * such as `%resource` or `%loinc`.
   */
  openNames?: boolean
  /** A call may run the expression too, as it runs a registered column, on an empty focus as well. */
  callable?: boolean
}

/** Internal strict-analysis options whose variables may retain exact runtime focus types. */
export interface RuntimeAnalyzeOptions extends Omit<AnalyzeOptions, 'variables' | EvaluationValueOption> {
  variables?: Record<string, AnalyzerVariableState>
}

/**
 * Candidate type names and cardinality for one sub-expression. `undefined`
 * means unknown and pauses checks that need that fact. `single` is true for at
 * most one item, false for a possible collection, and undefined when unknown.
 */
export interface StaticState extends StaticStateLike {
  /** Exact runtime focus types, present only while strict analysis can still prove them. */
  exactTypes?: string[]
  /** True until the raw input has been narrowed or navigated through the model. */
  rawInput?: boolean
  /** The value is never empty: the row, or the item that a lambda runs on. */
  holdsItem?: true
}

const UNKNOWN: StaticState = { types: undefined, single: undefined, ordered: undefined }

/**
 * A function may drop items, and a runtime-analyzed result no longer has exact
 * facts about its input focus.
 */
function callResult(state: StaticState, runtime: boolean): StaticState {
  const { holdsItem: _, ...rest } = state
  return runtime ? withSingle(rest, rest.single) : rest
}

/**
 * Variables visible at one point in analysis. Operators and arguments receive a
 * copy. A dynamic variable name prevents later unknown-variable diagnostics in
 * that chain.
 */
interface VariableScope {
  vars: Map<string, StaticState>
  hasDynamic: boolean
}

function emptyScope(): VariableScope {
  return { vars: new Map(), hasDynamic: false }
}

function forkScope(scope: VariableScope): VariableScope {
  return { vars: new Map(scope.vars), hasDynamic: scope.hasDynamic }
}

export interface AnalysisDetails {
  diagnostics: AnalyzerDiagnostic[]
  /**
   * The expression's inferred result: canonical type names, cardinality, and
   * ordering, the same StaticState the checks run on. `types: undefined` means
   * the analyzer cannot see through the expression (an unknown region), and an
   * undefined `single` or `ordered` means that fact is unknown — none of these
   * is an error. Lets a caller cross-check a declared type against what the
   * expression really yields (see `analyzeDto`).
   */
  result: { types: string[] | undefined; single: boolean | undefined; ordered: boolean | undefined }
  /**
   * `Type.element` paths the expression reads (local type names), deduped in
   * first-visit order — HAPI's `elementDependencies`. Lets callers know which
   * elements an expression depends on, e.g. for change tracking or editors.
   */
  elementDependencies: string[]
}

type ResourceState = Pick<AnalyzerRoot, 'types' | 'single' | 'ordered'>

/** Runtime-known input state used by strict evaluation. Not part of the public analyzer API. */
export interface AnalyzerRoot {
  types: string[] | undefined
  single: boolean | undefined
  ordered: boolean | undefined
  /** Canonical runtime types in focus order; an empty array means an exactly empty focus. */
  exactTypes?: string[]
  /**
   * `%resource` and `%rootResource` as the evaluation binds them, read from
   * the data. A missing entry means the input has no owning resource.
   */
  resources?: { resource?: ResourceState; rootResource?: ResourceState }
}

/**
 * Statically check one expression against the model: the spec's type safety and strict evaluation rules
 * (singleton misuse, wrong operand and argument types, incomparable equality)
 * plus unknown elements, functions, arities, type names, and variables.
 * See: https://hl7.org/fhirpath/STU3/en/index.html#type-safety-and-strict-evaluation
 */
export function analyzeExpression(expression: string, options?: AnalyzeOptions): AnalyzerDiagnostic[] {
  return analyzeExpressionDetailed(expression, options).diagnostics
}

/**
 * Analyzes one source site with only facts visible in that file. A declared root
 * does not prove which variables the later call provides. An input type read
 * from the call's own input argument (`inputFromArgument`) is the call that
 * runs the expression, so its variables are still checked; that type is used
 * only when the model knows it. The same holds for a declared root when the
 * call's own options bind the variables (`analyzeExpression`). A site whose call
 * binds variables the source cannot name (`openVariables`) may resolve any
 * `%variable` at runtime, so an unresolved one is reported as an
 * `unchecked-variable` warning under `reportUnchecked` instead of an error.
 * A site whose call may declare functions the source cannot name
 * (`openFunctions`) may replace any default function, so it is analyzed with
 * only the call's own function names and reports no unknown function.
 * DTO sites may also receive variables and functions from base classes, other
 * modules, or `project()`. Such sites know the type of the row's variables only,
 * omit unknown-variable diagnostics, and report an unknown function only when it
 * resembles a local column. A DTO
 * without a known root receives syntax checks only. Use `analyzeDto` when the
 * class and engine are loaded.
 */
export function analyzeSite(
  site: {
    expression: string
    inputType?: string
    /** `inputType` is the type of the call's input argument rather than a declared root. */
    inputFromArgument?: true
    dto?: true
    /** Variables declared by the expression's call site, such as inline env/vars options. */
    variables?: Readonly<Record<string, DeclaredVariable>>
    /** The call also binds variables the source cannot name — a computed key or spread in env/vars. */
    openVariables?: true
    /** Host function names the call's own `functions` option declares, of unknown arity and type. */
    callFunctions?: readonly string[]
    /** The call's options may declare host functions the source cannot name. */
    openFunctions?: true
    /** Functions the site's file declares — a DTO's column fields (see `columnFunctionDeclaration`). */
    functions?: Readonly<Record<string, DeclaredFunction>>
  },
  options?: AnalyzeOptions
): AnalyzerDiagnostic[] {
  const sourceVariables = (options as { [SOURCE_VARIABLE_DEFAULTS]?: SourceVariableDefaults } | undefined)?.[
    SOURCE_VARIABLE_DEFAULTS
  ]
  const variablePlan = (site as typeof site & { variablePlan?: SourceVariablePlan }).variablePlan
  const callFunctions = Object.fromEntries((site.callFunctions ?? []).map(name => [name, {}]))
  // A call's own functions win over defaults, as at runtime. A call that may
  // replace any of them leaves no default declaration standing.
  const declared: Record<string, DeclaredFunction> =
    site.openFunctions === true ? callFunctions : { ...site.functions, ...options?.functions, ...callFunctions }
  // A row binds its own variables over anything a class binds (`openNames`).
  const variables =
    site.dto === true
      ? PROJECT_ROW_VARIABLES
      : sourceSiteVariables(site.variables, variablePlan, options?.variables, sourceVariables)
  // A `resourceType` literal the model does not know is not a FHIR resource.
  const inputType =
    site.inputType !== undefined &&
    site.inputFromArgument === true &&
    options?.model?.resolveType(site.inputType) === undefined
      ? undefined
      : site.inputType
  const merged: ProjectedAnalyzeOptions = {
    ...options,
    openNames: site.dto === true,
    ...(inputType !== undefined && {
      inputType: site.dto === true ? columnInputTypes(options?.model, inputType) : inputType,
    }),
    functions: declared,
    ...(variables !== undefined && { variables }),
  }
  const diagnostics = analyzeExpression(site.expression, merged).filter(
    diagnostic => site.openFunctions !== true || diagnostic.code !== 'unknown-function'
  )
  if (site.dto !== true) {
    if (site.openVariables === true) {
      return diagnostics.flatMap(diagnostic => {
        if (diagnostic.code !== 'unknown-variable') {
          return [diagnostic]
        }
        if (options?.reportUnchecked !== true) {
          return []
        }
        return [
          {
            ...diagnostic,
            severity: 'warning' as const,
            code: 'unchecked-variable',
            message: `Environment variable %${diagnostic.name} was not checked: the call's env/vars names are not fully visible in source`,
          },
        ]
      })
    }
    // A site with a variable plan read its call's own options, so that call
    // binds the variables, as for an input-argument root.
    return inputType === undefined ||
      site.inputFromArgument === true ||
      variablePlan !== undefined ||
      options?.variables !== undefined
      ? diagnostics
      : diagnostics.filter(diagnostic => diagnostic.code !== 'unknown-variable')
  }
  if (site.inputType === undefined) {
    return diagnostics.filter(diagnostic => diagnostic.code === 'syntax')
  }
  const columns = Object.keys(site.functions ?? {})
  return diagnostics.filter(diagnostic => {
    // For `datatype-root`, see `checkDtoExpression`.
    if (diagnostic.code === 'unknown-variable' || diagnostic.code === 'datatype-root') {
      return false
    }
    if (diagnostic.code !== 'unknown-function') {
      return true
    }
    return diagnostic.name !== undefined && nearestName(diagnostic.name, columns) !== undefined
  })
}

/** `type` and the other types of its value kind that the model has, by canonical name. */
function sameKindTypes(model: ModelProvider | undefined, type: string): string[] {
  return model === undefined
    ? [type]
    : typesOfSameKind(type).flatMap(name => (name === type ? [type] : (canonicalFocusType(model, name) ?? [])))
}

/**
 * The types a DTO column's body runs on, for a class rooted at `root`. A call
 * may run it on another type of the root's value kind, such as an `integer`
 * column on a decimal. A projection gives its subject the root's own type.
 */
export function columnInputTypes(model: ModelProvider | undefined, root: string): string | string[] {
  const types = [...new Set(sameKindTypes(model, model?.resolveType(root) ?? root))]
  return types.length === 1 ? root : types
}

/** The resource a canonical type's path starts with: `FHIR.Observation` for `FHIR.Observation.component`. */
function owningResource(model: ModelProvider, type: string): string | undefined {
  const owner = model.resolveType(type.slice(model.namespace.length + 1).split('.')[0] as string)
  return owner !== undefined && model.isSubtypeOf(owner, `${model.namespace}.Resource`) ? owner : undefined
}

/** Whether a diagnostic reports `%resource` or `%rootResource` where the input has no owning resource. */
function readsNoOwner({ code, name }: AnalyzerDiagnostic): boolean {
  return code === 'unknown-variable' && (name === 'resource' || name === 'rootResource')
}

/** Recreate strict evaluation's vars prefix without flattening away engine/default insertion order. */
function sourceSiteVariables(
  siteEnvironment: Readonly<Record<string, DeclaredVariable>> | undefined,
  plan: SourceVariablePlan | undefined,
  engineEnvironment: Readonly<Record<string, DeclaredVariable>> | undefined,
  defaults: SourceVariableDefaults | undefined
): Record<string, DeclaredVariable> | undefined {
  if (
    siteEnvironment === undefined &&
    engineEnvironment === undefined &&
    defaults === undefined &&
    plan === undefined
  ) {
    return undefined
  }
  const variables: Record<string, DeclaredVariable> = { ...engineEnvironment, ...siteEnvironment }
  const declarations =
    plan?.inheritsDeclarations === false ? plan.declarations : { ...defaults?.declarations, ...plan?.declarations }
  const valueNames = [...(defaults?.values ?? [])]
  for (const name of plan?.values ?? []) {
    if (!valueNames.includes(name)) {
      valueNames.push(name)
    }
  }
  const end = plan?.before === undefined ? valueNames.length : valueNames.indexOf(plan.before)
  for (const name of valueNames.slice(0, end < 0 ? valueNames.length : end)) {
    variables[name] = varDeclaration(declarations[name] ?? {})
  }
  if (plan?.before === undefined) {
    for (const [name, declaration] of Object.entries(declarations)) {
      variables[name] ??= varDeclaration(declaration)
    }
  }
  return variables
}

/** `analyzeExpression` plus the element paths the expression touches and its inferred result type. */
export function analyzeExpressionDetailed(expression: string, options?: AnalyzeOptions): AnalysisDetails {
  let ast: AstNode
  try {
    ast = parse(expression)
  } catch (error) {
    /* v8 ignore start -- parse only throws syntax errors */
    if (!(error instanceof FhirPathSyntaxError)) {
      throw error
    }
    /* v8 ignore stop */
    return {
      diagnostics: [{ severity: 'error', code: 'syntax', message: error.message, span: error.span }],
      elementDependencies: [],
      result: { types: undefined, single: undefined, ordered: undefined },
    }
  }
  return analyzeAstDetailed(ast, withEvaluationVariables(options))
}

/** The options with the declarations derived from `env` and `vars` under the explicit `variables`. */
function withEvaluationVariables(options: AnalyzeOptions | undefined): AnalyzeOptions | undefined {
  if (options === undefined) return undefined
  const { env, envTypes, vars, varTypes } = options
  if (env === undefined && envTypes === undefined && vars === undefined && varTypes === undefined) return options
  const rest = withoutEvaluationValues(options)
  const explicit = normalizeEnvKeys(options.variables)
  const derived = evaluationVariables(options, options.model, false, (_name, expression, bound) => {
    const typed = { ...rest, variables: { ...bound, ...explicit } }
    return (
      typeof expression === 'string'
        ? analyzeExpressionDetailed(expression, typed)
        : analyzeAstDetailed(expression.ast, typed)
    ).result
  })
  return { ...rest, variables: { ...derived, ...explicit } }
}

/** The options with only their declarations: no `env`, `envTypes`, `vars`, or `varTypes`. */
export function withoutEvaluationValues(options: AnalyzeOptions): Omit<AnalyzeOptions, EvaluationValueOption> {
  const { env: _env, envTypes: _envTypes, vars: _vars, varTypes: _varTypes, ...declarations } = options
  return declarations
}

/** Analyze an already parsed expression, optionally with a runtime-derived input state. */
function analyzeAstDetailed(
  ast: AstNode,
  options?: AnalyzeOptions | RuntimeAnalyzeOptions,
  root?: AnalyzerRoot,
  observe?: NodeObserver
): AnalysisDetails {
  const analyzer = new Analyzer(options, root, observe)
  const state = analyzer.walk(ast, analyzer.rootState(), emptyScope())
  return {
    diagnostics: analyzer.diagnostics,
    elementDependencies: [...analyzer.dependencies],
    result: { types: state.types, single: state.single, ordered: state.ordered },
  }
}

/** What the analyzer knew at one node: the focus it was read on and what it yields. */
export interface NodeStates {
  input: StaticState
  result: StaticState
}

type NodeObserver = (node: AstNode, input: StaticState, result: StaticState) => void

/**
 * `analyzeExpressionDetailed` for a parsed expression, plus the states of each
 * of its nodes. The column compiler reads them to choose typed code. A node the
 * analyzer reads more than once keeps the union of what it saw. A type that only
 * the compiler needs still goes into the analyzer for every caller.
 */
export function analyzeAstStates(
  ast: AstNode,
  options?: AnalyzeOptions
): AnalysisDetails & { states: Map<AstNode, NodeStates> } {
  const states = new Map<AstNode, NodeStates>()
  const details = analyzeAstDetailed(ast, withEvaluationVariables(options), undefined, (node, input, result) => {
    const seen = states.get(node)
    states.set(
      node,
      seen === undefined
        ? { input, result }
        : { input: unionOfStates(seen.input, input), result: unionOfStates(seen.result, result) }
    )
  })
  return { ...details, states }
}

/**
 * Whether the type of an untyped input may change what is reported, apart from a path such as `name`, which
 * is an `unchecked-navigation`. True where the input itself is a value, as in `$this` or after `first()`,
 * because an operator may take it, and for a function with a rule for its input. `today()`, `count()`, and
 * `iif()` have no such rule and do not pass the input on.
 */
export function usesUntypedInput(expression: string, model: ModelProvider): boolean {
  const ast = bodyOf(expression)
  let uses = false
  if (ast !== undefined) {
    analyzeAstDetailed(ast, { model }, undefined, (node, input, result) => {
      uses ||= result.untypedSource === 'input' || (input.untypedSource === 'input' && readsInputType(node))
    })
  }
  return uses
}

/**
 * A host function has no signature here, and may declare the input it takes. `ofType()` takes any input,
 * but reports a type that the input cannot have.
 */
function readsInputType(node: AstNode): boolean {
  if (node.kind !== 'call') {
    return false
  }
  const signature = FUNCTION_SIGNATURES[node.name]
  return signature === undefined || signature.input !== undefined || node.name === 'ofType'
}

/** The state that covers both: every candidate type, and a fact only when both agree on it. */
function unionOfStates(a: StaticState, b: StaticState): StaticState {
  return {
    types: a.types === undefined || b.types === undefined ? undefined : [...new Set([...a.types, ...b.types])],
    single: a.single === b.single ? a.single : a.single === undefined || b.single === undefined ? undefined : false,
    ordered: a.ordered === b.ordered ? a.ordered : undefined,
  }
}

/** Analyze a parsed expression using facts from the actual evaluation focus. */
export function analyzeRuntimeAstDetailed(
  ast: AstNode,
  options: RuntimeAnalyzeOptions,
  root: AnalyzerRoot
): AnalysisDetails {
  return analyzeAstDetailed(ast, options, root)
}

class Analyzer {
  readonly diagnostics: AnalyzerDiagnostic[] = []
  readonly dependencies = new Set<string>()
  private readonly model: ModelProvider | undefined
  private readonly root: AnalyzerRoot
  private readonly runtime: boolean
  private readonly projected: boolean
  private readonly openNames: boolean
  /** The focus `$this` reads, innermost last; the root focus is always the first. */
  private readonly frames: StaticState[]
  /** Depths of `frames` entries pushed for a sort() key, where `$index` is undefined. */
  private readonly sortKeyFrames = new Set<number>()
  /** The host's function names, which a misspelled call may mean. */
  private readonly functionNames: readonly string[]
  /**
   * The host functions the node being walked can call: the host's, with those
   * of the bodies around the node over them, as `bodyContext` lays them.
   */
  private functions: NameTable<DeclaredFunction>
  private readonly declaredVariables: ReadonlyMap<string, AnalyzerVariableState>
  /** Each called body's own env, typed once because an env may hold a large table. */
  private readonly ownEnvs = new Map<Declaration, ReadonlyMap<string, AnalyzerVariableState>>()
  /** The function bodies being walked, as the evaluator's set of the same name holds them. */
  private readonly activeExpressionFunctions = new Set<Declaration>()
  /** Inside a called DTO column's body, where the row's DTO vars are not bound. */
  private inColumnBody = false
  /** The env the function bodies being walked lay over the host's, by bare name. */
  private bodyEnv: NameTable<AnalyzerVariableState> = EMPTY_TABLE
  /** Inside a body the call may never run. A call there that fits several declarations stays unknown, or each would walk all the others. */
  private inPossibleBody = false
  /** Walking a called body for its type alone, after it was reported on its declared input. */
  private typingBody = false
  /** The reports, at a call, of a variable a called column does not see, so a call to that call keeps the message. */
  private readonly variableReads = new WeakSet<AnalyzerDiagnostic>()
  /** Inside repeatedItems()'s exploratory walks, which read an unknown element as empty, as the runtime does. */
  private exploringRepeat = 0
  private readonly reportUnchecked: boolean
  /** Told the focus and result of each of the expression's own nodes as the walk leaves it. */
  private readonly observe: NodeObserver | undefined
  /** The root focus, one object so a walk can tell it is analyzing the focus itself. */
  private readonly rootFocus: StaticState
  private readonly focusTypeRules: FocusTypeRules = {
    resolve: parts => this.resolveTypeName(parts).type,
    passes: (type, parts) => typeMatches(this.model, type, parts, 'is'),
    isSubtypeOf: (type, base) => this.model?.isSubtypeOf(type, base) === true,
  }

  constructor(
    options: ProjectedAnalyzeOptions | RuntimeAnalyzeOptions | undefined,
    root: AnalyzerRoot | undefined,
    observe?: NodeObserver
  ) {
    this.observe = observe
    this.model = options?.model
    this.runtime = root !== undefined
    this.projected = options !== undefined && 'projected' in options && options.projected === true
    this.openNames = options !== undefined && 'openNames' in options && options.openNames === true
    this.reportUnchecked = options?.reportUnchecked === true
    const callable = options !== undefined && 'callable' in options && options.callable === true
    const inputType = options?.inputType
    // The root focus is a real collection, so its order is defined even when
    // its types and cardinality are not.
    this.root =
      root ??
      (inputType === undefined
        ? { types: undefined, single: undefined, ordered: true }
        : singleState(
            (typeof inputType === 'string' ? [inputType] : [...new Set(inputType)]).map(
              type => this.model?.resolveType(type) ?? type
            )
          ))
    this.functionNames = Object.keys(options?.functions ?? {})
    this.functions = recordTable(options?.functions ?? {})
    this.declaredVariables = new Map(Object.entries(normalizeEnvKeys(options?.variables)))
    this.rootFocus = {
      types: this.root.types,
      single: this.root.single,
      ordered: this.root.ordered,
      // Strict evaluation gives a root a type only for data that has it: JSON says it in
      // `resourceType`, a declared datatype root refuses JSON, and a DTO types its subject.
      rawInput: !this.runtime,
      ...(!callable && { holdsItem: true }),
      ...(this.root.types === undefined && { untypedSource: 'input' }),
      ...(this.root.exactTypes !== undefined && { exactTypes: this.root.exactTypes }),
    }
    this.frames = [this.rootFocus]
  }

  rootState(): StaticState {
    return this.rootFocus
  }

  /** `$this`: the item a lambda runs on, or the root. */
  private focusState(): StaticState {
    return this.frames.at(-1) as StaticState
  }

  /**
   * `%resource` or `%rootResource`. A resource root is its own resource. For
   * another root, the runtime reads them from the input's ancestry: a backbone
   * element's `%resource` is the resource its type path starts with, and the
   * container of a contained resource can be any resource, so `%rootResource`
   * is unknown. Undefined when the evaluation's input has no owning resource.
   */
  private resourceState(name: 'resource' | 'rootResource'): StaticState | undefined {
    const resources = this.root.resources
    if (resources !== undefined) {
      return resources[name]
    }
    const model = this.model
    const types = this.root.types
    if (model === undefined || types === undefined) return this.rootState()
    const resource = `${model.namespace}.Resource`
    if (types.every(type => model.isSubtypeOf(type, resource))) return this.rootState()
    if (this.projected && types.some(type => model.isSubtypeOf(type, `${model.namespace}.Element`))) return undefined
    if (name === 'rootResource') return singleState(undefined)
    const owners = types.map(type => owningResource(model, type))
    return owners.every(owner => owner !== undefined) ? singleState([...new Set(owners)]) : singleState(undefined)
  }

  walk(node: AstNode, input: StaticState, scope: VariableScope): StaticState {
    const result = this.walkNode(node, input, scope)
    // A called body's nodes belong to the body, whose names its own class resolves.
    if (this.activeExpressionFunctions.size === 0) {
      this.observe?.(node, input, result)
    }
    return result
  }

  private walkNode(node: AstNode, input: StaticState, scope: VariableScope): StaticState {
    switch (node.kind) {
      case 'null':
        // The empty literal `{}` is statically at most one item, so it satisfies
        // singleton operands (`{} + 1`, `{} and true` are spec-legal).
        return singleState([])
      case 'boolean':
        return singleState(['System.Boolean'])
      case 'string':
        return singleState(['System.String'])
      case 'number':
        return singleState([
          node.isLong ? 'System.Long' : node.isDecimal ? 'System.Decimal' : integerLiteral(node.text).type,
        ])
      case 'date':
        return singleState(['System.Date'])
      case 'dateTime':
        return singleState(['System.DateTime'])
      case 'time':
        return singleState(['System.Time'])
      case 'quantity':
        return singleState(['System.Quantity'])
      case 'external':
        return this.walkExternal(node, scope)
      case 'special':
        return this.walkSpecial(node)
      case 'identifier':
        return this.walkIdentifier(node, input)
      case 'dot':
        // One scope threads the whole chain, so defineVariable() in an earlier
        // link is visible to later links — exactly like the runtime.
        return this.walk(node.right, this.walk(node.left, input, scope), scope)
      case 'indexer': {
        const target = this.walk(node.target, input, scope)
        const index = this.walk(node.index, input, scope)
        this.requireOrdered(target, node.target.span, 'The indexer')
        this.requireKind(index, 'Numeric', node.index.span, 'the indexer expects a single Integer')
        return withSingle(target, true)
      }
      case 'call':
        return this.walkCall(node, input, scope)
      case 'unary': {
        const operand = this.walk(node.operand, input, scope)
        this.requireKind(operand, 'Numeric', node.operand.span, `unary '${node.operator}' expects a single number`)
        return {
          types: signedTypes(node.operator, operand.types),
          single: operand.single,
          ordered: operand.ordered,
        }
      }
      case 'binary':
        return this.walkBinary(node, input, scope)
      case 'typeOp':
        return this.walkTypeOp(node, input, scope)
      case 'instance':
        return this.walkInstance(node, input, scope)
      /* v8 ignore start -- exhaustive fallback */
      default: {
        const unreachable: never = node
        throw new Error(`Unhandled node ${String(unreachable)}`)
      }
      /* v8 ignore stop */
    }
  }

  /**
   * `%name`: defineVariable() bindings and built-in variables resolve with their
   * known state; anything else is an undefined variable (spec "Environment variables"), the same
   * check the runtime applies. Host-supplied variables must be declared to the
   * analyzer (AnalyzeOptions is the place this will grow).
   */
  private walkExternal(node: AstNode & { kind: 'external' }, scope: VariableScope): StaticState {
    const defined = scope.vars.get(node.name)
    if (defined !== undefined) {
      return defined
    }
    const declared = this.declaredVariable(node.name)
    if (declared !== undefined) {
      return this.declaredVariableState(declared, node.name)
    }
    if (this.openNames) {
      return UNKNOWN
    }
    switch (node.name) {
      case 'context':
        return this.rootState()
      case 'resource':
      case 'rootResource':
        return this.resourceState(node.name) ?? this.unavailable(node)
      default:
        break
    }
    if (builtInConstant(node.name) !== undefined) {
      return singleState(['System.String'])
    }
    // A dynamically-named defineVariable() earlier in the chain may have bound
    // this name, so reporting it as undefined could be wrong — stay quiet.
    if (!scope.hasDynamic) {
      this.report('unknown-variable', `Undefined environment variable %${node.name}`, node.span, 'error', node.name)
    }
    return UNKNOWN
  }

  /** `%resource` or `%rootResource` on an input with no owning resource, where the runtime throws. */
  private unavailable({ name, span }: AstNode & { kind: 'external' }): StaticState {
    this.report('unknown-variable', noOwningResource(name), span, 'error', name)
    return UNKNOWN
  }

  /**
   * The declaration `%name` reads where no defineVariable() binds it: the env
   * of the function bodies around it, then the host's. A called DTO column's
   * body reads no var declaration.
   */
  private declaredVariable(name: string): AnalyzerVariableState | undefined {
    const declared = this.bodyEnv.get(name) ?? this.declaredVariables.get(name)
    return declared !== undefined && this.inColumnBody && VAR_DECLARATION in declared ? undefined : declared
  }

  private walkSpecial(node: AstNode & { kind: 'special' }): StaticState {
    if (node.name === 'this') {
      return this.focusState()
    }
    if (node.name === 'index' && this.sortKeyFrames.has(this.frames.length)) {
      // The runtime hides $index in a sort key: sorting does not visit items in order.
      this.report('unknown-variable', '$index is undefined inside sort() keys', node.span)
      return UNKNOWN
    }
    return node.name === 'index' ? singleState(['System.Integer']) : UNKNOWN
  }

  /**
   * A quantity's components (spec "Quantity" literals: `value` and `unit`), the one System type
   * with navigable elements. The runtime reads them off the quantity's raw
   * `{ value, unit }` shape (a `toQuantity()` result, a quantity literal), so
   * the analyzer must know them too or flag working navigation.
   */
  private static readonly SYSTEM_QUANTITY_ELEMENTS: ReadonlyMap<string, ElementInfo> = new Map([
    ['value', { types: ['System.Decimal'], isCollection: false, isChoice: false }],
    ['unit', { types: ['System.String'], isCollection: false, isChoice: false }],
  ])

  private walkIdentifier(node: AstNode & { kind: 'identifier' }, input: StaticState): StaticState {
    // Navigating from a statically empty input yields empty — nothing to check.
    if (input.types !== undefined && input.types.length === 0) {
      return singleState([])
    }
    const exactTypes = input.exactTypes?.filter(type => rootTypeMatches(this.model, type, node.name))
    if (exactTypes !== undefined && exactTypes.length > 0) {
      return {
        types: input.types === undefined ? undefined : this.typesNamed(input.types, node.name),
        single: input.single,
        ordered: singletonOrder(input.single, input.ordered),
        exactTypes,
        ...(input.rawInput === true && { rawInput: true }),
      }
    }
    if (input.types === undefined) {
      // Even with an unknown input, a root identifier naming a model type anchors
      // the state — this is what checks `Patient.nope` without an inputType option.
      // As at runtime, a lowercase name is an element, never a primitive type.
      const asType = isTypeIdentifier(node.name)
        ? (this.model?.resolveType(node.name) ?? resolveSystemTypeName(node.name))
        : undefined
      // A type name states the type of the input. After a variable it is reported
      // too, because it selects nothing when the variable holds another type.
      const source = asType !== undefined && input.untypedSource === 'input' ? undefined : input.untypedSource
      if (source !== undefined && this.reportUnchecked) {
        this.report(
          'unchecked-navigation',
          source === 'input'
            ? `Element '${node.name}' was not checked: the input type is unknown; start the path with a resource type or declare the input type`
            : `Element '${node.name}' after untyped environment variable ${source} was not checked; declare the variable's type`,
          node.span,
          'warning',
          node.name
        )
      }
      return asType === undefined ? { ...UNKNOWN, ordered: input.ordered } : singleState([asType])
    }
    const asType = this.model?.resolveType(node.name) ?? resolveSystemTypeName(node.name)
    // Root rule: an identifier naming the type of the context, its supertype, or its subtype filters the context.
    {
      const matchingTypes = asType === undefined ? [] : this.typesNamed(input.types, node.name)
      if (asType !== undefined && matchingTypes.length > 0) {
        // JSON input has a type only through its resourceType (values/typed-value.ts),
        // so a non-resource name never matches it and the whole path navigates to
        // empty. Typed input of that type matches.
        if (input.rawInput === true && !asType.startsWith('System.') && !this.isResourceType(asType)) {
          this.report(
            'datatype-root',
            `'${node.name}' is not a resource type, and a type-name root matches JSON input only by its resourceType, so this is empty on JSON input — navigate from the input with a relative path`,
            node.span
          )
        }
        // No exact type matches the name, so the static types answer, as after ofType().
        const { exactTypes: _, holdsItem, ...rest } = input
        const keepsAll = holdsItem === true && input.types.every(type => matchingTypes.includes(type))
        return { ...rest, types: matchingTypes, ...(keepsAll && { holdsItem }) }
      }
    }
    const found: string[] = []
    // The data may not hold every type, least of all one `typesHolding` adds, here or in an earlier
    // step. So the element is surely a collection only when each input type that has it repeats it.
    let repeats = false
    let inputRepeats = true
    // Reference targets (Reference.targetProfile) accumulate so a later
    // resolve() yields their union; one unconstrained reference makes the
    // whole set unknown.
    let targets: string[] | undefined = []
    for (const type of this.typesHolding(input.types, node.name)) {
      const element =
        type === 'System.Quantity'
          ? Analyzer.SYSTEM_QUANTITY_ELEMENTS.get(node.name)
          : this.model?.getElement(type, node.name)
      if (element) {
        // elementDependencies names model elements; System.Quantity's components
        // are not ones (there is no FHIR `Quantity.value` dependency here).
        if (!type.startsWith('System.')) {
          this.dependencies.add(`${typeLocalName(type)}.${node.name}`)
        }
        repeats ||= element.isCollection
        inputRepeats &&= element.isCollection || !input.types.includes(type)
        for (const elementType of element.types) {
          found.push(this.canonicalize(elementType))
        }
        if (element.types.some(elementType => typeLocalName(elementType) === 'Reference')) {
          targets = this.mergeTargets(targets, element)
        }
      }
    }
    if (found.length === 0) {
      const subtypes = this.subtypesWithElement(input.types, node.name)
      if (subtypes.length > 0) {
        // The data may hold such a subtype, as a Bundle entry holds a Patient, so this error depends on the data.
        this.report(
          'subtype-element',
          `Element '${node.name}' is not defined on ${describeTypes(input.types)}, only on subtypes such as ${subtypes.slice(0, 3).join(', ')}; select one with ofType()`,
          node.span,
          'error',
          node.name
        )
      } else if (this.model) {
        const hint = this.isChoiceKeyMisuse(input.types, node.name)
          ? '; choice elements use their stem name'
          : didYouMean(node.name, this.elementNames(input.types))
        this.report(
          'unknown-element',
          `Element '${node.name}' is not defined on ${describeTypes(input.types)}${hint}`,
          node.span,
          'error',
          node.name
        )
      }
      if (this.exploringRepeat > 0) {
        return { types: [], single: true, ordered: true }
      }
      // A resource type name that is not the input's still names the type the
      // rest of the path reads, as type-level inference reads it. The runtime
      // result is empty either way.
      return asType !== undefined && isTypeIdentifier(node.name) && this.isResourceType(asType)
        ? singleState([asType])
        : { ...UNKNOWN, ordered: input.ordered }
    }
    const single = singleAnd(input.single, !repeats || (inputRepeats ? false : undefined))
    const state: StaticState = {
      types: [...new Set(found)],
      single,
      ordered: singletonOrder(single, input.ordered),
    }
    if (targets !== undefined && targets.length > 0) {
      state.targets = [...new Set(targets)]
    }
    return state
  }

  /**
   * The input types a type name at the start of a path keeps, as the runtime
   * filters items by type. A type the name matches stays. A supertype of the
   * named type narrows to it, because the data may hold one, as `contained`
   * holds a `Medication`.
   */
  private typesNamed(types: readonly string[], name: string): string[] {
    const named = isTypeIdentifier(name) ? this.model?.resolveType(name) : undefined
    const kept = types.flatMap(type => {
      if (rootTypeMatches(this.model, type, name)) {
        return [type]
      }
      return named !== undefined && this.isTypeCompatible(named, type) ? [named] : []
    })
    return [...new Set(kept)]
  }

  /**
   * True when `canonical` is the model's Resource base or derives from it —
   * the types whose instances carry a resourceType discriminator. A model
   * without a Resource base cannot make the distinction, so the check stays
   * permissive there.
   */
  private isResourceType(canonical: string): boolean {
    const base = this.model?.resolveType('Resource')
    return base === undefined || this.model?.isSubtypeOf(canonical, base) === true
  }

  private canonicalize(elementType: string): string {
    if (elementType.startsWith('System.')) {
      return elementType
    }
    return this.model?.resolveType(elementType) ?? elementType
  }

  /**
   * A Reference-typed element's targets folded into the accumulated set.
   * One unconstrained reference makes the whole set unknown, and unknown
   * stays unknown; otherwise the result is the canonicalized union.
   */
  private mergeTargets(current: string[] | undefined, element: ElementInfo): string[] | undefined {
    if (current === undefined || element.referenceTargets === undefined) {
      return undefined
    }
    return [...current, ...element.referenceTargets.map(target => this.canonicalize(target))]
  }

  /**
   * True for `valueQuantity`-style keys whose stem is a choice element on one of the
   * input types: the choice-key split `jsonElement()` reads too.
   */
  private isChoiceKeyMisuse(types: string[], name: string): boolean {
    const model = this.model
    return model !== undefined && types.some(type => choiceElementOfKey(model, type, name) !== undefined)
  }

  /** The subtypes of the input types that define `name`, sorted. */
  private subtypesWithElement(types: string[], name: string): string[] {
    const model = this.model
    if (model?.subtypesOf === undefined) {
      return []
    }
    const found = new Set<string>()
    for (const type of types) {
      for (const subtype of model.subtypesOf(type) ?? []) {
        if (model.getElement(subtype, name) !== undefined) found.add(subtype)
      }
    }
    return [...found].sort()
  }

  /**
   * The types an element is read from: the input types, and the subtypes that
   * have it of a type that lacks it. In `$this.combine(contained).subject` on an
   * Account, a contained resource may be of any type, and `subject` may then be a
   * CodeableConcept. When no input type has the element, there is nothing to add:
   * the caller reports that only subtypes do.
   */
  private typesHolding(types: string[], name: string): string[] {
    const lacking = types.filter(type => this.model?.getElement(type, name) === undefined)
    return lacking.length === 0 || lacking.length === types.length
      ? types
      : [...types, ...this.subtypesWithElement(lacking, name)]
  }

  /** Every element name the input types can offer, for typo suggestions. */
  private elementNames(types: string[]): string[] {
    if (this.model?.listElements === undefined) {
      return []
    }
    const names: string[] = []
    for (const type of types) {
      const elements = this.model.listElements(type)
      if (elements !== undefined) {
        names.push(...elements)
      }
    }
    return names
  }

  /**
   * A call: resolve the function (built-ins first — EvaluateOptions.functions
   * cannot override them either), then hand each concern to its own step:
   * arity, input shape, arguments, per-function effects, result.
   */
  private walkCall(node: AstNode & { kind: 'call' }, input: StaticState, scope: VariableScope): StaticState {
    const registered = functions.get(node.name)
    const custom = registered === undefined ? this.declarationFor(node.name, input) : undefined
    const resolved = registered ?? custom
    if (resolved === undefined) {
      this.report(
        'unknown-function',
        `Unrecognized function '${node.name}'${didYouMean(node.name, [...functions.keys(), ...this.functionNames])}`,
        node.span,
        'error',
        node.name
      )
      this.walkArguments(node, this.toSignature(), input, scope)
      return UNKNOWN
    }
    this.checkArity(node, arityOf(resolved))
    if (custom !== undefined) {
      this.checkRecursion(node, custom)
    }
    const signature =
      (registered !== undefined ? FUNCTION_SIGNATURES[node.name] : undefined) ?? this.toSignature(custom?.signature)
    this.checkCallInput(node, signature, input)
    const { argStates, typeTarget } = this.walkArguments(node, signature, input, scope)
    if (node.name === 'defineVariable') {
      this.registerVariable(node, input, argStates, scope)
    }
    this.checkRegexPattern(node)
    this.checkIntervalPrecision(node, input, argStates)
    this.checkDateFormat(node, input)
    this.checkOrderableInput(node, input)
    this.checkToStringInput(node, input)
    this.checkStringConversion(node)
    // ofType(X) filters and as(X) casts: both narrow to the named type,
    // intersected with the known candidates.
    if ((node.name === 'ofType' || node.name === 'as') && typeTarget !== undefined) {
      return {
        types: this.narrowTypes(input, typeTarget, node.span),
        single: input.single,
        ordered: singletonOrder(input.single, input.ordered),
      }
    }
    const result =
      this.expressionFunctionResult(node, custom, input, scope) ?? applyResultRule(signature.result, input, argStates)
    const onEmptyFocus = custom && this.emptyFocusResult(node, custom, input, scope)
    if (onEmptyFocus === undefined) {
      return callResult(result, this.runtime)
    }
    // The first declaration may not run, so it never makes the call a collection.
    const single = result.single && (onEmptyFocus.single || undefined)
    return callResult({ ...unionStates([result, onEmptyFocus]), single }, this.runtime)
  }

  /**
   * What a call also yields when its focus is empty at run time, which runs the
   * first declaration of the name. Undefined where `chosen` covers the first, or
   * the focus surely holds an item. Unknown in a body that may never run, which
   * walks no other body.
   */
  private emptyFocusResult(
    node: AstNode & { kind: 'call' },
    chosen: Declaration,
    input: StaticState,
    scope: VariableScope
  ): StaticStateLike | undefined {
    const first = declarations(this.functions, node.name)[0]
    const holdsItem = input.holdsItem === true || (input.exactTypes?.length ?? 0) > 0
    if (first === undefined || first === chosen || chosen.possibleBodies?.includes(first) === true || holdsItem) {
      return undefined
    }
    if (this.inPossibleBody) {
      return UNKNOWN
    }
    const reported = this.diagnostics.length
    const empty = singleState([])
    const result =
      this.expressionFunctionResult(node, first, empty, scope, false) ??
      applyResultRule(this.toSignature(first.signature).result, empty, [])
    this.diagnostics.length = reported
    return result
  }

  /**
   * Reports a call that always recurses. A call inside a body is part of the
   * call to it, which is the one reported. Only the first declaration of a name
   * is certain to run, because an empty focus runs it too.
   */
  private checkRecursion(node: AstNode & { kind: 'call' }, declaration: Declaration): void {
    if (this.activeExpressionFunctions.size > 0 || declaration !== declarations(this.functions, node.name)[0]) {
      return
    }
    const repeated = certainRecursion(node.name, this.functions)
    if (repeated !== undefined) {
      this.report(
        'recursive-call',
        `Function '${repeated}' calls itself, directly or through another function`,
        node.span,
        'error',
        repeated
      )
    }
  }

  /** Apply the expression-body and criteria rules in one place for signed and unsigned declarations. */
  private expressionFunctionResult(
    node: AstNode & { kind: 'call' },
    declaration: Declaration | undefined,
    input: StaticState,
    scope: VariableScope,
    chosen = true
  ): StaticState | undefined {
    if (declaration?.expression === undefined) {
      // The focus does not choose one declaration: the call yields what any of
      // them does, and reports nothing from a body it may never run.
      const possible = this.inPossibleBody ? undefined : declaration?.possibleBodies
      return possible === undefined
        ? undefined
        : unionStates(
            possible.map(
              candidate =>
                this.expressionFunctionResult(node, candidate, input, scope, false) ??
                applyResultRule(this.toSignature(candidate.signature).result, input, [])
            )
          )
    }
    if (this.runtime && !this.typingBody && declaration.signature?.input?.types !== undefined) {
      // Strict evaluation reports a body on its declared input, as `analyzeDto`
      // does for a column: a branch may be for another type the body accepts.
      // The focus only types the call.
      const declared = this.expressionBodyInput(declaration, { ...input, types: undefined })
      this.walkExpressionFunction(node, declaration, declared, scope, chosen)
      const reported = this.diagnostics.length
      this.typingBody = true
      try {
        return this.expressionFunctionResult(node, declaration, input, scope, chosen)
      } finally {
        this.typingBody = false
        this.diagnostics.length = reported
      }
    }
    const bodyInput = this.expressionBodyInput(declaration, input)
    if (declaration.criteria === true) {
      this.walkExpressionFunction(node, declaration, bodyInput, scope, chosen)
      return singleState(['System.Boolean'])
    }
    if (declaration.signature?.result === undefined) {
      return this.walkExpressionFunction(node, declaration, bodyInput, scope, chosen)
    }
    // A DTO column yields what its body yields. Its `type` or `enum` is a claim
    // about the row's value, which types the call only where the body does not.
    if (declaration[COLUMN_FUNCTIONS] !== undefined) {
      const yielded = this.walkExpressionFunction(node, declaration, bodyInput, scope, chosen)
      return yielded.types === undefined ? undefined : yielded
    }
    // The declared result types the call, and the body still says which names it reads.
    this.walkExpressionFunction(node, declaration, bodyInput, scope, chosen)
    return undefined
  }

  /**
   * The types an expression body runs on: the focus types dispatch admits
   * (`unsatisfiedInput`), or what the declared input type may hold when the
   * focus is unknown.
   */
  private expressionBodyInput(declaration: Declaration, callInput: StaticState): StaticState {
    const declared = declaration.signature?.input?.types
    if (declared === undefined) {
      return callInput
    }
    const types = declared
      .map(type =>
        this.model === undefined ? resolveSystemTypeName(typeLocalName(type)) : canonicalFocusType(this.model, type)
      )
      .filter((type): type is string => type !== undefined)
    if (types.length === 0) {
      return callInput
    }
    const focus = callInput.types
    const running =
      focus === undefined
        ? types.flatMap(type => sameKindTypes(this.model, type))
        : // An admitted type runs as it is, and a supertype of the root may also hold the root's values.
          focus.flatMap(type =>
            unsatisfiedInput(this.model, types, [type]) === undefined
              ? [type, ...types.filter(declared => this.model?.isSubtypeOf(declared, type) === true)]
              : []
          )
    return {
      types: [...new Set(running.length > 0 || focus?.length === 0 ? running : types)],
      single: callInput.single,
      ordered: callInput.ordered,
      ...(callInput.targets !== undefined && { targets: callInput.targets }),
      ...(callInput.holdsItem === true && { holdsItem: true }),
    }
  }

  /**
   * Infer a literal expression-function body under its call focus and
   * temporary local environment declarations. A static analysis drops the
   * body's diagnostics, whose spans index the body's source, except for the
   * undefined names it reads. The call reports those, when the focus chose this
   * declaration (`reportsUnbound`). An engine function reads its caller's names,
   * so the outermost call reports every one. A DTO column binds its own, so the
   * call reports only a name that the caller could supply
   * (`reportUnboundColumnName`), and the column's class the others.
   */
  private walkExpressionFunction(
    node: AstNode & { kind: 'call' },
    declaration: Extract<Declaration, { expression: unknown }>,
    input: StaticState,
    callerScope: VariableScope,
    reportsUnbound: boolean
  ): StaticState {
    const { name } = node
    const ownFunctions = columnFunctions(declaration)
    const ownVariables = ownFunctions !== undefined
    if (this.activeExpressionFunctions.has(declaration)) {
      return UNKNOWN
    }
    const ast = bodyOf(declaration.expression)
    if (ast === undefined) {
      return UNKNOWN
    }
    // A DTO column starts with no variables (`ownVariables`), so caller defineVariable()
    // bindings cannot shadow its own env or supply names it does not bind.
    const functionScope: VariableScope = ownVariables ? { vars: new Map(), hasDynamic: false } : forkScope(callerScope)
    const typed = this.runtime ? runtimeAnalyzerEnvironmentVariables : analyzerEnvironmentVariables
    const ownEnv =
      this.ownEnvs.get(declaration) ?? new Map(Object.entries(typed(declaration.env, declaration.envTypes, this.model)))
    this.ownEnvs.set(declaration, ownEnv)
    // The function's own values hide the caller's variables of the same names (`bodyContext`).
    const own = normalizeEnvKeys(declaration.env)
    for (const name of Object.keys(own)) {
      functionScope.vars.delete(name)
    }
    const diagnosticCount = this.diagnostics.length
    const { functions: callerFunctions, bodyEnv: callerEnv, inColumnBody, inPossibleBody } = this
    // Both lie over the caller's, which a function the body calls reads too (`bodyContext`).
    this.functions = overlaid(callerFunctions, ownFunctions)
    this.inColumnBody = inColumnBody || ownVariables
    // A declaration types a value of the function's own or of its caller's env. It types no variable, and
    // supplies no value: only a static check of an engine function takes it as a promise that the caller does.
    const promised = !ownVariables && !this.runtime
    const typedNames = [...ownEnv].filter(([name]) => {
      const read = this.declaredVariable(name)
      return Object.hasOwn(own, name) || (read === undefined ? promised : !(VAR_DECLARATION in read))
    })
    this.bodyEnv = overlaid(callerEnv, new Map(typedNames))
    this.inPossibleBody = inPossibleBody || !reportsUnbound
    let result = UNKNOWN
    this.activeExpressionFunctions.add(declaration)
    this.frames.push(input)
    try {
      result = this.walk(ast, input, functionScope)
      return result
    } finally {
      // The reports below are about the call, whose name the caller's table resolves.
      this.functions = callerFunctions
      this.bodyEnv = callerEnv
      if (this.runtime) {
        for (const diagnostic of this.diagnostics.slice(diagnosticCount)) {
          diagnostic.message = `Custom function '${name}': ${diagnostic.message}`
        }
      } else {
        const dropped = this.diagnostics.splice(diagnosticCount)
        // One report for each name, however often the body reads it.
        const once = (code: string): AnalyzerDiagnostic[] => [
          ...new Map(dropped.filter(found => found.code === code).map(found => [found.message, found])).values(),
        ]
        const unbound = once('unknown-variable')
        const unknown = [...unbound, ...once('unknown-function')]
        const unowned = unbound.filter(readsNoOwner).slice(0, 1)
        if (!reportsUnbound) {
          // The focus did not choose this declaration, so its body may never run.
        } else if (!ownVariables && this.activeExpressionFunctions.size > 1) {
          // Another body makes this call, so the call to that body reports what this one reads.
          this.diagnostics.push(...unknown)
        } else if (!ownVariables || unowned.length > 0) {
          for (const { code, message, name: read } of ownVariables ? unowned : unknown) {
            this.report(code, `In '${name}()', ${message}`, node.span, 'error', read)
          }
        } else {
          this.reportUnboundColumnName(node, declaration[COLUMN_NAMES], unbound, callerScope)
        }
      }
      this.frames.pop()
      this.activeExpressionFunctions.delete(declaration)
      this.inColumnBody = inColumnBody
      this.inPossibleBody = inPossibleBody
    }
  }

  /**
   * Reports, at a call to a DTO column, the first name its body reads that the
   * call leaves unbound and that the column's class or the caller binds: a
   * variable of either, which a called column does not see, or a name the caller
   * supplies, a `callerEnv` name or a row name (`PROJECT_ROW_VARIABLES`). Any
   * other unbound name is the class's own error, reported on the class. A
   * variable's report from a column this one calls keeps its message.
   */
  private reportUnboundColumnName(
    node: AstNode & { kind: 'call' },
    names: ColumnNames | undefined,
    unbounds: readonly AnalyzerDiagnostic[],
    callerScope: VariableScope
  ): void {
    for (const unbound of unbounds) {
      const variable = unbound.name
      if (variable === undefined) {
        continue
      }
      const column = `Column '${node.name}()' reads %${variable}`
      const declared = this.declaredVariables.get(variable)
      if (
        this.variableReads.has(unbound) ||
        names?.vars.includes(variable) === true ||
        callerScope.vars.has(variable) ||
        (declared !== undefined && VAR_DECLARATION in declared)
      ) {
        this.report(
          'unknown-variable',
          `${column} from its caller's env; the variable '${variable}' does not reach a column that runs as a function`,
          node.span,
          'error',
          variable
        )
        this.variableReads.add(this.diagnostics.at(-1) as AnalyzerDiagnostic)
        return
      }
      if (names?.callerEnv.includes(variable) === true) {
        this.report(
          'unknown-variable',
          `${column} from its caller's env, which does not declare it; ` +
            `declare '${variable}' in the calling class's callerEnv or env, or pass it in the call's env`,
          node.span,
          'error',
          variable
        )
        return
      }
      // A calling class's row binds these, so only a call outside a projection reaches here.
      if (names !== undefined && Object.hasOwn(PROJECT_ROW_VARIABLES, variable)) {
        this.report(
          'unknown-variable',
          `${column}, which a projection row binds; outside a projection, pass '${variable}' in the call's env`,
          node.span,
          'error',
          variable
        )
        return
      }
    }
  }

  /** Convert one declared environment value into the same state used for scoped variables. */
  private declaredVariableState(declared: AnalyzerVariableState, name?: string): StaticState {
    const exactTypes = this.runtime && isRuntimeAnalyzerVariable(declared) ? declared.exactTypes : undefined
    return {
      types: declared.types?.map(type => this.canonicalize(type)),
      single: declared.single,
      ordered: singletonOrder(declared.single, declared.ordered),
      ...(declared.targets !== undefined && { targets: declared.targets.map(type => this.canonicalize(type)) }),
      ...(exactTypes !== undefined && { exactTypes }),
      ...(declared.types === undefined && name !== undefined && { untypedSource: `%${name}` }),
    }
  }

  /**
   * Selects a host declaration from the focus. An empty focus runs the first
   * one, as `resolveByInput` does. One match keeps its full signature. Several matches are merged conservatively. No match merges their
   * input types so `checkCallInput` can report one error.
   */
  private declarationFor(name: string, input: StaticState): Declaration | undefined {
    const candidates = declarations(this.functions, name)
    if (candidates.length <= 1 || input.types?.length === 0) {
      return candidates[0]
    }
    if (this.runtime && (input.exactTypes !== undefined || this.model === undefined)) {
      const resolution = resolveByInput(
        this.model,
        candidates,
        candidate => candidate.signature?.input?.types,
        input.exactTypes ?? []
      )
      return 'resolved' in resolution ? resolution.resolved : mergedDeclaration(candidates)
    }
    const focus = input.types ?? []
    const fitting = candidates.filter(
      candidate => unsatisfiedInput(this.model, candidate.signature?.input?.types, focus) === undefined
    )
    if (fitting.length === 1) {
      return fitting[0]
    }
    const possible = fitting.length === 0 ? candidates : fitting
    return { ...mergedDeclaration(possible), possibleBodies: possible }
  }

  private checkArity(node: AstNode & { kind: 'call' }, arity: { minArity?: number; maxArity?: number }): void {
    const minArity = arity.minArity ?? 0
    const maxArity = arity.maxArity ?? Number.POSITIVE_INFINITY
    if (node.args.length < minArity || node.args.length > maxArity) {
      this.report(
        'wrong-arity',
        `Function '${node.name}' expects ${describeArity(minArity, maxArity)}, got ${node.args.length}`,
        node.span
      )
    }
  }

  /** The signature's input constraints: cardinality, ordering, value kind, and declared types. */
  private checkCallInput(node: AstNode & { kind: 'call' }, signature: FunctionSignature, input: StaticState): void {
    if (!signature.input) {
      return
    }
    if (signature.input.ordered === true) {
      this.requireOrdered(input, node.span, `${node.name}()`)
    }
    // A function written for one type (a DTO column), called on a focus
    // that can never be that type. `unsatisfiedInput` holds the same rule the
    // engine applies, so the two halves agree on what counts as a mistake.
    const unsatisfied =
      input.types === undefined ? undefined : unsatisfiedInput(this.model, signature.input.types, input.types)
    if (unsatisfied !== undefined) {
      this.report(
        'input-type',
        `${node.name}() expects ${unsatisfied.wanted.join(' | ')} as input, found ${describeTypes(unsatisfied.found)}`,
        node.span
      )
    }
    if (signature.input.singleton && input.types !== undefined && input.single === false) {
      this.report(
        'singleton-required',
        `${node.name}() expects a single item as input, but this is a collection (FHIRPath strict evaluation)${NARROW_HINT}`,
        node.span
      )
    }
    if (signature.input.kind) {
      this.requireKind(
        singleState(input.types),
        signature.input.kind,
        node.span,
        `${node.name}() expects a ${signature.input.kind} input`
      )
    }
  }

  /**
   * Walk every argument per its spec — lambdas against a $this frame,
   * type names against the model, values against $this — collecting the
   * analyzed state per position (undefined for type-name positions). Each
   * argument gets its own scope copy, like the runtime's per-argument fork.
   */
  private walkArguments(
    node: AstNode & { kind: 'call' },
    signature: FunctionSignature,
    input: StaticState,
    scope: VariableScope
  ): { argStates: (StaticState | undefined)[]; typeTarget: string | undefined } {
    const argStates: (StaticState | undefined)[] = []
    let typeTarget: string | undefined
    const keys = sortKeys(node)
    node.args.forEach((argument, index) => {
      const spec = signature.args?.[index] ?? signature.args?.at(-1)
      if (spec === 'expression' || spec === 'condition' || spec === 'sort-key') {
        // sort() reads a key without its direction, as the runtime does.
        const body = spec === 'sort-key' ? (keys[index]?.expression ?? argument) : argument
        // $this is one item of the input — same candidates and reference targets.
        // repeat() and repeatAll() also run the projection on its own results.
        const itemState: StaticState = withSingle(
          REPEATING_FUNCTIONS.has(node.name) ? this.repeatedItems(body, input, scope) : input,
          true
        )
        // Another function may read the whole input as $this, also an empty one, as iif() does.
        const rule = (SHARED_FUNCTIONS as Partial<Record<string, SharedFunctionRule>>)[node.name]
        if (input.holdsItem === true || rule?.binds === 'item') {
          itemState.holdsItem = true
        }
        this.frames.push(itemState)
        if (spec === 'sort-key') {
          this.sortKeyFrames.add(this.frames.length)
        }
        // iif() runs its true branch when the criterion is true and its other branch when it is not.
        const criterion = node.name === 'iif' && index > 0 ? node.args[0] : undefined
        const state =
          criterion === undefined
            ? this.walk(body, itemState, forkScope(scope))
            : this.walkGuarded(body, itemState, forkScope(scope), criterion, index === 1)
        this.sortKeyFrames.delete(this.frames.length)
        this.frames.pop()
        argStates.push(state)
        if (spec === 'sort-key') {
          this.requireSingle(state, body.span, `${node.name}() expects a single value for each key`)
        }
        if (spec === 'condition') {
          this.requireSingle(state, argument.span, `${node.name}() expects a single Boolean criterion`)
          if (!isCollection(state)) {
            this.requireKind(state, 'Boolean', argument.span, `${node.name}() expects a Boolean criterion`)
          }
        }
        return
      }
      if (spec === 'type-name') {
        argStates.push(undefined)
        const resolved = this.checkTypeArgument(node.name, argument)
        if (index === 0) {
          typeTarget = resolved
        }
        return
      }
      // Value arguments evaluate against $this, mirroring the runtime.
      const argState = this.walk(argument, this.focusState(), forkScope(scope))
      argStates.push(argState)
      if (spec !== undefined && spec !== 'any') {
        if (argState.types !== undefined && argState.single === false) {
          this.report(
            'argument-singleton',
            `${node.name}() expects a single ${spec} argument, but this is a collection (FHIRPath strict evaluation)${NARROW_HINT}`,
            argument.span,
            'warning'
          )
        } else {
          this.requireKind(argState, spec, argument.span, `${node.name}() expects a ${spec} argument`)
        }
      }
    })
    return { argStates, typeTarget }
  }

  /**
   * The items a repeat() or repeatAll() projection runs on: the input, then each
   * round's results. The projection is walked against the types seen so far until
   * no new type appears, discarding those walks' diagnostics, so the caller's walk
   * accepts an element any round's items have.
   */
  private repeatedItems(body: AstNode, input: StaticState, scope: VariableScope): StaticState {
    let items = input
    for (let round = 0; round < MAX_REPEAT_ROUNDS && items.types !== undefined; round++) {
      const known = items.types
      const diagnosticCount = this.diagnostics.length
      const itemState = withSingle(items, true)
      this.frames.push(itemState)
      this.exploringRepeat++
      let produced: StaticState
      try {
        produced = this.walk(body, itemState, forkScope(scope))
      } finally {
        this.exploringRepeat--
        this.frames.pop()
        this.diagnostics.length = diagnosticCount
      }
      const next = unionStates([items, produced])
      if (next.types !== undefined && next.types.every(type => known.includes(type))) {
        return items
      }
      // Types the projection cannot name (children()) leave $this unknown.
      items = next
    }
    return items
  }

  /**
   * The matches() family compiles its pattern with the backtracking JS RegExp,
   * which cannot be timed out — flag exponential-shaped literal patterns. A
   * literal flags argument must use only the flags the runtime accepts.
   */
  private checkRegexPattern(node: AstNode & { kind: 'call' }): void {
    const flagsIndex = REGEX_FLAGS_ARGUMENT.get(node.name)
    if (flagsIndex === undefined) {
      return
    }
    const pattern = node.args[0]
    if (pattern?.kind === 'string' && hasNestedUnboundedQuantifier(pattern.value)) {
      this.report(
        'regex-backtracking',
        `The regular expression nests unbounded repetition, which can backtrack catastrophically on non-matching input (ReDoS); rewrite it or supply a linear-time engine via EvaluateOptions.regex`,
        pattern.span,
        'warning'
      )
    }
    const flags = node.args[flagsIndex]
    const message = flags?.kind === 'string' ? invalidRegexFlagMessage(node.name, flags.value, flags) : undefined
    if (flags !== undefined && message !== undefined) {
      this.report('invalid-argument', message, flags.span)
    }
  }

  /**
   * A literal duration()/difference() precision must be one the operand kinds
   * allow. With an operand of unknown kind, only the precision word is checked.
   */
  private checkIntervalPrecision(
    node: AstNode & { kind: 'call' },
    input: StaticState,
    argStates: (StaticState | undefined)[]
  ): void {
    if (node.name !== 'duration' && node.name !== 'difference') {
      return
    }
    const startKind = temporalKindOf(input.types)
    const endKind = temporalKindOf(argStates[0]?.types)
    const allowed =
      startKind !== undefined && endKind !== undefined
        ? intervalPrecisions(startKind, endKind)
        : intervalPrecisions('dateTime', 'dateTime')
    if (allowed === undefined) {
      this.report('operand-type', intervalKindsMessage(node.name), node.args[0]?.span ?? node.span)
      return
    }
    const precision = node.args[1]
    if (precision?.kind === 'string' && !allowed.precisions.includes(precision.value)) {
      this.report('invalid-argument', intervalPrecisionMessage(node.name, precision, allowed), precision.span)
    }
  }

  /**
   * min() and max() order their items as the comparison operators do, so a
   * Boolean or complex input is an error, as it is at runtime.
   */
  private checkOrderableInput(node: AstNode & { kind: 'call' }, input: StaticState): void {
    if (node.name !== 'min' && node.name !== 'max') {
      return
    }
    const kind = commonItemKind(input.types)
    if (kind === 'Boolean' || kind === 'Complex') {
      this.report(
        'operand-type',
        `${node.name}() expects Integer, Long, Decimal, Quantity, Date, DateTime, Time, or String items, found ${describeTypes(input.types ?? [])}`,
        node.span
      )
    }
  }

  /**
   * toString() converts primitive values and quantities. A focus whose every
   * candidate type is another complex type, such as Period or HumanName,
   * converts to nothing, so the result is always empty.
   */
  private checkToStringInput(node: AstNode & { kind: 'call' }, input: StaticState): void {
    if (node.name !== 'toString' || input.types === undefined || input.types.length === 0) {
      return
    }
    if (!input.types.some(type => this.mayConvertToString(type))) {
      this.report(
        'operand-type',
        `toString() converts primitive values and quantities, found ${describeTypes(input.types)}`,
        node.span
      )
    }
  }

  /** False only for a model type that, with all its subtypes, is complex and not a Quantity. */
  private mayConvertToString(type: string): boolean {
    const model = this.model
    const subtypes = model?.subtypesOf?.(type)
    if (model === undefined || subtypes === undefined) {
      return true
    }
    const quantity = `${model.namespace}.Quantity`
    return [type, ...subtypes].some(
      candidate => valueKindOfTypeName(candidate) !== 'Complex' || model.isSubtypeOf(candidate, quantity)
    )
  }

  /** A literal encode()/decode() format or escape()/unescape() target must be one the function supports. */
  private checkStringConversion(node: AstNode & { kind: 'call' }): void {
    const choice = node.args[0]
    const message =
      choice?.kind === 'string' ? unsupportedConversionMessage(node.name, choice.value, choice) : undefined
    if (choice !== undefined && message !== undefined) {
      this.report('invalid-argument', message, choice.span)
    }
  }

  /**
   * A literal toDate()/toDateTime() format must compile. Only a String input
   * reads the format, so other inputs are not checked.
   */
  private checkDateFormat(node: AstNode & { kind: 'call' }, input: StaticState): void {
    const kind = DATE_FORMAT_FUNCTIONS.get(node.name)
    const format = node.args[0]
    if (kind === undefined || format?.kind !== 'string') {
      return
    }
    if (input.types !== undefined && !input.types.some(type => systemTypeOfName(type) === 'System.String')) {
      return
    }
    try {
      compileDateFormat(node.name, format.value, kind, format)
    } catch (error) {
      this.report('invalid-argument', (error as Error).message, format.span)
    }
  }

  /**
   * Track a defineVariable() binding in the chain's scope, with the same two
   * rules the runtime enforces: no overriding environment variables, no
   * redefining a name already in scope. Dynamic names cannot be tracked.
   */
  private registerVariable(
    node: AstNode & { kind: 'call' },
    input: StaticState,
    argStates: (StaticState | undefined)[],
    scope: VariableScope
  ): void {
    const nameNode = node.args[0]
    if (nameNode === undefined || nameNode.kind !== 'string') {
      scope.hasDynamic = true
      return
    }
    const name = nameNode.value
    if (RESERVED_VARIABLE_NAMES.has(name) || this.declaredVariable(name) !== undefined) {
      this.report('variable-override', `Cannot override the environment variable %${name}`, nameNode.span)
      return
    }
    if (scope.vars.has(name)) {
      this.report('variable-redefined', `Variable %${name} is already defined in this scope`, nameNode.span)
      return
    }
    // Without a value expression the variable holds the function's input.
    scope.vars.set(name, argStates[1] ?? input)
  }

  /**
   * Converts a host function's declared signature into the analyzer's internal
   * shape. Result type names canonicalize once here, and a missing result stays
   * unknown, as everything does without a signature. The input passes through
   * as declared, because `unsatisfiedInput` canonicalizes the names it compares,
   * so a local name such as 'CodeableConcept' works without a second pass.
   */
  private toSignature(declared: CustomFunctionSignature = {}): FunctionSignature {
    const types = declared.result?.types?.map(type => this.canonicalize(type))
    return {
      ...(declared.input !== undefined && { input: declared.input }),
      ...(declared.args !== undefined && { args: declared.args }),
      result: {
        kind: 'fixed',
        ...(types !== undefined && { types }),
        ...(declared.result?.single !== undefined && { single: declared.result.single }),
        ...(declared.result?.ordered !== undefined && { ordered: declared.result.ordered }),
      },
    }
  }

  /**
   * The candidate types that survive narrowing to `target`: subtypes of the
   * target pass through unchanged, supertypes narrow to the target itself.
   * Warns when no candidate can ever match — the result is provably empty.
   */
  private narrowTypes(input: StaticState, target: string, span: SourceSpan): string[] | undefined {
    if (input.types === undefined) {
      return [target]
    }
    const survivors = this.survivingTypes(input.types, target)
    if (survivors.length === 0 && input.types.length > 0) {
      this.report(
        'always-empty',
        `No candidate type (${describeTypes(input.types)}) can be a ${target}, so this is always empty`,
        span,
        'warning'
      )
    }
    return survivors
  }

  /**
   * The candidates that `ofType(target)` may keep: a type that matches by the
   * runtime rule stays, and a supertype narrows to the target. A `code` is
   * neither for `string`, because `ofType()` selects FHIR primitives by exact type.
   */
  private survivingTypes(types: readonly string[], target: string): string[] {
    const survivors = new Set<string>()
    for (const type of types) {
      if (typeMatches(this.model, type, target.split('.'), 'ofType')) {
        survivors.add(type)
      } else if (this.isTypeCompatible(target, type) || this.mayHoldPrimitive(type, target)) {
        survivors.add(target)
      }
    }
    return [...survivors]
  }

  /**
   * Walk an operand that runs only when `condition` is `outcome`, with the
   * focus narrowed to the types that outcome leaves (see `type-guards.ts`).
   * An input other than the focus, such as a function's receiver, stays as is.
   */
  private walkGuarded(
    node: AstNode,
    input: StaticState,
    scope: VariableScope,
    condition: AstNode,
    outcome: boolean
  ): StaticState {
    const narrowed =
      input === this.focusState() && input.types !== undefined
        ? narrowFocus(
            condition,
            outcome,
            { types: input.types, ...(input.exactTypes !== undefined && { exactTypes: input.exactTypes }) },
            this.focusTypeRules
          )
        : undefined
    if (narrowed === undefined) {
      return this.walk(node, input, scope)
    }
    const focus: StaticState = { ...input, ...narrowed }
    // Replace the focus frame rather than add one: frame depth marks sort() keys.
    const depth = this.frames.length - 1
    this.frames[depth] = focus
    try {
      return this.walk(node, focus, scope)
    } finally {
      this.frames[depth] = input
    }
  }

  /** True when every `type` value is a `base` value. A FHIR primitive is not its System twin. */
  private isTypeCompatible(type: string, base: string): boolean {
    return type === base || this.model?.isSubtypeOf(type, base) === true
  }

  /**
   * A System-typed candidate may hold a FHIR primitive of that System type: a
   * declared result names the System form (`System.String`), and the value it
   * yields can be a `code`. The reverse does not hold: a FHIR primitive is never a
   * System value, so `ofType(System.String)` on a `code` is always empty.
   */
  private mayHoldPrimitive(candidate: string, primitive: string): boolean {
    return candidate.startsWith('System.') && systemTypeOfName(primitive) === candidate
  }

  /** Check a type-name argument; returns its canonical name, or undefined when unknown. */
  private checkTypeArgument(functionName: string, argument: AstNode): string | undefined {
    const parts = typeSpecifierParts(argument)
    if (parts === undefined) {
      this.report('unknown-type', `${functionName}() expects a type name argument`, argument.span)
      return undefined
    }
    return this.checkTypeName(parts, argument.span)
  }

  /** Check a type name; returns its canonical form, or undefined when it was reported unknown. */
  private checkTypeName(parts: string[], span: SourceSpan): string | undefined {
    const { type, problem } = this.resolveTypeName(parts)
    if (problem !== undefined) {
      this.report('unknown-type', problem, span)
    }
    return type
  }

  /** The canonical form of a type name, or why it names no type. */
  private resolveTypeName(parts: string[]): { type?: string; problem?: string } {
    const system = parts.length === 2 && parts[0] === 'System'
    if (!isKnownTypeName(this.model, parts)) {
      return parts.length === 1 || system || parts[0] === this.model?.namespace
        ? { problem: `Unknown type '${parts.join('.')}'` }
        : { problem: `Unknown namespace '${parts[0]}'` }
    }
    if (system) {
      return { type: parts.join('.') }
    }
    const name = parts.length === 2 ? (parts[1] as string) : (parts[0] as string)
    const resolved = this.model?.resolveType(name)
    return { type: resolved ?? (SYSTEM_TYPE_LOCAL_NAMES.has(name) ? `System.${name}` : name) }
  }

  private walkBinary(node: AstNode & { kind: 'binary' }, input: StaticState, scope: VariableScope): StaticState {
    // Operator operands are separate chains: each analyzes against its own scope
    // copy, so defineVariable() in one side is invisible to the other, exactly
    // like the runtime.
    const left = this.walk(node.left, input, forkScope(scope))
    const guardOutcome = GUARDED_RIGHT_OPERAND.get(node.operator)
    const right =
      guardOutcome === undefined
        ? this.walk(node.right, input, forkScope(scope))
        : this.walkGuarded(node.right, input, forkScope(scope), node.left, guardOutcome)
    switch (node.operator) {
      case '+':
      case '-':
      case '*':
      case '/':
      case 'div':
      case 'mod': {
        this.checkArithmetic(node.operator, left, right, node.span)
        return applyOperatorResultRule(node.operator, left, right)
      }
      case '&':
        this.requireSingle(left, node.left.span, "'&' expects single-item operands")
        this.requireSingle(right, node.right.span, "'&' expects single-item operands")
        this.requireKind(left, 'String', node.left.span, "'&' expects String operands")
        this.requireKind(right, 'String', node.right.span, "'&' expects String operands")
        return applyOperatorResultRule(node.operator, left, right)
      case '<':
      case '>':
      case '<=':
      case '>=':
        this.requireSingle(left, node.left.span, `Operator '${node.operator}' expects single-item operands`)
        this.requireSingle(right, node.right.span, `Operator '${node.operator}' expects single-item operands`)
        this.checkComparable(left, right, node.span)
        this.checkQuantityUnit(left, right, node.span)
        return applyOperatorResultRule(node.operator, left, right)
      case '=':
      case '!=':
      case '~':
      case '!~':
        this.checkEquality(left, right, node.span)
        this.checkQuantityUnit(left, right, node.span)
        return applyOperatorResultRule(node.operator, left, right)
      case 'and':
      case 'or':
      case 'xor':
      case 'implies': {
        // Any single item satisfies a Boolean operand through the implicit-exists
        // rule, so only cardinality is checkable here.
        this.requireSingle(left, node.left.span, `'${node.operator}' expects single-item operands`)
        this.requireSingle(right, node.right.span, `'${node.operator}' expects single-item operands`)
        return applyOperatorResultRule(node.operator, left, right)
      }
      case '|': {
        return applyOperatorResultRule(node.operator, left, right)
      }
      case 'in':
      case 'contains': {
        const singletonSide = node.operator === 'in' ? left : right
        const singletonSpan = node.operator === 'in' ? node.left.span : node.right.span
        this.requireSingle(
          singletonSide,
          singletonSpan,
          `The ${node.operator === 'in' ? 'left' : 'right'} operand of '${node.operator}' must be a single item`
        )
        return applyOperatorResultRule(node.operator, left, right)
      }
      /* v8 ignore start -- the parser produces no other binary operators */
      default:
        return UNKNOWN
      /* v8 ignore stop */
    }
  }

  /** Report a singleton violation when the state is statically known to be a collection. */
  private requireSingle(state: StaticState, span: SourceSpan, message: string): void {
    if (isCollection(state)) {
      this.report('singleton-required', `${message}${NARROW_HINT}`, span)
    }
  }

  /** Report an order-dependent operation only when the input is provably unordered. */
  private requireOrdered(state: StaticState, span: SourceSpan, subject: string): void {
    if (state.ordered === false && state.single !== true) {
      this.report(
        'order-dependent',
        `${subject} depends on collection order, but the input collection has no defined order`,
        span
      )
    }
  }

  private walkTypeOp(node: AstNode & { kind: 'typeOp' }, input: StaticState, scope: VariableScope): StaticState {
    const operand = this.walk(node.operand, input, scope)
    this.requireSingle(operand, node.operand.span, `'${node.operator}' expects a single item operand`)
    const resolved = this.checkTypeName(node.type.parts, node.type.span)
    const narrowed =
      node.operator === 'as' && resolved !== undefined ? this.narrowTypes(operand, resolved, node.span) : undefined
    return applyTypeOperatorResultRule(node.operator, narrowed)
  }

  /**
   * An instance selector builds one value of the named type from the focus, so
   * it needs at most one input item. With a model, each element must exist on
   * the type, take the value's type (`acceptingElementType`, as the runtime
   * decides), and repeat when the value is a collection. A literal value must
   * match its primitive's pattern, and a required element the selector leaves
   * out is a warning. `elementTypes` are
   * the declared types of the element this selector is the value of, which
   * lets `BackboneElement { ... }` build a backbone element.
   */
  private walkInstance(
    node: AstNode & { kind: 'instance' },
    input: StaticState,
    scope: VariableScope,
    elementTypes?: readonly string[]
  ): StaticState {
    this.requireSingle(input, node.span, 'An instance selector expects a single input item')
    const resolved = resolveInstanceType(this.model, node.type.parts, elementTypes)
    if ('error' in resolved) {
      this.report('unknown-type', resolved.error, node.type.span)
    }
    const type = 'error' in resolved ? undefined : resolved.type
    const owner = 'error' in resolved ? '' : resolved.name
    const model = this.model
    for (const element of node.elements) {
      const info = type === undefined || model === undefined ? undefined : selectorElement(model, type, element.name)
      // Each element value is its own chain, like an operator operand.
      const value =
        element.value.kind === 'instance' && info !== undefined
          ? this.walkInstance(element.value, input, forkScope(scope), info.types)
          : this.walk(element.value, input, forkScope(scope))
      if (type === undefined || model === undefined) {
        continue
      }
      if (info === undefined) {
        this.report(
          'unknown-element',
          `Element '${element.name}' is not defined on ${type}${didYouMean(element.name, this.elementNames([type]))}`,
          element.span,
          'error',
          element.name
        )
        continue
      }
      if (!info.isCollection) {
        this.requireSingle(value, element.value.span, `Element '${element.name}' of ${type} takes one item`)
      }
      if (
        value.types !== undefined &&
        value.types.length > 0 &&
        value.types.every(valueType => acceptingElementType(model, info.types, valueType) === undefined)
      ) {
        this.report(
          'operand-type',
          `Element '${element.name}' of ${type} expects ${info.types.join(' | ')}, found ${describeTypes(value.types)}`,
          element.value.span
        )
        continue
      }
      // A literal value must also hold, as the runtime checks.
      const literal = literalValue(element.value)
      const elementType = literal === undefined ? undefined : acceptingElementType(model, info.types, literal.type)
      if (literal === undefined || elementType === undefined) {
        continue
      }
      const primitive = patternedType(type, element.name, elementType)
      const message =
        primitive === undefined ? undefined : valuePatternMessage(model, primitive, literal.json, element.name, owner)
      if (message !== undefined) {
        this.report('invalid-value', message, element.value.span)
      }
    }
    if (type !== undefined && model !== undefined) {
      const listed = new Set(node.elements.map(element => element.name))
      for (const name of missingRequiredElements(model, type, listed)) {
        this.report(
          'missing-element',
          `${owner} requires element '${name}', which the instance selector leaves out`,
          node.type.span,
          'warning',
          name
        )
      }
    }
    // Without a model the built value has no type the analyzer can name.
    return singleState(type === undefined || model === undefined ? undefined : [type])
  }

  private checkArithmetic(operator: BinaryOperator, left: StaticState, right: StaticState, span: SourceSpan): void {
    if (isCollection(left) || isCollection(right)) {
      this.report('singleton-required', `Operator '${operator}' expects single-item operands${NARROW_HINT}`, span)
      return
    }
    const leftKind = commonItemKind(left.types)
    const rightKind = commonItemKind(right.types)
    if (leftKind === undefined || rightKind === undefined || leftKind === 'Complex' || rightKind === 'Complex') {
      return
    }
    // The pair table that types the result also says which pairs the evaluator throws on.
    if (!hasArithmeticResult(operator, leftKind, rightKind)) {
      this.report('operand-type', `Operator '${operator}' is not defined for these operand types`, span)
    }
  }

  private checkComparable(left: StaticState, right: StaticState, span: SourceSpan): void {
    const leftKind = commonItemKind(left.types)
    const rightKind = commonItemKind(right.types)
    if (leftKind === undefined || rightKind === undefined) {
      return
    }
    if (leftKind === 'Boolean' || rightKind === 'Boolean' || !sameScale(leftKind, rightKind)) {
      this.report('operand-type', 'Comparison operands must be single values of comparable types', span)
    }
  }

  private checkEquality(left: StaticState, right: StaticState, span: SourceSpan): void {
    const leftKind = commonItemKind(left.types)
    const rightKind = commonItemKind(right.types)
    if (leftKind === undefined || rightKind === undefined || leftKind === 'Complex' || rightKind === 'Complex') {
      return
    }
    if (!sameScale(leftKind, rightKind)) {
      this.report(
        'equality-incompatible',
        `${leftKind} and ${rightKind} operands can never be equal (FHIRPath strict evaluation)`,
        span
      )
    }
  }

  /**
   * Warns where a FHIR Quantity meets a plain number, which is a Quantity with the
   * unit '1': `140 'mg/dL' > 100` is empty, and `7.2 '%' > 6.5` is false, because
   * a percentage reads as a fraction. An element that may
   * also hold a decimal, such as a questionnaire answer, takes plain numbers, so
   * comparing it with one is right. A Count has the unit '1'.
   */
  private checkQuantityUnit(left: StaticState, right: StaticState, span: SourceSpan): void {
    for (const [state, other] of [
      [left, right],
      [right, left],
    ] as const) {
      const types = state.types ?? []
      const measured = types.some(type => {
        const name = typeLocalName(type)
        return type.startsWith('FHIR.') && isFhirQuantityType(name) && name !== 'Count'
      })
      if (measured && !types.includes('FHIR.decimal') && commonItemKind(other.types) === 'Numeric') {
        this.report(
          'quantity-unit',
          "A plain number is a Quantity with the unit '1', so it does not compare with a unit such as 'mg/dL', and 7.2 '%' reads as 0.072. Write the unit, as in 100 'mg/dL', or read the number with ofType(Quantity).value",
          span,
          'warning'
        )
        return
      }
    }
  }

  private requireKind(state: StaticState, kind: ValueKind, span: SourceSpan, message: string): void {
    const actual = commonItemKind(state.types)
    if (actual === undefined) {
      return
    }
    const compatible = actual === kind || (kind === 'Numeric' && actual === 'Quantity')
    if (!compatible) {
      this.report(
        'operand-type',
        `${message}, found ${state.types === undefined ? 'unknown' : describeTypes(state.types)}`,
        span
      )
    }
  }

  private report(
    code: AnalyzerCheckCode,
    message: string,
    span: SourceSpan,
    severity: 'error' | 'warning' = 'error',
    name?: string
  ): void {
    this.diagnostics.push({ severity, code, message, span, ...(name !== undefined && { name }) })
  }
}

/**
 * A number or a Quantity. Integer and Decimal convert implicitly to a Quantity
 * (FHIRPath "Conversion"), so the two meet in arithmetic, comparison, and
 * equality; whether their units agree is for the evaluator to say.
 */
function isScalar(kind: ValueKind): boolean {
  return kind === 'Numeric' || kind === 'Quantity'
}

function sameScale(left: ValueKind, right: ValueKind): boolean {
  return left === right || (isScalar(left) && isScalar(right))
}

/** The conversions that take a format argument, with the kind they produce. */
const DATE_FORMAT_FUNCTIONS: ReadonlyMap<string, 'date' | 'dateTime'> = new Map([
  ['toDate', 'date'],
  ['convertsToDate', 'date'],
  ['toDateTime', 'dateTime'],
  ['convertsToDateTime', 'dateTime'],
])

const TEMPORAL_KINDS: Readonly<Record<string, TemporalKind>> = {
  'System.Date': 'date',
  'System.DateTime': 'dateTime',
  'System.Time': 'time',
}

/** The one temporal kind every candidate type has, if any. */
function temporalKindOf(types: readonly string[] | undefined): TemporalKind | undefined {
  const kinds = new Set((types ?? []).map(type => TEMPORAL_KINDS[systemTypeOfName(type) ?? '']))
  const [kind] = kinds
  return kinds.size === 1 ? kind : undefined
}

/** Functions that run their projection on its own results until it produces nothing new. */
const REPEATING_FUNCTIONS: ReadonlySet<string> = new Set(['repeat', 'repeatAll'])

/**
 * The most rounds repeatedItems() widens the projection's input. Each round adds a
 * type or stops, and FHIR's nested elements (item.item, answer.item) settle in two.
 */
const MAX_REPEAT_ROUNDS = 8

/** Functions whose first argument is a regular expression pattern, with the position of their flags argument. */
const REGEX_FLAGS_ARGUMENT: ReadonlyMap<string, number> = new Map([
  ['matches', 1],
  ['matchesFull', 1],
  ['replaceMatches', 2],
])

/** Appended to singleton-misuse messages so the fix is spelled out, not just the rule. */
const NARROW_HINT = ' — narrow it to one item with first(), last(), or single()'

/** Statically known to possibly hold more than one item (types known, not a singleton). */
function isCollection(state: StaticState): boolean {
  return state.types !== undefined && state.single === false
}

/** A host declaration as the analyzer reads it: the host's own object, or several of one name merged. */
export type Declaration = SingleDeclaredFunction & {
  /** The functions a DTO column's body calls, over its caller's. */
  [COLUMN_FUNCTIONS]?: Readonly<Record<string, DeclaredFunction>>
  /** A DTO column's class vars, which a call does not bind, and `callerEnv` names, which its caller supplies. */
  [COLUMN_NAMES]?: ColumnNames
  /** The declarations runtime dispatch may select, when the static focus does not choose one. */
  possibleBodies?: readonly Declaration[]
}

/** An expression-defined function takes no arguments, which is how the runtime calls it (`evaluateHostFunction`). */
function arityOf(declared: { minArity?: number; maxArity?: number; expression?: unknown }): {
  minArity?: number
  maxArity?: number
} {
  return declared.expression === undefined ? declared : { minArity: 0, maxArity: 0 }
}

/**
 * What several declarations of one name say together, for a call none of them
 * answers alone. Everything here widens: the arities span all of them, and the
 * input is every type any of them accepts. `expressionFunctionResult` unions
 * what they yield. Arguments are dropped, since checking them against the wrong
 * declaration would report valid code.
 */
function mergedDeclaration(candidates: readonly Declaration[]): Declaration {
  const maxArity = Math.max(...candidates.map(candidate => arityOf(candidate).maxArity ?? Number.POSITIVE_INFINITY))
  const input = mergedInput(candidates)
  return {
    minArity: Math.min(...candidates.map(candidate => arityOf(candidate).minArity ?? 0)),
    ...(Number.isFinite(maxArity) && { maxArity }),
    ...(input !== undefined && { signature: { input } }),
  }
}

/**
 * Every type any declaration accepts, or no type constraint when one of them
 * accepts anything. An ordered input stays required when every candidate
 * requires it — whichever declaration the call resolves to would reject an
 * unordered focus, so keeping the requirement cannot flag valid code.
 */
function mergedInput(candidates: readonly Declaration[]): InputSpec | undefined {
  const ordered = candidates.every(candidate => candidate.signature?.input?.ordered === true)
  const declared = candidates.map(candidate => candidate.signature?.input?.types)
  const types = declared.some(types => types === undefined)
    ? undefined
    : [...new Set(declared.flatMap(types => types ?? []))]
  if (types === undefined && !ordered) {
    return undefined
  }
  return { ...(types !== undefined && { types }), ...(ordered && { ordered: true }) }
}

/**
 * `— did you mean 'X'?` for a mistyped name, or `''` when nothing is close enough.
 */
function didYouMean(target: string, candidates: Iterable<string>): string {
  const nearest = nearestName(target, candidates)
  return nearest === undefined ? '' : ` — did you mean '${nearest}'?`
}

/**
 * The candidate `target` most plausibly misspells, or undefined when none is
 * close enough: a small edit budget scaled to the name's length, so a genuine
 * typo (`gven` → `given`, `lengthx` → `length`) matches while an unrelated name
 * (`nope`) does not. Both the `did you mean` suggestions and `analyzeSite`
 * weighing an unresolved column name go through here, so one budget decides what
 * counts as a plausible misspelling.
 */
function nearestName(target: string, candidates: Iterable<string>): string | undefined {
  // Budget grows with the name: 1 edit for short names (<=4), up to 3 for long ones.
  // Keeps suggestions high-precision — a real typo, not any name that happens to be near.
  const budget = Math.min(3, Math.ceil(target.length / 4))
  let best: string | undefined
  let bestDistance = budget + 1
  for (const candidate of candidates) {
    if (candidate === target) {
      continue
    }
    // Only a strictly better distance matters, so the cap tightens as matches are found.
    const limit = bestDistance - 1
    const distance = boundedEditDistance(target, candidate, limit)
    if (distance <= limit) {
      bestDistance = distance
      best = candidate
      if (bestDistance === 1) {
        break // Unbeatable: distance 0 would mean an exact match, which is skipped.
      }
    }
  }
  return best
}

/**
 * Levenshtein distance capped at `limit`: exact when the distance is <= limit,
 * otherwise returns limit + 1. Only the |i - j| <= limit diagonal band of each
 * DP row is computed (cells outside it can never end <= limit), and the scan
 * bails as soon as a whole row exceeds the cap — so a non-match costs
 * O(limit^2) instead of a full O(len(a) * len(b)) table.
 */
function boundedEditDistance(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) {
    return limit + 1
  }
  const previous: number[] = new Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) {
    previous[j] = j
  }
  for (let i = 1; i <= a.length; i++) {
    const from = Math.max(1, i - limit)
    const to = Math.min(b.length, i + limit)
    let diagonal = previous[from - 1] as number
    previous[from - 1] = from === 1 ? i : limit + 1
    let rowBest = previous[from - 1] as number
    for (let j = from; j <= to; j++) {
      // The cell above sits outside the previous row's band when j = i + limit.
      const above = j > i - 1 + limit ? limit + 1 : (previous[j] as number)
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      const value = Math.min(above + 1, (previous[j - 1] as number) + 1, diagonal + cost)
      previous[j] = value
      diagonal = above
      if (value < rowBest) {
        rowBest = value
      }
    }
    if (rowBest > limit) {
      return limit + 1
    }
  }
  return Math.min(previous[b.length] as number, limit + 1)
}
