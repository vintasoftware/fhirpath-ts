import { columnResultType } from '../api/column-signature.ts'
import { createCachedCompiler } from '../api/compile.ts'
import {
  columnFunctionTable,
  columnOrigin,
  type ColumnSpec,
  type DtoClass,
  type DtoDefinition,
  dtoDefinition,
} from '../api/dto.ts'
import { bareEnvironmentName, normalizeEnvKeys } from '../engine/context.ts'
import { functions as builtInFunctions } from '../functions/registry.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode } from '../parser/ast.ts'
import { parse } from '../parser/parser.ts'
import type { FhirpathTypeDeclarations } from '../typed/infer.ts'
import { unsatisfiedInput, valueKindOfTypeName } from '../values/type-compat.ts'
import {
  analyzeAstStates,
  analyzeExpressionDetailed,
  type AnalyzeOptions,
  type AnalyzerDiagnostic,
  type DeclaredFunction,
  type DeclaredVariable,
  type EvaluationValueOption,
  withoutEvaluationValues,
} from './analyze.ts'
import { analyzerEnvironmentVariables, analyzerVariables, PROJECT_ROW_VARIABLES } from './declarations.ts'

/** One `analyzeDto` finding: an analyzer diagnostic plus the class member it came from. */
export interface DtoDiagnostic extends AnalyzerDiagnostic {
  /** The column field name, or `vars.<name>` for a DTO var. */
  member: string
  /** The expression that produced the finding, so a reporter can locate it in source. */
  expression: string
}

/** Engine context read by the analyzer without importing the engine implementation. */
export interface AnalyzedContext {
  readonly defaults: {
    model?: ModelProvider
    functions?: Record<string, DeclaredFunction>
    env?: object
    envTypes?: FhirpathTypeDeclarations
    vars?: object
    varTypes?: FhirpathTypeDeclarations
  }
}

/** An engine as the sweep reads it: the DTOs it registered. */
export interface AnalyzedEngine {
  readonly dtos: readonly DtoClass[]
}

/**
 * `analyzeDto` options. The DTO's own engine supplies the context unless
 * `engine` replaces it; evaluation values (`env`, `vars`) come from that
 * engine, so these options take declarations only.
 */
export interface AnalyzeDtoOptions extends Omit<AnalyzeOptions, EvaluationValueOption> {
  /** Engine model, functions, and environment names used while checking the DTO. */
  engine?: AnalyzedContext
}

/**
 * The engine a DTO was defined on, calling the functions its column bodies call
 * at runtime (see `columnFunctionTable`): the engine's, plus a registered DTO's
 * own columns. A DTO whose columns cannot join them throws the error
 * `register()` would.
 */
function definingContext(dto: DtoClass, definition: DtoDefinition): AnalyzedContext {
  return { defaults: { ...definition.engine.defaults, functions: columnFunctionTable(dto, createCachedCompiler(0)) } }
}

/**
 * The analyzer context for a DTO: what its engine supplies, with the caller's
 * own options layered on top *per name* — one function or variable a host
 * declares must not displace the engine's whole table, or a valid column call
 * would be reported as unresolved. `model` and `inputType` are single values, so
 * there the caller simply wins.
 */
function contextOf(engine: AnalyzedContext, options: AnalyzeOptions): AnalyzeOptions {
  const { model, functions, env, envTypes, vars, varTypes } = engine.defaults
  // A spread of evaluation options, or an `AnalyzeOptions` value, may still carry them.
  const caller = withoutEvaluationValues(options)
  const activeModel = caller.model ?? model
  return {
    ...(model !== undefined && { model }),
    ...caller,
    functions: { ...functions, ...caller.functions },
    variables: {
      ...analyzerEnvironmentVariables(env, envTypes, activeModel),
      ...analyzerVariables(vars, varTypes),
      ...caller.variables,
    },
  }
}

/**
 * Every DTO an engine registered, each checked by `analyzeDto` against the
 * engine it was defined on — the sweep a project's checker runs, with no list
 * to maintain. Each finding names the class it came from. Views are not
 * registered, so pass those to `analyzeDto` yourself.
 */
export function analyzeEngineDtos(
  engine: AnalyzedEngine,
  options?: Omit<AnalyzeDtoOptions, 'engine'>
): (DtoDiagnostic & { dto: string })[] {
  return engine.dtos.flatMap(dto => analyzeDto(dto, options).map(finding => ({ ...finding, dto: dto.name })))
}

/**
 * Checks a DTO's columns, criteria, and variables against the engine it was
 * defined on. The DTO type is the input context. DTO environment names, caller
 * environment names, and row variables are declared automatically. Variables
 * are checked in order. Declared column types and enums are compared with the
 * analyzer result.
 */
