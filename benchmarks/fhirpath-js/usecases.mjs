/**
 * Times one engine on application use cases, each written the way that
 * library's documentation shows. The resources are synthetic.
 *
 *   node usecases.mjs <ts|js> <libDir> <out> [--only=substring]
 */
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const [engine, lib, outPath] = process.argv.slice(2)
const only = process.argv.find(arg => arg.startsWith('--only='))?.slice(7)
const load = p => import(pathToFileURL(path.join(lib, p)).href)

let seed = 42
const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
const pick = list => list[Math.floor(random() * list.length)]
const LOINC = 'http://loinc.org'
const UCUM = 'http://unitsofmeasure.org'

const patient = i => ({
  resourceType: 'Patient',
  id: `p${i}`,
  meta: { versionId: '1', lastUpdated: '2024-05-01T10:00:00Z', profile: ['http://example.org/fhir/Patient'] },
  text: { status: 'generated', div: '<div xmlns="http://www.w3.org/1999/xhtml"><p>Synthetic</p></div>' },
  extension: [
    { url: 'http://example.org/race', valueCodeableConcept: { coding: [{ system: 'urn:x', code: 'A' }], text: 'A' } },
    { url: 'http://example.org/vip', valueBoolean: i % 7 === 0 },
  ],
  identifier: [
    { use: 'usual', system: 'http://example.org/mrn', value: `MRN${100000 + i}` },
    { use: 'secondary', system: 'http://example.org/ins', value: `INS${i}` },
  ],
  active: i % 5 !== 0,
  name: [
    { use: 'official', family: `Family${i % 97}`, given: [`Given${i % 53}`, `Middle${i % 11}`] },
    { use: 'usual', given: [`Nick${i % 31}`] },
  ],
  telecom: [
    { system: 'phone', value: `555-01${String(i % 100).padStart(2, '0')}`, use: 'home', rank: 2 },
    { system: 'email', value: `user${i}@example.org`, use: 'work', rank: 1 },
  ],
  gender: i % 2 ? 'female' : 'male',
  birthDate: `${1930 + (i % 90)}-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`,
  address: [
    {
      use: 'home',
      line: [`${i} Main St`],
      city: `City${i % 20}`,
      state: pick(['MA', 'CA', 'NY']),
      postalCode: '02139',
      country: 'US',
    },
  ],
  contact: [
    {
      relationship: [{ coding: [{ system: 'urn:rel', code: 'N' }] }],
      name: { family: 'Kin', given: ['Next'] },
      telecom: [{ system: 'phone', value: '555-0000' }],
    },
  ],
  managingOrganization: { reference: 'Organization/1' },
})
const observation = i => ({
  resourceType: 'Observation',
  id: `o${i}`,
  status: pick(['final', 'final', 'amended', 'preliminary']),
  category: [
    {
      coding: [
        {
          system: 'http://terminology.hl7.org/CodeSystem/observation-category',
          code: pick(['laboratory', 'vital-signs']),
        },
      ],
    },
  ],
  code: { coding: [{ system: LOINC, code: pick(['8867-4', '2339-0', '718-7', '29463-7']), display: 'x' }], text: 'x' },
  subject: { reference: `Patient/p${i % 500}` },
  effectiveDateTime: `2023-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}T08:30:00Z`,
  valueQuantity: { value: Math.round(random() * 2000) / 10, unit: 'mg/dL', system: UCUM, code: pick(['mg/dL', 'g/L']) },
  referenceRange: [
    {
      low: { value: 70, unit: 'mg/dL', system: UCUM, code: 'mg/dL' },
      high: { value: 110, unit: 'mg/dL', system: UCUM, code: 'mg/dL' },
    },
  ],
})
const bundle = n => ({
  resourceType: 'Bundle',
  type: 'searchset',
  entry: Array.from({ length: n }, (_, i) => ({
    fullUrl: `urn:uuid:${i}`,
    resource: i % 4 === 0 ? patient(i) : observation(i),
  })),
})
const qItem = (id, depth) => ({
  linkId: id,
  text: `Question ${id}`,
  ...(depth > 0
    ? { item: Array.from({ length: 5 }, (_, i) => qItem(`${id}.${i + 1}`, depth - 1)) }
    : {
        answer: [
          pick([
            { valueInteger: Math.floor(random() * 4) },
            { valueString: 'text' },
            { valueCoding: { system: LOINC, code: 'LA1', display: 'd' } },
            { valueDecimal: 1.5 },
          ]),
        ],
      }),
})
const response = {
  resourceType: 'QuestionnaireResponse',
  status: 'completed',
  item: Array.from({ length: 5 }, (_, i) => qItem(String(i + 1), 3)),
}
const patients = Array.from({ length: 1000 }, (_, i) => patient(i))
const observations = Array.from({ length: 1000 }, (_, i) => observation(i))
const bigBundle = bundle(2000)
const midBundle = bundle(200)
const patientPage = {
  resourceType: 'Bundle',
  type: 'searchset',
  entry: patients.slice(0, 20).map(resource => ({ resource })),
}
const onePatient = patient(7)
const patientText = JSON.stringify(onePatient)

