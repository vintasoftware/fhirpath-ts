import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { beforeAll, describe, expect, it } from 'vitest'

import { analyzeExpression, type AnalyzerDiagnostic, type DeclaredVariable } from '../analyzer/analyze.ts'
import { analyzeDto } from '../analyzer/analyze-dto.ts'
import type { Observation, Patient } from '../r4/generated/type-maps.ts'
import { r4Model } from '../r4/index.ts'
import type { EvaluateOptions } from './compile.ts'
import type { DtoClass, DtoOptions } from './dto.ts'
import { FhirPathEngine } from './engine.ts'

/*
 * Which names a DTO column may read, by the kind of name and by the route the
 * column runs on. KINDS holds the documented rule for each pair (AGENTS.md
 * "DTO function dispatch", docs/api.md "DTO environment and variables"), and
 * every cell compares it with the evaluation and with the checkers.
 */

const observation: Observation = { resourceType: 'Observation', status: 'final', code: { text: 'Weight' } }
const patient: Patient = { resourceType: 'Patient', gender: 'female' }

/** What the rule says about a name the column reads. */
type Rule =
  /** The name is bound, and the column reads this value. */
  | { reads: string }
  /**
   * The name is unbound, and the checker reports it this way. A second entry is
   * the report on the calling expression, where it differs from the one on the calling class.
   */
  | { unbound: readonly Unbound[] }
  /** The cell cannot exist, or the documentation does not settle it. */
  | { skip: string }

/**
 * - `var`, `callerEnv`, `row`: reported at the call, by what the name is to the column's class.
 * - `unknown`: reported on the column's class, and not at the call.
 * - `unsupplied`: the class declares the name with `callerEnv`, so the static
 *   checker trusts the projection to pass it, and only an evaluation finds that it did not.
 */
type Unbound = 'var' | 'callerEnv' | 'row' | 'unknown' | 'unsupplied'

const reads = (value: string): Rule => ({ reads: value })
const unbound = (...as: Unbound[]): Rule => ({ unbound: as })
const skip = (reason: string): Rule => ({ skip: reason })

/** Everything around a column that reads a name: who binds it, and how the column is called. */
interface Setup {
  engine?: Pick<EvaluateOptions, 'env' | 'vars' | 'varTypes'>
  /** The options of the column's own class. */
  dto?: DtoOptions
  /** The options of the class that calls the column. */
  callingClass?: DtoOptions
  /** What the projection or evaluation passes. */
  call?: Pick<EvaluateOptions, 'env' | 'vars' | 'varTypes'>
  /** An expression that runs before the call, in the calling expression. */
  before?: string
  /** What the column evaluates to read the name; `%name` by default. */
  read?: string
}

interface Kind {
  kind: string
  /** The name, when the kind fixes it; otherwise each setup gets its own. */
  variable?: string
  setup: (name: string) => Setup
  /** The column's own class projects a row. */
  own: Rule
  /** Another column of the same class calls the column during a projection. */
  sibling: Rule
  /** Another class calls the column during a projection. */
  otherClass: Rule
  /** An expression calls the column, with no `env`. */
  call: Rule
  /** An expression calls the column and passes the name in `env`, as 'call'. */
  callWithEnv: Rule
  /** An expression calls another class's column, which calls the column, with no `env`. */
  chain: Rule
}

/**
 * `analyzeDto` reports an unbound name that the column's class does not bind
 * where the column reads it directly. The documentation does not say who
 * reports one that an engine function reads for the column.
 */
const readByFunction = skip('the documentation does not say who reports an unknown name an engine function reads')

const overridesEnv = skip('FHIRPath refuses a variable that overrides an env value, so the call itself is an error')
const overridesRowEnv = skip("a projection whose env names one of the DTO's vars fails on every row")

