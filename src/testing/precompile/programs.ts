import fc from 'fast-check'

import { r4Model as model } from '../../r4/index.ts'
import { typesOverlap } from '../../values/type-compat.ts'
import { PRIMITIVE_FOR_SYSTEM } from '../../values/typed-value.ts'
import {
  BOOLEAN,
  type Callable,
  DECIMAL,
  type Focus,
  INTEGER,
  pick,
  type Plan,
  planArb,
  type Scope,
  specifier,
  STRING,
  Writer,
} from './expressions.ts'
import type { Lib } from './harness.ts'
import type { CallerValues } from './resources.ts'

/**
 * Generated DTO modules for the differential tests of the precompiler and the checker: registered
 * DTOs whose columns call each other, and views that call them. Each class is
 * written after the ones it can call, so a call reads what those columns yield.
 */

export interface ColumnSpec {
  name: string
  expression: string
  criteria: boolean
  /** The type the column declares. */
  type: string | undefined
}
export interface ClassSpec {
  name: string
  root: Root
  kind: 'dto' | 'view'
  /** The class it extends, whose `options` it then has. */
  base: string | undefined
  options: {
    env?: Record<string, unknown>
    vars?: Record<string, string>
    callerEnv?: Record<string, { type: string }>
  }
  columns: ColumnSpec[]
}
/** The classes of one generated module, in the order they are declared. */
export interface Program {
  /** Whether the engine and the classes bind env names. */
  bound: boolean
  classes: ClassSpec[]
}

interface ClassPlan {
  root: Root
  columns: { name: string; criteria: boolean; typed: boolean; plan: Plan }[]
  /** Whether a view extends the one before it on the same root. */
  extends: boolean
  /** Which env and caller env names the class binds, one bit for each. */
  binds: number
  vars: Plan[]
}
interface ProgramPlan {
  dtos: ClassPlan[]
  views: ClassPlan[]
}

// `Element` twice: its columns run on every datatype, and the types after it are each held differently in JSON.
const DTO_ROOTS = [
  'Element',
  'Element',
  'string',
  'Quantity',
  'decimal',
  'Patient',
  'HumanName',
  'integer',
  'Resource',
  'code',
  'Extension',
  'Age',
  'Address',
  'CodeableConcept',
  'Observation',
] as const
const VIEW_ROOTS = ['Patient', 'Observation', 'Resource', 'Condition'] as const
/** A type a generated class is rooted at. `subjectsArb` gives subjects for each one. */
export type Root = (typeof DTO_ROOTS)[number] | (typeof VIEW_ROOTS)[number]
/** Few names, so that columns of different types share one and become overloads. */
const COLUMN_NAMES = ['label', 'main', 'other']

const seldom = fc.nat({ max: 4 }).map(n => n === 4)

function classPlanArb(roots: readonly Root[], maxColumns: number): fc.Arbitrary<ClassPlan> {
  return fc.record({
    root: fc.constantFrom(...roots),
    columns: fc.uniqueArray(
      fc.record({ name: fc.constantFrom(...COLUMN_NAMES), criteria: seldom, typed: seldom, plan: planArb }),
      { minLength: 1, maxLength: maxColumns, selector: column => column.name }
    ),
    extends: fc.boolean(),
    binds: fc.nat({ max: 255 }),
    vars: fc.array(planArb, { maxLength: 2 }),
  })
}

/** Views of one column each, so that a refused column or one that throws hides no other. */
const viewPlansArb = fc.array(classPlanArb(VIEW_ROOTS, 1), { minLength: 1, maxLength: 6, size: 'max' })

const calledPlanArb: fc.Arbitrary<ProgramPlan> = fc.record({
  dtos: fc.array(classPlanArb(DTO_ROOTS, 3), { minLength: 1, maxLength: 3 }),
  views: viewPlansArb,
})

/** Views that call no column. */
export const viewProgramArb: fc.Arbitrary<Program> = viewPlansArb.map(views => writeProgram({ dtos: [], views }, false))

/** Registered DTOs whose columns call each other, and views that call them. */
export const calledProgramArb: fc.Arbitrary<Program> = calledPlanArb.map(plan => writeProgram(plan, false))

/** The same, where columns also read env, caller env, vars, and the projected resource. */
export const boundProgramArb: fc.Arbitrary<Program> = calledPlanArb.map(plan => writeProgram(plan, true))

/**
 * `boundProgramArb` with only the calls that the checker types exactly: no two columns share a name, and every
 * value of a call's focus fits the column.
 */
export const fittingProgramArb: fc.Arbitrary<Program> = calledPlanArb.map(plan => writeProgram(plan, true, true))

