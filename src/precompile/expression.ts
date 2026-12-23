/**
 * Turns one analyzed FHIRPath expression into a JavaScript expression that
 * gives the interpreter's result on JSON input, without the interpreter.
 *
 * Every sub-expression compiles to an array of values, as
 * `src/precompiled/helpers.ts` holds them, and every function and operator to
 * one call of a helper there. A function argument compiles to a function,
 * which the helper calls when the interpreter would evaluate the argument, so
 * the helper alone decides what runs and in which order.
 *
 * A JSON value does not say what the interpreter holds for it: a date is a
 * string there, and a Quantity an object. `FUNCTIONS` and `OPERATORS` say how
 * each helper reads a value, and the compiler refuses (`Unsupported`) a value
 * whose static types (`analyzeAstStates`) do not prove that reading right. A
 * date or a Quantity still passes through every helper that does not read it.
 */
import type { NodeStates } from '../analyzer/analyze.ts'
import { typeSpecifierParts } from '../analyzer/type-guards.ts'
import { typeMatches } from '../engine/type-matching.ts'
import type { SourceSpan } from '../errors.ts'
import { jsonElement } from '../fhir/fhir-json.ts'
import { functions as builtInFunctions } from '../functions/registry.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode, BinaryOperator } from '../parser/ast.ts'
import {
  isTypeIdentifier,
  itemKindOfTypeName,
  resolveSystemTypeName,
  rootTypeMatches,
  type ValueKind,
} from '../values/type-compat.ts'
import { systemTypeOfName, typeLocalName } from '../values/typed-value.ts'

/** A runtime helper, by the name the runtime exports it under. */
export type Helper = keyof typeof import('../precompiled/index.ts')

/** An expression the compiler does not translate; the message says which part and why. */
export class Unsupported extends Error {
  readonly span: SourceSpan

  constructor(reason: string, span: SourceSpan) {
    super(reason)
    this.span = span
  }
}

/** What an expression is compiled within: one column or var of one class. */
export interface Unit {
  model: ModelProvider
  /**
   * The types a value of these static types may have at run time: each type
   * and the subtypes the model lists for it. A static type says no more than
   * that: a column of a DTO rooted at `Element` is called on strings,
   * decimals, and Quantities. Every rule that reads what a value is in JSON
   * (its kind, whether it is a primitive, whether `ofType()` keeps it) reads
   * these types. A type that comes from a declaration (an env name's, a column
   * call's) holds only where `external` and `host` check it.
   */
  possible: (types: readonly string[]) => readonly string[]
  states: Map<AstNode, NodeStates>
  /** `%name`, when no `defineVariable()` binds it, with the types the checker gives it. */
  external(node: AstNode & { kind: 'external' }, types: readonly string[] | undefined): string
  /** A call to a function that is not built in, on `input`, with the compiled arguments. */
  host(node: AstNode & { kind: 'call' }, states: NodeStates, input: string, args: readonly string[]): string
  /** Names a runtime helper and records that the class's module must import it. */
  helper(name: Helper): string
  /** A fresh local name. */
  local(prefix: string): string
  /** Declares a `let` in the compiled function. */
  declare(name: string): void
  /** A constant shared by the class's columns. */
  constant(source: string): string
}

/**
 * What the interpreter reads an item as. A decimal is kept apart from an
 * Integer, which a count must be. A type with no JSON form has none.
 */
type Kind = ValueKind | 'Decimal' | undefined

const SCALARS: readonly Kind[] = ['String', 'Boolean', 'Numeric', 'Decimal']

/** How a helper may read a value. */
type Reading = 'string' | 'integer' | 'number' | 'equality' | 'text' | 'quantity'

/** The kinds whose JSON values each reading takes as the interpreter takes its items. */
const READINGS: Readonly<Record<Reading, readonly Kind[]>> = {
  string: ['String'],
  integer: ['Numeric'],
  number: ['Numeric', 'Decimal'],
  equality: [...SCALARS, 'Complex'],
  text: [...SCALARS, 'Temporal'],
  quantity: [...SCALARS, 'Quantity'],
}

