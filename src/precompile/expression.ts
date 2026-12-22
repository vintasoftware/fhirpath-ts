/**
 * Turns one analyzed FHIRPath expression into a JavaScript expression that
 * gives the interpreter's result on JSON input, without the interpreter.
 *
 * A collection is a JavaScript array of the JSON values themselves, except for
 * a decimal (below). The interpreter's typed wrappers are not needed, because
 * the analyzer's state for each node (`analyzeAstStates`) already says what the
 * values are. Every rule below first checks those states and refuses
 * (`Unsupported`) whatever it cannot prove equal to the interpreter: a build
 * then keeps the interpreter for that DTO module set.
 *
 * Values that the interpreter holds in its own classes stay as they are in
 * JSON: a date or dateTime is its string, and a FHIR Quantity, or a type FHIR
 * derives from it such as Age, is its object. They pass through navigation,
 * filters, host functions, and results, and every operation that would read
 * them (comparison, arithmetic, `toString()`, `distinct()`) is refused.
 *
 * A decimal element is read as the interpreter reads it (`read`, which emits
 * the `decimals` helper): the `Decimal` of the text `parseFhirJson()` kept
 * beside the number, or else the JavaScript number. A value of kind `Decimal`
 * is therefore either one. `Unit.carry()` records where a `Decimal` can enter
 * an expression, and only then do the rules pay for it: `comparer` gives the
 * equality and ordering helpers `sameDecimal` or `orderDecimal`, and a native
 * host function gets `numbers()` of its inputs, as a row does (`dto.ts`).
 */
import type { NodeStates, StaticState } from '../analyzer/analyze.ts'
import { typeSpecifierParts } from '../analyzer/type-guards.ts'
import { typeMatches } from '../engine/type-matching.ts'
import type { SourceSpan } from '../errors.ts'
import { functions as builtInFunctions } from '../functions/registry.ts'
import type { ModelProvider } from '../model/provider.ts'
import type { AstNode } from '../parser/ast.ts'
import {
  isTypeIdentifier,
  itemKindOfTypeName,
  resolveSystemTypeName,
  rootTypeMatches,
  type ValueKind,
} from '../values/type-compat.ts'
import { systemTypeOfName, typeLocalName } from '../values/typed-value.ts'

/** An expression the compiler does not translate; the message says which part and why. */
export class Unsupported extends Error {
  readonly span: SourceSpan

  constructor(reason: string, span: SourceSpan) {
    super(reason)
    this.span = span
  }
}

/**
 * A compiled sub-expression, in the forms its consumer can pick from. `items`
 * is always usable unless `refusal` is set; the others are cheaper readings of
 * the same value.
 */
export interface Value {
  /** An array. */
  items?: string
  /** Exactly one value, never null, in an expression cheap enough to repeat. */
  one?: string
  /** `true`, `false`, or `undefined` for empty. */
  tri?: string
  /** `true` or `false`. */
  bool?: string
  /** An array of the first item only. A union has this form even when its items cannot be compared. */
  first?: string
  /** Why `items` is absent. */
  refusal?: string
}

/** A host function call, resolved by the DTO compiler. */
export interface HostCall {
  kind: 'native' | 'column'
  /** The function to call. */
  fn: string
  /** The function an empty focus calls instead: the name's first declaration. */
  onEmpty?: string
}

/** What an expression is compiled within: one column or var of one class. */
export interface Unit {
  model: ModelProvider
  /**
   * The types a value of these static types may have at run time: each type
   * and the subtypes the model lists for it. A static type says no more than
   * that: a column of a DTO rooted at `Element` is called on strings,
   * decimals, and Quantities. Every rule that reads what a value is in JSON
   * (its kind, whether it is a primitive, whether it may be a decimal,
   * whether `ofType()` keeps it) reads these types. A type that comes from a
   * declaration (an env name's, a column call's) holds only where `external`
   * and `host` check it.
   */
  possible: (types: readonly string[]) => readonly string[]
  states: Map<AstNode, NodeStates>
  /** `%name`, when no `defineVariable()` binds it, with the types the checker gives it. */
  external(node: AstNode & { kind: 'external' }, types: readonly string[] | undefined): Value
  /** A call to a function that is not built in, with the checker's states for it: its focus and what it yields. */
  host(node: AstNode & { kind: 'call' }, states: NodeStates): HostCall
  /** Names a runtime helper and records that the class's module must import it. */
  helper(name: string): string
  /** A fresh local name. */
  local(prefix: string): string
  /** Declares a `let` in the compiled function. */
  declare(name: string): void
  /** A constant shared by the class's columns. */
  constant(source: string): string
  /**
   * Whether a value of the expression may hold a kept decimal: `decimals()`
   * read one, or it came from the root, a var, or a column call that may hold
   * one. `carry()` records it where such a value enters the expression.
   */
  carried(): boolean
  carry(): void
}