/** The env of a bound program's engine. */
const ENGINE_ENV = { limit: 1, rate: 1.5, words: ['official', 'a', 'b'] }
const ENGINE_EXTERNALS: readonly Focus[] = [
  { text: '%limit', types: [INTEGER], many: false },
  { text: '%rate', types: [DECIMAL], many: false },
  { text: '%words', types: [STRING], many: true },
]
/** The caller env names, with the types a class may declare for each. */
const CALLER_ENV = {
  who: ['Patient', 'Resource', 'Observation', 'HumanName'],
  clinic: ['string', 'code', 'System.String'],
  total: ['integer', 'decimal', 'System.Integer', 'System.Decimal'],
}

/** What a class binds, and the names its columns can read. */
function bindings(
  { binds }: ClassPlan,
  kind: 'dto' | 'view',
  type: string,
  bound: boolean
): [ClassSpec['options'], Focus[]] {
  const options: ClassSpec['options'] = {}
  if (!bound) {
    return [options, []]
  }
  const externals = [...ENGINE_EXTERNALS]
  const resource = (text: string, type: string): void => {
    // With `ofType()` too: it is what tells one resource type from another.
    const name = specifier(type)
    externals.push(
      { text, types: [type], many: false },
      { text: `${text}.ofType(${name})`, types: [type], many: false }
    )
  }
  if (model.isSubtypeOf(type, 'FHIR.Resource')) {
    for (const name of ['%resource', '%context', '%rootResource']) {
      resource(name, type)
    }
  }
  if (kind === 'view') {
    externals.push({ text: '%rowIndex', types: [INTEGER], many: false })
  }
  if ((binds & 1) !== 0) {
    // `bound` is also the name a column gives defineVariable(), which the engine refuses where the env has it.
    options.env = { own: 'official', ...((binds & 2) !== 0 && { bound: 'a' }) }
    externals.push({ text: '%own', types: [STRING], many: false })
  }
  Object.entries(CALLER_ENV).forEach(([name, declared], index) => {
    if ((binds & (4 << index)) === 0) {
      return
    }
    const type = pick(declared, binds >> 5)
    options.callerEnv = { ...options.callerEnv, [name]: { type } }
    const canonical = model.resolveType(type) ?? type
    if (name === 'who') {
      resource(`%${name}`, canonical)
    } else {
      externals.push({ text: `%${name}`, types: [canonical], many: false })
    }
  })
  return [options, externals]
}

function writeProgram(plans: ProgramPlan, bound: boolean, fittingCalls = false): Program {
  const callables: Callable[] = []
  const classes: ClassSpec[] = []
  const views = new Map<Root, { name: string; options: ClassSpec['options']; externals: Focus[] }>()
  const write = (plan: ClassPlan, kind: 'dto' | 'view', name: string): void => {
    const type = model.resolveType(plan.root) as string
    const base = plan.extends && kind === 'view' ? views.get(plan.root) : undefined
    const [options, externals] = base ? [base.options, base.externals] : bindings(plan, kind, type, bound)
    const scope = (own: readonly Callable[]): Scope => ({
      root: { text: '', types: [type], many: false },
      iterating: false,
      externals: [...externals],
      callables: [...callables, ...own],
      fittingCalls,
    })
    if (bound && base === undefined) {
      plan.vars.forEach((plan, index) => {
        const written = new Writer(scope([])).write(plan)
        options.vars = { ...options.vars, [`var${index}`]: written.text }
        externals.push({ ...written, text: `%var${index}` })
      })
    }
    // Registration fails where two columns of one name take the same values, so the second gets a name of its own.
    const columns = plan.columns.map(column => {
      const taken =
        kind === 'dto' &&
        callables.some(other => other.name === column.name && (fittingCalls || typesOverlap(model, other.root, type)))
      return { ...column, name: taken ? `${column.name}${classes.length}` : column.name }
    })
    const own: Callable[] = []
    const written = columns.map(({ name, criteria, typed, plan }, index): ColumnSpec => {
      // A column can call itself, which the compiler refuses, and the class's later columns.
      const pending = columns
        .slice(index)
        .map(({ name }) => ({ name, root: type, types: undefined, many: true, pending: true }))
      const writer = new Writer(scope(kind === 'dto' ? [...own, ...pending] : []))
      if (criteria) {
        own.push({ name, root: type, types: [BOOLEAN], many: false })
        return { name, expression: writer.condition(plan, plan.source), criteria, type: undefined }
      }
      const { text, types, many } = writer.write(plan)
      own.push({ name, root: type, types, many })
      const declared = typed && types?.length === 1 ? specifier(types[0] as string) : undefined
      return { name, expression: text, criteria, type: declared }
    })
    if (kind === 'dto') {
      callables.push(...own)
    } else {
      views.set(plan.root, { name, options, externals })
    }
    classes.push({ name, root: plan.root, kind, base: base?.name, options, columns: written })
  }
  plans.dtos.forEach((plan, index) => write(plan, 'dto', `Dto${index}`))
  plans.views.forEach((plan, index) => write(plan, 'view', `View${index}`))
  return { bound, classes }
}

