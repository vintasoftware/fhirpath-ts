import fc from 'fast-check'

import { r4Model as model } from '../../r4/index.ts'
import { itemKindOfTypeName, typesOverlap } from '../../values/type-compat.ts'
import { typeLocalName } from '../../values/typed-value.ts'
import { EXTENSION_URLS } from './resources.ts'

/**
 * Generated column expressions for the differential tests of the precompiler and the checker.
 *
 * An expression is generated as a `Plan`, a tree of plain numbers, and then
 * written out by `Writer`, which knows the types at each step and reads a
 * number as a choice among the steps those types allow. Most expressions are
 * therefore ones the checker accepts, and fast-check shrinks one by dropping
 * steps and lowering numbers: 0 is always the simplest choice.
 */

/** The elements an expression reads, by type name without its namespace. The generated resources hold each. */
const ELEMENTS: Readonly<Record<string, readonly string[]>> = {
  Patient: [
    'id',
    'active',
    'gender',
    'birthDate',
    'name',
    'multipleBirth',
    'deceased',
    'address',
    'telecom',
    'extension',
  ],
  Observation: ['id', 'status', 'value', 'code', 'component', 'referenceRange', 'effective', 'extension'],
  'Observation.component': ['value', 'code'],
  'Observation.referenceRange': ['low', 'high', 'text'],
  Condition: ['onset', 'abatement'],
  Resource: ['id'],
  HumanName: ['family', 'given', 'use', 'text', 'extension'],
  Address: ['city', 'line', 'use'],
  ContactPoint: ['rank', 'value', 'system'],
  CodeableConcept: ['text', 'coding'],
  Coding: ['code', 'system', 'display'],
  Extension: ['value', 'url'],
  Quantity: ['value', 'unit', 'code', 'extension'],
  Age: ['value', 'unit', 'code'],
  Duration: ['value', 'unit', 'code'],
  SimpleQuantity: ['value', 'unit', 'code'],
}

/** The types a generated choice element holds, where its definition allows them. */
const CHOICES = [
  'Quantity',
  'decimal',
  'string',
  'code',
  'integer',
  'positiveInt',
  'boolean',
  'Age',
  'Duration',
  'dateTime',
  'uri',
  'HumanName',
  'CodeableConcept',
]

export const STRING = 'System.String'
export const BOOLEAN = 'System.Boolean'
export const INTEGER = 'System.Integer'
export const DECIMAL = 'System.Decimal'

/** One expression, as the choices that `Writer` reads. */
export interface Plan {
  source: number
  path: number
  steps: Step[]
}
interface Step {
  pick: number
  n: number
  args: readonly Plan[]
}

const LEAF: Plan = { source: 0, path: 0, steps: [] }
const choice = fc.noBias(fc.nat({ max: 99_999 }))

export const planArb: fc.Arbitrary<Plan> = fc.letrec<{ plan: Plan; step: Step }>(tie => ({
  plan: fc.record({
    source: choice,
    path: choice,
    steps: fc.array(tie('step'), { maxLength: 3, depthIdentifier: 'plan' }),
  }),
  step: fc.record({
    pick: choice,
    n: choice,
    args: fc.oneof(
      { depthIdentifier: 'plan', depthSize: 'small', maxDepth: 2 },
      { weight: 1, arbitrary: fc.constant<Plan[]>([]) },
      { weight: 3, arbitrary: fc.array(tie('plan'), { minLength: 1, maxLength: 2 }) }
    ),
  }),
})).plan

/**
 * An expression written so far, or a name one can start from. No `types` means
 * the checker knows none. `Scope.fittingCalls` relies on the list to be complete.
 */
export interface Focus {
  text: string
  types: readonly string[] | undefined
  many: boolean
}

/** A column that an expression can call. */
export interface Callable {
  name: string
  root: string
  types: readonly string[] | undefined
  many: boolean
  /** The column is not written yet: it is the calling column itself, or one the class declares later. */
  pending?: boolean
}

