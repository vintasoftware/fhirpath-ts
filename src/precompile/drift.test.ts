import { readdirSync, readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'

import { describe, expect, it } from 'vitest'

import { loadInferenceInventory } from '../../scripts/inference-corpus.ts'
import { parseFhirJson } from '../api/parse-fhir-json.ts'
import { r4Model } from '../r4/index.ts'
import { both, compilePair, type Lib, outcome } from '../testing/precompile/harness.ts'
import { testDataPath } from '../testing/test-data.ts'
import { systemTypeOfName, typeLocalName } from '../values/typed-value.ts'

/**
 * Broad comparisons of compiled columns with the engine: every element of the
 * types R4 resources hold, and every expression of the reference corpora. They
 * hold no expected values, so they catch a compiler rule that reads the model or
 * a function differently from the engine. `precompile.test.ts` holds the cases
 * chosen for one rule each, errors included.
 */

/** Declares a view with one column for each path. */
const view =
  (type: string, paths: readonly string[]) =>
  (lib: Lib): { Row: object } => {
    class Row extends new lib.FhirPathEngine({ model: lib.r4Model }).defineView(type as 'Patient') {
      constructor() {
        super()
        for (const path of paths) {
          Object.assign(this, { [path]: this.column(path, { collection: true }) })
        }
      }
    }
    return { Row }
  }

describe('every element of every type an R4 resource holds', () => {
  const canonical = (type: string): string => r4Model.resolveType(type) ?? type
  const isPrimitive = (type: string): boolean => systemTypeOfName(canonical(type)) !== undefined

  const elementsOf = (type: string) =>
    (r4Model.listElements?.(canonical(type)) ?? []).map(name => {
      const element = r4Model.getElement(canonical(type), name)
      if (element === undefined) {
        throw new Error(`The model lists ${type}.${name} and does not define it`)
      }
      return { name, ...element }
    })

  const PRIMITIVES: Readonly<Record<string, unknown>> = {
    boolean: true,
    integer: 3,
    positiveInt: 4,
    unsignedInt: 5,
    decimal: 1.5,
    date: '2026-01-02',
    dateTime: '2026-01-02T03:04:05Z',
    instant: '2026-01-02T03:04:05Z',
    time: '03:04:05',
  }

  /** A synthetic value of a type, `depth` levels deep. Of the types of a choice, `pick` says which one it writes. */
  function sample(type: string, depth: number, pick: number): unknown {
    const name = typeLocalName(canonical(type))
    if (isPrimitive(type)) {
      return PRIMITIVES[name] ?? `${name}-text`
    }
    if (name === 'Resource') {
      return { resourceType: 'Basic', id: 'inner', meta: { id: 'meta' }, language: 'en', implicitRules: 'urn:rules' }
    }
    if (depth === 0) {
      return { id: `${name}-id` }
    }
    const value: Record<string, unknown> = {}
    for (const element of elementsOf(type)) {
      const written = element.types[pick % element.types.length] as string
      const child = sample(written, depth - 1, pick)
      const key = element.isChoice ? element.name + written.charAt(0).toUpperCase() + written.slice(1) : element.name
      value[key] = element.isCollection ? [child, child] : child
    }
    return value
  }

  /** Each element, each type of a choice element, and each element one level down. */
  function pathsOf(type: string): string[] {
    return elementsOf(type).flatMap(({ name, types, isChoice }) => {
      // Quoted, because a column cannot start with a bare `div`, an element of Narrative.
      const own = `\`${name}\``
      const typed = isChoice ? types.map(choice => `${own}.ofType(${choice})`) : [own]
      const nested = types.flatMap((inner, index) =>
        isPrimitive(inner) ? [] : elementsOf(inner).map(element => `${typed[index]}.${element.name}`)
      )
      return [...new Set([own, ...typed, ...nested])]
    })
  }

  const resources = (r4Model.subtypesOf?.(canonical('Resource')) ?? []).map(typeLocalName)
  /** The resources, and the type of every element they hold, at any depth. */
  const roots = new Set(resources)
  for (const type of roots) {
    for (const inner of elementsOf(type).flatMap(element => element.types)) {
      if (!isPrimitive(inner)) {
        roots.add(inner)
      }
    }
  }
  // No subject can be of an abstract type, from() reads a Bundle as its entries,
  // and it reads the instance's own `resourceType` element as a resource's.
  for (const type of ['Resource', 'DomainResource', 'Bundle', 'ExampleScenario.instance']) {
    roots.delete(type)
  }

  it('compiles and gives the engine rows', { timeout: 60_000 }, () => {
    const mismatches: unknown[] = []
    const unread: string[] = []
    let columns = 0
    for (const type of roots) {
      const paths = pathsOf(type)
      columns += paths.length
      const { engine, precompiled } = both(view(type, paths))
      const empty = new Set(paths)
      const picks = Math.max(...elementsOf(type).map(element => element.types.length))
      for (let pick = 0; pick < picks; pick++) {
        const subject = {
          ...(sample(type, 2, pick) as object),
          ...(resources.includes(type) && { resourceType: type }),
        }
        const expected = outcome(engine.Row, subject) as Record<string, unknown[]>
        const actual = outcome(precompiled.Row, subject) as Record<string, unknown[]>
        for (const path of paths) {
          if (!isDeepStrictEqual(actual[path], expected[path])) {
            mismatches.push({ type, path, engine: expected[path], compiled: actual[path] })
          }
          if (expected[path]?.length) {
            empty.delete(path)
          }
        }
      }
      unread.push(...[...empty].map(path => `${type}.${path}`))
    }
    expect(mismatches).toEqual([])
    // Two empty rows are equal too, so the subjects must give every column a value.
    expect(unread).toEqual([])
    expect(columns).toBeGreaterThan(36_000)
  })
})

describe('every expression of the reference corpora', () => {
  /** Whether a value has every primitive that its `_name` sibling describes. */
  const holds = (value: unknown, sibling: unknown): boolean =>
    Array.isArray(value)
      ? !value.includes(null) && !(Array.isArray(sibling) && sibling.length > value.length)
      : value !== undefined && value !== null

  /**
   * The resource without the primitives that only their `_name` sibling gives,
   * which a build reads as absent (docs/precompiled-dtos.md).
   */
  function withoutValueless(value: unknown): unknown {
    if (Array.isArray(value)) {
      return value.filter(item => item !== null).map(withoutValueless)
    }
    if (typeof value !== 'object' || value === null) {
      return value
    }
    const own = value as Record<string, unknown>
    return Object.fromEntries(
      Object.entries(own)
        .filter(([key, child]) => !key.startsWith('_') || holds(own[key.slice(1)], child))
        .map(([key, child]) => [key, withoutValueless(child)])
    )
  }

  /** Each fixture read twice: by `JSON.parse`, and by `parseFhirJson()`, which keeps the text of a decimal. */
  const fixtures = new Map<string, { file: string; inputs: unknown[] }[]>()
  for (const directory of ['official/r4/fixtures', 'official/r5/fixtures', 'fhirpathjs/resources']) {
    for (const file of readdirSync(testDataPath(directory)).filter(name => name.endsWith('.json'))) {
      const text = readFileSync(testDataPath(`${directory}/${file}`), 'utf8')
      const resource = JSON.parse(text) as { resourceType?: unknown }
      if (typeof resource.resourceType === 'string') {
        const input = withoutValueless(resource)
        const kept = parseFhirJson(isDeepStrictEqual(input, resource) ? text : JSON.stringify(input))
        const others = fixtures.get(resource.resourceType) ?? []
        fixtures.set(resource.resourceType, [...others, { file: `${directory}/${file}`, inputs: [input, kept] }])
      }
    }
  }

  const cases = new Map(
    loadInferenceInventory()
      .map(({ expression, inputType = 'Patient' }) => ({ expression, type: inputType }))
      .map(entry => [`${entry.type} ${entry.expression}`, entry] as const)
  )

  it('gives the engine row or error where it compiles', { timeout: 60_000 }, () => {
    const mismatches: unknown[] = []
    let compiled = 0
    for (const { type, expression } of cases.values()) {
      const { engine, precompiled, unsupported } = compilePair(view(type, [expression]))
      if (unsupported.length > 0) {
        continue
      }
      compiled++
      for (const { file, inputs } of fixtures.get(type) ?? []) {
        for (const input of inputs) {
          const expected = outcome(engine.Row, input)
          const actual = outcome(precompiled.Row, input)
          if (!isDeepStrictEqual(actual, expected)) {
            mismatches.push({ type, expression, file, engine: expected, compiled: actual })
          }
        }
      }
    }
    expect(mismatches).toEqual([])
    // Most of the others hold a date or quantity literal, a type operator, or arithmetic.
    expect(compiled).toBeGreaterThan(400)
  })
})