interface Frame {
  /** `$this`. */
  focus: Value
  /** `$index`, inside an iteration. */
  index?: { name: string; used: boolean }
}

type Scope = Map<string, string>

/**
 * What a rule may read a value as. `Numeric` is an Integer here: a Long has no
 * JSON form, and a decimal is `Decimal`, so that a rule that takes an Integer,
 * such as a count, refuses it as the interpreter does.
 */
type Kind = ValueKind | 'Decimal' | 'Empty' | undefined

/**
 * The kinds the interpreter compares by value: `===` on the JSON value decides
 * equality, and `sameDecimal` where an operand is a decimal (`comparer`).
 */
const PLAIN: ReadonlySet<Kind> = new Set<Kind>(['String', 'Boolean', 'Numeric', 'Decimal'])

/** The kinds that `<`, `>`, `<=`, and `>=` compare as numbers: JavaScript's, or `orderDecimal` with a decimal. */
const NUMBERS: ReadonlySet<Kind> = new Set<Kind>(['Numeric', 'Decimal'])

/**
 * The kind of one type, as `itemKindOfTypeName` reads it: `Age` and the other
 * specializations are `Quantity`, so no rule compares them as JSON. A decimal is
 * kept apart from an Integer.
 */
function kindOfType(type: string): Kind {
  return systemTypeOfName(type) === 'System.Decimal' ? 'Decimal' : itemKindOfTypeName(type)
}

/**
 * Whether values of these types may be decimals. A decimal element is read
 * with the text `parseFhirJson()` kept (the `decimals` helper), as the
 * interpreter's `Decimal`, and only a value of such a type, or of a type it
 * derives from, can be one.
 */
export function mayBeDecimal(possible: Unit['possible'], types: readonly string[] | undefined): boolean {
  return types === undefined || possible(types).some(type => kindOfType(type) === 'Decimal')
}

const STRING_METHODS: Readonly<Record<string, string>> = {
  lower: 'toLowerCase',
  upper: 'toUpperCase',
  trim: 'trim',
}

const STRING_TESTS: Readonly<Record<string, string>> = {
  startsWith: 'startsWith',
  endsWith: 'endsWith',
  contains: 'includes',
}

const COMPARISONS: Readonly<Record<string, string>> = { '<': 'lt', '>': 'gt', '<=': 'le', '>=': 'ge' }

export function compileExpression(ast: AstNode, unit: Unit, focus: string): string {
  const root: Value = { items: focus }
  const compiler = new Compiler(unit)
  return compiler.items(compiler.compile(ast, root, { focus: root }, new Map()), ast)
}

/** `compileExpression` for a criteria column: one Boolean, false when empty. */
export function compileCriteria(ast: AstNode, unit: Unit, focus: string): string {
  const root: Value = { items: focus }
  const compiler = new Compiler(unit)
  return `[${compiler.isTrue(compiler.compile(ast, root, { focus: root }, new Map()), ast.span)}]`
}