export interface Scope {
  /** `$this`: a path starts from its elements. */
  root: Focus
  /** Whether `$index` is bound. */
  iterating: boolean
  /** `%name` values. */
  externals: readonly Focus[]
  callables: readonly Callable[]
  /** Whether a call is written only where every value of its focus fits the column. */
  fittingCalls: boolean
}

const LITERALS: readonly Focus[] = [
  { text: "'official'", types: [STRING], many: false },
  { text: '2', types: [INTEGER], many: false },
  { text: '1.5', types: [DECIMAL], many: false },
  { text: 'true', types: [BOOLEAN], many: false },
  { text: "'a'", types: [STRING], many: false },
  { text: '0', types: [INTEGER], many: false },
]

/** The item a number chooses. */
export function pick<T>(items: readonly T[], index: number): T {
  return items[index % items.length] as T
}

/** The item a number chooses from groups that each count the same, however many items they hold. */
function pickGrouped<T>(groups: readonly (readonly T[])[], index: number): T {
  const filled = groups.filter(group => group.length > 0)
  return pick(pick(filled, index), Math.floor(index / filled.length))
}

function dot(text: string, step: string): string {
  return text === '' ? step : `${text}.${step}`
}

/** What two values must share for a comparison between them to compile: a value kind, or the complex type. */
function family(types: readonly string[] | undefined): string | undefined {
  const [first, ...others] = new Set(
    types?.map(type => (itemKindOfTypeName(type) === 'Complex' ? type : itemKindOfTypeName(type)))
  )
  return others.length === 0 ? first : undefined
}

/** A type as `ofType()` names it. */
export function specifier(type: string): string {
  return type.startsWith('System.') ? type : typeLocalName(type)
}

/** Whether a type has a name that `ofType()` and a column's `type` can use. The type of a backbone element has none. */
export const hasName = (type: string): boolean =>
  type.startsWith('System.') || model.resolveType(specifier(type)) === type

/** The value narrowed to each of its types that has a name. */
function narrowed({ text, types = [], many }: Focus): Focus[] {
  return types.filter(hasName).map(type => ({ text: dot(text, `ofType(${specifier(type)})`), types: [type], many }))
}

/** The elements of a value, or the types that `ofType()` narrows a choice element to. */
function elementsOf(focus: Focus): Focus[] {
  const { text, types = [], many } = focus
  if (types.length > 1) {
    return narrowed(focus)
  }
  const [type = ''] = types
  const found = (ELEMENTS[type.replace('FHIR.', '')] ?? []).flatMap((name): Focus[] => {
    const element = model.getElement(type, name)
    if (element === undefined) {
      return []
    }
    const kept = element.isChoice ? CHOICES.filter(choice => element.types.includes(choice)) : element.types
    const resolved = kept.map(name => model.resolveType(name) ?? name)
    return [{ text: dot(text, name), types: resolved, many: many || element.isCollection }]
  })
  if ((type === 'FHIR.Patient' || type === 'FHIR.Observation') && !text.includes('Patient')) {
    found.push({ text: dot(text, 'contained.ofType(Patient)'), types: ['FHIR.Patient'], many: true })
  }
  if (type === 'FHIR.Resource') {
    found.push({ text: dot(text, 'ofType(Patient)'), types: ['FHIR.Patient'], many })
  }
  return found
}

const knownPaths = new Map<string, Focus[]>()

/** The paths of up to three elements from a value, shortest first. */
function pathsFrom({ text, types, many }: Focus): Focus[] {
  const key = `${types?.join()} ${many}`
  let paths = knownPaths.get(key)
  if (paths === undefined) {
    let last: Focus[] = [{ text: '', types, many }]
    paths = [...last]
    for (let depth = 0; depth < 3; depth++) {
      last = last.flatMap(elementsOf)
      paths.push(...last)
    }
    knownPaths.set(key, paths)
  }
  return text === '' ? paths : paths.map(path => ({ ...path, text: path.text === '' ? text : dot(text, path.text) }))
}