interface FunctionRule {
  /** How the helper reads its input; absent when it only passes the items on, counts them, or reads a Boolean. */
  input?: Reading
  /** How it reads its arguments, likewise. */
  args?: Reading
  /** What `$this` is in an argument: each item of the input, or the whole input. Without it, the caller's `$this`. */
  binds?: 'item' | 'input'
}

/** The functions that compile, each to the helper of its name. */
const FUNCTIONS: ReadonlyMap<string, FunctionRule> = new Map(
  Object.entries({
    first: {},
    last: {},
    tail: {},
    single: {},
    skip: { args: 'integer' },
    take: { args: 'integer' },
    empty: {},
    count: {},
    not: {},
    exists: { binds: 'item' },
    all: { binds: 'item' },
    where: { binds: 'item' },
    select: { binds: 'item' },
    iif: { binds: 'input' },
    combine: {},
    distinct: { input: 'equality' },
    union: { input: 'equality', args: 'equality' },
    join: { input: 'string', args: 'string' },
    lower: { input: 'string' },
    upper: { input: 'string' },
    trim: { input: 'string' },
    length: { input: 'string' },
    startsWith: { input: 'string', args: 'string' },
    endsWith: { input: 'string', args: 'string' },
    contains: { input: 'string', args: 'string' },
    substring: { input: 'string', args: 'integer' },
    toString: { input: 'text' },
    toQuantity: { input: 'quantity', args: 'string' },
    convertsToQuantity: { input: 'quantity', args: 'string' },
    extension: { args: 'string' },
  } satisfies Partial<Record<Helper, FunctionRule>>)
)

interface OperatorRule {
  helper: Helper
  /** The readings the operator has. One of them must read both operands. */
  reads?: readonly Reading[]
}

/** The operators that compile. */
const OPERATORS: Partial<Record<BinaryOperator, OperatorRule>> = {
  '=': { helper: 'equal', reads: ['equality'] },
  '!=': { helper: 'notEqual', reads: ['equality'] },
  and: { helper: 'and' },
  or: { helper: 'or' },
  xor: { helper: 'xor' },
  implies: { helper: 'implies' },
  '|': { helper: 'union', reads: ['equality'] },
  in: { helper: 'isIn', reads: ['equality'] },
  contains: { helper: 'has', reads: ['equality'] },
  '&': { helper: 'concat', reads: ['string'] },
  '+': { helper: 'plus', reads: ['string'] },
  '<': { helper: 'lt', reads: ['string', 'number'] },
  '>': { helper: 'gt', reads: ['string', 'number'] },
  '<=': { helper: 'le', reads: ['string', 'number'] },
  '>=': { helper: 'ge', reads: ['string', 'number'] },
}

/** Where a sub-expression runs: `$this`, `$index` inside an iteration, and the `defineVariable()` names. */
interface Scope {
  self: string
  index?: string
  variables: Map<string, string>
}

/** A sub-expression with a variable scope of its own, as an operand and an argument have. */
const fork = (scope: Scope): Scope => ({ ...scope, variables: new Map(scope.variables) })

/** An argument or a right operand, which the helper runs when the interpreter would. */
const lazy = (code: string): string => `() => ${code}`

export function compileExpression(ast: AstNode, unit: Unit, focus: string): string {
  return new Compiler(unit).compile(ast, focus, { self: focus, variables: new Map() })
}

class Compiler {
  private readonly unit: Unit

  constructor(unit: Unit) {
    this.unit = unit
  }

  private state(node: AstNode): NodeStates {
    const states = this.unit.states.get(node)
    /* v8 ignore next 3 -- the analyzer records every node of an expression it reports no error for */
    if (states === undefined) {
      throw new Unsupported('an expression the analyzer did not read', node.span)
    }
    return states
  }

  /** The kinds an item of these types may be. */
  private kindsOf(types: readonly string[] | undefined): readonly Kind[] {
    return types === undefined ? [undefined] : [...new Set(this.unit.possible(types).map(kindOfType))]
  }