const KINDS: readonly Kind[] = [
  {
    kind: "a var of the column's DTO",
    setup: name => ({ dto: { vars: { [name]: "'dto'" } } }),
    own: reads('dto'),
    sibling: unbound('var'),
    otherClass: unbound('var'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: unbound('var'),
  },
  {
    kind: "a var of the column's DTO, declared as %%name",
    setup: name => ({ dto: { vars: { [`%%${name}`]: "'dto'" } } }),
    own: reads('dto'),
    sibling: unbound('var'),
    otherClass: unbound('var'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: unbound('var'),
  },
  {
    kind: "a var of the column's DTO that the calling class's vars bind too",
    setup: name => ({ dto: { vars: { [name]: "'dto'" } }, callingClass: { vars: { [name]: "'caller'" } } }),
    own: reads('dto'),
    sibling: unbound('var'),
    otherClass: unbound('var'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: unbound('var'),
  },
  {
    kind: "a var of the column's DTO that the calling class's env binds",
    setup: name => ({ dto: { vars: { [name]: "'dto'" } }, callingClass: { env: { [name]: 'caller' } } }),
    own: reads('dto'),
    sibling: unbound('var'),
    otherClass: reads('caller'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: reads('caller'),
  },
  {
    kind: "a var of the column's DTO that the calling class's callerEnv supplies",
    setup: name => ({
      dto: { vars: { [name]: "'dto'" } },
      callingClass: { callerEnv: [name] },
      call: { env: { [name]: 'call' } },
    }),
    own: overridesRowEnv,
    sibling: overridesRowEnv,
    otherClass: reads('call'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: unbound('var'),
  },
  {
    kind: 'an engine var',
    setup: name => ({ engine: { vars: { [name]: "'engine'" } } }),
    own: reads('engine'),
    sibling: unbound('var'),
    otherClass: unbound('var'),
    call: unbound('var'),
    callWithEnv: overridesEnv,
    chain: unbound('var'),
  },
  {
    kind: "a name of the engine's varTypes that the call's vars bind",
    setup: name => ({
      engine: { varTypes: { [name]: { type: 'string' } } },
      call: { vars: { [name]: "'call'" } },
    }),
    own: reads('call'),
    sibling: unbound('var'),
    otherClass: unbound('var'),
    call: unbound('var'),
    callWithEnv: reads('call'),
    chain: unbound('var'),
  },
  {
    kind: 'a per-call var',
    setup: name => ({ call: { vars: { [name]: "'call'" } } }),
    own: reads('call'),
    sibling: unbound('unknown'),
    otherClass: unbound('unknown'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
  {
    kind: 'a per-call var with a per-call varTypes declaration',
    setup: name => ({ call: { vars: { [name]: "'call'" }, varTypes: { [name]: { type: 'string' } } } }),
    own: reads('call'),
    sibling: unbound('unknown'),
    otherClass: unbound('unknown'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
  {
    kind: "a value of the DTO's env",
    setup: name => ({ dto: { env: { [name]: 'dto' } } }),
    own: reads('dto'),
    sibling: reads('dto'),
    otherClass: reads('dto'),
    call: reads('dto'),
    callWithEnv: reads('dto'),
    chain: reads('dto'),
  },
  {
    kind: "a value of the DTO's env, declared as %%name",
    setup: name => ({ dto: { env: { [`%%${name}`]: 'dto' } } }),
    own: reads('dto'),
    sibling: reads('dto'),
    otherClass: reads('dto'),
    call: reads('dto'),
    callWithEnv: reads('dto'),
    chain: reads('dto'),
  },
  {
    kind: "a value of the DTO's env that the calling class's vars bind too",
    setup: name => ({ dto: { env: { [name]: 'dto' } }, callingClass: { vars: { [name]: "'caller'" } } }),
    own: reads('dto'),
    sibling: reads('dto'),
    otherClass: reads('dto'),
    call: reads('dto'),
    callWithEnv: reads('dto'),
    chain: reads('dto'),
  },
  {
    kind: "a value of the DTO's env that the calling expression's defineVariable() binds too",
    setup: name => ({ dto: { env: { [name]: 'dto' } }, before: `defineVariable('${name}', 'caller')` }),
    own: reads('dto'),
    sibling: skip("the calling column shares the DTO's env, so its defineVariable() overrides an env value"),
    otherClass: reads('dto'),
    call: reads('dto'),
    callWithEnv: overridesEnv,
    chain: reads('dto'),
  },
  {
    kind: "a value of the engine's env",
    setup: name => ({ engine: { env: { [name]: 'engine' } } }),
    own: reads('engine'),
    sibling: reads('engine'),
    otherClass: reads('engine'),
    call: reads('engine'),
    callWithEnv: reads('engine'),
    chain: reads('engine'),
  },
  {
    kind: 'a callerEnv name the projection supplies',
    setup: name => ({
      dto: { callerEnv: { [name]: { type: 'string' } } },
      callingClass: { callerEnv: { [name]: { type: 'string' } } },
      call: { env: { [name]: 'call' } },
    }),
    own: reads('call'),
    sibling: reads('call'),
    otherClass: reads('call'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    chain: unbound('callerEnv'),
  },
  {
    kind: 'a callerEnv name that the calling class declares with another type',
    setup: name => ({
      dto: { callerEnv: { [name]: { type: 'code' } } },
      callingClass: { callerEnv: { [name]: { type: 'System.String' } } },
      call: { env: { [name]: 'call' } },
      read: `%${name}.ofType(code)`,
    }),
    own: reads('call'),
    sibling: reads('call'),
    otherClass: reads('call'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    chain: unbound('callerEnv'),
  },
  {
    kind: 'a callerEnv name nobody supplies',
    setup: name => ({ dto: { callerEnv: [name] } }),
    own: unbound('unsupplied'),
    sibling: unbound('unsupplied'),
    otherClass: unbound('callerEnv'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    chain: unbound('callerEnv'),
  },
  {
    kind: 'a callerEnv name nobody supplies, declared as %%name',
    setup: name => ({ dto: { callerEnv: { [`%%${name}`]: { type: 'string' } } } }),
    own: unbound('unsupplied'),
    sibling: unbound('unsupplied'),
    otherClass: unbound('callerEnv'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    chain: unbound('callerEnv'),
  },
  {
    kind: "a callerEnv name the calling class's env binds",
    setup: name => ({ dto: { callerEnv: [name] }, callingClass: { env: { [name]: 'caller' } } }),
    own: unbound('unsupplied'),
    sibling: unbound('unsupplied'),
    otherClass: reads('caller'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    chain: reads('caller'),
  },
  {
    kind: "a callerEnv name only the calling class's vars bind",
    setup: name => ({ dto: { callerEnv: [name] }, callingClass: { vars: { [name]: "'caller'" } } }),
    own: unbound('unsupplied'),
    sibling: unbound('unsupplied'),
    otherClass: unbound('callerEnv'),
    call: unbound('callerEnv'),
    callWithEnv: reads('call'),
    // To the calling class the name is its own var, which a call to its column does not bind.
    chain: unbound('callerEnv', 'var'),
  },
  {
    kind: "a callerEnv name only the calling expression's defineVariable() binds",
    setup: name => ({ dto: { callerEnv: [name] }, before: `defineVariable('${name}', 'caller')` }),
    own: unbound('unsupplied'),
    sibling: skip('the calling column shares the callerEnv, so its defineVariable() overrides an env value'),
    otherClass: unbound('callerEnv'),
    call: unbound('callerEnv'),
    callWithEnv: overridesEnv,
    chain: unbound('callerEnv'),
  },
  {
    kind: 'a per-call env name',
    setup: name => ({ call: { env: { [name]: 'call' } } }),
    own: reads('call'),
    sibling: reads('call'),
    otherClass: reads('call'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
  {
    kind: 'a per-call env name, passed as %%name',
    setup: name => ({ call: { env: { [`%%${name}`]: 'call' } } }),
    own: reads('call'),
    sibling: reads('call'),
    otherClass: reads('call'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
  {
    kind: '%rowIndex',
    variable: 'rowIndex',
    setup: () => ({ read: '%rowIndex.toString()' }),
    own: reads('0'),
    sibling: reads('0'),
    otherClass: reads('0'),
    call: unbound('row'),
    callWithEnv: reads('call'),
    chain: unbound('row'),
  },
  {
    kind: '%rowTotal',
    variable: 'rowTotal',
    setup: () => ({ read: '%rowTotal.toString()' }),
    own: reads('1'),
    sibling: reads('1'),
    otherClass: reads('1'),
    call: unbound('row'),
    callWithEnv: reads('call'),
    chain: unbound('row'),
  },
  {
    kind: "a name only the calling expression's defineVariable() binds",
    setup: name => ({ before: `defineVariable('${name}', 'caller')` }),
    own: unbound('unknown'),
    sibling: unbound('unknown'),
    otherClass: unbound('unknown'),
    call: unbound('unknown'),
    callWithEnv: overridesEnv,
    chain: unbound('unknown'),
  },
  {
    kind: "a name only the calling class's vars bind",
    setup: name => ({ callingClass: { vars: { [name]: "'caller'" } } }),
    own: unbound('unknown'),
    sibling: unbound('unknown'),
    otherClass: unbound('unknown'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
  {
    kind: "a name the column's own defineVariable() binds",
    setup: name => ({ read: `defineVariable('${name}', 'column').select(%${name})` }),
    own: reads('column'),
    sibling: reads('column'),
    otherClass: reads('column'),
    call: reads('column'),
    callWithEnv: overridesEnv,
    chain: reads('column'),
  },
  {
    kind: "a name the column's own defineVariable() binds, and the calling class's vars bind too",
    setup: name => ({
      read: `defineVariable('${name}', 'column').select(%${name})`,
      callingClass: { vars: { [name]: "'caller'" } },
    }),
    own: reads('column'),
    sibling: reads('column'),
    otherClass: reads('column'),
    call: reads('column'),
    callWithEnv: overridesEnv,
    chain: reads('column'),
  },
  {
    kind: "a name the column's own defineVariable() binds, and the calling expression's binds too",
    setup: name => ({
      read: `defineVariable('${name}', 'column').select(%${name})`,
      before: `defineVariable('${name}', 'caller')`,
    }),
    own: reads('column'),
    sibling: reads('column'),
    otherClass: reads('column'),
    call: reads('column'),
    callWithEnv: overridesEnv,
    chain: reads('column'),
  },
  {
    kind: 'a name nothing binds',
    setup: () => ({}),
    own: unbound('unknown'),
    sibling: unbound('unknown'),
    otherClass: unbound('unknown'),
    call: unbound('unknown'),
    callWithEnv: reads('call'),
    chain: unbound('unknown'),
  },
]

/** The column reads the name itself, or calls an engine function whose expression reads it. */
const REACHES = ['directly', 'through an engine function'] as const
type Reach = (typeof REACHES)[number]

/** The forms of a column, whose bodies the analyzer walks for different reasons. */
const FORMS = ['untyped', 'typed', 'criteria'] as const
type Form = (typeof FORMS)[number]

/** One kind read one way, with the texts that the classes and the generated source share. */
interface Case {
  kind: Kind
  reach: Reach
  id: string
  name: string
  setup: Setup
  body: string
  engineOptions: EvaluateOptions
}

const CASES: readonly Case[] = KINDS.flatMap((kind, index) =>
  REACHES.map(reach => {
    const id = `${index}${reach === 'directly' ? 'a' : 'b'}`
    const name = kind.variable ?? `name${id}`
    const setup = kind.setup(name)
    const read = setup.read ?? `%${name}`
    const functions = { [`reader${id}`]: { expression: read } }
    return {
      kind,
      reach,
      id,
      name,
      setup,
      body: reach === 'directly' ? read : `reader${id}()`,
      engineOptions: { ...setup.engine, ...(reach !== 'directly' && { functions }) },
    }
  })
)

/** The rule of a cell, where the documentation gives one. */
function ruleOf(cell: Case, route: Route): Rule {
  const rule = route.rule(cell.kind)
  return 'unbound' in rule && rule.unbound.includes('unknown') && cell.reach !== 'directly' ? readByFunction : rule
}

/** The calling expression: `call`, after what the kind evaluates before it. */
function calling({ setup }: Case, call: string): string {
  return setup.before === undefined ? call : `${setup.before}.select(${call})`
}

interface Classes {
  /** An engine with every class below that can be registered. */
  engine: FhirPathEngine
  /** Declares only the column that reads the name. */
  Own: DtoClass
  /** Also declares a column that calls it. That column comes first, so its error is the row's. */
  Sibling: DtoClass
  /** Another class whose column calls it. */
  Caller: DtoClass
  /** Another class whose var calls it. */
  VarCaller: DtoClass
}

function classesOf(cell: Case, form: Form): Classes {
  const { body, setup, engineOptions } = cell
  // The table's options are records of any names, so the engine keeps no declaration types.
  const base = new FhirPathEngine({ model: r4Model, ...engineOptions }) as unknown as FhirPathEngine
  const options: DtoOptions = setup.dto ?? {}
  const callingOptions: DtoOptions = setup.callingClass ?? {}
  const call = calling(cell, 'read()')

  class Own extends base.defineDto('Observation', options) {
    read =
      form === 'criteria'
        ? this.criteria(`(${body}).exists()`)
        : form === 'typed'
          ? this.column(body, { type: 'string' })
          : this.column(body)
  }
  class Sibling extends base.defineDto('Observation', options) {
    viaCall = this.column(call)
    read =
      form === 'criteria'
        ? this.criteria(`(${body}).exists()`)
        : form === 'typed'
          ? this.column(body, { type: 'string' })
          : this.column(body)
  }
  // The same column name on another focus type: an Observation focus selects `Own`, and a Patient focus this class.
  class OtherFocus extends base.defineDto('Patient') {
    read = this.column('gender')
  }
  const withOwn = base.register(Own, OtherFocus) as unknown as FhirPathEngine
  class Caller extends withOwn.defineDto('Observation', callingOptions) {
    viaCall = this.column(call)
  }
  class VarCaller extends withOwn.defineView('Observation', {
    ...callingOptions,
    vars: { ...callingOptions.vars, viaVar: call },
  }) {
    viaCall = this.column('%viaVar')
  }
  return { engine: withOwn.register(Caller) as unknown as FhirPathEngine, Own, Sibling, Caller, VarCaller }
}

interface Route {
  route: string
  /** The rule of a kind on this route. */
  rule: (kind: Kind) => Rule
  /** What the projection or evaluation passes. */
  options: (cell: Case) => EvaluateOptions
  /** The value the column gives on this route. */
  evaluate: (classes: Classes, cell: Case, options: EvaluateOptions) => unknown
  /** The class whose column makes the call, and the member that holds it. */
  callingMember?: (classes: Classes) => [dto: DtoClass, member: string]
  /** The expression that `evaluate()` runs, and its input. In generated source, `suffix` ends the column's name. */
  expression?: { of: (cell: Case, suffix?: string) => string; input: 'Observation' | 'Patient' }
  /** Set when the route runs the column that reads the name; false when the focus selects another. */
  runsColumn: boolean
}

function projected(dto: DtoClass, member: string, engine: FhirPathEngine, options: EvaluateOptions): unknown {
  return (engine.project(observation, dto, options) as unknown as Record<string, unknown>)[member]
}

const passesAll = ({ setup }: Case): EvaluateOptions => ({ ...setup.call })
/** The call keeps its vars and leaves the name out of `env`. */
const passesNoEnv = ({ setup }: Case): EvaluateOptions => {
  const { env: _env, ...rest } = setup.call ?? {}
  return rest
}
/** `env` replaces the call's vars, because a var of the same name would override it. */
const passesEnv = ({ name }: Case): EvaluateOptions => ({ env: { [name]: 'call' } })

/** A route that calls a column from `evaluate()`. */
function evaluating(
  column: 'read' | 'viaCall',
  input: 'Observation' | 'Patient',
  options: Route['options']
): Pick<Route, 'options' | 'evaluate' | 'expression'> {
  // The `viaCall` column already holds what the kind evaluates before the call.
  const of = (cell: Case, suffix = ''): string =>
    column === 'read' ? calling(cell, `read${suffix}()`) : `viaCall${suffix}()`
  return {
    options,
    expression: { of, input },
    evaluate: ({ engine }, cell, passed) =>
      (engine.evaluate(of(cell), input === 'Patient' ? patient : observation, passed) as unknown[])[0],
  }
}

const ROUTES: readonly Route[] = [
  {
    route: 'its own class projecting',
    rule: kind => kind.own,
    options: passesAll,
    evaluate: ({ Own, engine }, _cell, options) => projected(Own, 'read', engine, options),
    runsColumn: true,
  },
  {
    route: 'a column of the same class calling it',
    rule: kind => kind.sibling,
    options: passesAll,
    evaluate: ({ Sibling, engine }, _cell, options) => projected(Sibling, 'viaCall', engine, options),
    callingMember: ({ Sibling }) => [Sibling, 'viaCall'],
    runsColumn: true,
  },
  {
    route: 'a column of another DTO calling it',
    rule: kind => kind.otherClass,
    options: passesAll,
    evaluate: ({ Caller, engine }, _cell, options) => projected(Caller, 'viaCall', engine, options),
    callingMember: ({ Caller }) => [Caller, 'viaCall'],
    runsColumn: true,
  },
  {
    route: 'a var of a view calling it',
    rule: kind => kind.otherClass,
    options: passesAll,
    evaluate: ({ VarCaller, engine }, _cell, options) => projected(VarCaller, 'viaCall', engine, options),
    callingMember: ({ VarCaller }) => [VarCaller, 'vars.viaVar'],
    runsColumn: true,
  },
  {
    route: 'evaluate() without the name in env',
    rule: kind => kind.call,
    ...evaluating('read', 'Observation', passesNoEnv),
    runsColumn: true,
  },
  {
    route: 'evaluate() with the name in env',
    rule: kind => kind.callWithEnv,
    ...evaluating('read', 'Observation', passesEnv),
    runsColumn: true,
  },
  {
    route: "evaluate() through another DTO's column",
    rule: kind => kind.chain,
    ...evaluating('viaCall', 'Observation', passesNoEnv),
    callingMember: ({ Caller }) => [Caller, 'viaCall'],
    runsColumn: true,
  },
  {
    route: 'evaluate() on a focus that selects another column of the name',
    // The column that reads the name does not run, so nothing about the name matters.
    rule: () => reads('female'),
    ...evaluating('read', 'Patient', passesNoEnv),
    runsColumn: false,
  },
]

/** What a cell shows: the evaluations' outcome, and how the checkers classify the name. */
interface Outcome {
  runtime: string
  strict: string
  /** `analyzeDto` on the class of the column that reads the name. */
  onColumn: string[]
  /** `analyzeDto` on the calling class, and `analyzeExpression` on the calling expression. */
  onCall: string[]
}

const UNDEFINED = 'throws: undefined name'
const REFUSED = 'strict analysis refuses the name'

function expected(rule: Exclude<Rule, { skip: string }>): Outcome {
  if ('reads' in rule) {
    return { runtime: rule.reads, strict: rule.reads, onColumn: [], onCall: [] }
  }
  return {
    runtime: UNDEFINED,
    strict: REFUSED,
    onColumn: rule.unbound.filter(as => as === 'unknown'),
    onCall: rule.unbound.filter(as => as !== 'unknown' && as !== 'unsupplied'),
  }
}

/** The kind of name a report says it is; a message of any other shape stands for itself. */
function classified(message: string, name: string): string {
  const texts: Record<string, string> = {
    unknown: `Undefined environment variable %${name}`,
    var: `reads %${name}, which is undefined where the column runs as a function`,
    callerEnv:
      `reads %${name} from its caller's env, which does not declare it; declare '${name}' in the calling class's ` +
      "callerEnv or env, or pass it in the call's env",
    row: `reads %${name}, which a projection row binds; outside a projection, pass '${name}' in the call's env`,
  }
  const body = message.replace(/^Column '\w+\(\)' /, '')
  return Object.keys(texts).find(kind => texts[kind] === body) ?? message
}

function classify(diagnostics: readonly AnalyzerDiagnostic[], name: string): string[] {
  return [...new Set(diagnostics.map(diagnostic => classified(diagnostic.message, name)))]
}

/** The value, or the way the evaluation refused the name. Any other error stands for itself. */
function outcome(run: () => unknown, name: string): string {
  try {
    return String(run())
  } catch (error) {
    const { message } = error as Error
    if (message === `Undefined environment variable %${name}`) return UNDEFINED
    return message.startsWith('Strict evaluation failed:') &&
      message.includes(`Undefined environment variable %${name} `)
      ? REFUSED
      : message
  }
}

/** What `analyzeExpression` reports on the calling expression, given what the evaluation is given. */
function reportsOnExpression({ engine }: Classes, cell: Case, { expression, options }: Route): AnalyzerDiagnostic[] {
  if (expression === undefined) return []
  const { functions, env, vars, varTypes } = engine.defaults
  const passed = options(cell)
  return analyzeExpression(expression.of(cell), {
    model: r4Model,
    inputType: expression.input,
    functions: { ...functions },
    env: { ...env, ...passed.env },
    vars: { ...vars, ...passed.vars },
    varTypes: { ...varTypes, ...passed.varTypes },
  })
}

function observed(cell: Case, route: Route, form: Form): Outcome {
  const { name } = cell
  const classes = classesOf(cell, form)
  const passed = route.options(cell)
  // `analyzeDto` takes the env names a call passes as declarations. A row of the
  // class also reads the call's vars; a called column does not, so they are declared for that route only.
  const declared: Record<string, DeclaredVariable> = Object.fromEntries(
    [
      ...Object.keys(passed.env ?? {}),
      ...(route.callingMember === undefined && route.expression === undefined ? Object.keys(passed.vars ?? {}) : []),
    ].map(key => [key, {}])
  )
  const reportsOn = (dto: DtoClass, member: string): AnalyzerDiagnostic[] =>
    analyzeDto(dto, { variables: declared }).filter(finding => finding.member === member)
  const [callingClass, member] = route.callingMember?.(classes) ?? []
  return {
    runtime: outcome(() => route.evaluate(classes, cell, passed), name),
    strict: outcome(() => route.evaluate(classes, cell, { ...passed, strict: true }), name),
    onColumn: route.runsColumn ? classify(reportsOn(classes.Own, 'read'), name) : [],
    onCall: classify(
      [
        ...(callingClass === undefined || member === undefined ? [] : reportsOn(callingClass, member)),
        ...reportsOnExpression(classes, cell, route),
      ],
      name
    ),
  }
}

for (const route of ROUTES) {
  describe(`names a DTO column reads on route: ${route.route}`, () => {
    for (const cell of CASES) {
      const title = `${cell.kind.kind}, read ${cell.reach}, on route: ${route.route}`
      const rule = ruleOf(cell, route)
      if ('skip' in rule) {
        it.skip(`${title} (${rule.skip})`)
        continue
      }
      it(title, () => {
        const outcomes = Object.fromEntries(FORMS.map(form => [form, observed(cell, route, form)]))
        // A criteria column gives whether the name has a value, not the value.
        const criteria = 'reads' in rule && route.runsColumn ? { reads: 'true' } : rule
        expect(outcomes).toEqual({ untyped: expected(rule), typed: expected(rule), criteria: expected(criteria) })
      })
    }
  })
}

// The CLI merges the declarations of every engine it imports, so each case has
// its own names, and one run checks every call.
describe('names a DTO column reads in the source pass of fhirpath-check', () => {
  const cells = ROUTES.flatMap(route =>
    CASES.flatMap(cell => (route.expression === undefined || 'skip' in ruleOf(cell, route) ? [] : [{ route, cell }]))
  )
  /** The messages reported on each line of the calling module. */
  const reported = new Map<number, string[]>()
  const header = [
    "import * as dtos from './names.dto.ts'",
    "const observation = { resourceType: 'Observation', status: 'final', code: { text: 'Weight' } } as const",
    "const patient = { resourceType: 'Patient', gender: 'female' } as const",
  ]

  function dtoSource(cell: Case): string[] {
    const { id, body, setup, engineOptions } = cell
    const text = (value: unknown): string => JSON.stringify(value)
    return [
      `const base${id} = new FhirPathEngine({ model: r4Model, ...${text(engineOptions)} })`,
      `export class Own${id} extends base${id}.defineDto('Observation', ${text(setup.dto ?? {})}) {`,
      `  read${id} = this.column(${text(body)})`,
      '}',
      `export class OtherFocus${id} extends base${id}.defineDto('Patient') {`,
      `  read${id} = this.column('gender')`,
      '}',
      `const withOwn${id} = base${id}.register(Own${id}, OtherFocus${id})`,
      `export class Caller${id} extends withOwn${id}.defineDto('Observation', ${text(setup.callingClass ?? {})}) {`,
      `  viaCall${id} = this.column(${text(calling(cell, `read${id}()`))})`,
      '}',
      `export const engine${id} = withOwn${id}.register(Caller${id})`,
    ]
  }

  /** Runs `fhirpath-check` on the calls, in a directory that is gone when it returns. */
  function checked(calls: string[]): { stdout: string; stderr: string } {
    const directory = mkdtempSync(join(tmpdir(), 'fhirpath-check-column-names-'))
    try {
      const packageRoot = resolve(import.meta.dirname, '../..')
      mkdirSync(join(directory, 'node_modules'))
      symlinkSync(packageRoot, join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
      writeFileSync(
        join(directory, 'names.dto.ts'),
        [
          "import { FhirPathEngine } from 'fhirpath-ts'",
          "import { r4Model } from 'fhirpath-ts/r4'",
          ...CASES.flatMap(dtoSource),
        ].join('\n')
      )
      writeFileSync(join(directory, 'use.ts'), [...header, ...calls].join('\n'))
      return spawnSync(process.execPath, [join(packageRoot, 'src/cli/fhirpath-check.ts'), 'use.ts'], {
        encoding: 'utf8',
        cwd: directory,
      })
    } finally {
      // Removes the symlink and leaves the package it points at.
      rmSync(directory, { recursive: true, force: true })
    }
  }

  beforeAll(() => {
    const calls = cells.map(({ route, cell }) => {
      const { of, input } = route.expression as NonNullable<Route['expression']>
      const passed = JSON.stringify(route.options(cell))
      return `dtos.engine${cell.id}.evaluate(${JSON.stringify(of(cell, cell.id))}, ${input.toLowerCase()}, ${passed})`
    })
    const { stdout, stderr } = checked(calls)
    // Without the import pass, the calls would be checked without their engines.
    expect(`${stdout}${stderr}`).toContain(`analyzed ${CASES.length * 3} DTO(s) from 1 module(s)`)
    for (const [, line, message] of stderr.matchAll(/^use\.ts:(\d+):\d+ \[[\w:-]+\] (.*)$/gm)) {
      reported.set(Number(line), [...(reported.get(Number(line)) ?? []), message as string])
    }
  }, 60_000)

  for (const [index, { route, cell }] of cells.entries()) {
    it(`${cell.kind.kind}, read ${cell.reach}, on route: ${route.route}`, () => {
      const messages = reported.get(header.length + 1 + index) ?? []
      // The routes above hold `analyzeExpression` to the rule.
      expect(messages.map(message => classified(message, cell.name))).toEqual(
        classify(reportsOnExpression(classesOf(cell, 'untyped'), cell, route), cell.name)
      )
    })
  }
})
