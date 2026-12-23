import type { AnyExpression } from '../api/compile.ts'
import { envCollection, normalizeEnvKeys } from '../engine/context.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { FhirpathTypeDeclaration, FhirpathTypeDeclarations } from '../typed/infer.ts'
import { canonicalFocusType } from '../values/type-compat.ts'
import { OBJECT_TYPE, type TypedValue } from '../values/typed-value.ts'

/**
 * Marks a var's declaration: a DTO's, the engine's, or a call's `vars` or
 * `varTypes`. A DTO column called as a function starts with no variables
 * (`ownVariables`), so the analyzer does not resolve a marked name inside a
 * called column's body.
 */
export const VAR_DECLARATION: unique symbol = Symbol('fhirpath-ts.varDeclaration')

/** A host variable in the analyzer's canonical collection form. */
export interface AnalyzerVariable {
  types?: string[]
  single?: boolean
  /** True: ordered. False: unordered. Omit when ordering is unknown. */
  ordered?: boolean
  targets?: string[]
}

/** A var's declaration, marked so a called column's body does not read it. */
export function varDeclaration<Declared extends AnalyzerVariableState>(declared: Declared): Declared {
  // The key is a symbol, so the public declaration type does not name it, and a spread copy keeps it.
  return Object.assign({ ...declared }, { [VAR_DECLARATION]: true })
}

/** Each var declaration of a record, marked (`varDeclaration`). */
export function varDeclarations(declared: Record<string, AnalyzerVariable>): Record<string, AnalyzerVariable> {
  return Object.fromEntries(Object.entries(declared).map(([name, variable]) => [name, varDeclaration(variable)]))
}

/** Projection variables supplied by the runtime for every row. */
export const PROJECT_ROW_VARIABLES: Readonly<Record<'rowIndex' | 'rowTotal', AnalyzerVariable>> = {
  rowIndex: { types: ['System.Integer'], single: true },
  rowTotal: { types: ['System.Integer'], single: true },
}

/** Internal variable state with the exact focus types used by runtime host-function dispatch. */
export interface RuntimeAnalyzerVariable extends AnalyzerVariable {
  /** A runtime collection is a real array, so its order is always defined. */
  ordered: true
  exactTypes: string[]
}

export type AnalyzerVariableState = AnalyzerVariable | RuntimeAnalyzerVariable

export function isRuntimeAnalyzerVariable(variable: AnalyzerVariableState): variable is RuntimeAnalyzerVariable {
  return 'exactTypes' in variable
}

/** Convert one public type declaration into analyzer state. */
export function analyzerVariable(declaration: FhirpathTypeDeclaration): AnalyzerVariable {
  return {
    types: typeof declaration.type === 'string' ? [declaration.type] : [...declaration.type],
    single: declaration.collection === true ? false : true,
    ...(declaration.targets !== undefined && {
      targets: typeof declaration.targets === 'string' ? [declaration.targets] : [...declaration.targets],
    }),
  }
}

/** Convert one runtime collection while retaining the exact types used for host-function dispatch. */
export function runtimeAnalyzerVariable(
  collection: readonly TypedValue[],
  model: ModelProvider | undefined,
  declaration?: FhirpathTypeDeclaration
): RuntimeAnalyzerVariable {
  return {
    ...(declaration === undefined ? analyzerVariableFromCollection(collection, model) : analyzerVariable(declaration)),
    ordered: true,
    exactTypes: collection.map(item => item.type),
  }
}

function analyzerVariableFromCollection(
  collection: readonly TypedValue[],
  model: ModelProvider | undefined
): AnalyzerVariable {
  const inferred = collection.map(item => inferAnalyzerType(item.type, model))
  const types = inferred.every(type => type !== undefined) ? [...new Set(inferred)] : undefined
  return {
    ...(types !== undefined && types.length > 0 && { types }),
    single: collection.length <= 1,
    ordered: true,
  }
}

function analyzerVariableFromValue(name: string, value: unknown, model: ModelProvider | undefined): AnalyzerVariable {
  return analyzerVariableFromCollection(envCollection(name, value), model)
}

function inferAnalyzerType(type: string, model: ModelProvider | undefined): string | undefined {
  if (type === OBJECT_TYPE) {
    return undefined
  }
  if (type.startsWith('System.')) {
    return type
  }
  if (model === undefined) {
    return undefined
  }
  return canonicalFocusType(model, type)
}

/** Declare every runtime value name and add explicit type information. */
export function analyzerVariables(
  values: object | undefined,
  declarations: FhirpathTypeDeclarations | undefined
): Record<string, AnalyzerVariable> {
  return collectAnalyzerVariables(values, declarations, (_name, _value, declaration) =>
    declaration === undefined ? {} : analyzerVariable(declaration)
  )
}

/** Infer safe types from environment values, with explicit declarations taking precedence. */
export function analyzerEnvironmentVariables(
  values: object | undefined,
  declarations: FhirpathTypeDeclarations | undefined,
  model: ModelProvider | undefined
): Record<string, AnalyzerVariable> {
  return collectAnalyzerVariables(values, declarations, (name, value, declaration) =>
    declaration === undefined ? analyzerVariableFromValue(name, value, model) : analyzerVariable(declaration)
  )
}