  private resultKinds(node: AstNode): readonly Kind[] {
    return this.kindsOf(this.state(node).result.types)
  }

  /** A call to a runtime helper. */
  private invoke(helper: Helper, ...args: readonly string[]): string {
    return `${this.unit.helper(helper)}(${args.join(', ')})`
  }

  compile(node: AstNode, focus: string, scope: Scope): string {
    switch (node.kind) {
      case 'null':
        return '[]'
      case 'boolean':
        return this.unit.constant(`[${node.value}]`)
      case 'string':
        return this.unit.constant(`[${JSON.stringify(node.value)}]`)
      case 'number':
        return this.number(node)
      case 'unary':
        if (node.operand.kind !== 'number') {
          throw new Unsupported(`unary '${node.operator}' on a value that is not a number literal`, node.span)
        }
        return this.number(node.operand, node.operator === '-' ? '-' : '')
      case 'identifier':
        return this.identifier(node, focus)
      case 'special':
        if (node.name === 'this') {
          return scope.self
        }
        if (node.name === 'index' && scope.index !== undefined) {
          return `[${scope.index}]`
        }
        throw new Unsupported(`$${node.name} here`, node.span)
      case 'external':
        return scope.variables.get(node.name) ?? this.unit.external(node, this.state(node).result.types)
      case 'dot':
        return this.dot(node, focus, scope)
      case 'indexer':
        assertReads('integer', this.resultKinds(node.index), 'an indexer with an index that is', node.index.span)
        return this.invoke('at', this.compile(node.target, focus, scope), lazy(this.compile(node.index, focus, scope)))
      case 'call':
        return this.call(node, focus, scope)
      case 'binary':
        return this.binary(node, focus, scope)
      default:
        throw new Unsupported(`a ${DESCRIPTIONS[node.kind]}`, node.span)
    }
  }

  private dot({ left, right }: AstNode & { kind: 'dot' }, focus: string, scope: Scope): string {
    const element = left.kind === 'dot' ? left.right : left
    if (right.kind === 'call' && right.name === 'ofType' && element.kind === 'identifier') {
      // `value.ofType(Quantity)` reads the JSON key that names the type.
      const before = left.kind === 'dot' ? this.compile(left.left, focus, scope) : focus
      return this.choiceOfType(element, right, before) ?? this.compile(right, this.identifier(element, before), scope)
    }
    if (right.kind === 'call' && right.name === 'first') {
      return this.first(left, focus, scope)
    }
    const input = this.compile(left, focus, scope)
    const value = this.compile(right, input, scope)
    // `$this` and `$index` do not read what is before the dot, which still runs.
    return right.kind === 'special' ? `(${input}, ${value})` : value
  }

  /** `first()`. Of a union it compares nothing, so it takes operands of any kind: the first item of either. */
  private first(node: AstNode, focus: string, scope: Scope): string {
    return node.kind === 'binary' && node.operator === '|'
      ? this.invoke(
          'firstOf',
          this.first(node.left, focus, fork(scope)),
          lazy(this.first(node.right, focus, fork(scope)))
        )
      : this.invoke('first', this.compile(node, focus, scope))
  }

  private number(node: AstNode & { kind: 'number' }, sign = ''): string {
    const value = Number(node.text)
    // A literal a double does not hold exactly as written would print and compare differently.
    if (node.isLong === true || !Number.isFinite(value) || String(value) !== node.text) {
      throw new Unsupported(`the number literal ${node.text}, which a JSON number does not hold as written`, node.span)
    }
    return this.unit.constant(`[${sign}${node.text}]`)
  }

  private binary(node: AstNode & { kind: 'binary' }, focus: string, scope: Scope): string {
    // Each operand is its own chain: a variable one defines is not visible in the other.
    const left = this.compile(node.left, focus, fork(scope))
    const right = this.compile(node.right, focus, fork(scope))
    const rule = OPERATORS[node.operator]
    const kinds = [this.resultKinds(node.left), this.resultKinds(node.right)]
    if (rule === undefined || rule.reads?.some(reading => reads(reading, kinds.flat())) === false) {
      const unless = node.operator === '|' ? ', unless first() reads it' : ''
      throw new Unsupported(`'${node.operator}' between ${kinds.map(describeKinds).join(' and ')}${unless}`, node.span)
    }
    return this.invoke(rule.helper, left, lazy(right))
  }

