import { describe, expect, expectTypeOf, it } from 'vitest'

import { analyzeDto } from '../analyzer/analyze-dto.ts'
import type { Observation } from '../r4/generated/type-maps.ts'
import { r4, r4Model } from '../r4/index.ts'
import { dtoDefinition, type DtoOptions } from './dto.ts'
import { FhirPathEngine } from './engine.ts'

const weighed: Observation = {
  resourceType: 'Observation',
  status: 'final',
  code: { text: 'Weight' },
  valueQuantity: { value: 80, unit: 'kg', code: 'kg' },
  effectiveDateTime: '2026-01-05T08:30:00Z',
}

describe('a DTO env reaches its own columns and stops there', () => {
  /** The engine variable every case below checks a DTO env against. */
  const withEngineEnv = new FhirPathEngine({ model: r4Model, env: { site: 'engine' } })

  it('is read from the defineDto options, with either key spelling', () => {
    class Spelled extends r4.defineDto('Observation', { env: { '%prefixed': 'yes', bare: 'also' } }) {
      prefixed = this.column('%prefixed', { type: 'string', default: '' })

      bare = this.column('%bare', { type: 'string', default: '' })
    }
    // Both spellings name one variable, as everywhere else env is accepted.
    expect(dtoDefinition(Spelled).env).toEqual({ prefixed: 'yes', bare: 'also' })
    const engine = r4.register(Spelled)
    expect(engine.evaluate('prefixed() | bare()', weighed)).toEqual(['yes', 'also'])
  })

  it('declaring nothing and declaring an empty record are the same answer', () => {
    class Empty extends r4.defineView('Observation', { env: {} }) {
      status = this.column('status', { type: 'string', default: '' })
    }
    // An empty record would otherwise attach an overlay that costs a copy of
    // the whole env on every call and can never change an answer.
    expect(dtoDefinition(Empty).env).toBeUndefined()
    expect(r4.project(weighed, Empty).status).toBe('final')
  })

  it('wraps the declared values once, not on every evaluation', () => {
    // A context factory is built per evaluation and resolves every registered
    // function, so an overlay rebuilt there would re-wrap a DTO's tables even
    // for expressions that never call one of its columns.
    let reads = 0
    const table = ['a', 'b']
    const counted = new Proxy(table, {
      get(target, key) {
        if (key === 'length') {
          reads += 1
        }
        return Reflect.get(target, key)
      },
    })
    class Counted extends r4.defineDto('Observation', { env: { table: counted } }) {
      head = this.column('%table.first()', { type: 'string', default: '' })
    }
    const engine = r4.register(Counted)
    engine.evaluate('head()', weighed)
    const wrapped = reads
    expect(wrapped).toBeGreaterThan(0)
    for (let i = 0; i < 5; i += 1) {
      engine.evaluate('1 + 1', weighed)
      engine.evaluate('head()', weighed)
    }
    expect(reads).toBe(wrapped)
  })

  it('reaches the columns of every subclass', () => {
    class Base extends r4.defineView('Observation', { env: { unit: 'kg', label: 'Reading' } }) {
      label = this.column('%label', { default: '' })
    }
    class Derived extends Base {
      unit = this.column('%unit', { default: '' })
    }
    expect(dtoDefinition(Derived).env).toEqual({ unit: 'kg', label: 'Reading' })
    expect(r4.project(weighed, Derived)).toMatchObject({ unit: 'kg', label: 'Reading' })
    expectTypeOf(r4.project(weighed, Derived).unit).toEqualTypeOf<string>()
  })

  it('varies per class through a factory that forwards its options', () => {
    // A subclass cannot change the env its base columns were inferred against,
    // so variants of one row shape come from a function that calls defineDto.
    function unitRow<const Options extends DtoOptions>(options: Options) {
      return class UnitRow extends r4.defineDto('Observation', options) {}
    }
    class Kilograms extends unitRow({ env: { unit: 'kg' } }) {
      unit = this.column('%unit', { default: '' })
    }
    class Pounds extends unitRow({ env: { unit: '[lb_av]', factor: 2.2 } }) {
      unit = this.column('%unit', { default: '' })

      factor = this.column('%factor', { default: 1 })
    }
    const engine = r4.register(Kilograms)
    expect(engine.project(weighed, Kilograms).unit).toBe('kg')
    expect(engine.project(weighed, Pounds)).toMatchObject({ unit: '[lb_av]', factor: 2.2 })
    expectTypeOf(engine.project(weighed, Pounds).factor).toEqualTypeOf<number>()
  })

  it('refuses options it could never apply', () => {
    // A JavaScript caller or a cast can still pass a list.
    expect(() => r4.defineView('Observation', { env: ['kg'] as unknown as Record<string, unknown> })).toThrow(
      "defineView('Observation'): 'env' must be a record of variables, the same shape as EvaluateOptions.env"
    )
    // The DTO's own value always wins, so a caller value under the same name
    // would be silently ignored. Either spelling names the same variable.
    expect(() => r4.defineView('Observation', { env: { '%site': 'dto' }, callerEnv: ['site'] })).toThrow(
      "defineView('Observation'): callerEnv names 'site', which the DTO's own env already binds"
    )
    expect(() =>
      r4.defineView('Observation', { env: { site: 'dto' }, callerEnv: { '%site': { type: 'string' } } })
    ).toThrow("callerEnv names 'site'")
    // Every row's env holds these names, and the engine refuses a var that
    // overrides one on every row it projects.
    expect(() => withEngineEnv.defineView('Observation', { vars: { site: 'id' } })).toThrow(
      "defineView('Observation'): vars names 'site', an environment variable of every row; the engine refuses a var that overrides one"
    )
    expect(() => r4.defineView('Observation', { env: { site: 'dto' }, vars: { '%site': 'id' } })).toThrow(
      "vars names 'site'"
    )
    expect(() => r4.defineDto('Observation', { callerEnv: ['site'], vars: { site: 'id' } })).toThrow(
      "defineDto('Observation'): vars names 'site'"
    )
    for (const name of ['resource', 'ucum', 'rowIndex']) {
      expect(() => r4.defineView('Observation', { vars: { [name]: 'id' } })).toThrow(`vars names '${name}'`)
    }
  })

  it('lays over the caller env for the call and leaves it as it was', () => {
    class Sited extends withEngineEnv.defineDto('Observation', { env: { site: 'dto' } }) {
      site = this.column('%site', { type: 'string', default: '' })
    }
    const engine = withEngineEnv.register(Sited)
    // Inside the body the DTO's value wins; outside it, before and after the
    // same call, the engine's is untouched.
    expect(engine.evaluate('%site.combine(site()).combine(%site)', weighed)).toEqual(['engine', 'dto', 'engine'])
  })

  it("keeps the caller's variables out of a called column", () => {
    class Sited extends r4.defineDto('Observation', { env: { site: 'dto' }, callerEnv: { unit: { type: 'string' } } }) {
      site = this.column('%site', { type: 'string', default: '' })
      unit = this.column('%unit', { type: 'string', default: '' })
    }
    const engine = r4.register(Sited)
    // A caller's variable of the same name would hide the DTO's value.
    expect(engine.evaluate("defineVariable('site', 'var').select(site())", weighed)).toEqual(['dto'])
    class Row extends engine.defineView('Observation', { vars: { site: "'var'" } }) {
      seen = this.column('site()')
      own = this.column('%site')
    }
    expect(engine.project(weighed, Row)).toEqual({ seen: 'dto', own: 'var' })
    // The column does not find a name only a caller's variable binds.
    expect(() => engine.evaluate("defineVariable('unit', 'var').select(unit())", weighed)).toThrow(
      'Undefined environment variable %unit'
    )
    // Strict evaluation also isolates a called DTO column from caller defineVariable() bindings.
    expect(engine.evaluate("defineVariable('site', 'var').select(site())", weighed, { strict: true })).toEqual(['dto'])
    expect(() => engine.evaluate("defineVariable('unit', 'var').select(unit())", weighed, { strict: true })).toThrow(
      'Undefined environment variable %unit'
    )
  })

  it('analyzeDto reports a call to a DTO column that reads a DTO var', () => {
    class WithVar extends r4.defineDto('Observation', { vars: { st: 'status' } }) {
      fromVar = this.column('%st')

      sibling = this.column('fromVar()')
    }
    const siblingDiagnostics = analyzeDto(WithVar)
    expect(siblingDiagnostics).toEqual([
      expect.objectContaining({
        member: 'sibling',
        code: 'unknown-variable',
        name: 'st',
        severity: 'error',
      }),
    ])

    const registered = r4.register(WithVar)
    class Caller extends registered.defineView('Observation') {
      seen = this.column('fromVar()')
    }
    expect(analyzeDto(Caller)).toEqual([
      expect.objectContaining({
        member: 'seen',
        code: 'unknown-variable',
        name: 'st',
        severity: 'error',
      }),
    ])
  })

  it('leaves every name the DTO does not declare to the caller', () => {
    class Partial extends withEngineEnv.defineDto('Observation', { env: { own: 'mine' } }) {
      seen = this.column("%site.combine(%own).combine(%loinc).combine(%context.status).join('/')", {
        type: 'string',
        default: '',
      })
    }
    const engine = withEngineEnv.register(Partial)
    // The engine env, the built-in constants, and %context all stay the
    // caller's; only `own` is added.
    expect(engine.evaluate('seen()', weighed)).toEqual(['engine/mine/http://loinc.org/final'])
  })

  it('reaches a per-call name the caller supplies, and keeps its own where they collide', () => {
    class Requested extends withEngineEnv.defineDto('Observation', { env: { site: 'dto' } }) {
      tagged = this.column("%requestId.combine(%site).join('/')", { type: 'string', default: '' })
    }
    const engine = withEngineEnv.register(Requested)
    // A per-call name the DTO never declared is readable in the body...
    expect(engine.evaluate('tagged()', weighed, { env: { requestId: 'r-1' } })).toEqual(['r-1/dto'])
    // ...but where both name it, the DTO's own value is what its column meant.
    expect(engine.evaluate('tagged()', weighed, { env: { requestId: 'r-2', site: 'call' } })).toEqual(['r-2/dto'])
  })

  it('gives each DTO its own overlay when one column calls another DTO', () => {
    class Inner extends r4.defineDto('CodeableConcept', { env: { source: 'inner', innerOnly: 'yes' } }) {
      sourced = this.column("%source.combine(%outerOnly).join('/')", { type: 'string', default: '' })
    }
    class Outer extends r4.defineDto('Observation', { env: { source: 'outer', outerOnly: 'reachable' } }) {
      chained = this.column("code.sourced().combine(%source).join('/')", { type: 'string', default: '' })

      borrowed = this.column('%innerOnly', { type: 'string', default: '' })
    }
    const engine = r4.register(Inner, Outer)
    // Inner's body sees its own %source, and Outer's %outerOnly through the
    // caller env it inherits; back in Outer, %source is Outer's again.
    expect(engine.evaluate('chained()', weighed)).toEqual(['inner/reachable/outer'])
    // The overlay lasts exactly as long as the body it belongs to, so Inner's
    // private name is undefined in Outer — the spec's answer for a name nothing
    // declares, not an empty one.
    expect(() => engine.evaluate('borrowed()', weighed)).toThrow('Undefined environment variable %innerOnly')
  })

  it('travels with a criteria, and with each member of an overloaded name', () => {
    class Concepts extends r4.defineDto('CodeableConcept', { env: { wanted: 'Weight' } }) {
      wantedLabel = this.column('%wanted', { type: 'string', default: '' })
    }
    class Codings extends r4.defineDto('Coding', { env: { wanted: 'Body weight' } }) {
      wantedLabel = this.column('%wanted', { type: 'string', default: '' })
    }
    class Flags extends r4.defineDto('Observation', { env: { finalStatus: 'final' } }) {
      isFinal = this.criteria('status = %finalStatus')
    }
    const coded: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Weight', coding: [{ system: 'http://loinc.org', code: '29463-7' }] },
    }
    const engine = r4.register(Concepts, Codings, Flags)
    // One name, two bodies, two envs — the focus picks both together.
    expect(engine.evaluate('code.wantedLabel()', coded)).toEqual(['Weight'])
    expect(engine.evaluate('code.coding.wantedLabel()', coded)).toEqual(['Body weight'])
    // And the criteria rule and the overlay apply to the same call.
    expect(engine.evaluate('isFinal()', weighed)).toEqual([true])
    expect(engine.evaluate('isFinal()', { resourceType: 'Observation' })).toEqual([false])
  })

  it('is in scope for a body reached through a var, and beside %rowIndex when projecting', () => {
    class Reported extends r4.defineDto('DiagnosticReport', { env: { fallback: 'unread' } }) {
      summary = this.column('(conclusion | %fallback).first()', { type: 'string', default: '' })
    }
    class Row extends r4.defineView('DiagnosticReport', { vars: { text: 'summary()' } }) {
      line = this.column("%rowIndex.toString().combine(%text).join(':')", { type: 'string', default: '' })
    }
    const engine = r4.register(Reported)
    // The var body calls the column, whose own env resolves there too, and the
    // row numbering the projection adds is still the caller env the body reads.
    expect(engine.project([{ resourceType: 'DiagnosticReport' }, { resourceType: 'DiagnosticReport' }], Row)).toEqual([
      expect.objectContaining({ line: '0:unread' }),
      expect.objectContaining({ line: '1:unread' }),
    ])
  })

  it('projects with the engine, call, and DTO env laid in that order, read anew on every call', () => {
    class Layered extends withEngineEnv.defineView('Observation', {
      env: { own: 'dto' },
      callerEnv: { requestId: { type: 'string' } },
    }) {
      seen = this.column("%site.combine(%own).combine(%requestId).combine(%rowIndex.toString()).join('/')", {
        type: 'string',
        default: '',
      })
    }
    expect(Layered.from(weighed, { env: { requestId: 'r-1' } }).seen).toBe('engine/dto/r-1/0')
    // A per-call value and either key spelling take effect on the next call.
    expect(Layered.from(weighed, { env: { '%requestId': 'r-2' } }).seen).toBe('engine/dto/r-2/0')
    const env = { requestId: 'r-3' }
    expect(Layered.from([weighed, weighed], { env }).map(row => row.seen)).toEqual([
      'engine/dto/r-3/0',
      'engine/dto/r-3/1',
    ])
    env.requestId = 'r-4'
    expect(Layered.from(weighed, { env }).seen).toBe('engine/dto/r-4/0')
    // The DTO's own value wins over a caller value of the same name, which is never converted.
    const typed = r4.evaluateTyped('status', weighed)
    const mixed = [typed[0], 'json']
    expect(Layered.from(weighed, { env: { requestId: 'r-5', own: mixed } as never }).seen).toBe('engine/dto/r-5/0')
    // A caller value that cannot convert fails each row, as the merged env did.
    const failures: unknown[] = []
    expect(
      Layered.from([weighed, weighed], {
        env: { requestId: mixed } as never,
        onRowError: error => (failures.push(error.cause), 'skip'),
      })
    ).toEqual([])
    expect(failures.map(failure => (failure as Error).message)).toEqual([
      'The env value %requestId mixes typed values and JSON; pass one or the other',
      'The env value %requestId mixes typed values and JSON; pass one or the other',
    ])
    // Strict evaluation analyzes each column against the same three layers.
    expect(Layered.from(weighed, { strict: true, env: { requestId: 'r-6' } }).seen).toBe('engine/dto/r-6/0')
    // Every leading `%` is stripped, so a doubled prefix names the variable on every route.
    expect(Layered.from(weighed, { env: { '%%requestId': 'r-7' } }).seen).toBe('engine/dto/r-7/0')
    expect(Layered.from(weighed, { strict: true, env: { '%%requestId': 'r-7' } }).seen).toBe('engine/dto/r-7/0')
    expect(new FhirPathEngine().evaluate('%x', {}, { env: { '%%x': 'v' } })).toEqual(['v'])
  })

  it('snapshots engine and DTO env at definition time, matching projection and function calls', () => {
    const engineEnv: Record<string, unknown> = { site: 'engine' }
    const engine = new FhirPathEngine({ model: r4Model, env: engineEnv })
    const knownUnits = ['g']
    class Fixed extends engine.defineDto('Observation', {
      env: { knownUnits },
      callerEnv: { region: { type: 'string' } },
    }) {
      known = this.criteria('value.ofType(Quantity).unit in %knownUnits')

      location = this.column("%site & '/' & %region", { type: 'string', default: '' })
    }
    const registered = engine.register(Fixed)
    expect(Fixed.from(weighed, { env: { region: 'call' } })).toMatchObject({ known: false, location: 'engine/call' })
    expect(registered.evaluate('known()', weighed)).toEqual([false])
    // Mutating the caller's array or engine env after definition does not change projected or called results.
    knownUnits.push('kg')
    engineEnv['site'] = 'mutated'
    engineEnv['region'] = 'engine-wide'
    expect(Fixed.from(weighed, { env: { region: 'call' } })).toMatchObject({ known: false, location: 'engine/call' })
    expect(registered.evaluate('known()', weighed)).toEqual([false])
    expect(() => Fixed.from(weighed)).toThrow('Undefined environment variable %region')
  })

  it('reports a DTO env value that mixes typed values and JSON', () => {
    const typed = r4.evaluateTyped('status', weighed)
    class Mixed extends r4.defineView('Observation', { env: { mixed: [typed[0], 'json'] } as never }) {
      status = this.column('status', { type: 'string', default: '' })
    }
    expect(() => Mixed.from(weighed)).toThrow('The env value %mixed mixes typed values and JSON; pass one or the other')
  })

  it('does not weaken the recursion guard', () => {
    class Looping extends r4.defineDto('Observation', { env: { marker: 'x' } }) {
      loops = this.column("%marker.combine(loops()).join('')", { type: 'string', default: '' })
    }
    const engine = r4.register(Looping)
    expect(() => engine.evaluate('loops()', weighed)).toThrow(
      "Expression-defined function 'loops' calls itself, directly or through another function"
    )
  })
})