function items(value: Value, span: SourceSpan): string {
  if (value.items !== undefined) {
    return value.items
  }
  if (value.refusal !== undefined) {
    throw new Unsupported(value.refusal, span)
  }
  if (value.one !== undefined) {
    return `[${value.one}]`
  }
  /* v8 ignore next 3 -- every Value carries one of the forms */
  throw new Unsupported('an expression with no value form', span)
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

  private kindOf(state: StaticState): Kind {
    const types = state.types
    if (types === undefined) {
      return undefined
    }
    if (types.length === 0) {
      return 'Empty'
    }
    let found: Kind
    for (const type of this.unit.possible(types)) {
      // A Long is a bigint in the interpreter and has no JSON form here.
      if (type === 'System.Long' || type === 'System.Quantity') {
        return undefined
      }
      const kind = kindOfType(type)
      if (found !== undefined && found !== kind) {
        if (NUMBERS.has(found) && NUMBERS.has(kind)) {
          found = 'Decimal'
          continue
        }
        return undefined
      }
      found = kind
    }
    return found
  }

  private resultKind(node: AstNode): Kind {
    return this.kindOf(this.state(node).result)
  }

  /** The value as an array, whichever form it has. */
  items(value: Value, node: AstNode): string {
    if (value.items === undefined && value.one === undefined && value.refusal === undefined) {
      const helper = this.unit.helper('tri')
      return value.bool !== undefined ? `[${value.bool}]` : `${helper}(${value.tri})`
    }
    return items(value, node.span)
  }

  private tri(value: Value, node: AstNode): string {
    if (value.bool !== undefined) {
      return value.bool
    }
    if (value.tri !== undefined) {
      return value.tri
    }
    if (value.one !== undefined) {
      return `${this.unit.helper('truthOf')}(${value.one})`
    }
    return `${this.unit.helper('truth')}(${this.items(value, node)})`
  }

  isTrue(value: Value, span: SourceSpan): string {
    if (value.bool !== undefined) {
      return value.bool
    }
    if (value.tri !== undefined) {
      return `${value.tri} === true`
    }
    if (value.one !== undefined) {
      return `${this.unit.helper('truthOf')}(${value.one})`
    }
    return `${this.unit.helper('truth')}(${items(value, span)}) === true`
  }

  compile(node: AstNode, focus: Value, frame: Frame, scope: Scope): Value {
    switch (node.kind) {
      case 'null':
        return { items: '[]' }
      case 'boolean':
        return { one: String(node.value), bool: String(node.value) }
      case 'string':
        return { one: JSON.stringify(node.value) }
      case 'number':
        return { one: this.numberLiteral(node) }
      case 'identifier':
        return this.identifier(node, focus)
      case 'special':
        return this.special(node, frame)
      case 'external': {
        const bound = scope.get(node.name)
        return bound === undefined ? this.unit.external(node, this.state(node).result.types) : { items: bound }
      }
      case 'dot': {
        const { left, right } = node
        const element = left.kind === 'dot' ? left.right : left
        if (
          right.kind === 'call' &&
          right.name === 'ofType' &&
          right.args.length === 1 &&
          element.kind === 'identifier'
        ) {
          // `value.ofType(Quantity)` reads the JSON key that names the type.
          const before = left.kind === 'dot' ? this.compile(left.left, focus, frame, scope) : focus
          return (
            this.choiceOfType(element, right, before) ??
            this.compile(right, this.identifier(element, before), frame, scope)
          )
        }
        return this.compile(right, this.compile(left, focus, frame, scope), frame, scope)
      }
      case 'indexer': {
        if (node.index.kind !== 'number' || node.index.isDecimal || node.index.isLong === true) {
          throw new Unsupported('an indexer whose index is not an Integer literal', node.index.span)
        }
        const index = Number(node.index.text)
        const target = this.items(this.compile(node.target, focus, frame, scope), node.target)
        return { items: `${target}.slice(${index}, ${index + 1})` }
      }
      case 'call':
        return this.call(node, focus, frame, scope)
      case 'unary': {
        if (node.operand.kind !== 'number') {
          throw new Unsupported(`unary '${node.operator}' on a value that is not a number literal`, node.span)
        }
        const literal = this.numberLiteral(node.operand)
        return { one: node.operator === '-' ? `-${literal}` : literal }
      }
      case 'binary':
        return this.binary(node, focus, frame, scope)
      default:
        throw new Unsupported(`a ${DESCRIPTIONS[node.kind]}`, node.span)
    }
  }

  private numberLiteral(node: AstNode & { kind: 'number' }): string {
    const value = Number(node.text)
    // A literal a double does not hold exactly as written would print and compare differently.
    if (node.isLong === true || !Number.isFinite(value) || String(value) !== node.text) {
      throw new Unsupported(`the number literal ${node.text}, which a JSON number does not hold as written`, node.span)
    }
    return node.text
  }

  private special(node: AstNode & { kind: 'special' }, frame: Frame): Value {
    if (node.name === 'this') {
      return frame.focus
    }
    if (node.name === 'index' && frame.index !== undefined) {
      frame.index.used = true
      return { one: frame.index.name }
    }
    throw new Unsupported(`$${node.name} here`, node.span)
  }

  /** Element navigation, or the root rule that a type name keeps the items of that type. */
  private identifier(node: AstNode & { kind: 'identifier' }, focus: Value): Value {
    const { model } = this.unit
    const types = this.state(node).input.types
    if (types === undefined) {
      throw new Unsupported(`'${node.name}' read from a value whose type is unknown`, node.span)
    }
    if (types.length === 0) {
      return { items: '[]' }
    }
    if (types.every(type => type === 'System.Quantity')) {
      if (node.name === 'value') {
        this.unit.carry()
        return { items: `${this.unit.helper('nav')}(${this.items(focus, node)}, "value")` }
      }
      if (node.name === 'unit') {
        return { items: `${this.unit.helper('nav')}(${this.items(focus, node)}, "unit")` }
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
    let keys: string[] | undefined
    let decimal: string | undefined
    for (const type of this.typesDefining(types, node.name)) {
      const element = model.getElement(type, node.name)
      if (element === undefined) {
        continue
      }
      const found = element.isChoice ? element.types.map(choice => choiceKey(node.name, choice)) : [node.name]
      if (keys !== undefined && keys.join() !== found.join()) {
        throw new Unsupported(`'${node.name}', which the focus types define differently`, node.span)
      }
      keys = found
      decimal = element.isChoice ? decimalChoiceKey(model, node.name, element.types) : undefined
    }
    /* v8 ignore next 3 -- the checker reports an element that no focus type defines */
    if (keys === undefined) {
      throw new Unsupported(`'${node.name}', which the model does not define on the focus`, node.span)
    }
    if (this.storesOther(types, node.name, keys)) {
      throw new Unsupported(`'${node.name}', which the focus types define differently`, node.span)
    }
    return { items: this.read(focus, keys, decimal, node, node) }
  }

  /**
   * The types whose definition of an element decides how it is read. A subtype
   * inherits the element as its base type defines it, so a type that has it
   * answers for its subtypes. One that lacks it, as `Resource` lacks `subject`,
   * stands for values of the subtypes that have it.
   */
  private typesDefining(types: readonly string[], name: string): readonly string[] {
    const { model, possible } = this.unit
    return types.flatMap(type => (model.getElement(type, name) === undefined ? possible([type]) : [type]))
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
      mayBeDecimal(this.unit.possible, types)
    )
  }

  /**
   * Reads `keys` of the focus; `result` is the node whose value the read is,
   * and `decimal` the key among several that holds a decimal.
   */
  private read(
    focus: Value,
    keys: readonly string[],
    decimal: string | undefined,
    node: AstNode,
    result: AstNode
  ): string {
    const input = this.items(focus, node)
    if (keys.length > 1) {
      // A value of several types only passes through, so its decimal needs no kept text.
      return this.invoke(
        'choice',
        input,
        this.unit.constant(JSON.stringify(keys)),
        decimal === undefined ? undefined : JSON.stringify(decimal)
      )
    }
    // The interpreter reads a decimal element with the text parseFhirJson() kept.
    if (this.resultKind(result) === 'Decimal') {
      this.unit.carry()
      return `${this.unit.helper('decimals')}(${input}, ${JSON.stringify(keys[0])})`
    }
    return `${this.unit.helper('nav')}(${input}, ${JSON.stringify(keys[0])})`
  }

  /**
   * The helper that compares decimals as the interpreter does, which an
   * equality or ordering helper takes as its last argument when an operand
   * may hold a kept decimal. Call it after the operands are compiled: each
   * source of one has called `carry()` by then. Without one, a decimal is a
   * JavaScript number, which the helpers compare as they are.
   */
  private comparer(helper: 'sameDecimal' | 'orderDecimal', kinds: readonly Kind[]): string | undefined {
    return kinds.includes('Decimal') && this.unit.carried() ? this.unit.helper(helper) : undefined
  }

  /** A helper call. An undefined argument is left out. */
  private invoke(helper: string, ...args: (string | undefined)[]): string {
    return `${this.unit.helper(helper)}(${args.filter(arg => arg !== undefined).join(', ')})`
  }

  private binary(node: AstNode & { kind: 'binary' }, focus: Value, frame: Frame, scope: Scope): Value {
    const operator = node.operator
    // Each operand is its own chain: a variable one defines is not visible in the other.
    const left = this.compile(node.left, focus, frame, new Map(scope))
    const right = this.compile(node.right, focus, frame, new Map(scope))
    const kinds = [this.resultKind(node.left), this.resultKind(node.right)] as const
    const all = (allowed: (kind: Kind) => boolean): boolean => kinds.every(allowed)
    const refuse = (): never => {
      throw new Unsupported(`'${operator}' between ${describeKind(kinds[0])} and ${describeKind(kinds[1])}`, node.span)
    }
    switch (operator) {
      case '=':
      case '!=': {
        const negate = (value: Value): Value =>
          value.bool !== undefined ? { bool: `!${value.bool}` } : { tri: `${this.unit.helper('not')}(${value.tri})` }
        const equal = this.equality(node, left, right, kinds, refuse)
        return operator === '=' ? equal : negate(equal)
      }
      case 'and':
      case 'or':
      case 'xor':
      case 'implies': {
        if (left.bool !== undefined && right.bool !== undefined && (operator === 'and' || operator === 'or')) {
          return { bool: `(${left.bool} ${operator === 'and' ? '&&' : '||'} ${right.bool})` }
        }
        const helper = this.unit.helper(operator)
        return { tri: `${helper}(${this.tri(left, node.left)}, () => ${this.tri(right, node.right)})` }
      }
      case '|': {
        // `first()` of a union is the first operand's first item, or else the second's: nothing is compared.
        const head = (value: Value, operand: AstNode): string => value.first ?? this.items(value, operand)
        const first = `${this.unit.helper('firstOf')}(${head(left, node.left)}, ${head(right, node.right)})`
        if (all(kind => PLAIN.has(kind) || kind === 'Complex' || kind === 'Empty')) {
          const same = this.comparer('sameDecimal', kinds)
          return {
            items: this.invoke('union', this.items(left, node.left), this.items(right, node.right), same),
            first,
          }
        }
        return {
          first,
          refusal: `'|' between ${describeKind(kinds[0])} and ${describeKind(kinds[1])}, unless first() reads it`,
        }
      }
      case '&':
        if (!all(kind => kind === 'String' || kind === 'Empty')) {
          return refuse()
        }
        return {
          items: `[${this.unit.helper('concat')}(${this.items(left, node.left)}, ${this.items(right, node.right)})]`,
        }
      case '+':
        if (!all(kind => kind === 'String')) {
          return refuse()
        }
        return {
          items: `${this.unit.helper('plus')}(${this.items(left, node.left)}, ${this.items(right, node.right)})`,
        }
      case '<':
      case '>':
      case '<=':
      case '>=':
        if (!all(kind => kind === 'String') && !all(kind => NUMBERS.has(kind))) {
          return refuse()
        }
        return {
          tri: this.invoke(
            COMPARISONS[operator] as string,
            this.items(left, node.left),
            this.items(right, node.right),
            this.comparer('orderDecimal', kinds)
          ),
        }
      case 'in':
      case 'contains': {
        if (!all(kind => PLAIN.has(kind) || kind === 'Complex')) {
          return refuse()
        }
        const [item, among] = operator === 'in' ? [left, right] : [right, left]
        const [itemNode, amongNode] = operator === 'in' ? [node.left, node.right] : [node.right, node.left]
        const same = this.comparer('sameDecimal', kinds)
        return { tri: this.invoke('isIn', this.items(item, itemNode), this.items(among, amongNode), same) }
      }
      default:
        return refuse()
    }
  }

  private equality(
    node: AstNode & { kind: 'binary' },
    left: Value,
    right: Value,
    kinds: readonly [Kind, Kind],
    refuse: () => never
  ): Value {
    if (kinds.every(kind => PLAIN.has(kind))) {
      const same = this.comparer('sameDecimal', kinds)
      if (left.one !== undefined && right.one !== undefined) {
        // An item of an iteration is a single value too, and may be a kept decimal.
        const equal = same === undefined ? `${left.one} === ${right.one}` : `${same}(${left.one}, ${right.one})`
        return { bool: `(${equal})` }
      }
      if (left.one !== undefined || right.one !== undefined) {
        const [single, other, otherNode] =
          left.one !== undefined ? [left.one, right, node.right] : [right.one as string, left, node.left]
        return { tri: this.invoke('equalTo', this.items(other, otherNode), single, same) }
      }
      return { tri: this.invoke('equal', this.items(left, node.left), this.items(right, node.right), same) }
    }
    if (kinds.every(kind => kind === 'Complex')) {
      return {
        tri: `${this.unit.helper('deepEqualAll')}(${this.items(left, node.left)}, ${this.items(right, node.right)})`,
      }
    }
    return refuse()
  }

  private call(node: AstNode & { kind: 'call' }, focus: Value, frame: Frame, scope: Scope): Value {
    const { unit } = this
    const input = this.state(node).input
    const inputKind = this.kindOf(input)
    const arity = node.args.length
    const self = (): string => this.items(focus, node)
    /** A value argument: read against `$this`, in its own variable scope. */
    const argument = (index: number): Value =>
      this.compile(node.args[index] as AstNode, frame.focus, frame, new Map(scope))
    const argumentItems = (index: number): string => this.items(argument(index), node.args[index] as AstNode)
    const argumentKind = (index: number): Kind => this.resultKind(node.args[index] as AstNode)
    /** A lambda argument: read once per item, as `(item, index) => body`. */
    const lambda = (index: number, body: (value: Value, body: AstNode) => string): string => {
      const item = unit.local('x')
      const position = { name: unit.local('i'), used: false }
      const inner: Frame = { focus: { one: item }, index: position }
      const argumentNode = node.args[index] as AstNode
      const code = body(this.compile(argumentNode, inner.focus, inner, new Map(scope)), argumentNode)
      return `(${item}${position.used ? `, ${position.name}` : ''}) => ${code}`
    }
    const refuse = (what: string): never => {
      throw new Unsupported(`${node.name}() ${what}`.trimEnd(), node.span)
    }
    const requireInput = (allowed: (kind: Kind) => boolean): void => {
      if (!allowed(inputKind)) {
        refuse(`on ${describeKind(inputKind)}`)
      }
    }
    const key = `${node.name}/${arity}`
    switch (key) {
      case 'first/0':
        return { items: focus.first ?? `${self()}.slice(0, 1)` }
      case 'last/0':
        return { items: `${self()}.slice(-1)` }
      case 'tail/0':
        return { items: `${self()}.slice(1)` }
      case 'single/0':
        return { items: `${unit.helper('only')}(${self()})` }
      case 'skip/1':
      case 'take/1':
        if (argumentKind(0) !== 'Numeric') {
          refuse(`with a count that is ${describeKind(argumentKind(0))}`)
        }
        return { items: `${unit.helper(node.name)}(${self()}, ${argumentItems(0)})` }
      case 'exists/0':
        return { bool: `(${self()}.length > 0)` }
      case 'empty/0':
        return { bool: `(${self()}.length === 0)` }
      case 'count/0':
        return { items: `[${self()}.length]` }
      case 'exists/1':
      case 'all/1': {
        // The interpreter runs the criteria on every item, so an item that
        // throws does so whatever the earlier ones gave. It reads a result as
        // a Boolean only until the answer is known, which the helper repeats
        // for a result that is still a collection.
        const results = `${self()}.map(${lambda(0, (value, body) =>
          value.bool === undefined && value.tri === undefined && value.one === undefined
            ? items(value, body.span)
            : this.isTrue(value, body.span)
        )})`
        return { bool: `${unit.helper(node.name === 'exists' ? 'anyTrue' : 'allTrue')}(${results})` }
      }
      case 'where/1':
        return { items: `${self()}.filter(${lambda(0, (value, body) => this.isTrue(value, body.span))})` }
      case 'select/1':
        return {
          items: `${unit.helper('select')}(${self()}, ${lambda(0, (value, body) => this.items(value, body))})`,
        }
      case 'not/0':
        return focus.bool === undefined
          ? { tri: `${unit.helper('not')}(${this.tri(focus, node)})` }
          : { bool: `!${focus.bool}` }
      case 'distinct/0':
        requireInput(kind => PLAIN.has(kind) || kind === 'Complex' || kind === 'Empty')
        return { items: this.invoke('distinct', self(), this.comparer('sameDecimal', [inputKind])) }
      case 'combine/1':
        return { items: `${self()}.concat(${argumentItems(0)})` }
      case 'union/1': {
        requireInput(kind => PLAIN.has(kind) || kind === 'Complex' || kind === 'Empty')
        const other = argumentKind(0)
        if (!PLAIN.has(other) && other !== 'Complex' && other !== 'Empty') {
          refuse(`with ${describeKind(other)}`)
        }
        const added = argumentItems(0)
        return { items: this.invoke('union', self(), added, this.comparer('sameDecimal', [inputKind, other])) }
      }
      case 'iif/2':
      case 'iif/3': {
        const input = unit.local('f')
        const inner: Frame = { focus: { items: input }, ...(frame.index !== undefined && { index: frame.index }) }
        const branch = (index: number): Value =>
          this.compile(node.args[index] as AstNode, inner.focus, inner, new Map(scope))
        const parts = [
          `${input} => ${this.tri(branch(0), node.args[0] as AstNode)}`,
          `${input} => ${this.items(branch(1), node.args[1] as AstNode)}`,
        ]
        if (arity === 3) {
          parts.push(`${input} => ${this.items(branch(2), node.args[2] as AstNode)}`)
        }
        return { items: `${unit.helper('iif')}(${self()}, ${parts.join(', ')})` }
      }
      case 'ofType/1':
        return this.ofType(node, focus, input)
      case 'join/0':
      case 'join/1':
        requireInput(kind => kind === 'String' || kind === 'Empty')
        return { items: `${unit.helper('join')}(${self()}${arity === 1 ? `, () => ${argumentItems(0)}` : ''})` }
      case 'lower/0':
      case 'upper/0':
      case 'trim/0':
        requireInput(kind => kind === 'String' || kind === 'Empty')
        return {
          items: `${unit.helper('onString')}(${JSON.stringify(node.name)}, ${self()}, s => s.${STRING_METHODS[node.name]}())`,
        }
      case 'length/0':
        requireInput(kind => kind === 'String' || kind === 'Empty')
        return { items: `${unit.helper('onString')}("length", ${self()}, ${unit.helper('length')})` }
      case 'startsWith/1':
      case 'endsWith/1':
      case 'contains/1':
        requireInput(kind => kind === 'String' || kind === 'Empty')
        return {
          items: `${unit.helper('onStrings')}(${JSON.stringify(node.name)}, ${self()}, () => ${argumentItems(0)}, (s, o) => s.${STRING_TESTS[node.name]}(o))`,
        }
      case 'substring/1':
      case 'substring/2': {
        requireInput(kind => kind === 'String' || kind === 'Empty')
        const counts = node.args.map((_argument, index) => {
          if (argumentKind(index) !== 'Numeric' && argumentKind(index) !== 'Empty') {
            refuse(`with an argument that is ${describeKind(argumentKind(index))}`)
          }
          return `() => ${argumentItems(index)}`
        })
        return { items: `${unit.helper('substring')}(${self()}, ${counts.join(', ')})` }
      }
      case 'toString/0':
        requireInput(kind => PLAIN.has(kind) || kind === 'Temporal' || kind === 'Empty')
        return { items: `${unit.helper('text')}(${self()})` }
      case 'toQuantity/0':
      case 'toQuantity/1':
      case 'convertsToQuantity/0':
      case 'convertsToQuantity/1': {
        const isSystemQuantity =
          input.types !== undefined && input.types.length > 0 && input.types.every(type => type === 'System.Quantity')
        if (!isSystemQuantity && inputKind !== 'Quantity' && inputKind !== 'Empty' && !PLAIN.has(inputKind)) {
          refuse(`on ${describeKind(inputKind)}`)
        }
        const helper = node.name === 'toQuantity' ? 'toQuantity' : 'convertsToQuantity'
        return { items: `${unit.helper(helper)}(${self()}${arity === 1 ? `, () => ${argumentItems(0)}` : ''})` }
      }
      case 'extension/1': {
        const primitive = input.types === undefined ? 'a value whose type is unknown' : this.primitive(input.types)
        if (primitive !== undefined) {
          refuse(`on ${primitive}`)
        }
        return { items: `${unit.helper('extension')}(${self()}, ${argumentItems(0)})` }
      }
      case 'defineVariable/1':
      case 'defineVariable/2': {
        const name = node.args[0] as AstNode
        if (name.kind !== 'string') {
          return refuse('with a name that is not a string literal')
        }
        const kept = unit.local('t')
        const bound = unit.local('v')
        unit.declare(kept)
        unit.declare(bound)
        const inner: Frame = { focus: { items: kept }, ...(frame.index !== undefined && { index: frame.index }) }
        const value =
          arity === 2
            ? this.items(
                this.compile(node.args[1] as AstNode, inner.focus, inner, new Map(scope)),
                node.args[1] as AstNode
              )
            : kept
        // Later links of this chain read the variable; operands and arguments got a copy of the scope.
        scope.set(name.value, bound)
        // The checker reports a name the class's env binds; the projecting call's env is known at run time.
        const check = `${unit.helper('definable')}(c.e, ${JSON.stringify(name.value)})`
        return { items: `(${kept} = ${self()}, ${check}, ${bound} = ${value}, ${kept})` }
      }
      default:
        break
    }
    if (builtInFunctions.has(node.name)) {
      return refuse(arity === 0 ? '' : `with ${arity} argument${arity === 1 ? '' : 's'}`)
    }
    const host = unit.host(node, this.state(node))
    const args = node.args.map((_argument, index) => argumentItems(index))
    let callee = host.fn
    let subject = self()
    if (host.onEmpty !== undefined) {
      // An empty focus selects the first declaration of the name, whatever its type.
      const kept = unit.local('t')
      unit.declare(kept)
      callee = `((${kept} = ${subject}).length > 0 ? ${host.fn} : ${host.onEmpty})`
      subject = kept
    }
    if (host.kind === 'native') {
      // The interpreter hands a native function a Long or a System Quantity as
      // plain values the compiled code does not build; refuse either, as input or argument.
      const noJsonForm = (types: readonly string[] | undefined): boolean =>
        types?.some(type => type === 'System.Long' || type === 'System.Quantity') === true
      if (noJsonForm(input.types)) {
        refuse('on a value with no JSON form')
      }
      node.args.forEach((argument, index) => {
        if (noJsonForm(this.state(argument).result.types)) {
          refuse(`with argument ${index + 1} holding a value with no JSON form`)
        }
      })
      // The interpreter gives a native function plain values: a kept decimal as its number.
      const plain = (code: string, types: readonly string[] | undefined): string =>
        unit.carried() && mayBeDecimal(unit.possible, types) ? `${unit.helper('numbers')}(${code})` : code
      const inputs = [
        plain(subject, input.types),
        ...args.map((code, index) => plain(code, this.state(node.args[index] as AstNode).result.types)),
      ]
      return { items: `${unit.helper('collection')}(${callee}(${inputs.join(', ')}))` }
    }
    // A column returns its values as it read them, so the caller reads the same decimals.
    if (mayBeDecimal(unit.possible, this.state(node).result.types)) {
      unit.carry()
    }
    return { items: `${callee}(${subject}, c)` }
  }

  /**
   * `ofType()` decided from the types the focus may hold: every one matches,
   * none does, or the focus holds resources, which carry their `resourceType`.
   * A choice element is read by `choiceOfType`, from the JSON key that names
   * the type.
   */
  private ofType(node: AstNode & { kind: 'call' }, focus: Value, input: StaticState): Value {
    const { model, possible } = this.unit
    const parts = typeSpecifierParts(node.args[0] as AstNode)
    const types = input.types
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
      return { items: '[]' }
    }
    // A static type that only some of its values match: `Resource` for
    // `ofType(Patient)`, or `string` for `ofType(string)`, which a `code` is not.
    const partial = types.filter(type => {
      const own = possible([type])
      const count = own.filter(matches).length
      return count > 0 && count < own.length
    })
    const target = model.resolveType(parts.at(-1) as string)
    const resource = model.resolveType('Resource')
    if (
      (partial.length === types.length || onOnePath(types)) &&
      target !== undefined &&
      resource !== undefined &&
      model.isSubtypeOf(target, resource) &&
      matching.every(type => type === target) &&
      // `ExampleScenario.instance` has an element of that name.
      types.every(type => type === target || model.getElement(type, 'resourceType') === undefined)
    ) {
      const name = JSON.stringify(typeLocalName(target))
      return { items: `${this.unit.helper('ofResourceType')}(${this.items(focus, node)}, ${name})` }
    }
    throw new Unsupported(
      `ofType(${parts.join('.')}) ${partial.length === 0 ? 'after a step that mixes its types' : 'on a focus only the data can tell apart'}`,
      node.span
    )
  }

  /** `X.ofType(T)` where `X` is a choice element: the JSON keys of the matching types. */
  choiceOfType(
    left: AstNode & { kind: 'identifier' },
    call: AstNode & { kind: 'call' },
    focus: Value
  ): Value | undefined {
    const { model } = this.unit
    const parts = typeSpecifierParts(call.args[0] as AstNode)
    const types = this.state(left).input.types
    if (parts === undefined || types === undefined) {
      return undefined
    }
    let keys: string[] | undefined
    let decimal: string | undefined
    for (const type of types) {
      const element = model.getElement(type, left.name)
      if (element === undefined && onOnePath(types)) {
        continue
      }
      if (element === undefined || !element.isChoice) {
        return undefined
      }
      const matching = element.types.filter(choice =>
        typeMatches(model, canonicalElementType(model, choice), parts, 'ofType')
      )
      const found = matching.map(choice => choiceKey(left.name, choice))
      if (keys !== undefined && keys.join() !== found.join()) {
        return undefined
      }
      keys = found
      decimal = decimalChoiceKey(model, left.name, matching)
    }
    if (keys === undefined || this.storesOther(types, left.name, keys)) {
      return undefined
    }
    return keys.length === 0 ? { items: '[]' } : { items: this.read(focus, keys, decimal, left, call) }
  }

  /**
   * Whether a type the focus may hold lacks `name` and stores another element
   * at one of its JSON keys: Questionnaire has an `effectivePeriod`, a key of
   * Observation's `effective`. The engine reads nothing from it, and the key would.
   */
  private storesOther(types: readonly string[], name: string, keys: readonly string[]): boolean {
    const { model, possible } = this.unit
    return possible(types).some(
      type =>
        model.getElement(type, name) === undefined &&
        (keys.some(key => model.getElement(type, key) !== undefined) || this.choiceKeyAmong(type, keys))
    )
  }

  /** Whether one of the JSON keys holds a choice element of the type, as `effectivePeriod` holds Observation's `effective`. */
  private choiceKeyAmong(type: string, keys: readonly string[]): boolean {
    const { model } = this.unit
    return (model.listElements?.(type) ?? []).some(name => {
      const element = keys.some(key => key.startsWith(name)) ? model.getElement(type, name) : undefined
      return element?.isChoice === true && element.types.some(choice => keys.includes(choiceKey(name, choice)))
    })
  }
}