  private call(node: AstNode & { kind: 'call' }, focus: string, scope: Scope): string {
    const input = this.state(node).input.types
    if (node.name === 'ofType') {
      return this.ofType(node, focus, input)
    }
    if (node.name === 'defineVariable') {
      return this.defineVariable(node, focus, scope)
    }
    const rule = FUNCTIONS.get(node.name)
    if (rule === undefined) {
      if (builtInFunctions.has(node.name)) {
        throw new Unsupported(`${node.name}()`, node.span)
      }
      const args = node.args.map(argument => lazy(this.compile(argument, scope.self, fork(scope))))
      return this.unit.host(node, this.state(node), focus, args)
    }
    if (node.name === 'extension') {
      const primitive = input === undefined ? 'a value whose type is unknown' : this.primitive(input)
      if (primitive !== undefined) {
        throw new Unsupported(`extension() on ${primitive}`, node.span)
      }
    }
    assertReads(rule.input, this.kindsOf(input), `${node.name}() on`, node.span)
    const args = node.args.map(argument => {
      assertReads(rule.args, this.resultKinds(argument), `${node.name}() with an argument that is`, node.span)
      if (rule.binds === undefined) {
        return lazy(this.compile(argument, scope.self, fork(scope)))
      }
      const self = this.unit.local('x')
      if (rule.binds === 'input') {
        return `${self} => ${this.compile(argument, self, { ...fork(scope), self })}`
      }
      const index = this.unit.local('i')
      return `(${self}, ${index}) => ${this.compile(argument, self, { ...fork(scope), self, index })}`
    })
    return this.invoke(node.name as Helper, focus, ...args)
  }

  private defineVariable(node: AstNode & { kind: 'call' }, focus: string, scope: Scope): string {
    const [name, value] = node.args
    if (name?.kind !== 'string') {
      throw new Unsupported('defineVariable() with a name that is not a string literal', node.span)
    }
    const kept = this.unit.local('t')
    const bound = this.unit.local('v')
    this.unit.declare(kept)
    this.unit.declare(bound)
    const read = value === undefined ? kept : this.compile(value, kept, { ...fork(scope), self: kept })
    // Later links of this chain read the variable; operands and arguments got a copy of the scope.
    scope.variables.set(name.value, bound)
    // The checker reports a name the class's env binds; the projecting call's env is known at run time.
    const check = this.invoke('definable', 'c.e', JSON.stringify(name.value))
    return `(${kept} = ${focus}, ${check}, ${bound} = ${read}, ${kept})`
  }

  /** Element navigation, or the root rule that a type name keeps the items of that type. */
  private identifier(node: AstNode & { kind: 'identifier' }, focus: string): string {
    const { model, possible } = this.unit
    const types = this.state(node).input.types
    if (types === undefined) {
      throw new Unsupported(`'${node.name}' read from a value whose type is unknown`, node.span)
    }
    if (types.length === 0) {
      return nothing(focus)
    }
    if (types.every(type => type === 'System.Quantity')) {
      if (node.name === 'value' || node.name === 'unit') {
        return this.invoke('nav', focus, JSON.stringify(node.name))
      }
      throw new Unsupported(`'${node.name}' on System.Quantity`, node.span)
    }
    if (isTypeIdentifier(node.name)) {
      const matching = types.filter(type => rootTypeMatches(model, type, node.name))
      if (matching.length === types.length) {
        return focus
      }
      if (matching.length > 0 || model.resolveType(node.name) !== undefined || resolveSystemTypeName(node.name)) {
        throw new Unsupported(`the type name '${node.name}' on a focus that is not always that type`, node.span)
      }
    }
    const primitive = this.primitive(types)
    if (primitive !== undefined && this.readsPrimitive(types, node.name)) {
      throw new Unsupported(`'${node.name}' read from ${primitive}`, node.span)
    }
    // A value writes the element under a key of its own type, so reading the keys of every type finds it.
    const keys = [...new Set(possible(types).flatMap(type => elementKeys(model, type, node.name)))]
    /* v8 ignore next 3 -- the checker reports an element that no focus type defines */
    if (keys.length === 0) {
      throw new Unsupported(`'${node.name}', which the model does not define on the focus`, node.span)
    }
    if (this.storesOther(types, node.name, keys)) {
      throw new Unsupported(`'${node.name}', which the focus types define differently`, node.span)
    }
    return this.navigate(focus, keys, this.state(node).result.types)
  }