const COLUMNS = {
  id: 'id',
  mrn: "identifier.where(system = 'http://example.org/mrn').value.first()",
  family: "name.where(use = 'official').family.first()",
  given: "name.where(use = 'official').given.join(' ')",
  gender: 'gender',
  birthDate: 'birthDate',
  phone: "telecom.where(system = 'phone').sort(rank).value.first()",
  city: 'address.first().city',
  vip: "extension('http://example.org/vip').value",
  active: 'active = true',
}
// Patient and datatype invariants of R4 that a server checks on each write. The patient has no narrative:
// `hasValue()` is false for its `div` in fhirpath.js, whose `all()` would then stop there and do less work.
const { text: _narrative, ...withoutNarrative } = onePatient
const INVARIANTS = [
  'contained.contained.empty()',
  "contained.where((('#'+id in (%resource.descendants().reference | %resource.descendants().as(canonical) | %resource.descendants().as(uri) | %resource.descendants().as(url))) or descendants().where(reference = '#').exists() or descendants().where(as(canonical) = '#').exists() or descendants().where(as(canonical) = '#').exists()).not()).trace('unmatched', id).empty()",
  'contained.meta.versionId.empty() and contained.meta.lastUpdated.empty()',
  'contained.meta.security.empty()',
  'contact.all(name.exists() or telecom.exists() or address.exists() or organization.exists())',
  'telecom.all(value.empty() or system.exists())',
  'descendants().all(hasValue() or (children().count() > id.count()))',
]
const CASES = {
  'filter 1000 patients (3-clause predicate)': {
    over: patients,
    expr: "Patient.active = true and gender = 'female' and birthDate < @1980-01-01",
    kind: 'filter',
  },
  'filter 1000 patients (name lookup)': {
    over: patients,
    expr: "name.where(use = 'official' and family = 'Family42').exists()",
    kind: 'filter',
  },
  'filter 1000 observations (quantity > 1 g/L, units convert)': {
    over: observations,
    expr: "(value as Quantity) > 1 'g/L'",
    kind: 'filter',
  },
  'age check on 1000 patients (today() - 18 years)': {
    over: patients,
    expr: 'birthDate <= today() - 18 years',
    kind: 'filter',
  },
  'project 1000 patients x 10 columns': { over: patients, columns: COLUMNS, kind: 'project' },
  'check 7 invariants on a patient': { input: withoutNarrative, exprs: INVARIANTS, kind: 'constraints' },
  'bundle of 2000: select values by code': {
    input: bigBundle,
    expr: `Bundle.entry.resource.ofType(Observation).where(status = 'final' and code.coding.exists(system = '${LOINC}' and code = '8867-4')).value.ofType(Quantity).value`,
  },
  'bundle of 2000: count by type': { input: bigBundle, expr: 'Bundle.entry.resource.ofType(Patient).count()' },
  'bundle of 2000: distinct subject references': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).subject.reference.distinct().count()',
  },
  'bundle of 2000: distinct codings (objects)': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).code.coding.distinct().count()',
  },
  'bundle of 2000: references outside a list of 8': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).subject.exclude(%few).count()',
    env: { few: Array.from({ length: 8 }, (_, i) => ({ reference: `Patient/p${i}` })) },
  },
  'bundle of 20 patients: distinct birth dates': {
    input: patientPage,
    expr: 'Bundle.entry.resource.birthDate.distinct().count()',
  },
  'bundle of 2000: sort observations by date': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).sort(effective desc).first().id',
  },
  'bundle of 2000: sum of values': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).value.ofType(Quantity).value.sum()',
  },
  'bundle of 2000: aggregate() total': {
    input: bigBundle,
    expr: 'Bundle.entry.resource.ofType(Observation).value.ofType(Quantity).value.aggregate($this + $total, 0)',
  },
  'bundle of 200: descendants().count()': { input: midBundle, expr: 'Bundle.descendants().count()' },
  'bundle of 200: descendants().where(reference)': {
    input: midBundle,
    expr: "Bundle.descendants().where(reference = 'Patient/p1').count()",
  },
  'questionnaire response (780 items): answer by linkId via repeat(item)': {
    input: response,
    expr: "%resource.repeat(item).where(linkId = '3.2.4.1').answer.value",
  },
  'questionnaire response (780 items): answer by linkId via descendants()': {
    input: response,
    expr: "%resource.descendants().where(linkId = '3.2.4.1').answer.value",
  },
  'questionnaire response: answer by nested path': {
    input: response,
    expr: "item.where(linkId = '3').item.where(linkId = '3.2').item.where(linkId = '3.2.4').item.where(linkId = '3.2.4.1').answer.value",
  },
  'questionnaire response: sum integer answers': {
    input: response,
    expr: 'repeat(item).answer.value.ofType(integer).sum()',
  },
  'one patient: simple path': { input: onePatient, expr: 'Patient.name.given' },
  'one patient: where + first': { input: onePatient, expr: "Patient.name.where(use = 'official').family.first()" },
  'one patient: extension value': { input: onePatient, expr: "Patient.extension('http://example.org/vip').value" },
  'one patient: string building': {
    input: onePatient,
    expr: "name.first().given.first() & ' ' & name.first().family & ' (' & gender.upper() & ')'",
  },
  'one patient: regex match': {
    input: onePatient,
    expr: "telecom.where(system = 'email').value.matches('^[a-z0-9]+@example\\\\.org$')",
  },
  'one patient: no model': { input: onePatient, expr: "name.where(use = 'official').given.first()", noModel: true },
  'one patient: evaluate(string) each call': {
    input: onePatient,
    expr: "Patient.name.where(use = 'official').family.first()",
    kind: 'oneShot',
  },
  'one patient: JSON.parse + 1 expression': {
    text: patientText,
    expr: "Patient.name.where(use = 'official').family.first()",
    kind: 'fresh',
  },
  'integer arithmetic': { input: onePatient, expr: '(1 + 2) * 3 - 4 > 2' },
  'integer in a list of 12': {
    input: onePatient,
    expr: '%score in (0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11)',
    env: { score: 7 },
  },
  'decimal arithmetic': { input: onePatient, expr: '(1.5 + 2.25) * 3.1 / 2 > 2.0' },
  'BMI from weight and height': { input: onePatient, expr: '%w / (%h * %h)', env: { w: 72.5, h: 1.81 } },
}