/**
 * Whether the types are an element and what is around it, as a DTO column's
 * `%resource` holds (`dtoResource`): `A`, `A.b`, and `A.b.c`. Each is one
 * concrete type, so `ofType()` can read what only some of them have. In any
 * other mix, a type may be one that only the data names, as `contained` holds,
 * or have elements the model does not give, as a `System.Quantity` does.
 */
function onOnePath(types: readonly string[]): boolean {
  const inner = types.reduce((longest, type) => (type.length > longest.length ? type : longest))
  return types.every(type => type === inner || inner.startsWith(`${type}.`))
}

/** A System type or a FHIR primitive: a value with no elements to navigate in JSON. */
function isPrimitiveType(type: string): boolean {
  return systemTypeOfName(type) !== undefined
}

/** The JSON key of one type of a choice element: `value` + `Quantity`. */
function choiceKey(name: string, type: string): string {
  return name + type.charAt(0).toUpperCase() + type.slice(1)
}

/** The JSON key of a choice element's decimal type, when it has one. */
function decimalChoiceKey(model: ModelProvider, name: string, types: readonly string[]): string | undefined {
  const type = types.find(choice => kindOfType(canonicalElementType(model, choice)) === 'Decimal')
  return type === undefined ? undefined : choiceKey(name, type)
}

/** An element type name as the analyzer's states carry it. */
function canonicalElementType(model: ModelProvider, type: string): string {
  /* v8 ignore next -- the model resolves every type its elements name */
  return model.resolveType(type) ?? type
}

function describeKind(kind: Kind): string {
  if (kind === undefined) {
    return 'values of mixed or unknown type'
  }
  return kind === 'Empty' ? 'an empty collection' : `${kind === 'Numeric' ? 'Integer' : kind} values`
}

const DESCRIPTIONS: Readonly<Record<'date' | 'dateTime' | 'time' | 'quantity' | 'typeOp' | 'instance', string>> = {
  date: 'date literal',
  dateTime: 'dateTime literal',
  time: 'time literal',
  quantity: 'quantity literal',
  typeOp: "type operator ('is' or 'as')",
  instance: 'instance selector',
}