interface Base {
  column(path: string, options: object): unknown
  criteria(test: string): unknown
}

/** Declares a program's classes on the engine or on the precompiled runtime. */
export function declareProgram({ bound, classes }: Program): (lib: Lib) => Record<string, object> {
  return lib => {
    let engine = new lib.FhirPathEngine({
      model: lib.r4Model,
      functions: HOST_FUNCTIONS,
      ...(bound && { env: ENGINE_ENV }),
    })
    const declared: Record<string, object> = {}
    for (const { name, root, kind, base, options, columns } of classes) {
      const own = base === undefined ? options : { base: declared[base] }
      const parent = (kind === 'dto'
        ? engine.defineDto(root as 'Patient', own as never)
        : engine.defineView(root as 'Patient', own as never)) as unknown as new () => Base
      class Row extends parent {
        [column: string]: unknown

        constructor() {
          super()
          for (const { name, expression, criteria, type } of columns) {
            this[name] = criteria
              ? this.criteria(expression)
              : this.column(expression, { collection: true, ...(type !== undefined && { type }) })
          }
        }
      }
      Object.defineProperty(Row, 'name', { value: name })
      declared[name] = Row
      if (kind === 'dto') {
        engine = engine.register(Row as never) as typeof engine
      }
    }
    return declared
  }
}

/** The program as a reader of a failure needs it. */
export function describeProgram({ classes }: Program): string {
  return classes
    .flatMap(({ name, root, base, options, columns }) => [
      `${name} on ${root} ${base === undefined ? JSON.stringify(options) : `extends ${base}`}`,
      ...columns.map(
        ({ name, expression, criteria, type }) =>
          `  ${name} = ${criteria ? 'criteria' : 'column'}(${expression})${type === undefined ? '' : ` as ${type}`}`
      ),
    ])
    .join('\n')
}

/** The env a call gives one class: a value of the declared type for each name the class takes from its caller. */
export function callEnv({ options }: ClassSpec, values: CallerValues): Record<string, unknown> {
  const held: Record<string, unknown> = { ...values, Resource: values.Observation }
  const twin = (type: string): string => PRIMITIVE_FOR_SYSTEM[type] ?? (type === 'code' ? 'string' : type)
  return {
    ...(values.extra !== undefined && { [values.extra]: 'a' }),
    ...Object.fromEntries(Object.entries(options.callerEnv ?? {}).map(([name, { type }]) => [name, held[twin(type)]])),
  }
}

/** The host functions that expressions call. */
const HOST_FUNCTIONS = {
  // What a native function is given, focus and argument, as text.
  seen: {
    maxArity: 1,
    signature: { result: { types: [STRING] } },
    fn: (input: unknown[], ...args: unknown[][]) =>
      [input, ...args].map(items => items.map(item => `${typeof item} ${JSON.stringify(item)}`).join()),
  },
  // No signature: the result type is unknown.
  kept: { maxArity: 1, fn: (input: unknown[]) => input },
  // The checker does not count what a host function returns, so what follows can throw.
  letters: {
    signature: { input: { types: [STRING] }, result: { types: [STRING] } },
    fn: (input: unknown[]) => input.flatMap(value => [...(value as string).slice(0, 2)]),
  },
  whole: {
    signature: { result: { types: [INTEGER] } },
    fn: (input: unknown[]) => input.map(value => Math.trunc(value as number)),
  },
  half: {
    signature: { result: { types: [DECIMAL] } },
    fn: (input: unknown[]) => input.map(value => Math.trunc(value as number) + 0.5),
  },
  // Each declaration answers an empty focus differently, so the one that ran shows.
  describe: {
    overloads: [
      {
        signature: { input: { types: [STRING] }, result: { types: [STRING] } },
        fn: (input: unknown[]) => [input.length === 0 ? 'no text' : 'text'],
      },
      {
        signature: { input: { types: [INTEGER] }, result: { types: [STRING] } },
        fn: (input: unknown[]) => [input.length === 0 ? 'no number' : 'number'],
      },
    ],
  },
}
