import { columnInputTypes } from '../analyzer/analyze.ts'
import { envCollection, type EvaluationContext, type NameTable, scopeFor } from '../engine/context.ts'
import { evaluateNode } from '../engine/evaluator.ts'
import { ProjectionRowError } from '../errors.ts'
import { typedJson } from '../fhir/model-navigation.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { R4TypeOf } from '../r4/generated/type-maps.ts'
import type { EmptyFhirpathTypeContext, FhirpathResultForContext } from '../typed/infer.ts'
import { criteriaBoolean } from '../values/collection.ts'
import { toCollection, type TypedValue, unwrapAll } from '../values/typed-value.ts'
import { type BundleLike, toSubjects } from './bundle.ts'
import { columnShaper, type PathColumn, type RowPosition } from './column-shape.ts'
import { type Compiler, ContextFactory, type EvaluateOptions } from './compile.ts'
import type { DtoDefinition } from './dto.ts'
import { assertStrictExpression } from './strict.ts'

/**
 * One `project()` column. A string or `{ path }` returns one optional value.
 * `collection` keeps every value, `default` fills an empty result, and `test`
 * returns one criteria boolean. `as`, `choices`, and `enum` are alternative
 * value conversions. `type` declares a result type for TypeScript and is not
 * checked at runtime. See `docs/api.md#project` for all options.
 */
export type ProjectionColumn = string | ({ path: string } & ColumnOptions) | { test: string }

/**
 * Options shared by plain project columns and DTO `this.column()` fields.
 * `required` belongs to DTO columns only, where the class derives an input type
 * from it; a plain column has no class to carry the requirement.
 */
export type ColumnOptions = {
  collection?: boolean
  type?: keyof R4TypeOf
  default?: unknown
  required?: never
} & (
  | { as?: 'Date' | ((value: unknown) => unknown); choices?: never; pick?: never; enum?: never }
  | { choices: Readonly<Record<string, unknown>>; as?: never; pick?: never; enum?: never }
  | { choices: readonly { code: string }[]; pick?: string; as?: never; enum?: never }
  | { enum: readonly string[]; as?: never; choices?: never; pick?: never }
)

export type ProjectionColumns = Record<string, ProjectionColumn>

type ColumnPath<Column> = Column extends string
  ? Column
  : Column extends { path: infer Path extends string }
    ? Path
    : never

/** Infers the values after the selected conversion, or from the path when no conversion is set. */
type ColumnValues<Column, Root extends string, Context extends object> = Column extends {
  as: (value: never) => infer R
}
  ? R[]
  : Column extends { as: 'Date' }
    ? Date[]
    : Column extends { choices: readonly (infer Row extends { code: string })[] }
      ? Column extends { pick: infer Key extends keyof Row }
        ? Row[Key][]
        : Row[]
      : Column extends { choices: infer M extends Readonly<Record<string, unknown>> }
        ? M[keyof M][]
        : Column extends { enum: readonly (infer V extends string)[] }
          ? V[]
          : Column extends { type: infer T extends keyof R4TypeOf }
            ? R4TypeOf[T][]
            : FhirpathResultForContext<ColumnPath<Column>, Root, Context>

/** A column's output type. A default replaces `undefined`; a collection returns every value. */
export type ColumnResult<
  Column extends string | { path: string } | { test: string },
  Root extends string = 'opaque',
  Context extends object = EmptyFhirpathTypeContext,
> = Column extends {
  test: string
}
  ? boolean
  : Column extends { collection: true }
    ? ColumnValues<Column, Root, Context>
    : Column extends { default: infer D }
      ? ColumnValues<Column, Root, Context>[number] | D
      : ColumnValues<Column, Root, Context>[number] | undefined

/** The row shape `project()` produces: each column's type inferred from its expression. */
export type Projection<
  Columns extends ProjectionColumns,
  Root extends string = 'opaque',
  Context extends object = EmptyFhirpathTypeContext,
> = {
  -readonly [K in keyof Columns]: ColumnResult<Columns[K], Root, Context>
}

/**
 * A column resolved against one compiler, ready to run once per row-context.
 * Each read forks the context's variables, so one column's defineVariable()
 * never leaks into the next. `at` locates the row for an error message.
 */
type ColumnReader = (root: TypedValue[], context: EvaluationContext, at: RowPosition) => unknown

interface PlannedColumn {
  ast: ReturnType<Compiler>['ast']
  read: ColumnReader
}

/** Take the column union apart once, at plan time; rows only run the result. */
function planColumn(name: string, column: ProjectionColumn, compile: Compiler): PlannedColumn {
  if (typeof column !== 'string' && 'test' in column) {
    const criteria = compile(column.test)
    return {
      ast: criteria.ast,
      read: (root, context) => criteriaBoolean(evaluateNode(criteria.ast, scopeFor(context, criteria.ast), root)),
    }
  }
  const spec: PathColumn = typeof column === 'string' ? { path: column } : column
  const shape = columnShaper(name, spec)
  const expression = compile(spec.path)
  return {
    ast: expression.ast,
    read: (root, context, at) =>
      shape(unwrapAll(evaluateNode(expression.ast, scopeFor(context, expression.ast), root)), at),
  }
}

/** What `onRowError` returns: `'skip'` drops the row and continues, `'stop'` throws the error it received. */
export type RowErrorAction = 'skip' | 'stop'