export function analyzeDto(dto: DtoClass, options?: AnalyzeDtoOptions): DtoDiagnostic[] {
  const diagnostics: DtoDiagnostic[] = []
  const cache = createCachedCompiler(0)
  const varReads = new Map<DtoClass, Map<string, string | undefined>>()
  forEachDtoExpression(dto, options, ({ member, expression, column, options: perExpression }) => {
    let ast: AstNode | undefined
    try {
      ast = parse(expression)
    } catch {
      // Syntax errors are reported by analyzeExpressionDetailed below.
    }
    if (ast === undefined) {
      const { diagnostics: found, result } = analyzeExpressionDetailed(expression, perExpression)
      for (const diagnostic of found) {
        diagnostics.push({ member, expression, ...diagnostic })
      }
      return result
    }
    const { diagnostics: found, result, states } = analyzeAstStates(ast, perExpression)
    for (const diagnostic of found) {
      diagnostics.push({ member, expression, ...diagnostic })
    }
    // A called DTO column starts with no variables, so calling one that reads a
    // DTO var always fails at runtime with an undefined variable error.
    for (const [node, nodeStates] of states) {
      if (node.kind !== 'call' || builtInFunctions.has(node.name)) {
        continue
      }
      const entry = perExpression.functions?.[node.name]
      if (entry === undefined) {
        continue
      }
      const candidates = 'overloads' in entry ? entry.overloads : [entry]
      const focus = nodeStates.input.types
      const selected =
        candidates.length === 1 || focus === undefined || focus.length === 0
          ? candidates[0]
          : candidates.find(
              candidate => unsatisfiedInput(perExpression.model, candidate.signature?.input?.types, focus) === undefined
            )
      const origin = selected === undefined ? undefined : columnOrigin(selected)
      if (origin === undefined) {
        continue
      }
      const readVar = calledColumnVar(origin.dto, origin.column, cache, varReads, new Map())
      if (readVar !== undefined) {
        diagnostics.push({
          member,
          expression,
          severity: 'error',
          code: 'unknown-variable',
          name: readVar,
          message: `Column '${node.name}()' reads DTO var '%${readVar}', which is undefined when called as a function`,
          span: node.span,
        })
      }
    }
    const mismatch = column === undefined ? undefined : declaredTypeMismatch(column, result.types, perExpression)
    if (mismatch !== undefined) {
      // The conflicting field declaration is outside the expression, so mark the whole expression.
      diagnostics.push({
        member,
        expression,
        severity: 'error',
        code: 'column-type',
        message: mismatch,
        span: { start: 0, end: expression.length, line: 1, column: 1 },
      })
    }
    return result
  })
  return diagnostics
}

/** First DTO `var` read by `column` (directly or through called DTO columns), or undefined. */
function calledColumnVar(
  dto: DtoClass,
  column: string,
  cache: ReturnType<typeof createCachedCompiler>,
  memo: Map<DtoClass, Map<string, string | undefined>>,
  visiting: Map<DtoClass, Set<string>>
): string | undefined {
  let byColumn = memo.get(dto)
  if (byColumn?.has(column)) {
    return byColumn.get(column)
  }
  let active = visiting.get(dto)
  if (active?.has(column)) {
    return undefined
  }
  if (active === undefined) {
    active = new Set()
    visiting.set(dto, active)
  }
  active.add(column)
  const definition = dtoDefinition(dto)
  const spec = definition.columns[column]
  let found: string | undefined
  if (spec !== undefined) {
    let ast: AstNode | undefined
    try {
      ast = parse(expressionOf(spec))
    } catch {
      ast = undefined
    }
    if (ast !== undefined) {
      const ownVars = new Set(Object.keys(normalizeEnvKeys(definition.vars)))
      const table = columnFunctionTable(dto, cache)
      // Analyze the column without DTO vars so any unshadowed var read reports `unknown-variable`.
      const envOnly = contextOf(definingContext(dto, definition), {})
      const callerNames: Record<string, DeclaredVariable> = {}
      for (const name of definition.callerEnvNames) {
        callerNames[bareEnvironmentName(name)] = {}
      }
      const { diagnostics, states } = analyzeAstStates(ast, {
        ...envOnly,
        inputType: definition.columnRoots[column] ?? definition.fhirType,
        variables: {
          ...callerNames,
          ...envOnly.variables,
          ...analyzerEnvironmentVariables(definition.env, undefined, envOnly.model),
          ...analyzerVariables(undefined, definition.callerEnvTypes),
          ...PROJECT_ROW_VARIABLES,
        },
      })
      found = diagnostics.find(
        diagnostic =>
          diagnostic.code === 'unknown-variable' && diagnostic.name !== undefined && ownVars.has(diagnostic.name)
      )?.name
      if (found === undefined) {
        for (const node of states.keys()) {
          if (node.kind !== 'call' || builtInFunctions.has(node.name)) {
            continue
          }
          const entry = table[node.name]
          const candidates = entry === undefined ? [] : 'overloads' in entry ? entry.overloads : [entry]
          for (const candidate of candidates) {
            const origin = columnOrigin(candidate)
            if (origin !== undefined) {
              const nested = calledColumnVar(origin.dto, origin.column, cache, memo, visiting)
              if (nested !== undefined) {
                found = nested
                break
              }
            }
          }
          if (found !== undefined) {
            break
          }
        }
      }
    }
  }
  active.delete(column)
  if (byColumn === undefined) {
    byColumn = new Map()
    memo.set(dto, byColumn)
  }
  byColumn.set(column, found)
  return found
}