/** Values grouped by type family, so one with few paths is chosen as often as one with many. Decimals are their own. */
function byFamily(values: readonly Focus[]): Focus[][] {
  const groups = new Map<string | undefined, Focus[]>()
  for (const value of values) {
    const name = value.types?.join() === 'FHIR.decimal' ? 'Decimal' : family(value.types)
    const group = groups.get(name)
    if (group === undefined) {
      groups.set(name, [value])
    } else {
      group.push(value)
    }
  }
  // Decimals and Quantities again: the compiler reads them in the most ways.
  const again = [groups.get('Decimal') ?? [], groups.get('Quantity') ?? []]
  return [...groups.values(), ...again, ...again]
}

/** Writes plans within one scope. */
export class Writer {
  private readonly scope: Scope

  constructor(scope: Scope) {
    this.scope = scope
  }

  /** The plan as an expression. `accept` limits what it yields, where any path or literal can give that. */
  write(plan: Plan, accept: (focus: Focus) => boolean = () => true): Focus {
    const start = this.start(plan, accept)
    const end = plan.steps.reduce((focus, step) => this.step(focus, step), start)
    const chosen = accept(end) ? end : start
    return { ...chosen, text: chosen.text === '' ? '$this' : chosen.text }
  }

  /** The plan as a criteria: a Boolean, or a value read as one, which throws when it holds several items. */
  condition(plan: Plan, n: number): string {
    const value = n % 2 === 0 ? this.write(plan) : this.write(plan, value => value.many)
    if (family(value.types) === 'Boolean' && !value.many) {
      return value.text
    }
    return pick([`${value.text}.exists()`, value.text, `${value.text}.single().exists()`], n >> 1)
  }

  private start(plan: Plan, accept: (focus: Focus) => boolean): Focus {
    const { root, iterating, externals } = this.scope
    const own = pathsFrom(root)
    const calls = own.flatMap(focus => this.calls(focus))
    const literals: Focus[] = [...LITERALS, ...(iterating ? [{ text: '$index', types: [INTEGER], many: false }] : [])]
    // Repeated, so that most expressions read the data or call a column.
    const sources = [own, own, calls, calls, calls, calls, ...externals.map(pathsFrom), literals]
    const chosen = pick(sources, plan.source).filter(accept)
    const usable = chosen.length > 0 ? chosen : [...own, ...LITERALS].filter(accept)
    return usable.length > 0 ? pickGrouped(byFamily(usable), plan.path) : root
  }

  /** A call to each column that the engine may run on the value, or that every such value fits with `fittingCalls`. */
  private calls({ text, types, many }: Focus, pending = false): Focus[] {
    const callable = ({ root }: Callable): boolean => {
      const mayFit = (type: string): boolean => typesOverlap(model, type, root)
      // A supertype of the root, such as Element, may also hold a value that does not fit it.
      const fits = (type: string): boolean => mayFit(type) && (type === root || !model.isSubtypeOf(root, type))
      return this.scope.fittingCalls ? types?.every(fits) === true : (types?.some(mayFit) ?? true)
    }
    return this.scope.callables
      .filter(called => (called.pending === true) === pending && callable(called))
      .map(called => {
        // An empty focus runs the first column of the name, so the call may give what that column gives.
        const first = this.scope.callables.find(({ name }) => name === called.name) as Callable
        const types = called.types && first.types && [...new Set([...called.types, ...first.types])]
        return { text: dot(text, `${called.name}()`), types, many: many || called.many || first.many }
      })
  }