  /** Reads each item's element from the first of the JSON `keys` it holds, as values of these types. */
  private navigate(focus: string, keys: readonly string[], types: readonly string[] | undefined): string {
    const helper = types === undefined || this.kindsOf(types).includes('Decimal') ? 'decimals' : 'nav'
    const [key, ...others] = keys
    return this.invoke(
      helper,
      focus,
      JSON.stringify(key),
      ...(others.length > 0 ? [this.unit.constant(JSON.stringify(others))] : [])
    )
  }

  /**
   * How to name a focus that is a primitive, or may be one; undefined when it
   * cannot be. `id` and `extension` of a primitive live in its `_field`
   * sibling, which a JSON value does not carry.
   */
  private primitive(types: readonly string[]): string | undefined {
    if (types.some(isPrimitiveType)) {
      return 'a primitive'
    }
    return this.unit.possible(types).some(isPrimitiveType) ? 'a value that may be a primitive' : undefined
  }

  /**
   * Whether reading an element of a primitive gives something. The engine reads
   * its `id` and `extension`, and a computed quantity's parts, and a kept
   * decimal is an object in the compiled code. Any other primitive is a JSON
   * string, number, or boolean, from which the engine and `nav` read nothing.
   */
  private readsPrimitive(types: readonly string[], name: string): boolean {
    return (
      name === 'id' ||
      name === 'extension' ||
      types.includes('System.Quantity') ||
      this.kindsOf(types).includes('Decimal')
    )
  }

  /**
   * `ofType()` decided from the types the focus may hold: every one matches,
   * none does, or the focus holds resources, which carry their `resourceType`.
   * A choice element is read by `choiceOfType`, from the JSON key that names
   * the type.
   */
  private ofType(node: AstNode & { kind: 'call' }, focus: string, types: readonly string[] | undefined): string {
    const { model, possible } = this.unit
    const parts = typeSpecifierParts(node.args[0] as AstNode)
    if (parts === undefined || types === undefined) {
      throw new Unsupported('ofType() on a value whose type is unknown', node.span)
    }
    const matches = (type: string): boolean => typeMatches(model, type, parts, 'ofType')
    const candidates = possible(types)
    const matching = candidates.filter(matches)
    if (matching.length === candidates.length) {
      return focus
    }
    if (matching.length === 0) {
      return nothing(focus)
    }
    // `resourceType` in JSON tells a resource from any other value, except from one
    // with an element of that name: R4's `ExampleScenario.instance`.
    const target = model.resolveType(parts.at(-1) as string)
    const resource = model.resolveType('Resource')
    if (
      target !== undefined &&
      resource !== undefined &&
      model.isSubtypeOf(target, resource) &&
      matching.every(type => type === target) &&
      candidates.every(type => model.getElement(type, 'resourceType') === undefined)
    ) {
      return this.invoke('ofResourceType', focus, JSON.stringify(typeLocalName(target)))
    }
    // A static type that only some of its values match, such as `string` for
    // `ofType(string)`, which a `code` is not.
    const partial = types.some(type => {
      const own = possible([type])
      const count = own.filter(matches).length
      return count > 0 && count < own.length
    })
    throw new Unsupported(
      `ofType(${parts.join('.')}) ${partial ? 'on a focus only the data can tell apart' : 'after a step that mixes its types'}`,
      node.span
    )
  }

