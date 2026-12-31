import { commonItemKind, type ValueKind } from '../values/type-compat.ts'

export interface StaticStateLike {
  types: string[] | undefined
  /** True: at most one item. False: may hold several. Undefined: cardinality unknown. */
  single: boolean | undefined
  /** True: ordered. False: unordered. Undefined: ordering is unknown. */
  ordered: boolean | undefined
  /**
   * Canonical resource types a Reference-valued state may point to (from
   * `Reference.targetProfile`) — what resolve() yields. Carried by element
   * navigation and cardinality-preserving functions; absent means unknown.
   */
  targets?: string[]
  /** The untyped input or `%variable` the items may come from, so navigation from them cannot be checked. */
  untypedSource?: 'input' | `%${string}`
}

/** Cardinality of a value combined from two parts: single only when both are. */
export function singleAnd(a: boolean | undefined, b: boolean | undefined): boolean | undefined {
  if (a === false || b === false) {
    return false
  }
  return a === true && b === true ? true : undefined
}

/** Describes whether an argument is a lambda, condition, sort key, type name, or eager value. */
export type ArgSpec = 'expression' | 'condition' | 'sort-key' | 'type-name' | 'any' | ValueKind

/**
 * The argument shapes a host function can declare. Host functions always
 * receive eagerly evaluated values (HostFunction.fn), so only the eager specs
 * are offered — declaring a lambda spec like `expression` would make the
 * analyzer check semantics the runtime does not implement.
 */
export type ValueArgSpec = 'any' | ValueKind

/**
 * Accepted focus kind, cardinality, and model types. DTO functions may set
 * `types`; built-ins must not because specification functions accept many types.
 */
export interface InputSpec {
  kind?: ValueKind
  singleton?: boolean
  /** True: the function needs an input with a defined order (`first()`, `skip()`). */
  ordered?: boolean
  /** Canonical or local model type names ('CodeableConcept', 'System.String'). */
  types?: readonly string[]
}

/**
 * The declared analyzer signature of a host-supplied function (HAPI's
 * checkFunction): what input it accepts, how its arguments are treated, and
 * what it returns. Result `types` use model or System names ('Patient',
 * 'System.String'); omitting them keeps the result an unknown region.
 */
export interface CustomFunctionSignature {
  input?: InputSpec
  args?: readonly ValueArgSpec[]
  result?: {
    types?: readonly string[]
    single?: boolean
    /** True: ordered. False: unordered. Omit when the function does not declare ordering. */
    ordered?: boolean
  }
}

/**
 * Declarative result rules shared by analyzer signatures and the generated
 * type-level rule table. Keeping these as data prevents the two inference
 * implementations from acquiring separate handwritten function semantics.
 */
export type ResultRule =
  // `ordered: 'input'` marks a function that selects from under the input
  // (`extension()`), so its result keeps the input's ordering.
  | { kind: 'fixed'; types?: readonly string[]; single?: boolean; ordered?: boolean | 'input' }
  // `ordered: true` marks a function that establishes order (`sort()`).
  | { kind: 'input'; ordered?: true }
  | { kind: 'input-item' }
  | { kind: 'argument'; index: number }
  // `sequential: true` concatenates the sources (`union()`), so the result keeps
  // order only when every source does; without it the sources are alternatives
  // (`iif()` branches) and the union keeps only what they agree on.
  | { kind: 'union'; sources: readonly ('input' | number)[]; single: boolean | 'all'; sequential?: true }
  | { kind: 'arguments-union' }
  | { kind: 'reference-targets' }
  // One item: `number` for a numeric input, System.Quantity for a Quantity
  // input, and either when the input kind is unknown (`ceiling()`, `avg()`).
  | { kind: 'number-or-quantity'; number: string }
  // An unknown result keeps the input's ordering unless the rule declares one.
  | { kind: 'unknown'; ordered?: boolean }

export interface FunctionSignature {
  input?: InputSpec
  args?: readonly ArgSpec[]
  result: ResultRule
}

