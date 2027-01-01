/**
 * Builds results/workload.json: the expressions, inputs, and env values that
 * both engines are asked to evaluate, grouped by suite. Downloads the two
 * fixtures of fhirpath.js's own benchmark at the commit in upstream.json.
 *
 *   node benchmarks/fhirpath-js/extract.ts
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { corpusCases, skipReason } from '../../src/testing/fhirpathjs-harness.ts'
import { findSkipReason, loadOfficialSuite } from '../../src/testing/official-harness.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../..')
const out = path.join(here, 'results/workload.json')
// Fixtures and definitions of many shapes, read as plain JSON.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any
const json = (file: string): Json => JSON.parse(readFileSync(file, 'utf8'))
const upstream = json(path.join(repo, 'test-data/upstream.json')).fhirpathJs
const fetchFixture = async (name: string): Promise<Json> => {
  const url = `https://raw.githubusercontent.com/${upstream.repo}/${upstream.commit}/test/resources/r4/${name}`
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return response.json()
}

interface Case {
  suite: string
  name: string
  expr: string
  res: string
  env?: Record<string, unknown>
  model: 'r4' | null
}
const resources: Record<string, unknown> = {}
const cases: Case[] = []
const put = (key: string, value: unknown) => {
  resources[key] ??= value
  return key
}

/** `%resource` is supplied the way the upstream runner does, only where it is read. */
const envFor = (expr: string, res: string, variables?: Record<string, unknown>) => {
  const env: Record<string, unknown> = { ...variables }
  if (/%`?(resource|rootResource)\b/.test(expr)) {
    env['resource'] = { $res: res }
    env['rootResource'] = { $res: res }
  }
  return Object.keys(env).length > 0 ? { env } : {}
}

// 1. Official suites (r4 and r5 cases, both on the R4 model, as the repo runs them).
put('empty', {})
for (const suite of ['r4', 'r5'] as const) {
  for (const group of loadOfficialSuite(suite)) {
    for (const test of group.tests) {
      if (test.invalid !== undefined || test.context !== undefined) continue
      if (findSkipReason(suite, group, test) !== undefined) continue
      const res =
        test.inputfile === undefined
          ? 'empty'
          : put(
              `official/${suite}/${test.inputfile}`,
              json(path.join(repo, `test-data/official/${suite}/fixtures/${test.inputfile.replace(/\.xml$/, '.json')}`))
            )
      cases.push({
        suite: `official-${suite}`,
        name: `${group.name}/${test.name}`,
        expr: test.expression,
        res,
        model: 'r4',
        ...envFor(test.expression, res),
      })
    }
  }
}

// 2. The fhirpath.js and fhirpath-py corpora.
for (const corpus of ['cases', 'cases-py-extras'] as const) {
  let index = 0
  for (const { file, data, test, expression } of corpusCases(corpus)) {
    index++
    if (skipReason(test, expression, file) !== undefined || test.error || test.context !== undefined) continue
    if (typeof test.expression === 'object' && !Array.isArray(test.expression)) continue
    const res =
      test.inputfile === undefined
        ? put(`corpus/${corpus}/${file}`, data.subject)
        : put(`corpus/${test.inputfile}`, json(path.join(repo, `test-data/fhirpathjs/resources/${test.inputfile}`)))
    cases.push({
      suite: 'fhirpathjs-corpus',
      name: `${file}#${index}`,
      expr: expression,
      res,
      model: test.model === 'r4' ? 'r4' : null,
      ...envFor(expression, res, test.variables),
    })
  }
}

// 3. R4 invariants, as a validator runs them: each constraint over every item at its path.
const defs = path.join(repo, 'node_modules/@medplum/definitions/dist/fhir/r4')
const structure = new Map<string, Json>()
for (const file of ['profiles-types.json', 'profiles-resources.json']) {
  for (const { resource } of json(path.join(defs, file)).entry) {
    if (resource?.resourceType === 'StructureDefinition') structure.set(resource.id, resource)
  }
}
const subjects: Record<string, unknown> = {}
for (const dir of ['official/r4/fixtures', 'fhirpathjs/resources']) {
  for (const name of [
    'appointment-examplereq',
    'codesystem-example',
    'diagnosticreport-example',
    'explanationofbenefit-example',
    'medicationrequest-example',
    'observation-example',
    'patient-example',
    'questionnaire-example',
    'valueset-example-expansion',
  ]) {
    try {
      subjects[name] ??= json(path.join(repo, `test-data/${dir}/${name}.json`))
    } catch {
      // Each directory holds some of the subjects.
    }
  }
}
for (const [name, subject] of Object.entries(subjects)) {
  const type = (subject as Json).resourceType as string
  const res = put(`subject/${name}`, subject)
  for (const element of structure.get(type)?.snapshot.element ?? []) {
    for (const constraint of element.constraint ?? []) {
      if (typeof constraint.expression !== 'string') continue
      const at = element.path.replace(/\[x\]$/, '')
      const expr = `${at}.all(${constraint.expression})`
      cases.push({
        suite: 'r4-invariants',
        name: `${name}/${element.id}/${constraint.key}`,
        expr,
        res,
        model: 'r4',
        ...envFor(expr, res),
      })
    }
  }
}