  /** `X.ofType(T)` where `X` is a choice element: the JSON keys of the matching types. */
  private choiceOfType(
    left: AstNode & { kind: 'identifier' },
    call: AstNode & { kind: 'call' },
    focus: string
  ): string | undefined {
    const { model } = this.unit
    const parts = typeSpecifierParts(call.args[0] as AstNode)
    const types = this.state(left).input.types
    if (parts === undefined || types === undefined) {
      return undefined
    }
    let keys: string[] | undefined
    for (const type of types) {
      const element = model.getElement(type, left.name)
      if (element === undefined || !element.isChoice) {
        return undefined
      }
      const found = element.types
        .filter(choice => typeMatches(model, model.resolveType(choice) ?? choice, parts, 'ofType'))
        .map(choice => choiceKey(left.name, choice))
      if (keys !== undefined && keys.join() !== found.join()) {
        return undefined
      }
      keys = found
    }
    if (keys === undefined) {
      return undefined
    }
    return keys.length === 0 ? nothing(focus) : this.navigate(focus, keys, this.state(call).result.types)
  }

  /**
   * Whether a type the focus may hold stores another element at one of the
   * JSON `keys`: Questionnaire has an `effectivePeriod`, a key of Observation's
   * `effective`. The engine reads nothing from it, and the key would.
   */
  private storesOther(types: readonly string[], name: string, keys: readonly string[]): boolean {
    const { model, possible } = this.unit
    return possible(types).some(type => {
      const own = elementKeys(model, type, name)
      return keys.some(key => !own.includes(key) && jsonElement(model, type, key) !== undefined)
    })
  }
}

/**
 * An empty collection that the types prove, whatever the focus holds. The focus
 * still runs, because it may throw, as `single()` does, or bind a
 * `defineVariable()` name.
 */
function nothing(focus: string): string {
  return `(${focus}, [])`
}

/**
 * The kind of one type, as `itemKindOfTypeName` reads it: `Age` and the other
 * specializations are `Quantity`, so no rule compares them as JSON.
 */
function kindOfType(type: string): Kind {
  if (type === 'System.Long') {
    return undefined
  }
  return systemTypeOfName(type) === 'System.Decimal' ? 'Decimal' : itemKindOfTypeName(type)
}

/** Whether the reading has every one of the kinds. */
function reads(reading: Reading, kinds: readonly Kind[]): boolean {
  return kinds.every(kind => READINGS[reading].includes(kind))
}

/** Refuses a value that may be of a kind the helper does not read as the interpreter does. */
function assertReads(reading: Reading | undefined, kinds: readonly Kind[], what: string, span: SourceSpan): void {
  if (reading !== undefined && !reads(reading, kinds)) {
    throw new Unsupported(`${what} ${describeKinds(kinds)}`, span)
  }
}

/** A System type or a FHIR primitive: a value with no elements to navigate in JSON. */
function isPrimitiveType(type: string): boolean {
  return systemTypeOfName(type) !== undefined
}

/** The JSON key of one type of a choice element: `value` + `Quantity`. */
function choiceKey(name: string, type: string): string {
  return name + type.charAt(0).toUpperCase() + type.slice(1)
}

/** The JSON keys under which a type writes an element: one for each type of a choice, and none for an element it lacks. */
function elementKeys(model: ModelProvider, type: string, name: string): string[] {
  const element = model.getElement(type, name)
  if (element === undefined) {
    return []
  }
  return element.isChoice ? element.types.map(choice => choiceKey(name, choice)) : [name]
}

function describeKinds(kinds: readonly Kind[]): string {
  const [kind] = kinds
  if (kinds.length === 0) {
    return 'an empty collection'
  }
  return kinds.length > 1 || kind === undefined
    ? 'values of mixed or unknown type'
    : `${kind === 'Numeric' ? 'Integer' : kind} values`
}

const DESCRIPTIONS: Readonly<Record<'date' | 'dateTime' | 'time' | 'quantity' | 'typeOp' | 'instance', string>> = {
  date: 'date literal',
  dateTime: 'dateTime literal',
  time: 'time literal',
  quantity: 'quantity literal',
  typeOp: "type operator ('is' or 'as')",
  instance: 'instance selector',
}