const BOOLEAN = { kind: 'fixed', types: ['System.Boolean'], single: true } as const satisfies ResultRule
const INTEGER = { kind: 'fixed', types: ['System.Integer'], single: true } as const satisfies ResultRule
const STRING = { kind: 'fixed', types: ['System.String'], single: true } as const satisfies ResultRule
const DECIMAL = { kind: 'fixed', types: ['System.Decimal'], single: true } as const satisfies ResultRule
const LONG = { kind: 'fixed', types: ['System.Long'], single: true } as const satisfies ResultRule
const DATE = { kind: 'fixed', types: ['System.Date'], single: true } as const satisfies ResultRule
const DATETIME = { kind: 'fixed', types: ['System.DateTime'], single: true } as const satisfies ResultRule
const TIME = { kind: 'fixed', types: ['System.Time'], single: true } as const satisfies ResultRule
const QUANTITY = { kind: 'fixed', types: ['System.Quantity'], single: true } as const satisfies ResultRule
const INTEGER_OR_QUANTITY = { kind: 'number-or-quantity', number: 'System.Integer' } as const satisfies ResultRule
const DECIMAL_OR_QUANTITY = { kind: 'number-or-quantity', number: 'System.Decimal' } as const satisfies ResultRule
const UNKNOWN = { kind: 'unknown' } as const satisfies ResultRule
// An unknown type that is at most one item at runtime (aggregates, singleton-input
// conversions), so its order is defined even when the input's is not.
const UNKNOWN_ITEM = { kind: 'unknown', ordered: true } as const satisfies ResultRule
// Tree traversals return their matches in no defined order (spec "Tree navigation").
const UNORDERED = { kind: 'unknown', ordered: false } as const satisfies ResultRule
const SAME = { kind: 'input' } as const satisfies ResultRule
const ITEM = { kind: 'input-item' } as const satisfies ResultRule

/** Interpret one declarative result rule for the runtime analyzer. */
export function applyResultRule(
  rule: ResultRule,
  input: StaticStateLike,
  args: readonly (StaticStateLike | undefined)[]
): StaticStateLike {
  switch (rule.kind) {
    case 'fixed':
      // A function that selects from under the input finds nothing under an empty one.
      if (rule.ordered === 'input' && input.types?.length === 0) {
        return singleState([])
      }
      return {
        types: rule.types === undefined ? undefined : [...rule.types],
        single: rule.single,
        ordered: singletonOrder(rule.single, rule.ordered === 'input' ? input.ordered : rule.ordered),
      }
    case 'input':
      return rule.ordered === true ? withOrder(input, true) : input
    case 'input-item':
      return withSingle(input, true)
    case 'argument': {
      const argument = args[rule.index] ?? { types: undefined, single: undefined, ordered: undefined }
      const result = withSingle(argument, singleAnd(input.single, argument.single))
      return withOrder(result, sequentialOrder(input.ordered, argument.ordered))
    }
    case 'union': {
      const states = rule.sources.map(source => (source === 'input' ? input : args[source]))
      const merged = unionStates(states)
      const result = rule.single === 'all' ? merged : withSingle(merged, rule.single)
      if (rule.sequential !== true) {
        return result
      }
      const present = states.filter((state): state is StaticStateLike => state !== undefined)
      return withOrder(result, present.map(state => state.ordered).reduce(sequentialOrder, true))
    }
    case 'arguments-union':
      return unionStates([...args])
    case 'reference-targets':
      return { types: input.targets, single: input.single, ordered: input.ordered }
    case 'number-or-quantity': {
      const kind = commonItemKind(input.types)
      if (kind === 'Numeric') {
        return singleState([rule.number])
      }
      return singleState(kind === 'Quantity' ? ['System.Quantity'] : [rule.number, 'System.Quantity'])
    }
    case 'unknown':
      return input.types?.length === 0
        ? singleState([])
        : { types: undefined, single: undefined, ordered: rule.ordered ?? input.ordered }
  }
}

/** A collection known to hold at most one item is trivially ordered. */
export function singletonOrder(single: boolean | undefined, ordered: boolean | undefined): boolean | undefined {
  return single === true ? true : ordered
}

/** Exactly one item of the given types — the state every literal produces. */
export function singleState(types: string[] | undefined): StaticStateLike {
  return { types, single: true, ordered: true }
}

/**
 * The input's items at a different cardinality — the composition every
 * selection/projection result goes through, so every fact of `StaticStateLike`
 * survives by construction instead of by per-function special cases. The facts
 * `StaticState` adds do not survive. `exactTypes` must not, because it lists the
 * types of all the input's items.
 */
export function withSingle(input: StaticStateLike, single: boolean | undefined): StaticStateLike {
  const { types, ordered, targets, untypedSource } = input
  return {
    types,
    single,
    ordered: singletonOrder(single, ordered),
    ...(targets !== undefined && { targets }),
    ...(untypedSource !== undefined && { untypedSource }),
  }
}

/** The input's items in a different order. */
export function withOrder(input: StaticStateLike, ordered: boolean | undefined): StaticStateLike {
  return withSingle({ ...input, ordered }, input.single)
}