  /** The value after one step that can follow it, written with the numbers and arguments of `step`. */
  private step(focus: Focus, step: Step): Focus {
    const { types, many } = focus
    const { n } = step
    const text = focus.text === '' ? '$this' : focus.text
    const [first = LEAF, second = LEAF] = step.args
    const kind = family(types)
    const kinds = new Set(types?.map(itemKindOfTypeName))
    const to = (suffix: string, change: Partial<Focus> = {}): Focus => ({
      ...focus,
      text: `${text}.${suffix}`,
      ...change,
    })
    const yields = (written: string, type: string): Focus => ({ text: written, types: [type], many: false })
    // The checker refuses a path that may hold several items where one is read, so most get first().
    const single = (value: Focus): string => (value.many && n % 8 !== 7 ? `${value.text}.first()` : value.text)
    const one = single({ ...focus, text })
    /** The first argument as one value of a kind, read against `$this`. */
    const argument = (wanted: string): string =>
      this.write(first, value => family(value.types) === wanted && !value.many).text
    /** The first argument as values that compare with the focus. */
    const peer = (): Focus => this.write(first, value => kind === undefined || family(value.types) === kind)
    const either = (a: Focus, b: Focus): Partial<Focus> => ({
      types: a.types === undefined || b.types === undefined ? undefined : [...new Set([...a.types, ...b.types])],
      many: a.many || b.many,
    })
    /** A lambda argument, read once for each item. */
    const item = (externals = this.scope.externals): Writer =>
      new Writer({ ...this.scope, externals, root: { text: '', types, many: false }, iterating: true })
    const criteria = (): string => item().condition(first, n)
    const order = pick(['<', '>', '<=', '>='], n)

    const parts: (() => Focus)[] = [
      () => to('first()', { many: false }),
      () => to('last()', { many: false }),
      () => to('tail()'),
      () => to(`skip(${n % 3})`),
      () => to(`take(${n % 4})`),
      () => to(`take(${argument('Numeric')})`),
      () => to(`skip(${argument('Numeric')})`),
      () => ({ ...focus, text: `${text}[${n % 3}]`, many: false }),
      () => ({ ...focus, text: `${text}[${argument('Numeric')}]`, many: false }),
      () => to('single()', { many: false }),
    ]
    const lambdas: (() => Focus)[] = [
      () => to(`where(${criteria()})`),
      () => {
        const body = item().write(first)
        return to(`select(${body.text})`, { types: body.types, many: many || body.many })
      },
      () => yields(`${text}.exists(${criteria()})`, BOOLEAN),
      () => yields(`${text}.all(${criteria()})`, BOOLEAN),
      () => {
        // The branches read the input as `$this`.
        const branch = new Writer({ ...this.scope, root: { ...focus, text: '', many: false } })
        const [yes, no] = [branch.write(first), branch.write(second)]
        const test = branch.condition(second, n)
        return { ...focus, ...either(yes, no), text: `${one}.iif(${test}, ${yes.text}, ${no.text})` }
      },
      () => {
        const value = new Writer({ ...this.scope, root: { ...focus, text: '' } }).write(first)
        const body = item([{ ...value, text: '%bound' }]).write({ ...second, source: 6 })
        return to(`defineVariable('bound', ${value.text}).select(${body.text})`, {
          types: body.types,
          many: many || body.many,
        })
      },
    ]
    const counts: (() => Focus)[] = [
      () => yields(`${text}.exists()`, BOOLEAN),
      () => yields(`${text}.empty()`, BOOLEAN),
      () => yields(`${text}.count()`, INTEGER),
    ]
    const comparisons: (() => Focus)[] = [
      () => yields(`(${text} ${pick(['=', '!='], n)} ${peer().text})`, BOOLEAN),
      () => yields(`(${one} = ${single(peer())})`, BOOLEAN),
      () => yields(`(${one} in ${peer().text})`, BOOLEAN),
      () => yields(`(${text} contains ${single(peer())})`, BOOLEAN),
      () => to('distinct()'),
      () => yields(`${text}.distinct().count()`, INTEGER),
      () => {
        const other = peer()
        return to(`${pick(['union', 'combine'], n)}(${other.text})`, { ...either(focus, other), many: true })
      },
      () => {
        const other = peer()
        return { text: `(${text} | ${other.text})`, types: either(focus, other).types, many: true }
      },
    ]
    const native: (() => Focus)[] = [
      () => to('seen()', { types: [STRING], many: true }),
      () => yields(`${text}.seen(${peer().text})`, STRING),
      () => to('kept()', { types: undefined, many: true }),
      () => to(`kept(${peer().text})`, { types: undefined, many: true }),
    ]
    const typed: (() => Focus)[] = narrowed({ ...focus, text }).map(next => () => next)
    const same: (() => Focus)[] = []
    if (kinds.has('String') || kinds.has('Numeric')) {
      // It gives an Integer for numbers, and an empty focus runs the declaration for text.
      native.push(() => to('describe()', { types: kinds.has('Numeric') ? [INTEGER, STRING] : [STRING], many: true }))
    }
    if (kinds.has('String')) {
      native.push(() => to('letters()', { types: [STRING], many: true }))
      typed.push(
        () => to('ofType(string)', { types: ['FHIR.string'] }),
        () => to('ofType(code)', { types: ['FHIR.code'] })
      )
    }
    if (kinds.has('Numeric')) {
      typed.push(
        () => to('ofType(integer)', { types: ['FHIR.integer'] }),
        () => to('ofType(decimal)', { types: ['FHIR.decimal'] })
      )
    }
    if (kind === undefined || ['String', 'Numeric', 'Boolean', 'Temporal'].includes(kind)) {
      same.push(() => yields(`${one}.toString()`, STRING))
    }
    if (kind === 'String' || kind === 'Numeric') {
      comparisons.push(() => yields(`(${one} ${order} ${single(peer())})`, BOOLEAN))
    }
    if (kind === 'String') {
      same.push(
        () => yields(`${one}.${pick(['upper', 'lower', 'trim'], n)}()`, STRING),
        () => yields(`${one}.length()`, INTEGER),
        () => yields(`${one}.${pick(['startsWith', 'endsWith', 'contains'], n)}(${argument('String')})`, BOOLEAN),
        () => yields(`${one}.substring(${n % 3})`, STRING),
        () => yields(`${one}.substring(${argument('Numeric')})`, STRING),
        () => yields(`${one}.substring(0, ${argument('Numeric')})`, STRING),
        () => yields(`${text}.join(${pick(["','", "''"], n)})`, STRING),
        () => yields(`(${one} ${pick(['&', '+'], n)} ${argument('String')})`, STRING)
      )
    }
    if (kind === 'Numeric') {
      same.push(() => yields(`(${one} ${order} ${pick(['2', '1.5', '0'], n)})`, BOOLEAN))
      native.push(
        () => to('whole()', { types: [INTEGER], many: true }),
        () => to('half()', { types: [DECIMAL], many: true })
      )
    }
    if (kind === 'Quantity') {
      same.push(
        () => yields(`${one}.toQuantity(${pick(['', "'kg'", "'g'"], n)}).value`, DECIMAL),
        () => yields(`${one}.toQuantity(${pick(['', "'g'"], n)}).seen()`, STRING),
        () => yields(`${one}.convertsToQuantity(${pick(['', "'kg'"], n)})`, BOOLEAN)
      )
    }
    const elements = elementsOf({ ...focus, text }).map(next => () => next)
    if (types?.every(type => type.startsWith('FHIR.')) && kind !== 'FHIR.Resource' && kind !== 'FHIR.Extension') {
      // A URL selects any number of items, so what follows can throw. A primitive has these in its `_name` sibling.
      const selected = to(`extension('${pick(EXTENSION_URLS, n)}')`, { types: ['FHIR.Extension'], many: true })
      const values = elementsOf(elementsOf(selected)[0] as Focus)
      elements.push(
        () => selected,
        () => pick(values, Math.floor(n / 2)),
        () => to('id', { types: [STRING] })
      )
    }
    const calls = this.calls({ ...focus, text }).map(call => () => call)
    const pending = this.calls({ ...focus, text }, true).map(call => () => call)
    // Repeated where the compiler has the most rules.
    return pickGrouped(
      [
        parts,
        counts,
        lambdas,
        lambdas,
        comparisons,
        comparisons,
        native,
        typed,
        same,
        elements,
        calls,
        calls,
        [...calls, ...pending],
      ],
      step.pick
    )()
  }
}