/** Runtime environment state, retaining actual dispatch types independently of declarations. */
export function runtimeAnalyzerEnvironmentVariables(
  values: object | undefined,
  declarations: FhirpathTypeDeclarations | undefined,
  model: ModelProvider | undefined
): Record<string, AnalyzerVariableState> {
  return collectAnalyzerVariables(values, declarations, (name, value, declaration) =>
    runtimeAnalyzerVariable(envCollection(name, value, declaration, model), model, declaration)
  )
}

function collectAnalyzerVariables(
  values: object | undefined,
  declarations: FhirpathTypeDeclarations | undefined,
  inferValue: (name: string, value: unknown, declaration: FhirpathTypeDeclaration | undefined) => AnalyzerVariable
): Record<string, AnalyzerVariable> {
  const normalizedValues = normalizeEnvKeys(values as Readonly<Record<string, unknown>> | undefined)
  const normalizedDeclarations = normalizeEnvKeys(declarations)
  const variables: Record<string, AnalyzerVariable> = {}
  for (const name of new Set([...Object.keys(normalizedValues), ...Object.keys(normalizedDeclarations)])) {
    const declaration = normalizedDeclarations[name]
    if (Object.hasOwn(normalizedValues, name)) {
      variables[name] = inferValue(name, normalizedValues[name], declaration)
    } else if (declaration !== undefined) {
      variables[name] = analyzerVariable(declaration)
    }
  }
  return variables
}

/** A `vars` binding as an evaluation takes it: an expression, as text or compiled, or a typed collection. */
export type VarBinding = AnyExpression | readonly TypedValue[]

/** The variables an evaluation binds, in the shape of its options. */
export interface EvaluationBindings {
  env?: Readonly<Record<string, unknown>> | undefined
  envTypes?: FhirpathTypeDeclarations | undefined
  vars?: Readonly<Record<string, VarBinding>> | undefined
  varTypes?: FhirpathTypeDeclarations | undefined
  /** A terminology service binds `%terminologies`. */
  terminology?: unknown
}

/** The inferred result of a `vars` expression. */
export interface VarExpressionResult {
  types: string[] | undefined
  single: boolean | undefined
  ordered: boolean | undefined
}

/**
 * The analyzer variables of an evaluation with these bindings, typed from the
 * values: `env` first, then each `vars` entry in order, as the evaluator binds
 * them. A typed value gives its type, and JSON the type its `resourceType`
 * names; a declaration in `envTypes` or `varTypes` wins over the value.
 * `typeVar` analyzes a `vars` expression with the variables bound before it.
 * `runtime` keeps the exact types of the values, which strict evaluation
 * checks host-function dispatch against, and leaves out a declared name that
 * nothing binds: an evaluation sees every value, where a static check takes the
 * declaration as a promise that the call binds the name.
 */
export function evaluationVariables(
  bindings: EvaluationBindings,
  model: ModelProvider | undefined,
  runtime: boolean,
  typeVar: (
    name: string,
    expression: AnyExpression,
    variables: Record<string, AnalyzerVariableState>
  ) => VarExpressionResult
): Record<string, AnalyzerVariableState> {
  const env = normalizeEnvKeys(bindings.env)
  const variables: Record<string, AnalyzerVariableState> = runtime
    ? Object.fromEntries(
        Object.entries(runtimeAnalyzerEnvironmentVariables(env, bindings.envTypes, model)).filter(
          ([name]) => name in env
        )
      )
    : analyzerEnvironmentVariables(env, bindings.envTypes, model)
  if (bindings.terminology !== undefined) variables['terminologies'] = { types: ['TerminologyService'], single: true }
  const declarations = normalizeEnvKeys(bindings.varTypes)
  for (const [name, value] of Object.entries(normalizeEnvKeys(bindings.vars))) {
    const declaration = declarations[name]
    if (isTypedCollection(value)) {
      variables[name] = varDeclaration(
        runtime
          ? runtimeAnalyzerVariable(value, model, declaration)
          : declaration === undefined
            ? analyzerVariableFromCollection(value, model)
            : { ...analyzerVariable(declaration), ordered: true }
      )
      continue
    }
    const result = typeVar(name, value, { ...variables })
    // A declaration overrides the inferred types and cardinality, but ordering
    // always comes from the analyzed expression — declarations cannot state it.
    variables[name] = varDeclaration({
      ...(declaration === undefined
        ? {
            ...(result.types !== undefined && { types: result.types }),
            ...(result.single !== undefined && { single: result.single }),
          }
        : analyzerVariable(declaration)),
      ...(result.ordered !== undefined && { ordered: result.ordered }),
    })
  }
  for (const [name, declaration] of runtime ? [] : Object.entries(declarations)) {
    variables[name] ??= varDeclaration(analyzerVariable(declaration))
  }
  return variables
}

function isTypedCollection(value: VarBinding): value is readonly TypedValue[] {
  return Array.isArray(value)
}