/** `project()` and DTO `from()` options for an array or a Bundle. */
export interface ProjectOptions extends EvaluateOptions {
  /**
   * Called once per failed row with the error, which says where the row failed
   * and carries the row's subject. Without it, the first row error throws as
   * it is and no rows come back. A column that does not compile, or an `env`
   * value that does not fit its declaration, throws before any row is read.
   */
  onRowError?: (error: ProjectionRowError) => RowErrorAction
}

/**
 * Options a projection of `Input` accepts: `onRowError` needs several rows to
 * skip one of. The tuple keeps a union with a single subject out.
 */
export type ProjectOptionsFor<Input> = [Input] extends [readonly unknown[] | BundleLike]
  ? ProjectOptions
  : EvaluateOptions

/** How `projectRows` treats a failing row; without it, the row's error throws as it is. */
export interface RowErrorHandling {
  onRowError: NonNullable<ProjectOptions['onRowError']>
  /** Rejects a subject the projection cannot read, as a failure of its row. */
  checkSubject?: (subject: unknown, index: number) => void
}

/** A projection's columns, each planned once and run for every row. */
export type PlannedColumns = readonly (readonly [name: string, column: PlannedColumn])[]

/** Plans every column of a projection; see `planColumn`. */
export function planColumns(columns: ProjectionColumns, compile: Compiler): PlannedColumns {
  return Object.entries(columns).map(([name, column]) => [name, planColumn(name, column, compile)] as const)
}

/** What `planFixedColumns` keeps for a DTO's column record, planned once and reused. */
const fixedPlans = new WeakMap<ProjectionColumns, PlannedColumns>()

/**
 * `planColumns` for a snapshotted column record (a DTO definition): every
 * column is planned once and reused on subsequent projections. A plain column
 * record passed to `project()` may change between calls, so it uses
 * `planColumns` every time.
 */
export function planFixedColumns(columns: ProjectionColumns, compile: Compiler): PlannedColumns {
  let plan = fixedPlans.get(columns)
  if (plan === undefined) {
    plan = planColumns(columns, compile)
    fixedPlans.set(columns, plan)
  }
  return plan
}

/**
 * A row as an object with one property per column, in column order. Keyed
 * stores past a dozen properties leave an object in V8's slow dictionary form,
 * so the DTO path writes values into its class instance instead (see
 * `projectRows`).
 */
export function rowRecord(planned: PlannedColumns, values: readonly unknown[]): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (let index = 0; index < planned.length; index++) {
    row[(planned[index] as PlannedColumns[number])[0]] = values[index]
  }
  return row
}

/**
 * A row's root. A datatype or backbone subject takes its DTO's root type, so
 * its choice elements, dates, and type tests read by the model.
 */
function subjectRoot(subject: unknown, type: string | undefined, model: ModelProvider | undefined): TypedValue[] {
  const root = toCollection(subject)
  return type === undefined || model === undefined
    ? root
    : root.map(item => typedJson(item.value, type, model) as TypedValue)
}

/**
 * Projects one row per input subject, as each column's value in column order.
 * Each row gets one shared context, so variables bind once and every column
 * reads the same values. Runtime `%rowIndex` and `%rowTotal` replace matching
 * environment entries. Every row is read before the caller builds row objects
 * from the values (`rowRecord`, or a DTO instance). `env`, when given, builds
 * the env table in place of `options.env` (see `ContextFactory`). `roots`, a
 * DTO's definition, gives the type of a subject that states none, and the types
 * strict evaluation checks each column on.
 */
export function projectRows(
  input: unknown,
  planned: PlannedColumns,
  options: EvaluateOptions,
  rowErrors?: RowErrorHandling,
  env?: () => NameTable<TypedValue[]>,
  roots?: Pick<DtoDefinition, 'fhirType' | 'columnRoots'>
): unknown[][] {
  const contexts = new ContextFactory(options, env)
  // The rows share the env, so a value that cannot be bound fails the projection, not each row.
  contexts.env()
  const subjects = toSubjects(input)
  const total = subjects.length
  // The column a failing row was reading, for its ProjectionRowError.
  let column: string | undefined
  const projectRow = (subject: unknown, index: number): unknown[] => {
    column = undefined
    rowErrors?.checkSubject?.(subject, index)
    const root = subjectRoot(subject, roots?.fhirType, options.model)
    const at: RowPosition = { index, total }
    if (options.strict === true) {
      const typesOf = (type?: string) => (type === undefined ? undefined : columnInputTypes(options.model, type))
      const strictOptions = { ...options, env: { ...options.env, rowIndex: index, rowTotal: total } }
      for (const [name, plannedColumn] of planned) {
        column = name
        assertStrictExpression(
          plannedColumn.ast,
          root,
          strictOptions,
          typesOf(roots?.columnRoots[name]),
          typesOf(roots?.fhirType)
        )
      }
      column = undefined
    }
    const rowEnv = new Map([
      ['rowIndex', envCollection('rowIndex', index)],
      ['rowTotal', envCollection('rowTotal', total)],
    ])
    const context = contexts.create(root, rowEnv)
    const values: unknown[] = []
    for (const [name, plannedColumn] of planned) {
      column = name
      values.push(plannedColumn.read(root, context, at))
    }
    return values
  }
  if (rowErrors === undefined) {
    return subjects.map((subject, index) => projectRow(subject.value, index))
  }
  return subjects.flatMap((subject, index) => {
    try {
      return [projectRow(subject.value, index)]
    } catch (cause) {
      const error = new ProjectionRowError(cause, { index, total, column, subject: subject.value })
      if (rowErrors.onRowError(error) === 'skip') {
        return []
      }
      throw error
    }
  })
}