let sink = 0
let build
if (engine === 'ts') {
  const { compile, evaluate, FhirPathEngine } = await load('dist/index.js')
  const { r4Model } = await load('dist/r4/index.js')
  const r4 = new FhirPathEngine({ model: r4Model })
  build = c => {
    const options = { ...(!c.noModel && { model: r4Model }), ...(c.env && { env: c.env }) }
    switch (c.kind) {
      case 'filter': {
        const compiled = compile(c.expr)
        return () => r4.filter(c.over, compiled)
      }
      case 'project':
        return () => r4.project(c.over, c.columns)
      case 'constraints': {
        const constraints = c.exprs.map((expression, i) => ({
          key: `c${i}`,
          human: `c${i}`,
          severity: 'error',
          expression,
        }))
        return () => r4.checkConstraints(c.input, constraints).valid
      }
      case 'oneShot':
        return () => evaluate(c.expr, c.input, options)
      case 'fresh': {
        const compiled = compile(c.expr)
        return () => compiled.evaluate(JSON.parse(c.text), options)
      }
      default: {
        const compiled = compile(c.expr)
        return () => compiled.evaluate(c.input, options)
      }
    }
  }
} else {
  const fhirpath = (await load('esm/fhirpath.mjs')).default
  const r4 = (await load('fhir-context/r4/index.mjs')).default
  const quiet = { traceFn: () => {} }
  build = c => {
    const model = c.noModel ? undefined : r4
    switch (c.kind) {
      case 'filter': {
        const fn = fhirpath.compile(c.expr, model)
        return () => c.over.filter(item => fn(item)[0] === true)
      }
      case 'project': {
        const columns = Object.entries(c.columns).map(([name, expr]) => [name, fhirpath.compile(expr, model)])
        return () =>
          c.over.map(item => {
            const row = {}
            for (const [name, fn] of columns) row[name] = fn(item)[0]
            return row
          })
      }
      case 'constraints': {
        const fns = c.exprs.map(expr => fhirpath.compile(expr, model, quiet))
        return () => fns.every(fn => fn(c.input, { resource: c.input })[0] === true)
      }
      case 'oneShot':
        return () => fhirpath.evaluate(c.input, c.expr, c.env, model)
      case 'fresh': {
        const fn = fhirpath.compile(c.expr, model)
        return () => fn(JSON.parse(c.text), c.env)
      }
      default: {
        const fn = fhirpath.compile(c.expr, model)
        const env = c.expr.includes('%resource') ? { ...c.env, resource: c.input } : c.env
        return () => fn(c.input, env)
      }
    }
  }
}

const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
const selected = Object.entries(CASES).filter(([name]) => only === undefined || name.includes(only))
const runs = selected.map(([name, c]) => {
  const run = build(c)
  const value = run()
  return {
    name,
    run,
    result: JSON.stringify(Array.isArray(value) ? value.slice(0, 3) : value),
    size: Array.isArray(value) ? value.length : null,
  }
})
// Interleaved warm-up, so no case is measured with type feedback of its own only.
for (let round = 0; round < 4; round++) {
  for (const { run } of runs) {
    const until = performance.now() + 60
    do sink += run() ? 1 : 0
    while (performance.now() < until)
  }
}
for (const r of runs) {
  let n = 1
  for (;;) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink += r.run() ? 1 : 0
    if (performance.now() - t > 20) break
    n *= 2
  }
  const samples = []
  const started = performance.now()
  while (samples.length < 21 && (samples.length < 7 || performance.now() - started < 900)) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink += r.run() ? 1 : 0
    samples.push(((performance.now() - t) * 1e6) / n)
  }
  r.ns = median(samples)
}
writeFileSync(
  outPath,
  JSON.stringify({ engine, sink, rows: runs.map(({ name, ns, result, size }) => ({ name, ns, result, size })) })
)
console.log(`${engine}: ${runs.length} use cases -> ${path.basename(outPath)}`)