/** One expression of a DTO, with everything `analyzeDto` analyzes it with. */
export interface DtoExpression {
  /** The column field name, or `vars.<name>` for a DTO var. */
  member: string
  expression: string
  /** The column, for a column's expression. */
  column?: ColumnSpec
  /** The DTO's engine context, the root the expression is checked on, and the variables bound before it. */
  options: AnalyzeOptions
}

/**
 * Visits a DTO's var and column expressions in the order `analyzeDto` checks
 * them. A var's visit returns its inferred result, which later expressions
 * read the var as. `analyzeDto` and the column compiler (`src/precompile`)
 * share this, so the compiler analyzes each expression with the options the
 * checker gives it.
 */
export function forEachDtoExpression(
  dto: DtoClass,
  options: AnalyzeDtoOptions | undefined,
  visit: (expression: DtoExpression) => {
    types: string[] | undefined
    single: boolean | undefined
    ordered: boolean | undefined
  }
): void {
  const definition = dtoDefinition(dto)
  const { engine, ...caller } = options ?? {}
  const context = contextOf(engine ?? definingContext(dto, definition), caller)
  // An untyped caller env name is typed by whoever supplies it, so caller and
  // engine declarations sit above it. The DTO's own env, caller env types, vars,
  // and row variables sit above those, matching `dtoCallOptions` and projection.
  const callerNames: Record<string, DeclaredVariable> = {}
  for (const name of definition.callerEnvNames) {
    callerNames[bareEnvironmentName(name)] = {}
  }
  const declared: Record<string, DeclaredVariable> = {
    ...analyzerEnvironmentVariables(definition.env, undefined, context.model),
    ...analyzerVariables(undefined, definition.callerEnvTypes),
  }
  const analyze = (member: string, expression: string, column?: ColumnSpec, root: string = definition.fhirType) =>
    visit({
      member,
      expression,
      ...(column !== undefined && { column }),
      options: {
        ...context,
        inputType: context.inputType ?? root,
        variables: { ...callerNames, ...context.variables, ...declared, ...PROJECT_ROW_VARIABLES },
      },
    })
  for (const [name, value] of Object.entries(definition.vars ?? {})) {
    const source = typeof value === 'string' ? value : sourceOf(value)
    if (source !== undefined) {
      // A var has no declared result to cross-check, but its inferred result is
      // the input state for later vars and columns.
      const result = analyze(`vars.${bareEnvironmentName(name)}`, source)
      declared[bareEnvironmentName(name)] = {
        ...(result.types !== undefined && { types: result.types }),
        ...(result.single !== undefined && { single: result.single }),
        ...(result.ordered !== undefined && { ordered: result.ordered }),
      }
      continue
    }
    declared[bareEnvironmentName(name)] = {}
  }
  // An inherited column is checked on the root it was written for; what holds
  // there holds on the subclass, which carries every element of its base.
  for (const [name, spec] of Object.entries(definition.columns)) {
    analyze(name, expressionOf(spec), spec, definition.columnRoots[name])
  }
}

/** The expression a column reads: a criteria's `test`, else its path. */
function expressionOf(column: ColumnSpec): string {
  return 'test' in column ? column.test : column.path
}

/**
 * The type a column claims its expression yields — `columnSignature`'s rule, the
 * one the engine registers and the walkers declare, so a cross-check can never
 * contradict a claim that was never made.
 *
 * A criteria claims nothing here, even though its function declares a Boolean
 * result. The Boolean comes from the criteria rule applied to the result, not
 * from the expression itself. `this.criteria('name.given')` validly returns
 * HumanName.given, which then reads as true.
 */
function claimedType(column: ColumnSpec): string | undefined {
  return 'test' in column ? undefined : columnResultType(column)
}

/**
 * Compares a declared column type with analyzer results. Primitive types compare
 * by value kind; complex types use the model hierarchy. Unknown results pass.
 */
function declaredTypeMismatch(
  column: ColumnSpec,
  yielded: string[] | undefined,
  options: AnalyzeOptions | undefined
): string | undefined {
  const claimed = claimedType(column)
  if (claimed === undefined || yielded === undefined || yielded.length === 0) {
    return undefined
  }
  const canonical = options?.model?.resolveType(claimed) ?? claimed
  const claimedKind = valueKindOfTypeName(canonical)
  const fits = yielded.some(type => {
    if (valueKindOfTypeName(type) !== claimedKind) {
      return false
    }
    if (claimedKind !== 'Complex') {
      return true
    }
    const model = options?.model
    /* v8 ignore next -- without a model the analyzer never reaches a complex FHIR type, so the model-less half cannot be exercised */
    return model === undefined || model.isSubtypeOf(type, canonical) || model.isSubtypeOf(canonical, type)
  })
  return fits ? undefined : `Column declares type '${claimed}', but the expression yields ${yielded.join(' | ')}`
}

/** A pre-compiled var's source text; a pre-bound TypedValue[] has nothing to analyze. */
function sourceOf(value: object): string | undefined {
  if (Array.isArray(value)) {
    return undefined
  }
  const source = (value as { source?: unknown }).source
  return typeof source === 'string' ? source : undefined
}
