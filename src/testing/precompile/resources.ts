import fc from 'fast-check'

import type { Root } from './programs.ts'

/**
 * Generated resources for the differential tests of the precompiler and the checker. They hold the
 * shapes that a compiled column could read differently from the engine:
 * decimals with trailing zeros, Quantities that are equal in different units,
 * primitives with a `_name` sibling, with and without a value, and extensions
 * with every kind of value.
 * The values come from small sets, so that equal ones meet.
 */

export const EXTENSION_URLS = ['http://example.org/a', 'http://example.org/b']

/** Marks a number that the text of a resource holds exactly as written; `resourceText` writes it. */
const decimalText = (text: string): string => `#${text}#`

/** Marks a primitive without a value, which `resourceText` writes as its `_name` sibling. Two kinds, so that some are not equal. */
const ABSENT: ReadonlyMap<unknown, object> = new Map([
  ['absent-a', { extension: [{ url: 'http://example.org/a', valueCode: 'a' }] }],
  ['absent-b', { id: 'b' }],
])

/** The JSON of an object whose fields may be marked absent. A sibling the object has already keeps its place. */
function placeSiblings(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(placeSiblings)
  }
  if (typeof value !== 'object' || value === null) {
    return value
  }
  const out: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (Array.isArray(child) && child.some(item => ABSENT.has(item))) {
      const own = (value as Record<string, unknown>)[`_${key}`]
      const siblings = Array.isArray(own) ? own : []
      out[key] = child.map(item => (ABSENT.has(item) ? null : item))
      out[`_${key}`] = child.map((item, index) => siblings[index] ?? ABSENT.get(item) ?? null)
    } else if (ABSENT.has(child)) {
      out[`_${key}`] ??= ABSENT.get(child)
    } else {
      out[key] ??= placeSiblings(child)
    }
  }
  return out
}