// 4. R4 search parameters, as an indexing server runs them.
for (const { resource: param } of json(path.join(defs, 'search-parameters.json')).entry) {
  if (typeof param?.expression !== 'string') continue
  for (const [name, subject] of Object.entries(subjects)) {
    const type = (subject as Json).resourceType as string
    if (!param.base.includes(type) && !param.base.includes('Resource') && !param.base.includes('DomainResource'))
      continue
    const parts = param.expression
      .split(/\s+\|\s+/)
      .filter((part: string) => new RegExp(`^\\(*(${type}|Resource|DomainResource)\\b`).test(part))
    if (parts.length === 0) continue
    const expr = parts.join(' | ')
    cases.push({
      suite: 'r4-search-params',
      name: `${name}/${param.id}`,
      expr,
      res: put(`subject/${name}`, subject),
      model: 'r4',
    })
  }
}

// 5. fhirpath.js's own benchmark suite (test/benchmark at tag 6.0.0).
const mds = await fetchFixture('Minimum-Data-Set---version-3.0.R4.json')
const items: Json[] = []
for (let level: Json[] = mds.item; level.length > 0; level = level.flatMap(item => item.item ?? [])) {
  items.push(...level)
}
const big = items.slice(0, 100)
const small = items.flatMap(item => item.code ?? []).slice(0, 100)
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value))
put('mds', mds)
put('upstream-patient', await fetchFixture('patient-example.json'))
put('quantity-observation', {
  resourceType: 'Observation',
  valueQuantity: { value: 0.1, system: 'http://unitsofmeasure.org', code: 'kg' },
})
put('year-observation', {
  resourceType: 'Observation',
  valueQuantity: { value: 1, unit: 'year', system: 'http://unitsofmeasure.org', code: 'a' },
})
put('gln-valid', '5798002472264')
put('gln-invalid', '5798002472265')
const gln =
  '(( (10-((substring(0,1).toInteger()*1)+ (substring(1,1).toInteger()*3)+ (substring(2,1).toInteger()*1)+ (substring(3,1).toInteger()*3)+ (substring(4,1).toInteger()*1) +(substring(5,1).toInteger()*3) +(substring(6,1).toInteger()*1) +(substring(7,1).toInteger()*3) +(substring(8,1).toInteger()*1) +(substring(9,1).toInteger()*3) +(substring(10,1).toInteger()*1) +(substring(11,1).toInteger()*3))mod(10))mod(10))=substring(12,1).toInteger())'
const own = (name: string, expr: string, res: string, env?: Record<string, unknown>) =>
  cases.push({ suite: 'fhirpathjs-benchmark', name, expr, res, model: 'r4', ...(env && { env }) })
own('addition', 'Observation.value.value + 0.2', 'quantity-observation')
own('comparison', '1 < 2', 'empty')
own('equivalence', "'ab\tc\td' ~ 'Ab C D'", 'empty')
own('descendants', 'Patient.descendants()', 'upstream-patient')
own('gln-valid', gln, 'gln-valid')
own('gln-invalid', gln, 'gln-invalid')
own('member-invocation', 'Questionnaire.item', 'mds')
own('quantity-equal-calendar', 'Observation.value = 1 year', 'year-observation')
own('quantity-plus-calendar', 'Observation.value + 1 year = 2 years', 'year-observation')
own('quantity-date-arithmetic', '@2025 + Observation.value * 2 = @2027', 'year-observation')
for (const [size, list] of [
  ['big', big],
  ['small', small],
] as const) {
  own(`contains-${size}`, '%items contains %lastOfItemsCopy', 'empty', {
    items: list,
    lastOfItemsCopy: clone(list.slice(-1)),
  })
  own(`distinct-${size}`, '%items.distinct()', 'empty', { items: list })
  own(`distinct-${size}-short`, '%items.distinct()', 'empty', { items: list.slice(-6) })
  for (const [op, expr] of [
    ['exclude', '%items.exclude(%itemsCopy)'],
    ['intersect', '%items.intersect(%itemsCopy)'],
    ['subsetof', '%items.subsetOf(%itemsCopy)'],
    ['union', '%items.union(%itemsCopy)'],
  ] as const) {
    own(`${op}-${size}`, expr, 'empty', { items: list, itemsCopy: clone(list) })
    own(`${op}-${size}-short`, expr, 'empty', { items: list.slice(-3), itemsCopy: clone(list.slice(-3)) })
  }
}

mkdirSync(path.dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify({ resources, cases }))
const counts: Record<string, number> = {}
for (const c of cases) counts[c.suite] = (counts[c.suite] ?? 0) + 1
console.log(counts)