/** Flattening ordered subcollections preserves order only when both levels do. */
export function sequentialOrder(a: boolean | undefined, b: boolean | undefined): boolean | undefined {
  if (a === false || b === false) {
    return false
  }
  return a === true && b === true ? true : undefined
}

/**
 * The union of several alternative states (iif branches, coalesce arguments,
 * merged collections): all candidate types, single only when every alternative
 * is, and reference targets preserved when every non-empty alternative
 * declares them (a statically empty side contributes nothing). One untyped
 * source among them leaves navigation from the union unchecked.
 */
export function unionStates(states: (StaticStateLike | undefined)[]): StaticStateLike {
  const present = states.filter((state): state is StaticStateLike => state !== undefined)
  const single = present.length > 0 ? present.map(state => state.single).reduce(singleAnd, true) : undefined
  const contributing = present.filter(state => state.types === undefined || state.types.length > 0)
  const ordered =
    contributing.length === 0
      ? true
      : contributing.every(state => state.ordered === true)
        ? true
        : contributing.every(state => state.ordered === false)
          ? false
          : undefined
  const targets =
    contributing.length > 0 && contributing.every(state => state.targets !== undefined)
      ? [...new Set(contributing.flatMap(state => state.targets as string[]))]
      : undefined
  const types =
    present.length === 0 || present.some(state => state.types === undefined)
      ? undefined
      : [...new Set(present.flatMap(state => state.types as string[]))]
  // A variable before the input, because a type name does not make a path from a variable checkable.
  const sources = present.flatMap(state => state.untypedSource ?? [])
  const untypedSource = sources.find(source => source !== 'input') ?? sources[0]
  return {
    types,
    single,
    ordered,
    ...(targets !== undefined && { targets }),
    ...(untypedSource !== undefined && { untypedSource }),
  }
}

const STRING_FN = {
  input: { kind: 'String', singleton: true },
  args: ['String'],
  result: STRING,
} as const satisfies FunctionSignature
const MATH_FN = {
  input: { kind: 'Numeric', singleton: true },
  result: DECIMAL,
} as const satisfies FunctionSignature

/**
 * What the analyzer knows about each function. Functions missing here still get
 * arity checks from the runtime registry; their results become unknown.
 */