/** Resources as JSON text, which both `JSON.parse` and `parseFhirJson` can read. */
export function resourceText(value: unknown): string {
  return JSON.stringify(placeSiblings(value)).replace(/"#([^"#]*)#"/g, '$1')
}

/** An element's value, at times absent. A subject or an env value of its own always has one. */
const element = <T>(value: fc.Arbitrary<T>): fc.Arbitrary<T> =>
  fc.oneof(
    { weight: 8, arbitrary: value },
    { weight: 1, arbitrary: fc.constantFrom(...ABSENT.keys()) as unknown as fc.Arbitrary<T> }
  )

function optional<T extends object>(fields: { [Key in keyof T]: fc.Arbitrary<T[Key]> }): fc.Arbitrary<Partial<T>> {
  return fc.record(fields, { requiredKeys: [] }) as unknown as fc.Arbitrary<Partial<T>>
}

/** An object with one of the keys, or none: a choice element. */
function oneKeyOf(choices: Record<string, fc.Arbitrary<unknown>>): fc.Arbitrary<object> {
  return fc.oneof(
    fc.constant({}),
    ...Object.entries(choices).map(([key, value]) => value.map(value => ({ [key]: value })))
  )
}

const decimalArb = fc
  .constantFrom('1.5', '1.50', '2', '2.0', '0.10', '0', '-0.0', '1e2', '10.0', '0.1000000000000000000001')
  .map(decimalText)
const integerArb = fc.constantFrom(2, 1, 0, 3)
const stringArb = fc.constantFrom('a', 'b', 'official', 'Ab', ' a', '\u{1F600}b')
const codeArb = fc.constantFrom('official', 'usual', 'a')
const dateTimeArb = fc.constantFrom('2026-01-05', '2026', '2026-01-05T08:30:00Z', '2026-01-05T08:30:00+00:00')

const UCUM = { system: 'http://unitsofmeasure.org' }
const quantityArb: fc.Arbitrary<object> = fc.oneof(
  // Equal amounts, one of them in another unit.
  fc.constantFrom<object>(
    { value: decimalText('2'), unit: 'kg', ...UCUM, code: 'kg' },
    { value: decimalText('2.0'), unit: 'kg', ...UCUM, code: 'kg' },
    { value: decimalText('2000'), unit: 'g', ...UCUM, code: 'g' }
  ),
  optional({
    value: element(decimalArb),
    unit: element(stringArb),
    system: fc.constant(UCUM.system),
    code: fc.constantFrom('kg', 'g'),
  })
)
const conceptArb = optional({
  text: element(stringArb),
  coding: fc.array(
    optional({ code: element(codeArb), system: fc.constant('http://loinc.org'), display: element(stringArb) }),
    {
      maxLength: 2,
    }
  ),
})

/** What the `_name` sibling of a primitive holds: its `id` and `extension`. */
function sibling(extension: fc.Arbitrary<unknown>): fc.Arbitrary<object> {
  return fc.oneof(fc.record({ id: fc.constant('a') }), fc.record({ extension }))
}

/** Adds a primitive element that repeats, with a sibling for some of its items. */
function withRepeating(
  objects: fc.Arbitrary<object>,
  name: string,
  extension: fc.Arbitrary<unknown>
): fc.Arbitrary<object> {
  const itemArb = fc.record({ value: element(stringArb), beside: fc.option(sibling(extension)) })
  return fc.tuple(objects, fc.array(itemArb, { maxLength: 3 })).map(([object, items]) => ({
    ...object,
    ...(items.length > 0 && { [name]: items.map(({ value }) => value) }),
    ...(items.some(({ beside }) => beside !== null) && { [`_${name}`]: items.map(({ beside }) => beside) }),
  }))
}

const {
  extension: extensionArb,
  extensions: extensionsArb,
  name: nameArb,
} = fc.letrec<{ extension: object; extensions: object[]; name: object }>(tie => ({
  extensions: fc.array(tie('extension'), { maxLength: 3, depthIdentifier: 'extension' }),
  extension: fc
    .tuple(
      fc.constantFrom(...EXTENSION_URLS),
      fc.oneof(
        { depthIdentifier: 'extension', maxDepth: 1 },
        fc.record({ valueString: element(stringArb) }),
        fc.record({ valueCode: element(codeArb) }),
        fc.record({ valueInteger: element(integerArb) }),
        fc.record({ valuePositiveInt: fc.constantFrom(1, 2) }),
        fc.record({ valueDecimal: element(decimalArb) }),
        fc.record({ valueBoolean: element(fc.boolean()) }),
        fc.record({ valueQuantity: quantityArb }),
        fc.record({ valueAge: quantityArb }),
        fc.record({ valueDuration: quantityArb }),
        fc.record({ valueDateTime: element(dateTimeArb) }),
        fc.record({ valueUri: fc.constantFrom('http://example.org/a', 'a') }),
        fc.record({ valueCodeableConcept: conceptArb }),
        fc.record({ valueHumanName: tie('name') })
      )
    )
    .map(([url, value]) => ({ url, ...value })),
  name: withRepeating(
    optional({
      family: element(stringArb),
      _family: sibling(tie('extensions')),
      use: element(codeArb),
      text: element(stringArb),
      extension: tie('extensions'),
    }),
    'given',
    tie('extensions')
  ),
}))

const addressArb = withRepeating(
  optional({ city: element(stringArb), use: element(codeArb), _state: sibling(extensionsArb) }),
  'line',
  extensionsArb
)

const flatPatientArb = fc
  .tuple(
    optional({
      id: fc.constantFrom('a', 'p1'),
      active: element(fc.boolean()),
      gender: element(codeArb),
      _gender: sibling(extensionsArb),
      birthDate: fc.constantFrom('2020-01-01', '2020'),
      _birthDate: sibling(extensionsArb),
      name: fc.array(nameArb, { maxLength: 3 }),
      address: fc.array(addressArb, { maxLength: 3 }),
      telecom: fc.array(
        optional({ rank: fc.constantFrom(1, 2), value: element(stringArb), system: fc.constantFrom('phone', 'url') }),
        { maxLength: 2 }
      ),
      extension: extensionsArb,
    }),
    oneKeyOf({ multipleBirthInteger: element(integerArb), multipleBirthBoolean: element(fc.boolean()) }),
    oneKeyOf({ deceasedBoolean: element(fc.boolean()), deceasedDateTime: element(dateTimeArb) })
  )
  .map(([fields, ...choices]): object => Object.assign({ resourceType: 'Patient' }, fields, ...choices) as object)

const containedArb = fc.array(
  fc.oneof(flatPatientArb, fc.constant({ resourceType: 'Organization', id: 'org', name: 'a' })),
  { maxLength: 2 }
)

const patientArb: fc.Arbitrary<object> = fc
  .tuple(flatPatientArb, optional({ contained: containedArb }))
  .map(([patient, contained]) => ({ ...patient, ...contained }))

const valueArb = oneKeyOf({
  valueQuantity: fc
    .tuple(quantityArb, optional({ extension: extensionsArb }))
    .map(([quantity, extension]) => ({ ...quantity, ...extension })),
  valueString: element(stringArb),
  valueInteger: element(integerArb),
  valueBoolean: element(fc.boolean()),
  valueDateTime: element(dateTimeArb),
  valueCodeableConcept: conceptArb,
})

const observationArb: fc.Arbitrary<object> = fc
  .tuple(
    fc.record({ resourceType: fc.constant('Observation'), status: fc.constantFrom('final', 'a'), code: conceptArb }),
    optional({
      id: fc.constantFrom('a', 'o1'),
      extension: extensionsArb,
      contained: containedArb,
      component: fc.array(
        fc.tuple(fc.record({ code: conceptArb }), valueArb).map(([code, value]) => ({ ...code, ...value })),
        { maxLength: 3 }
      ),
      referenceRange: fc.array(optional({ low: quantityArb, high: quantityArb, text: element(stringArb) }), {
        maxLength: 2,
      }),
    }),
    valueArb,
    oneKeyOf({ effectiveDateTime: element(dateTimeArb), effectivePeriod: fc.constant({ start: '2026' }) })
  )
  .map(([required, ...others]) => Object.assign({}, required, ...others) as object)

/** Two elements that both hold an Age, a type FHIR derives from Quantity. */
const conditionArb: fc.Arbitrary<object> = fc
  .tuple(
    fc.record({ resourceType: fc.constant('Condition'), subject: fc.constant({}) }),
    oneKeyOf({ onsetAge: quantityArb, onsetDateTime: element(dateTimeArb) }),
    oneKeyOf({ abatementAge: quantityArb, abatementString: element(stringArb) })
  )
  .map(([required, ...others]) => Object.assign({}, required, ...others) as object)

const some = <T>(subject: fc.Arbitrary<T>): fc.Arbitrary<T[]> => fc.array(subject, { minLength: 1, maxLength: 3 })

const resourceSubjectsArb = fc.record({
  Patient: some(patientArb),
  Observation: some(observationArb),
  Condition: some(conditionArb),
})
const datatypeSubjectsArb = fc.record({
  HumanName: some(nameArb),
  Address: some(addressArb),
  Quantity: some(quantityArb),
  Age: some(quantityArb),
  CodeableConcept: some(conceptArb),
  Extension: some(extensionArb),
  string: some(stringArb),
  code: some(codeArb),
  integer: some(integerArb),
  decimal: some(decimalArb),
})

/**
 * Subjects to project, by the root type of the class that projects them. A
 * class on `Resource` takes every resource, and one on `Element` every
 * datatype value.
 */
export const subjectsArb: fc.Arbitrary<Readonly<Record<Root, unknown[]>>> = fc
  .tuple(resourceSubjectsArb, datatypeSubjectsArb)
  .map(([resources, datatypes]) => ({
    ...resources,
    ...datatypes,
    Resource: Object.values(resources).flat(),
    Element: Object.values<unknown[]>(datatypes).flat(),
  }))

/** A value for each type that a class may declare for a caller env name. */
export interface CallerValues {
  Patient: object
  Observation: object
  string: string
  integer: number
  decimal: number
  HumanName: object
  /** A name that the call's env also holds, which a var or a `defineVariable()` may bind. */
  extra: string | undefined
}

export const callerValuesArb: fc.Arbitrary<CallerValues> = fc.record({
  Patient: patientArb,
  Observation: observationArb,
  string: stringArb,
  integer: integerArb,
  decimal: fc.constantFrom(1.5, 2),
  HumanName: nameArb,
  extra: fc.oneof(
    { weight: 5, arbitrary: fc.constant(undefined) },
    { weight: 1, arbitrary: fc.constantFrom('bound', 'var0') }
  ),
})