const FUNCTION_SIGNATURE_DEFINITIONS = {
  empty: { result: BOOLEAN },
  exists: { args: ['expression'], result: BOOLEAN },
  all: { args: ['expression'], result: BOOLEAN },
  allTrue: { input: { kind: 'Boolean' }, result: BOOLEAN },
  anyTrue: { input: { kind: 'Boolean' }, result: BOOLEAN },
  allFalse: { input: { kind: 'Boolean' }, result: BOOLEAN },
  anyFalse: { input: { kind: 'Boolean' }, result: BOOLEAN },
  count: { result: INTEGER },
  distinct: { result: SAME },
  isDistinct: { result: BOOLEAN },
  subsetOf: { args: ['any'], result: BOOLEAN },
  supersetOf: { args: ['any'], result: BOOLEAN },
  // Filters cannot grow their input, so cardinality is preserved: filtering a
  // single item yields at most one item.
  where: { args: ['expression'], result: SAME },
  select: {
    args: ['expression'],
    // The projection's analyzed state, collection-ized: single only when both
    // the input and the projection body are single.
    result: { kind: 'argument', index: 0 },
  },
  repeat: { args: ['expression'], result: UNORDERED },
  repeatAll: { args: ['expression'], result: UNORDERED },
  // ofType/as results narrow to the named type; the analyzer computes that with
  // the model (walkCall), so their table results are never consulted.
  ofType: { args: ['type-name'], result: UNKNOWN },
  is: { input: { singleton: true }, args: ['type-name'], result: BOOLEAN },
  as: { input: { singleton: true }, args: ['type-name'], result: UNKNOWN },
  single: { result: ITEM },
  first: { input: { ordered: true }, result: ITEM },
  last: { input: { ordered: true }, result: ITEM },
  tail: { input: { ordered: true }, result: SAME },
  skip: { input: { ordered: true }, args: ['Numeric'], result: SAME },
  take: { input: { ordered: true }, args: ['Numeric'], result: SAME },
  intersect: { args: ['any'], result: SAME },
  exclude: { args: ['any'], result: SAME },
  union: { args: ['any'], result: { kind: 'union', sources: ['input', 0], single: false, sequential: true } },
  // The optional argument is `preserveOrder`. The result keeps its sources' order
  // either way, as the runtime does (docs/conformance.md).
  combine: {
    args: ['any', 'Boolean'],
    result: { kind: 'union', sources: ['input', 0], single: false, sequential: true },
  },
  iif: {
    args: ['condition', 'expression', 'expression'],
    // The union of the branch states; a missing else-branch contributes empty.
    result: { kind: 'union', sources: [1, 2], single: 'all' },
  },
  // not() takes anything a Boolean test accepts (0/1, single items), so no kind pin.
  not: { input: { singleton: true }, result: BOOLEAN },
  trace: { args: ['String', 'expression'], result: SAME },
  // One path per input item that has one, so the count is at most the input's.
  pathname: { args: ['Boolean'], result: { kind: 'fixed', types: ['System.String'] } },
  children: { result: UNORDERED },
  descendants: { result: UNORDERED },
  // A reference resolves to its declared target types (Reference.targetProfile,
  // HAPI's TypeDetails.targets); an unconstrained reference stays unknown.
  resolve: { result: { kind: 'reference-targets' } },
  weight: { result: { kind: 'fixed', types: ['System.Decimal'], single: false } },
  ordinal: { result: { kind: 'fixed', types: ['System.Decimal'], single: false } },
  // FHIR defines extension(url) as `.extension.where(url = string)`, and the
  // runtime types every item FHIR.Extension, in the input's order. How many
  // items a URL selects is set by that extension's definition, which a model
  // does not hold, so `single` is unset.
  extension: { args: ['String'], result: { kind: 'fixed', types: ['FHIR.Extension'], ordered: 'input' } },
  hasValue: { input: { singleton: true }, result: BOOLEAN },
  getValue: { input: { singleton: true }, result: UNKNOWN_ITEM },
  // A collection gives empty, not an error (FHIR R5 htmlChecks).
  htmlChecks: { result: BOOLEAN },
  // A number counts as a unity Quantity; any other operand gives empty, not an error.
  comparable: { input: { singleton: true }, args: ['any'], result: BOOLEAN },
  conformsTo: { input: { singleton: true }, args: ['String'], result: BOOLEAN },
  memberOf: { args: ['String'], result: BOOLEAN },
  // subsumes is deliberately absent: it is dual-form (Coding.subsumes(coded) → Boolean,
  // %terminologies.subsumes(system, c1, c2) → code), so its result stays unknown.
  subsumedBy: { args: ['any'], result: BOOLEAN },

  length: { input: { kind: 'String', singleton: true }, result: INTEGER },
  indexOf: { ...STRING_FN, result: INTEGER },
  lastIndexOf: { ...STRING_FN, result: INTEGER },
  substring: { input: { kind: 'String', singleton: true }, args: ['Numeric', 'Numeric'], result: STRING },
  startsWith: { ...STRING_FN, result: BOOLEAN },
  endsWith: { ...STRING_FN, result: BOOLEAN },
  contains: { ...STRING_FN, result: BOOLEAN },
  upper: { input: { kind: 'String', singleton: true }, result: STRING },
  lower: { input: { kind: 'String', singleton: true }, result: STRING },
  replace: { input: { kind: 'String', singleton: true }, args: ['String', 'String'], result: STRING },
  // The optional last argument holds the regex flags.
  matches: { ...STRING_FN, args: ['String', 'String'], result: BOOLEAN },
  matchesFull: { ...STRING_FN, args: ['String', 'String'], result: BOOLEAN },
  replaceMatches: { input: { kind: 'String', singleton: true }, args: ['String', 'String', 'String'], result: STRING },
  toChars: {
    input: { kind: 'String', singleton: true },
    result: { kind: 'fixed', types: ['System.String'], single: false, ordered: true },
  },
  trim: { input: { kind: 'String', singleton: true }, result: STRING },
  split: {
    input: { kind: 'String', singleton: true },
    args: ['String'],
    result: { kind: 'fixed', types: ['System.String'], single: false, ordered: true },
  },
  join: { input: { kind: 'String' }, args: ['String'], result: STRING },
  encode: STRING_FN,
  decode: STRING_FN,
  escape: STRING_FN,
  unescape: STRING_FN,

  abs: { input: { singleton: true }, result: UNKNOWN_ITEM },
  // A Quantity keeps its unit and gets the rounded value.
  ceiling: { input: { kind: 'Numeric', singleton: true }, result: INTEGER_OR_QUANTITY },
  floor: { input: { kind: 'Numeric', singleton: true }, result: INTEGER_OR_QUANTITY },
  truncate: { input: { kind: 'Numeric', singleton: true }, result: INTEGER_OR_QUANTITY },
  round: { input: { kind: 'Numeric', singleton: true }, args: ['Numeric'], result: DECIMAL_OR_QUANTITY },
  exp: MATH_FN,
  ln: MATH_FN,
  sqrt: MATH_FN,
  log: { input: { kind: 'Numeric', singleton: true }, args: ['Numeric'], result: DECIMAL },
  power: { input: { kind: 'Numeric', singleton: true }, args: ['Numeric'], result: DECIMAL },
  // Each iteration replaces the accumulator with the aggregator result. An
  // empty input returns init, when supplied, so both arguments can contribute.
  aggregate: { args: ['expression', 'any'], result: { kind: 'union', sources: [0, 1], single: 'all' } },
  sum: { input: { kind: 'Numeric' }, result: UNKNOWN_ITEM },
  // min() and max() return one of the input items, which may also be a date,
  // time, or string, so the kind check is left to the runtime.
  min: { result: ITEM },
  max: { result: ITEM },
  avg: { input: { kind: 'Numeric' }, result: DECIMAL_OR_QUANTITY },
  sort: { args: ['sort-key'], result: { kind: 'input', ordered: true } },

  toBoolean: { input: { singleton: true }, result: BOOLEAN },
  toInteger: { input: { singleton: true }, result: INTEGER },
  toLong: { input: { singleton: true }, result: LONG },
  toDecimal: { input: { singleton: true }, result: DECIMAL },
  toString: { input: { singleton: true }, result: STRING },
  // The optional argument is a format for a String input (FHIRPath 3.0.0).
  toDate: { input: { singleton: true }, args: ['String'], result: DATE },
  toDateTime: { input: { singleton: true }, args: ['String'], result: DATETIME },
  toTime: { input: { singleton: true }, result: TIME },
  toQuantity: {
    input: { singleton: true },
    args: ['String'],
    result: QUANTITY,
  },
  convertsToBoolean: { input: { singleton: true }, result: BOOLEAN },
  convertsToInteger: { input: { singleton: true }, result: BOOLEAN },
  convertsToLong: { input: { singleton: true }, result: BOOLEAN },
  convertsToDecimal: { input: { singleton: true }, result: BOOLEAN },
  convertsToString: { input: { singleton: true }, result: BOOLEAN },
  convertsToDate: { input: { singleton: true }, args: ['String'], result: BOOLEAN },
  convertsToDateTime: { input: { singleton: true }, args: ['String'], result: BOOLEAN },
  convertsToTime: { input: { singleton: true }, result: BOOLEAN },
  convertsToQuantity: { input: { singleton: true }, args: ['String'], result: BOOLEAN },

  now: { result: DATETIME },
  today: { result: DATE },
  timeOfDay: { result: TIME },
  yearOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  monthOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  dayOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  hourOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  minuteOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  secondOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  millisecondOf: { input: { kind: 'Temporal', singleton: true }, result: INTEGER },
  timezoneOffsetOf: { input: { kind: 'Temporal', singleton: true }, result: DECIMAL },
  dateOf: { input: { kind: 'Temporal', singleton: true }, result: DATE },
  timeOf: { input: { kind: 'Temporal', singleton: true }, result: TIME },
  duration: { input: { kind: 'Temporal', singleton: true }, args: ['Temporal', 'String'], result: INTEGER },
  difference: { input: { kind: 'Temporal', singleton: true }, args: ['Temporal', 'String'], result: INTEGER },
  lowBoundary: { input: { singleton: true }, args: ['Numeric'], result: UNKNOWN_ITEM },
  highBoundary: { input: { singleton: true }, args: ['Numeric'], result: UNKNOWN_ITEM },
  precision: { input: { singleton: true }, result: INTEGER },
  defineVariable: { args: ['String', 'expression'], result: SAME },
  // Variadic: the analyzer repeats the last arg spec for every position, so one
  // 'expression' entry covers all of coalesce's arguments. The result is the
  // first non-empty argument, hence the union of all of them.
  coalesce: { args: ['expression'], result: { kind: 'arguments-union' } },
  type: { result: UNKNOWN },
} as const satisfies Readonly<Record<string, FunctionSignature>>

export type FunctionSignatureName = keyof typeof FUNCTION_SIGNATURE_DEFINITIONS
export const FUNCTION_SIGNATURES: Readonly<Record<string, FunctionSignature>> = FUNCTION_SIGNATURE_DEFINITIONS
