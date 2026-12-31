import { describe, expect, it } from 'vitest'

import { analyzeDto } from '../analyzer/analyze-dto.ts'
import type { DtoClass } from '../api/dto.ts'
import { FhirPathEngine } from '../api/engine.ts'
import { parseFhirJson } from '../api/parse-fhir-json.ts'
import { FhirPathTypeError, ProjectionRowError } from '../errors.ts'
import type { ModelProvider } from '../model/provider.ts'
import * as runtime from '../precompiled/index.ts'
import { r4, r4Model } from '../r4/index.ts'
import { both, compilePair, ENGINE, type From, type Lib, outcome, PRECOMPILED } from '../testing/precompile/harness.ts'
import { DtoCompiler } from './dto.ts'
import { moduleAppendix } from './modules.ts'

const TIER_URL = 'http://example.org/fhir/StructureDefinition/tier'
const TAG_URL = 'http://example.org/fhir/StructureDefinition/tag'

const amy = {
  resourceType: 'Patient',
  id: 'amy',
  meta: { lastUpdated: '2026-01-15T12:00:00.120-03:00' },
  active: true,
  gender: 'female',
  birthDate: '1987-02-20',
  multipleBirthInteger: 2,
  name: [
    { use: 'official', family: 'Shaw', given: ['Amy', 'Valerie'] },
    { use: 'nickname', text: '  Ames ', given: ['Ames'] },
    { use: 'maiden', family: 'Stone', given: ['Amy'] },
  ],
  telecom: [
    { system: 'phone', value: '555-0100', rank: 2 },
    { system: 'email', value: 'amy@example.org', rank: 1 },
  ],
  // Two equal addresses that are different objects, and one that differs.
  address: [
    { city: 'Recife', line: ['1 Main St', 'Apt 2'] },
    { city: 'Recife', line: ['1 Main St', 'Apt 2'] },
    { city: 'Olinda', line: ['9 Side St'] },
  ],
  extension: [
    { url: TIER_URL, valueString: 'gold' },
    { url: 'http://example.org/fhir/StructureDefinition/score', valueInteger: 7 },
    // One URL that selects two items.
    { url: TAG_URL, valueCode: 'a' },
    { url: TAG_URL, valueCode: 'b' },
  ],
  contained: [
    { resourceType: 'Organization', id: 'clinic', name: 'Clinic' },
    { resourceType: 'Practitioner', id: 'doc' },
  ],
  generalPractitioner: [{ reference: 'Practitioner/doc', display: 'Dr. Song' }],
  managingOrganization: { reference: '#clinic' },
}
const sparse = { resourceType: 'Patient', id: 'sparse' }
const inactive = {
  resourceType: 'Patient',
  id: 'rory',
  active: false,
  gender: 'male',
  deceasedBoolean: false,
  name: [{ family: 'Williams', given: [] }],
  extension: [{ url: TIER_URL, valueString: 'basic' }],
}
const patients = [amy, sparse, inactive]

const weight = {
  resourceType: 'Observation',
  id: 'weight',
  status: 'final',
  code: { coding: [{ system: 'http://loinc.org', code: '29463-7', display: 'Body weight' }] },
  subject: { reference: 'Patient/amy' },
  effectiveDateTime: '2026-01-05T08:30:00Z',
  issued: '2026-01-05T09:00:00.000Z',
  valueQuantity: { value: 80.5, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' },
  // SimpleQuantity elements: quantities too, so they pass through and nothing compares them.
  referenceRange: [{ low: { value: 50, unit: 'kg' }, high: { value: 90, unit: 'kg' } }],
  interpretation: [{ text: 'Normal' }, { coding: [{ code: 'N' }] }],
}
const pressure = {
  resourceType: 'Observation',
  id: 'pressure',
  status: 'preliminary',
  code: { text: 'Blood pressure', coding: [{ system: 'http://loinc.org', code: '85354-9' }] },
  effectivePeriod: { start: '2026-01-05', end: '2026-01-06' },
  component: [
    { code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: { value: 120, unit: 'mmHg' } },
    { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueQuantity: { value: 80, unit: 'mmHg' } },
    { code: { text: 'Position' }, valueString: 'sitting' },
  ],
}
const note = {
  resourceType: 'Observation',
  id: 'note',
  status: 'final',
  code: { text: 'Note' },
  // A zero offset in its two other spellings: both sides return the text as written.
  effectiveDateTime: '2026-01-06T10:00:00+00:00',
  issued: '2026-01-06T10:00:00.120-00:00',
  valueString: 'well',
}
const observations = [weight, pressure, note]

const SCORE_URL = 'http://example.org/fhir/StructureDefinition/score'
/**
 * Resources as text, so each decimal is read twice: by `JSON.parse`, which
 * gives the number, and by `parseFhirJson()`, which also keeps what was
 * written. The engine reads that text; so must a compiled column.
 */
const MEASURED = `{
  "resourceType": "Observation",
  "id": "measured",
  "status": "final",
  "code": { "text": "Weight" },
  "extension": [{ "url": "${SCORE_URL}", "valueDecimal": 1.250 }],
  "valueQuantity": { "value": 80.50, "unit": "kg" },
  "referenceRange": [{ "low": { "value": 5e1, "unit": "kg" }, "high": { "value": 90.0, "unit": "kg" } }],
  "component": [
    { "code": { "text": "more digits than a double holds" }, "valueQuantity": { "value": 0.1000000000000000000001 } },
    { "code": { "text": "tenth" }, "valueQuantity": { "value": 0.1 } },
    { "code": { "text": "tenth, two places" }, "valueQuantity": { "value": 0.10 } },
    { "code": { "text": "two" }, "valueQuantity": { "value": 2 } },
    { "code": { "text": "two, one place" }, "valueQuantity": { "value": 2.0 } },
    { "code": { "text": "integer" }, "valueInteger": 2 },
    { "code": { "text": "string" }, "valueString": "0.10" },
    { "code": { "text": "sampled" }, "valueSampledData": { "origin": { "value": 0.0 }, "period": 1.50, "dimensions": 1 } }
  ]
}`
/**
 * Numbers at the edges of a double: negative zero, underflow, exponents, and
 * more digits than it holds. The interpreter holds a decimal as a `Decimal`,
 * which has no negative zero, and an integer as the number.
 */
const EXTREME = `{
  "resourceType": "Observation",
  "id": "extreme",
  "status": "final",
  "code": { "text": "Edges" },
  "extension": [{ "url": "${SCORE_URL}", "valueDecimal": -0.0 }, { "url": "${SCORE_URL}", "valueInteger": -0 }],
  "valueQuantity": { "value": -0.0 },
  "referenceRange": [{ "low": { "value": -0 }, "high": { "value": 1e-400 } }],
  "component": [
    { "code": { "text": "negative zero" }, "valueQuantity": { "value": -0 } },
    { "code": { "text": "zero" }, "valueQuantity": { "value": 0 } },
    { "code": { "text": "underflow" }, "valueQuantity": { "value": 1e-400 } },
    { "code": { "text": "long" }, "valueQuantity": { "value": 12345678901234567890.123456789 } },
    { "code": { "text": "long, last digit" }, "valueQuantity": { "value": 12345678901234567890.123456788 } },
    { "code": { "text": "integer" }, "valueInteger": -0 },
    { "code": { "text": "string" }, "valueString": "0" },
    { "code": { "text": "sampled" }, "valueSampledData": { "origin": { "value": 1E+2 }, "period": 1e2, "dimensions": 1 } }
  ]
}`
/** A decimal that overflows a double: `JSON.parse` and `parseFhirJson()` both read it as `Infinity`. */
const OVERFLOW = `{
  "resourceType": "Observation",
  "status": "final",
  "code": { "text": "Overflow" },
  "valueQuantity": { "value": 1e999 }
}`
const SEQUENCE = `{
  "resourceType": "MolecularSequence",
  "id": "sequence",
  "coordinateSystem": 0,
  "quality": [{ "type": "snp", "roc": { "precision": [0.50, 0.5, 1e0, 0.25] } }]
}`

const DECIMAL_EXPRESSIONS = [
  // A row holds the number, as the engine's does.
  'value.ofType(Quantity).value',
  'component.value.ofType(Quantity).value',
  'component.value.ofType(SampledData).period',
  `extension('${SCORE_URL}').value.ofType(decimal)`,
  'extension.value',
  // A decimal among the types of a choice element
  'component.value',
  // Text
  'value.ofType(Quantity).value.toString()',
  'referenceRange.first().low.value.toString()',
  'referenceRange.first().high.value.toString()',
  'component.value.ofType(SampledData).period.first().toString()',
  'component.value.ofType(SampledData).origin.value.first().toString()',
  `extension('${SCORE_URL}').value.ofType(decimal).toString()`,
  'component.value.ofType(Quantity).value.select(toString())',
  "component.value.ofType(Quantity).value.select('<' & toString() & '>')",
  // Equality
  'component[0].value.ofType(Quantity).value = component[1].value.ofType(Quantity).value',
  'component[0].value.ofType(Quantity).value != component[1].value.ofType(Quantity).value',
  'component[1].value.ofType(Quantity).value = component[2].value.ofType(Quantity).value',
  'component[3].value.ofType(Quantity).value = component[4].value.ofType(Quantity).value',
  'value.ofType(Quantity).value = 80.5',
  '80.5 = value.ofType(Quantity).value',
  'value.ofType(Quantity).value != 80.5',
  'component.value.ofType(Quantity).value = component.value.ofType(Quantity).value',
  'component.value.ofType(Quantity).value.where($this = 0.1)',
  'component.value.ofType(Quantity).value.where($this != 0.1)',
  'component.value.ofType(Quantity).value.where($this = %resource.component[2].value.ofType(Quantity).value)',
  'component.value.ofType(Quantity).value.select($this = 2)',
  // A decimal and an Integer
  'component.value.ofType(integer) = component[3].value.ofType(Quantity).value',
  'component.value.ofType(integer) = component[4].value.ofType(Quantity).value',
  'component.value.ofType(integer).first() < value.ofType(Quantity).value',
  'component.value.ofType(integer).first() in component.value.ofType(Quantity).value',
  'component.value.ofType(Quantity).value contains component.value.ofType(integer).first()',
  'component.value.ofType(integer) | component.value.ofType(Quantity).value',
  // A decimal and a string are never equal
  'component.value.ofType(Quantity).value | component.value.ofType(string)',
  'component.value.ofType(string).first() in component.value.ofType(Quantity).value',
  // Order
  'component[0].value.ofType(Quantity).value > component[1].value.ofType(Quantity).value',
  'component[0].value.ofType(Quantity).value >= component[1].value.ofType(Quantity).value',
  'component[0].value.ofType(Quantity).value < component[1].value.ofType(Quantity).value',
  'component[1].value.ofType(Quantity).value <= component[2].value.ofType(Quantity).value',
  'value.ofType(Quantity).value > 80.5',
  'value.ofType(Quantity).value >= 80.5',
  'referenceRange.first().low.value < referenceRange.first().high.value',
  'component.value.ofType(Quantity).value.where($this > 0.1)',
  // Membership and duplicates
  '0.1 in component.value.ofType(Quantity).value',
  'component.value.ofType(Quantity).value contains 2',
  'component[2].value.ofType(Quantity).value in component.value.ofType(Quantity).value.take(2)',
  'component.value.ofType(Quantity).value.distinct()',
  'component.value.ofType(Quantity).value.distinct().count()',
  'component[3].value.ofType(Quantity).value | component[4].value.ofType(Quantity).value',
  '(component[4].value.ofType(Quantity).value | component[3].value.ofType(Quantity).value).single().toString()',
  'component.value.ofType(Quantity).value.union(value.ofType(Quantity).value)',
  'component.value.ofType(Quantity).value.combine(value.ofType(Quantity).value)',
  // Through the rules that pass a value on
  'iif(true, value.ofType(Quantity).value).toString()',
  "iif(status = 'final', value.ofType(Quantity).value, referenceRange.first().low.value).toString()",
  "defineVariable('v', value.ofType(Quantity).value).select(%v.toString())",
  "defineVariable('v', value.ofType(Quantity).value).select(%v)",
  'component.value.ofType(Quantity).select(value).first().toString()',
  'component.value.ofType(Quantity).value.last().toString()',
  'component.value.ofType(Quantity).value.skip(2).first().toString()',
  'component.value.ofType(Quantity).value.exists($this > 1)',
  'component.value.ofType(Quantity).value.all($this > 0.05)',
  // A native function gets numbers, and what it returns has no text.
  'value.ofType(Quantity).value.given()',
  'status.given(%resource.value.ofType(Quantity).value)',
  'value.ofType(Quantity).value.given(%resource.referenceRange.first().high.value)',
  'value.ofType(Quantity).value.anything()',
  'value.ofType(Quantity).value.half().toString()',
  'value.ofType(Quantity).value.half() < value.ofType(Quantity).value',
  'component.value.ofType(integer).between(%resource.component[1].value.ofType(Quantity).value, %resource.value.ofType(Quantity).value)',
]

/** One column of one class, so an expression that throws does not hide the others. */
function single(
  type: string,
  expression: string,
  kind: 'column' | 'criteria' = 'column'
): (lib: Lib) => { Row: object } {
  return lib => {
    const engine = new lib.FhirPathEngine({
      model: lib.r4Model,
      env: {
        tierUrl: TIER_URL,
        'tier-url': TIER_URL,
        limit: 1,
        wanted: ['official', 'maiden'],
        nothing: undefined,
        none: null,
      },
      functions: {
        // No signature: the result type is unknown.
        anything: { fn: (input: unknown[]) => input },
        // Each declaration answers an empty focus differently, so the one that ran shows.
        describe: {
          overloads: [
            {
              signature: { input: { types: ['System.String'] }, result: { types: ['System.String'] } },
              fn: (input: unknown[]) => [input.length === 0 ? 'no text' : 'text'],
            },
            {
              signature: { input: { types: ['System.Integer'] }, result: { types: ['System.String'] } },
              fn: (input: unknown[]) => [input.length === 0 ? 'no number' : 'number'],
            },
          ],
        },
        whisper: {
          overloads: [
            {
              signature: { input: { types: ['System.String'] }, result: { types: ['System.String'] } },
              fn: (input: unknown[]) => input.map(value => String(value).toLowerCase()),
            },
          ],
        },
        size: { signature: { result: { types: ['System.Integer'] } }, fn: (input: unknown[]) => [input.length] },
        long: { signature: { result: { types: ['System.Long'] } }, fn: () => [1n] },
        mixed: { signature: { result: { types: ['System.String', 'System.Integer'] } }, fn: () => ['a', 1] },
        amount: { signature: { result: { types: ['System.String', 'System.Quantity'] } }, fn: () => [] },
        shout: {
          signature: { input: { types: ['System.String'] }, result: { types: ['System.String'] } },
          fn: (input: unknown[]) => input.map(value => String(value).toUpperCase()),
        },
        between: {
          minArity: 2,
          maxArity: 2,
          signature: { result: { types: ['System.Integer'] } },
          fn: (input: unknown[], low: unknown[], high: unknown[]) =>
            input.filter(value => (value as number) >= (low[0] as number) && (value as number) <= (high[0] as number)),
        },
        // What a native function is given, focus and argument: a decimal arrives as a number.
        given: {
          maxArity: 1,
          fn: (input: unknown[], ...args: unknown[][]) => [...input, ...args.flat()].map(value => typeof value),
        },
        half: {
          signature: { result: { types: ['System.Decimal'] } },
          fn: (input: unknown[]) => input.map(value => (value as number) / 2),
        },
        // A host function may return nested arrays and nulls; the result is flattened as a collection.
        nested: { fn: (input: unknown[]) => [input, [null, ['x', undefined]]] },
        // A result type the model does not define: it has no subtypes to list.
        tagged: { signature: { result: { types: ['Tagged'] } }, fn: () => [{ tag: 'a' }, { tag: 'a' }] },
        // Declared for one resource type: a focus typed as a base type may hold another.
        patientId: {
          signature: { input: { types: ['Patient'] }, result: { types: ['System.String'] } },
          fn: (input: unknown[]) => input.map(resource => (resource as { id?: string }).id),
        },
      },
    })
    const base = engine.defineView(type as 'Patient', {
      env: { official: 'official' },
      vars: type === 'Patient' ? { legal: 'name.where(use = %official).first()', families: 'name.family' } : {},
      callerEnv: { suffix: { type: 'System.String' } },
    }) as unknown as new () => { column(path: string, options?: object): unknown; criteria(test: string): unknown }
    class Row extends base {
      value = kind === 'column' ? this.column(expression, { collection: true }) : this.criteria(expression)
    }
    return { Row }
  }
}

const PATIENT_EXPRESSIONS = [
  // Navigation
  'id',
  'name.given',
  'name.family',
  'Patient.name.family',
  'Patient.id',
  'address.line',
  'address.city',
  'generalPractitioner.reference',
  'managingOrganization.reference',
  'birthDate',
  'meta.lastUpdated',
  'multipleBirth',
  'deceased',
  'telecom.rank',
  // Arithmetic builds a System value, so a System type name selects it and the operand's FHIR type does not
  "(name.family.first() + 'x').ofType(String)",
  "(name.family.first() + 'x').ofType(string)",
  // Literals
  '{}',
  'true',
  "'text'",
  '42',
  '-1',
  '+2',
  '1.5',
  // A decimal that no element holds: a literal, compared as the number it is.
  '%limit < 1.5',
  '1.5 >= %limit',
  '1.5 = 1.5',
  '1.5 != 2.5',
  '1.5 in (1.5 | 2.5)',
  '(1.5 | 2.5 | 1.5).count()',
  '(1.5).combine(1.5).distinct()',
  '(1.5).union(2.5)',
  'multipleBirth.ofType(integer) > 1.5',
  '(1.5).toString()',
  // Subsetting
  'name.first().family',
  'name.last().given',
  'name.given.tail()',
  'name.given.skip(1)',
  'name.given.skip(%limit)',
  'name.given.take(2)',
  'name.given.take(0)',
  'name[0].family',
  'name[1].given',
  'name[7].given',
  'name.first().given.last()',
  // Existence
  'name.exists()',
  'name.empty()',
  'name.count()',
  "name.exists(family = 'Shaw')",
  'name.exists(family.exists() and given.count() > 1)',
  'name.all(given.exists())',
  'name.all(family.exists())',
  // A criteria result is read as a Boolean only until the answer is known: the
  // official name, last here, gives two items, which no Boolean reading accepts.
  'name.tail().combine(name.first()).exists(given)',
  "name.tail().combine(name.first()).all(given.where($this = 'Amy' or $this = 'Valerie'))",
  'name.given.distinct()',
  'name.given.distinct().count()',
  'deceased.exists()',
  'active.not()',
  'name.empty().not()',
  // Filtering and projection
  "name.where(use = 'official').given.first()",
  "name.where(use != 'official').text",
  'name.where(family.exists()).family',
  'name.where($index = 1).use',
  'name.where($index > 0).use',
  'name.select($this.family)',
  "name.given.where($this.startsWith('A'))",
  'name.select(given.first())',
  'name.select(given.count())',
  "name.select(given.join(' '))",
  "name.select(family & ', ' & given.first())",
  'name.select($index)',
  "telecom.where(system = 'email').value.first()",
  'telecom.where(rank > 1).value',
  'telecom.where(rank >= 1).system',
  'telecom.where(rank < 2).value',
  'telecom.where(rank <= 1).value',
  // Equality and membership
  "gender = 'female'",
  "gender != 'male'",
  "'female' = gender",
  'name.given = name.given',
  "name.family = 'Shaw'",
  "name.given != 'Amy'",
  'active = true',
  'name.first() = name.first()',
  'name.first() = name.last()',
  'name.first() != name.last()',
  "gender in ('female' | 'other')",
  "name.given contains 'Amy'",
  "name.use contains 'old'",
  'name.use.where($this in %wanted)',
  "gender < 'male'",
  'multipleBirth.ofType(integer) > 1',
  // Logic
  'active and name.exists()',
  'active and deceased.ofType(boolean)',
  'active or deceased.ofType(boolean)',
  'active xor true',
  'active implies name.empty()',
  'deceased.ofType(boolean) implies active',
  '(active or true) and name.exists()',
  // Combining
  'name.given | name.family',
  'name.given.union(name.family)',
  'name.given.combine(name.family)',
  '(name.text | name.family).first()',
  '(name.text | name.family | name.given).first()',
  '(birthDate | meta.lastUpdated).first()',
  'name.first() | name.last()',
  // Strings
  'name.first().family.lower()',
  'name.first().family.upper()',
  'name.where(text.exists()).first().text.trim()',
  'name.first().family.length()',
  "name.first().family.startsWith('Sh')",
  "name.first().family.endsWith('w')",
  "name.first().family.contains('ha')",
  'name.first().family.substring(1)',
  'name.first().family.substring(1, 2)',
  'name.first().family.substring(9)',
  'name.given.join()',
  "name.given.join(', ')",
  "name.first().family + ', ' + name.first().given.first()",
  "name.first().family & ' ' & name.first().text",
  "gender & ''",
  'active.toString()',
  'gender.toString()',
  'multipleBirth.ofType(integer).toString()',
  'name.count().toString()',
  // Conditionals and variables
  "iif(active, 'yes', 'no')",
  'iif(name.exists(), name.first().family)',
  "iif(gender = 'male', 'm')",
  "name.select(iif(use = 'official', family, text))",
  "defineVariable('first', name.first()).name.given.where($this != %first.family)",
  "name.defineVariable('g', given).select(%g.count())",
  "name.first().defineVariable('f').select(%f.family)",
  // Types
  'multipleBirth.ofType(integer)',
  'multipleBirth.ofType(boolean)',
  'deceased.ofType(boolean)',
  'contained.ofType(Organization).name',
  'contained.ofType(Practitioner).id',
  'name.ofType(HumanName).family',
  'id.ofType(System.String)',
  'extension.url.ofType(uri)',
  'gender.ofType(string)',
  'name.ofType(Address)',
  // Extensions
  `extension('${TIER_URL}').value.ofType(string)`,
  'extension(%tierUrl).value.ofType(string)',
  'extension(%tierUrl).value.ofType(integer)',
  "extension('http://example.org/none').exists()",
  // The checker does not count what a URL selects: one item here, two below.
  `extension('${TIER_URL}').url.lower()`,
  `extension('${TAG_URL}').value.ofType(code)`,
  `extension('${TAG_URL}').url`,
  // A host function with a declared input type, on a focus that can hold nothing else.
  'extension.first().value.ofType(string).shout()',
  'patientId()',
  'extension.url',
  'extension.value',
  // Environment
  '%context.id',
  '%resource.gender',
  '%rootResource.id',
  '%sct',
  '%loinc',
  '%ucum',
  '%`vs-administrative-gender`',
  '%`ext-patient-birthPlace`',
  '%rowIndex',
  '%rowTotal',
  '%tierUrl',
  '%official',
  '%legal.family',
  '%families',
  '%suffix',
  'name.where(use = %official).first().family & %suffix',
  // Host functions
  'name.family.shout()',
  'telecom.rank.between(2, 3)',
  'name.given.nested()',
  'gender.nested().count()',
  'gender.anything().count()',
  'name.given(birthDate)',
  'tagged().count()',
  'tagged().first()',
  // A host function with two declarations: the focus type selects one, and an empty focus the first.
  'gender.describe()',
  'multipleBirth.ofType(integer).describe()',
  // A list of one overload
  'name.first().family.whisper()',
  // An empty focus
  '{}.given',
  '{}.ofType(string)',
  '{}.value.ofType(string)',
  "{} & 'a'",
  '{}.lower()',
  '{}.join()',
  '{}.length()',
  "{}.startsWith('a')",
  '{}.substring(1)',
  '{}.union(gender)',
  'extension({}).value.ofType(string)',
  // One item that is not a Boolean reads as true
  '%rowIndex.not()',
  "'x' and true",
  "name.where('abc').count()",
  'name.where(%rowIndex).count()',
  'name.exists(%limit)',
  // Complex values that are equal but not the same object
  'address.distinct().count()',
  'address[0] = address[1]',
  'address[0] = address[2]',
  'address[0] != address[2]',
  'address[1] in address',
  'address[2] in address.take(2)',
  '(address | address).count()',
  'address.line.distinct()',
  'address[0].line = address[1].line',
  'name.given = name.family',
  'name.union(name).count()',
  // An index and a count are any Integer, and may be empty
  'name[telecom.count()].given',
  'name[{}]',
  'name[%rowIndex].given[1]',
  'name.skip({})',
  'name.take({})',
  // An operand that is always empty
  '{} < 1',
  "{} + 'a'",
  "'a' + {}",
  '{} = 1',
  "{} in ('a' | 'b')",
  'name.given contains {}',
  // Values of several types that are all compared by their JSON
  "mixed() = 'a'",
  "mixed() | 'a' | 1",
  'mixed().distinct()',
  'mixed().combine(address).distinct().count()',
  'address contains 1',
  // A native function gets a Long as it is and a computed Quantity as a row holds it
  'long().size()',
  'long().given()',
  'gender.given(long())',
  'amount().size()',
  "'5 \\'kg\\''.toQuantity().anything()",
  "'5 \\'kg\\''.toQuantity('g').anything()",
  "gender.given('5'.toQuantity())",
  // More operators
  '-(1)',
  "'a' != 'b'",
  '1 != 1',
  'name.exists() and telecom.exists()',
  'name.exists() or telecom.exists()',
  'telecom.rank.first() <= 1',
  'telecom.rank.first() >= 2',
  'name.take(-1).count()',
  'name.skip(-1).count()',
  'deceased.ofType(Patient)',
  'name.first().iif(true, 1)',
  // A variable bound before a step that does not read the items
  "name.defineVariable('n').ofType(Address).combine(%n.family)",
  "name.defineVariable('n').$this.select(%n.family)",
  "name.select(defineVariable('n').$index.combine(%n.family))",
  "name.select(defineVariable('u', use).select(%u))",
  '%nothing',
  '%none',
  'extension(%`tier-url`).value.ofType(string)',
]

const OBSERVATION_EXPRESSIONS = [
  'value',
  'value.ofType(Quantity)',
  'value.ofType(Quantity).unit',
  'value.ofType(Quantity).value',
  'value.ofType(Quantity).value.toString()',
  'value.ofType(Quantity).value > 80',
  'value.ofType(Quantity).value <= component.value.ofType(Quantity).value.first()',
  'value.ofType(Quantity).value = 80.5',
  'component.where(value.ofType(Quantity).value >= 120).code.coding.code',
  'component.value.ofType(Quantity).value.first() in (80 | 120)',
  'referenceRange.low',
  'referenceRange.high.value',
  '(referenceRange.low | referenceRange.high).first()',
  'value.ofType(string)',
  'value.ofType(CodeableConcept).text',
  'effective',
  'effective.ofType(dateTime)',
  'effective.ofType(Period).start',
  '(effective.ofType(dateTime) | effective.ofType(Period).start | issued).first()',
  'issued',
  'value.exists()',
  'component.value.ofType(Quantity).value',
  "component.where(code.coding.code = '8480-6').value.ofType(Quantity).value",
  'component.where(value.ofType(string).exists()).code.text',
  'component.select(code.coding.first().code | code.text)',
  'component.value',
  'code.coding.where(system = %loinc).code',
  'interpretation.text | interpretation.coding.code',
  'interpretation.where(coding.exists())',
  "status in ('final' | 'amended')",
  'subject.reference',
  'extension.value.ofType(string) | component.value.ofType(string)',
  'value.ofType(Patient)',
]

describe('precompiled columns give the engine result', () => {
  const options = { env: { suffix: 'Jr.' } }

  it.each(PATIENT_EXPRESSIONS)('Patient: %s', expression => {
    const { engine, precompiled } = both(single('Patient', expression))
    expect(outcome(precompiled.Row, patients, options)).toEqual(outcome(engine.Row, patients, options))
  })

  it.each(OBSERVATION_EXPRESSIONS)('Observation: %s', expression => {
    const { engine, precompiled } = both(single('Observation', expression))
    expect(outcome(precompiled.Row, observations)).toEqual(outcome(engine.Row, observations))
  })

  describe.each([
    ['JSON.parse', MEASURED, JSON.parse],
    ['parseFhirJson', MEASURED, parseFhirJson],
    ['JSON.parse, at the edges of a double', EXTREME, JSON.parse],
    ['parseFhirJson, at the edges of a double', EXTREME, parseFhirJson],
  ] as const)('a decimal read by %s', (_name, text, read) => {
    it.each(DECIMAL_EXPRESSIONS)('%s', expression => {
      const { engine, precompiled } = both(single('Observation', expression))
      const input = read(text) as unknown
      expect(outcome(precompiled.Row, input)).toEqual(outcome(engine.Row, input))
    })
  })

  describe('a primitive with only its `_name` sibling, such as a data-absent-reason', () => {
    const unknown = { extension: [{ url: 'http://example.org/reason', valueCode: 'unknown' }] }
    const absent = {
      resourceType: 'Patient',
      _active: unknown,
      _gender: unknown,
      _birthDate: { id: 'b' },
      _multipleBirthInteger: unknown,
      name: [{ _family: unknown, given: [null, 'Amy', null], _given: [unknown, null, null, { id: 'g' }] }],
    }
    const read = (expression: string): unknown[] => {
      const { engine, precompiled } = both(single('Patient', expression))
      const rows = [outcome(precompiled.Row, absent), outcome(engine.Row, absent)]
      return rows.map(row => (row as { value: unknown }).value)
    }

    it.each<[string, unknown[]]>([
      // It is an item, with no value for a row.
      ['birthDate', []],
      ['birthDate.exists()', [true]],
      ["iif(gender.exists(), 'known', 'missing')", ['known']],
      ['name.given.count()', [3]],
      ['name.given', ['Amy']],
      ['name.given.first()', []],
      ['name.given.distinct().count()', [3]],
      ['name.where(family.exists()).count()', [1]],
      ['multipleBirth.exists()', [true]],
      ['multipleBirth.ofType(boolean).exists()', [false]],
      // It equals another by its id and extensions, and no value.
      ['gender = gender', [true]],
      ['gender = name.first().family', [true]],
      ['birthDate.toString() = gender', []],
      ["gender = 'male'", [false]],
      ["gender != 'male'", [true]],
      ["gender in ('male' | 'female')", [false]],
      // It reads as empty where a function needs a value.
      ['gender.upper()', []],
      ["gender & 'x'", ['x']],
      ["name.given.join('-')", ['Amy']],
      ['multipleBirth.ofType(integer) > 1', []],
      ["'abc'.substring(multipleBirth.ofType(integer))", []],
      ['birthDate.toString()', []],
      ['gender.convertsToQuantity()', [false]],
      // Any item but a Boolean is true where a Boolean is expected.
      ['active and true', []],
      ['active or true', [true]],
      ['gender and true', [true]],
      ['active.not()', []],
      ['gender.not()', [false]],
      // A native function receives values only.
      ['gender.size()', [0]],
    ])('%s', (expression, expected) => {
      expect(read(expression)).toEqual([expected, expected])
    })
  })

  it('the text of an integer is not kept beside a decimal of the same choice', () => {
    const { engine, precompiled } = both(lib => {
      class Row extends lib.r4.defineView('ValueSet') {
        value = this.column('expansion.parameter.value.select(toString())', { collection: true })
      }
      return { Row }
    })
    const input = parseFhirJson(
      '{ "resourceType": "ValueSet", "expansion": { "parameter": [{ "valueInteger": 5.0 }, { "valueDecimal": 5.0 }] } }'
    )
    expect(outcome(engine.Row, input)).toEqual({ value: ['5', '5.0'] })
    expect(outcome(precompiled.Row, input)).toEqual(outcome(engine.Row, input))
  })

  it.each(['quality.roc.precision', 'quality.roc.precision.select(toString())', 'quality.roc.precision.distinct()'])(
    'a decimal element that repeats: %s',
    expression => {
      const { engine, precompiled } = both(single('MolecularSequence', expression))
      for (const read of [JSON.parse, parseFhirJson]) {
        const input = read(SEQUENCE) as unknown
        expect(outcome(precompiled.Row, input)).toEqual(outcome(engine.Row, input))
      }
    }
  )

  // The documented difference: the engine reads the kept text of a number that an array holds
  // directly, where the array is an env value or what a native host function returns.
  it('reads a number that an env or host function array holds as the JavaScript number', () => {
    const { engine, precompiled } = both(lib => {
      const fp = new lib.FhirPathEngine({
        model: lib.r4Model,
        env: { limits: parseFhirJson('[1.50]') as number[] },
        functions: {
          doses: {
            signature: { result: { types: ['System.Decimal'] } },
            fn: () => parseFhirJson('[2.50]') as number[],
          },
        },
      })
      class Row extends fp.defineView('Patient', { callerEnv: { places: { type: 'Location', collection: true } } }) {
        limit = this.column('%limits.first().toString()')
        dose = this.column('doses().first().toString()')
        // A number inside an object of the array has a holder, so both sides read its text.
        inside = this.column('%places.position.latitude.first().toString()')
      }
      return { Row }
    })
    const places = parseFhirJson('[{ "resourceType": "Location", "position": { "latitude": 3.50 } }]') as object[]
    const options = { env: { places } }
    expect(outcome(engine.Row, amy, options)).toEqual({ limit: '1.50', dose: '2.50', inside: '3.50' })
    expect(outcome(precompiled.Row, amy, options)).toEqual({ limit: '1.5', dose: '2.5', inside: '3.50' })
  })

  // The documented difference: the engine reads such a contained item as untyped JSON.
  it.each([
    ['contained.id', ['p', 'x'], ['p', 'x']],
    ['contained.ofType(Resource).id', ['p', 'x'], ['p']],
    ['contained.Resource.id', ['p', 'x'], ['p']],
    ['contained.meta.ofType(Meta).versionId', ['1', '2'], ['1']],
    ['contained.meta.extension.value', ['a', 'b'], ['a']],
  ])('reads a contained item of no type the model defines as a Resource: %s', (expression, compiled, interpreted) => {
    const { engine, precompiled } = both(single('Patient', expression))
    const meta = (versionId: string, valueString: string) => ({ versionId, extension: [{ url: 'urn:x', valueString }] })
    const known = { resourceType: 'Patient', id: 'p', meta: meta('1', 'a') }
    for (const untyped of [{}, { resourceType: 'Citation' }]) {
      const patient = { resourceType: 'Patient', contained: [known, { ...untyped, id: 'x', meta: meta('2', 'b') }] }
      expect(outcome(precompiled.Row, patient)).toEqual({ value: compiled })
      expect(outcome(engine.Row, patient)).toEqual({ value: interpreted })
    }
  })

  // The documented difference: the engine gives a decimal that no double holds no type.
  it.each([
    ['value.ofType(Quantity).value', { value: [Infinity] }, { value: [Infinity] }],
    ['value.ofType(Quantity).value.toString()', { value: ['Infinity'] }, { value: [] }],
    ['value.ofType(Quantity).value = value.ofType(Quantity).value', { value: [true] }, { value: [false] }],
  ])('reads a decimal that overflows a double as Infinity: %s', (expression, compiled, interpreted) => {
    const { engine, precompiled } = both(single('Observation', expression))
    for (const read of [JSON.parse, parseFhirJson]) {
      expect(outcome(precompiled.Row, read(OVERFLOW))).toEqual(compiled)
      expect(outcome(engine.Row, read(OVERFLOW))).toEqual(interpreted)
    }
  })

  // The text is what differs between the two readings, so these results show it was read.
  it.each([
    ['value.ofType(Quantity).value', [80.5], [80.5]],
    ['value.ofType(Quantity).value.toString()', ['80.5'], ['80.50']],
    ['referenceRange.first().low.value.toString()', ['50'], ['50']],
    ['referenceRange.first().high.value.toString()', ['90'], ['90.0']],
    ['component.value.ofType(Quantity).value.distinct().count()', [2], [3]],
    ['component[0].value.ofType(Quantity).value = component[1].value.ofType(Quantity).value', [true], [false]],
    ['component[0].value.ofType(Quantity).value > component[1].value.ofType(Quantity).value', [false], [true]],
    ['component[1].value.ofType(Quantity).value = component[2].value.ofType(Quantity).value', [true], [true]],
    [
      'value.ofType(Quantity).value.given(%resource.referenceRange.first().low.value)',
      ['number', 'number'],
      ['number', 'number'],
    ],
  ])('a decimal as parseFhirJson() kept it: %s', (expression, parsed, kept) => {
    const { precompiled } = both(single('Observation', expression))
    expect(outcome(precompiled.Row, JSON.parse(MEASURED))).toEqual({ value: parsed })
    expect(outcome(precompiled.Row, parseFhirJson(MEASURED))).toEqual({ value: kept })
  })

  // A primitive's id and extension are child elements, in its `_field` sibling: both sides compare them.
  it.each([
    ['address[0] = address[1]', [false]],
    ['address[0] = address[2]', [true]],
    ['address[1] in address.take(1)', [false]],
    ['address[2] in address.take(1)', [true]],
    ['address.distinct().count()', [2]],
    ['(address[0] | address[1]).count()', [2]],
  ])('complex values differ by the extension of a primitive: %s', (expression, expected) => {
    const patient = {
      resourceType: 'Patient',
      address: [
        { city: 'Recife', line: ['1 Main St', 'Apt 2'] },
        {
          city: 'Recife',
          line: ['1 Main St', 'Apt 2'],
          _line: [null, { extension: [{ url: TAG_URL, valueCode: 'x' }] }],
        },
        { city: 'Recife', line: ['1 Main St', 'Apt 2'], _line: [null, null] },
      ],
    }
    const { engine, precompiled } = both(single('Patient', expression))
    expect(outcome(engine.Row, patient)).toEqual({ value: expected })
    expect(outcome(precompiled.Row, patient)).toEqual({ value: expected })
  })

  it.each([
    'active',
    'name.exists()',
    "name.where(use = 'official').exists()",
    'deceased.ofType(boolean)',
    "gender = 'female' and active",
    'name.given',
    'id',
  ])('criteria: %s', expression => {
    const { engine, precompiled } = both(single('Patient', expression, 'criteria'))
    for (const patient of patients) {
      expect(outcome(precompiled.Row, patient)).toEqual(outcome(engine.Row, patient))
    }
  })

  // Each of these throws on the first patient: the checker cannot count what a
  // host function returns. Both sides throw the same error class and message.
  it.each([
    'name.single().family',
    // The types prove these results without the items, and single() still runs.
    'name.family.single().ofType(integer)',
    'name.family.single().ofType(integer).exists()',
    'name.family.single().ofType(integer).id',
    'name.single().ofType(Address).city',
    'name.single().period.ofType(string)',
    'extension.single().value.ofType(Patient)',
    'name.family.single().$this',
    'name.select(given.single().$index)',
    // A filter after single() reads its items, or drops them all.
    'name.single().where(false)',
    'name.single().where(false).ofType(Address)',
    'name.single().first()',
    'name.single().first().ofType(Address)',
    'name.single().take(0)',
    'name.where(given).family',
    'name.given.take(telecom.rank)',
    'name.family.shout().lower()',
    'name.family.shout().length()',
    "name.family.shout().startsWith('S')",
    'name.first().family.startsWith(name.family.shout())',
    'name.family.shout().substring(1)',
    'name.first().family.substring(telecom.rank.between(1, 2))',
    'name.family.shout() in name.family',
    // Both operands throw, and the left one runs first.
    "name.single().family contains name.iif(true, 'Shaw')",
    "name.iif(true, 'Shaw') in name.single().family",
    "name.family.shout() < 'B'",
    'name.family.shout() and true',
    'name.family.shout().not()',
    "name.family.shout() + 'x'",
    "name.family.shout() & 'x'",
    'name.given.join(name.family.shout())',
    'name.given.skip(telecom.rank.between(1, 2))',
    'name.iif(true, 1)',
    'name.family.shout().toString()',
    'extension(name.family.shout()).url',
    // A URL that selects two items, read by a function that takes one.
    `extension('${TAG_URL}').url.lower()`,
    // The criteria runs on every item: the official name, last here, throws
    // although an earlier name already gave the answer.
    "name.tail().combine(name.first()).exists(given.single() = 'Ames')",
    "name.tail().combine(name.first()).all(given.single() = 'Zed')",
    // Each result is read before the next item runs, so the first name's two
    // items are refused before single() refuses the next name.
    "name.exists(iif(use = 'official', given, %resource.name.single().given))",
    "name.all(iif(use = 'official', given, %resource.name.single().given))",
    'name.family.shout().toQuantity()',
    'name.family.shout().convertsToQuantity()',
  ])('error: %s', expression => {
    const { engine, precompiled } = both(single('Patient', expression))
    const expected = outcome(engine.Row, amy) as { name: string; message: string }
    expect(expected.message).toBeDefined()
    expect(outcome(precompiled.Row, amy)).toEqual(expected)
  })
})

/** The first refusal the compiler gives for one column. */
function refusal(type: string, expression: string): string | undefined {
  const { Row } = single(type, expression)(ENGINE)
  return new DtoCompiler().compile(Row as DtoClass).unsupported[0]?.reason
}

// Types write different elements under one JSON key: `effectivePeriod` is an
// element of Library and a type of an Observation's `effective`. So a build
// reads an element from one type, which each narrowed expression here selects.
// A type covers those derived from it: ofType(Quantity) also keeps an Age.
describe('an element read from a value of more than one type', () => {
  const quantity = { value: 80.5, unit: 'kg' }
  const subjects: Record<string, object> = {
    Patient: {
      name: [{ family: 'Ames', period: { start: '2020-01-01' } }],
      telecom: [{ value: '555-0100', period: { start: '2021-01-01' } }],
      contained: [
        { resourceType: 'Patient', name: [{ family: 'Zed' }] },
        { resourceType: 'Location', name: 'Ward' },
        { resourceType: 'Organization', name: 'Clinic' },
      ],
    },
    Account: {
      subject: [{ reference: 'Patient/1' }],
      contained: [{ resourceType: 'ActivityDefinition', subjectReference: { reference: 'Group/2' } }],
    },
    Library: {
      effectivePeriod: { start: '2026-01-05' },
      contained: [{ resourceType: 'Observation', effectivePeriod: { start: '2026-02-05' } }],
    },
    Observation: {
      valueQuantity: quantity,
      extension: [{ url: 'urn:x', valueAttachment: { title: 'Scan' } }],
      component: [{ valueString: 'sitting' }],
    },
  }
  it.each([
    ['Observation', 'unit', 'value.unit', 'value.ofType(Quantity).unit'],
    ['Observation', 'value', 'value.value', 'value.ofType(Quantity).value'],
    ['Observation', 'unit', 'value.first().unit', 'value.ofType(Quantity).first().unit'],
    // ofType() does not compile on this mix, so each side reads its own element.
    ['Observation', 'value', 'extension.combine(component).value', 'extension.value.combine(component.value)'],
    ['Patient', 'period', 'name.combine(telecom).period', 'name.period.combine(telecom.period)'],
    [
      'Observation',
      'value',
      'extension.combine(component).value.ofType(Attachment)',
      'extension.value.ofType(Attachment).combine(component.value.ofType(string))',
    ],
    [
      'Observation',
      'value',
      'value.ofType(Quantity).toQuantity().combine(extension).value',
      'value.ofType(Quantity).toQuantity().value',
    ],
    ['Patient', 'name', '$this.combine(contained).name', '$this.combine(contained).ofType(Patient).name'],
    [
      'Account',
      'subject',
      '$this.combine(contained).subject',
      'subject.combine(contained.ofType(ActivityDefinition).subject)',
    ],
    [
      'Library',
      'effectivePeriod',
      '$this.combine(contained).effectivePeriod',
      '$this.combine(contained).ofType(Library).effectivePeriod',
    ],
  ])('%s: %s in %s; %s compiles', (type, element, mixed, narrowed) => {
    expect(refusal(type, mixed)).toBe(
      `the compiler does not translate '${element}' read from a value of more than one type; ` +
        'read it from one type at a time, as value.ofType(Quantity).unit or name.period.combine(telecom.period) does'
    )
    const { engine, precompiled } = both(single(type, narrowed))
    const subject = { resourceType: type, ...subjects[type] }
    const expected = outcome(engine.Row, subject) as { value: unknown[] }
    expect(expected.value.length).toBeGreaterThan(0)
    expect(outcome(precompiled.Row, subject)).toEqual(expected)
  })
})

describe('an element read from a type and the types derived from it', () => {
  const kg = { value: 80.5, unit: 'kg' }
  const extension = [
    { url: 'urn:x', valueAge: { value: 40, unit: 'a' } },
    { url: 'urn:x', valueQuantity: kg },
  ]
  const contained = [{ resourceType: 'Location', id: 'ward', name: 'Ward' }]
  it.each([
    ['Observation', 'extension.value.ofType(Quantity).unit', ['a', 'kg']],
    ['Observation', 'extension.value.ofType(Quantity).value', [40, 80.5]],
    ['Task', 'input.value.ofType(Quantity).unit', ['kg']],
    ['Patient', '$this.combine(contained).id', ['root', 'ward']],
    ['Patient', 'contained.combine($this).ofType(Resource).id', ['ward', 'root']],
    ['Patient', '$this.combine(contained).Resource.id', ['root', 'ward']],
  ])('%s: %s', (type, expression, value) => {
    const { engine, precompiled } = both(single(type, expression))
    const subject = { resourceType: type, id: 'root', extension, contained, input: [{ valueQuantity: kg }] }
    expect(outcome(engine.Row, subject)).toEqual({ value })
    expect(outcome(precompiled.Row, subject)).toEqual({ value })
  })

  // R4 has a Quantity of its own, which a System.Quantity does not derive from.
  it.each([
    'value.ofType(Quantity).toQuantity().combine(value.ofType(Quantity)).value',
    'value.ofType(Quantity).combine(value.ofType(Quantity).toQuantity()).value',
  ])('refuses a computed quantity joined with an element: %s', expression => {
    expect(refusal('Observation', expression)).toMatch(/'value' read from a value of more than one type;/)
  })
})

describe('expressions the compiler refuses', () => {
  it.each([
    ['birthDate < @2000-01-01', /date literal/],
    ['birthDate = meta.lastUpdated', /'=' between/],
    ['birthDate | meta.lastUpdated', /unless first\(\) reads it/],
    ['(birthDate | meta.lastUpdated).ofType(string)', /unless first\(\) reads it/],
    ['telecom.rank.first() + 1', /'\+' between/],
    ['name.count() * 2', /'\*' between/],
    ['active is boolean', /type operator/],
    ['multipleBirth as integer', /type operator/],
    ["name.given.first().matches('A.*')", /translate matches\(\)$/],
    ['today()', /translate today\(\)$/],
    ['name[anything()]', /indexer with an index that is values of mixed or unknown type/],
    ['-telecom.rank.first()', /unary '-'/],
    ['12345678901234567890', /number literal/],
    ['1.50', /number literal/],
    ['3000000000', /number literal/],
    ['-(-5)', /number literal --5/],
    ['-(0)', /number literal -0/],
    ['name.given.combine(name.family, true)', /combine\(\) with preserveOrder/],
    ["1 'kg'", /quantity literal/],
    ['gender.extension', /'extension' read from a primitive$/],
    ['birthDate.value', /'value' read from a primitive$/],
    ['name.combine(telecom).ofType(ContactPoint).value', /ofType\(ContactPoint\) after a step that mixes its types$/],
    ["gender.extension('http://example.org')", /extension\(\) on a primitive$/],
    ["anything().extension('http://example.org')", /extension\(\) on a value whose type is unknown$/],
    ['$total', /\$total here/],
    ['name.select($total)', /\$total here/],
    ['contained.ofType(DomainResource)', /only the data can tell apart/],
    ['contained.where(Patient.active)', /the type name 'Patient' on a focus that is not always that type/],
    ['telecom.rank.distinct().count() > 1 and birthDate.distinct().exists()', /distinct\(\) on/],
    // The engine checks a host function's input type against the items, which only the data holds.
    [
      'extension.first().value.shout()',
      /'shout\(\)' on a focus that may hold a type other than System\.String; narrow it with ofType\(\)/,
    ],
    ['anything().describe()', /'describe\(\)' on a focus that does not select one of its declarations/],
    ['anything().shout()', /'shout\(\)' on a focus that may hold a type other than System\.String/],
    ['contained.patientId()', /'patientId\(\)' on a focus that may hold a type other than Patient/],
    ["defineVariable(gender, 'x')", /defineVariable\(\) with a name that is not a string literal/],
    ["Patient { id: 'x' }", /instance selector/],
    ['multipleBirth.ofType(integer).toString() + birthDate.count().toString() + (1 + 1).toString()', /'\+' between/],
    ['anything().name', /'name' read from a value whose type is unknown/],
    ['anything().ofType(Patient)', /ofType\(\) on a value whose type is unknown/],
    ['name.take(anything())', /take\(\) with an argument that is values of mixed or unknown type/],
    ['gender.startsWith(anything())', /startsWith\(\) with an argument that is values of mixed or unknown type/],
    ['gender.substring(anything())', /substring\(\) with an argument that is values of mixed or unknown type/],
    ["mixed() < 'a'", /'<' between values of mixed or unknown type and String values/],
    ['{} < birthDate', /'<' between an empty collection and Temporal values/],
    // A count or a position is an Integer: the engine throws on a decimal, whatever its value.
    ['name.take(extension.first().value.ofType(decimal))', /take\(\) with an argument that is Decimal values/],
    ['name.skip(extension.first().value.ofType(decimal))', /skip\(\) with an argument that is Decimal values/],
    [
      'gender.substring(extension.first().value.ofType(decimal))',
      /substring\(\) with an argument that is Decimal values/,
    ],
    [
      'gender.substring(0, extension.first().value.ofType(decimal))',
      /substring\(\) with an argument that is Decimal values/,
    ],
    ['birthDate < birthDate', /'<' between Temporal values and Temporal values/],
    ['birthDate in birthDate', /'in' between Temporal values and Temporal values/],
    ['gender.union(birthDate)', /union\(\) with an argument that is Temporal values/],
    ['birthDate.union(gender)', /union\(\) on Temporal values/],
    ['long() = 1', /'=' between values of mixed or unknown type and Integer values/],
    ["anything() & 'x'", /'&' between values of mixed or unknown type and String values/],
    ['anything().value.ofType(string)', /'value' read from a value whose type is unknown/],
    ['mixed().ofType(String)', /ofType\(String\) after a step that mixes its types/],
    // A System type has no subtypes: the model's Quantity specializations are not System.Quantity's.
    ['amount().ofType(System.Quantity)', /ofType\(System\.Quantity\) after a step that mixes its types/],
    ["gender.replace('a', 'b')", /translate replace\(\)$/],
  ])('%s', (expression, reason) => {
    expect(refusal('Patient', expression)).toMatch(reason)
  })

  it('ofType() of a resource on a focus that may hold an element with its own resourceType', () => {
    // An ExampleScenario's instance has an element named `resourceType`.
    expect(refusal('ExampleScenario', '(instance | contained).ofType(Patient).id')).toMatch(
      /ofType\(Patient\) on a focus only the data can tell apart$/
    )
  })

  // The engine compares Quantity and its specializations as quantities: units
  // convert, and a comparator throws. Compared as JSON they would differ.
  it.each([
    ['Condition', 'onset.ofType(Age) = abatement.ofType(Age)', /'=' between Quantity values and Quantity values/],
    ['Condition', 'onset.ofType(Quantity) != abatement.ofType(Quantity)', /'!=' between Quantity values/],
    ['Condition', 'onset.ofType(Age) in abatement.ofType(Age)', /'in' between Quantity values and Quantity values/],
    ['Condition', 'onset.ofType(Age).union(abatement.ofType(Age))', /union\(\) on Quantity values/],
    ['Condition', '(onset.ofType(Age) | abatement.ofType(Age)).count()', /'\|' between Quantity values/],
    ['Encounter', 'length.distinct()', /distinct\(\) on Quantity values/],
    ['Observation', 'referenceRange.low.distinct()', /distinct\(\) on Quantity values/],
    ['Observation', 'referenceRange.low.first() = referenceRange.high.first()', /'=' between Quantity values/],
  ])('a Quantity specialization: %s %s', (type, expression, reason) => {
    expect(refusal(type, expression)).toMatch(reason)
  })

  // A static type stands for its subtypes: a column of a DTO rooted at Element
  // is called on strings, dates, decimals, and Quantities, and one rooted at
  // string on a code. What reads how a value is held in JSON is refused there.
  it.each([
    [
      'Element',
      "extension('http://example.org/a').value.ofType(code)",
      /extension\(\) on a value that may be a primitive$/,
    ],
    ['Element', 'extension.url', /'extension' read from a value that may be a primitive$/],
    ['Element', 'id', /'id' read from a value that may be a primitive$/],
    ['Element', '$this.first() = $this.last()', /'=' between values of mixed or unknown type/],
    ['Element', '$this in $this', /'in' between values of mixed or unknown type/],
    ['Element', '$this.distinct().count()', /distinct\(\) on values of mixed or unknown type$/],
    ['Element', '($this | $this).count()', /'\|' between values of mixed or unknown type/],
    ['Element', '$this.toString()', /toString\(\) on values of mixed or unknown type$/],
    ['Element', '$this.ofType(Quantity)', /ofType\(Quantity\) on a focus only the data can tell apart$/],
    ['Element', '$this.ofType(decimal)', /ofType\(decimal\) on a focus only the data can tell apart$/],
    // `ofType(string)` does not keep a code: for a name the System types share, the match is exact.
    ['string', '$this.ofType(string)', /ofType\(string\) on a focus only the data can tell apart$/],
    ['integer', '$this.ofType(integer)', /ofType\(integer\) on a focus only the data can tell apart$/],
  ])('a DTO rooted at a type with subtypes: %s %s', (type, expression, reason) => {
    const engine = new FhirPathEngine({ model: r4Model })
    const base = engine.defineDto(type as 'Element') as unknown as new () => { column(path: string): unknown }
    class Dto extends base {
      value = this.column(expression)
    }
    const dto: object = Dto
    expect(new DtoCompiler().compile(dto as DtoClass).unsupported.map(entry => entry.reason)).toEqual([
      expect.stringMatching(reason),
    ])
  })

  // The engine reads the item's own type, which the data gives: these are the answers a build would lose.
  it('a DTO rooted at a type with subtypes: what the engine answers from the data', () => {
    const absent = 'http://hl7.org/fhir/StructureDefinition/data-absent-reason'
    const engine = new FhirPathEngine({ model: r4Model })
    class ElementDto extends engine.defineDto('Element') {
      absentReason = this.column(`extension('${absent}').value.ofType(code)`)
    }
    class StringDto extends engine.defineDto('string') {
      asString = this.column('$this.ofType(string)')
    }
    class Row extends engine.register(ElementDto, StringDto).defineView('Patient') {
      birthDateAbsent = this.column('birthDate.absentReason()')
      gender = this.column('gender.asString()')
      family = this.column('name.first().family.asString()')
    }
    const patient = {
      resourceType: 'Patient',
      gender: 'female',
      birthDate: '1970',
      _birthDate: { extension: [{ url: absent, valueCode: 'masked' }] },
      name: [{ family: 'Doe' }],
    }
    expect(outcome(Row, patient)).toEqual({ birthDateAbsent: 'masked', gender: undefined, family: 'Doe' })
  })

  // The compiler refuses on the check `analyzeDto` runs (`checkDtoExpression`), so the refusal repeats what it reports.
  it.each(['%unbound', 'name.nope', "extension('http://example.org/a').valueString"])(
    'an error the checker reports: %s',
    expression => {
      const { Row } = single('Patient', expression)(ENGINE)
      const error = analyzeDto(Row as DtoClass).find(found => found.severity === 'error')
      expect(error).toBeDefined()
      expect(new DtoCompiler().compile(Row as DtoClass).unsupported[0]?.reason).toBe(
        `the checker reports: ${error?.message}`
      )
    }
  )

  it('a declared column type the checker reports as contradicted', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class Row extends engine.defineView('Patient') {
      flag = this.column('gender', { type: 'boolean' })
    }
    const error = analyzeDto(Row).find(found => found.severity === 'error')
    expect(error?.code).toBe('column-type')
    expect(new DtoCompiler().compile(Row).unsupported.map(found => found.reason)).toEqual([
      `the checker reports: ${error?.message}`,
    ])
  })

  it('names the class, the member, and the expression', () => {
    const { Row } = single('Patient', 'today()')(ENGINE)
    expect(new DtoCompiler().compile(Row as DtoClass)).toEqual({
      compiled: undefined,
      unsupported: [
        {
          dto: 'Row',
          member: 'value',
          expression: 'today()',
          reason: 'the compiler does not translate today()',
          span: expect.objectContaining({ start: 0 }),
        },
      ],
    })
  })
})

/** The shape of an application's DTO package: datatype DTOs registered on an engine, views with a base. */
function library(lib: Lib) {
  const engine = new lib.FhirPathEngine({
    model: lib.r4Model,
    env: { loincSystem: 'http://loinc.org' },
    functions: {
      codingIn: {
        minArity: 1,
        maxArity: 1,
        signature: {
          input: { types: ['CodeableConcept'] },
          args: ['String'],
          result: { types: ['Coding'], single: false },
        },
        fn: (input: unknown[], system: unknown[]) =>
          (input as { coding?: { system?: string }[] }[]).flatMap(concept =>
            (concept.coding ?? []).filter(coding => coding.system === system[0])
          ),
      },
    },
  })
  class ConceptDto extends engine.defineDto('CodeableConcept') {
    label = this.column('(text | coding.display.first() | coding.code.first()).first()')
    hasLabel = this.criteria('label().exists()')
  }
  class CodingDto extends engine.defineDto('Coding') {
    codingLabel = this.column('(display | code).first()')
  }
  class QuantityDto extends engine.defineDto('Quantity') {
    amount = this.column('value.toString()')
    text = this.column("amount() & ' ' & (unit | code).first()")
  }
  const fp = engine.register(ConceptDto, CodingDto, QuantityDto)
  class ResourceRow extends fp.defineView('Resource') {
    id = this.column('id', { required: true })
    updated = this.column('meta.lastUpdated', { as: 'Date' })
  }
  class ObservationRow extends fp.defineView('Observation', {
    base: ResourceRow,
    env: { weightCode: '29463-7' },
    vars: { loincCode: 'code.codingIn(%loincSystem).code', quantity: 'value.ofType(Quantity)' },
    callerEnv: { patient: { type: 'Patient' } },
  }) {
    name = this.column('code.label()')
    codingName = this.column('code.coding.codingLabel()', { collection: true })
    firstInterpretation = this.column('interpretation.coding.first().codingLabel()', { default: 'none' })
    named = this.criteria('code.hasLabel()')
    isWeight = this.criteria('%loincCode = %weightCode')
    reading = this.column('%quantity.text()')
    status = this.column('status', { enum: ['final', 'preliminary'] })
    statusLabel = this.column('status', { choices: { final: 'Final', preliminary: 'Draft' } })
    parts = this.column('component.value.ofType(Quantity).text()', { collection: true })
    patientName = this.column('%patient.name.first().family')
    position = this.column('%rowIndex')
    category = this.column('category.text')
    isFirst = this.criteria('%rowIndex = 0')
    hasMore = this.criteria('%rowIndex < %rowTotal and %rowTotal > 1')

    get summary(): string {
      return `${this.name ?? '?'}: ${this.reading ?? '-'}`
    }
  }
  class WeightRow extends fp.defineView('Observation', { base: ObservationRow, vars: { kilos: '%quantity.value' } }) {
    kilos = this.column('%kilos')
    // Redeclared: the inherited `summary` getter and columns read this value.
    override name = this.column("'Weight'")
  }
  return { ConceptDto, CodingDto, QuantityDto, ResourceRow, ObservationRow, WeightRow }
}

/** Classes whose columns hand a decimal on: through a registered column, a var, and a base. */
function measures(lib: Lib) {
  const engine = new lib.FhirPathEngine({
    model: lib.r4Model,
    functions: { kind: { fn: (input: unknown[]) => input.map(value => typeof value) } },
  })
  class DecimalDto extends engine.defineDto('decimal') {
    written = this.column('toString()')
    same = this.column('$this')
  }
  class QuantityDto extends engine.defineDto('Quantity') {
    number = this.column('value')
    text = this.column('number().toString()')
  }
  // Rooted at a type whose subtypes include decimal: a column is called on any element.
  class ElementDto extends engine.defineDto('Element') {
    self = this.column('$this')
    head = this.column('$this.first()')
    total = this.column('$this.count()')
  }
  // Rooted at a type whose subtypes are strings too: `code` and `id` derive from `string`.
  class StringDto extends engine.defineDto('string') {
    shout = this.column('$this.upper()')
    isFinal = this.criteria("$this = 'final'")
  }
  const fp = engine.register(DecimalDto, QuantityDto, ElementDto, StringDto)
  class MeasureRow extends fp.defineView('Observation', {
    vars: { quantity: 'value.ofType(Quantity)', amount: '%quantity.value' },
  }) {
    amount = this.column('%amount')
    amountText = this.column('%amount.toString()')
    number = this.column('%quantity.number()')
    numberText = this.column('%quantity.number().toString()')
    text = this.column('%quantity.text()')
    written = this.column('%amount.written()')
    same = this.column('%amount.same()')
    kind = this.column('%quantity.number().kind()')
    high = this.column('referenceRange.first().high.value')
    parts = this.column('component.value.ofType(Quantity).number()', { collection: true })
    distinct = this.column('component.value.ofType(Quantity).number().distinct().count()')
    whole = this.column('%amount.self()')
    wholeKind = this.column('%amount.self().kind()')
    wholes = this.column('component.value.ofType(Quantity).value.self()', { collection: true })
    first = this.column('component.value.ofType(Quantity).value.head()')
    counted = this.column('component.value.ofType(Quantity).value.total()')
    quantity = this.column('%quantity.self()')
    status = this.column('status.shout()')
    label = this.column('code.text.shout()')
    final = this.column('status.isFinal()')
  }
  class RangeRow extends fp.defineView('Observation', { base: MeasureRow }) {
    // Redeclared with a column that holds no decimal, and with another that holds one.
    override amount = this.column('%rowTotal')
    override number = this.column('referenceRange.first().low.value')
  }
  return { DecimalDto, QuantityDto, ElementDto, StringDto, MeasureRow, RangeRow }
}

describe('a subclass that redeclares columns of its base', () => {
  it('compiles an inherited var on its own root', () => {
    const { engine, precompiled } = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class Base extends fp.defineView('Resource', { vars: { who: 'ofType(Patient).name.first().family' } }) {
        who = this.column('%who')
      }
      class ObservationRow extends fp.defineView('Observation', { base: Base }) {
        status = this.column('status')
      }
      class PatientRow extends fp.defineView('Patient', { base: Base, vars: { shout: '%who.upper()' } }) {
        shout = this.column('%shout')
      }
      return { Base, ObservationRow, PatientRow }
    })
    expect(outcome(precompiled.Base, amy)).toEqual({ who: 'Shaw' })
    expect(outcome(precompiled.PatientRow, amy)).toEqual({ who: 'Shaw', shout: 'SHAW' })
    expect(outcome(precompiled.PatientRow, amy)).toEqual(outcome(engine.PatientRow, amy))
    expect(outcome(precompiled.ObservationRow, weight)).toEqual({ who: undefined, status: weight.status })
    expect(outcome(precompiled.ObservationRow, weight)).toEqual(outcome(engine.ObservationRow, weight))
  })

  it('gives its own where only a literal or an element differs', () => {
    const { engine, precompiled } = both(lib => {
      class Base extends lib.r4.defineView('Patient') {
        kept = this.column("name.where(use = 'official').family")
        text = this.column("telecom.where(system = 'phone').value")
        number = this.column('name[0].family')
        test = this.criteria("telecom.exists(system = 'phone')")
        constant = this.column('%loinc')
        choice = this.column('deceased.exists()')
      }
      class Row extends lib.r4.defineView('Patient', { base: Base }) {
        override text = this.column("telecom.where(system = 'fax').value")
        override number = this.column('name[1].family')
        override test = this.criteria("telecom.exists(system = 'fax')")
        override constant = this.column('%sct')
        override choice = this.column('multipleBirth.exists()')
      }
      return { Base, Row }
    })
    const input = {
      resourceType: 'Patient',
      name: [{ use: 'official', family: 'Shaw' }, { family: 'Song' }],
      telecom: [{ system: 'phone', value: '555-0100' }],
      deceasedBoolean: false,
    }
    expect(outcome(engine.Row, input)).toEqual({
      kept: 'Shaw',
      text: undefined,
      number: 'Song',
      test: false,
      constant: 'http://snomed.info/sct',
      choice: false,
    })
    expect(outcome(precompiled.Row, input)).toEqual(outcome(engine.Row, input))
    expect(outcome(precompiled.Base, input)).toEqual(outcome(engine.Base, input))
  })
})

describe('precompiled classes hand a decimal on as the engine does', () => {
  const { engine, precompiled } = both(measures)

  it.each([
    ['JSON.parse', JSON.parse],
    ['parseFhirJson', parseFhirJson],
  ] as const)('read by %s', (_name, read) => {
    for (const text of [MEASURED, EXTREME]) {
      const input = read(text) as unknown
      expect(outcome(precompiled.MeasureRow, input)).toEqual(outcome(engine.MeasureRow, input))
      expect(outcome(precompiled.RangeRow, [input, input])).toEqual(outcome(engine.RangeRow, [input, input]))
    }
    const measured = read(MEASURED) as { valueQuantity: unknown; component: { valueQuantity?: unknown }[] }
    const quantities = [measured.valueQuantity, ...measured.component.map(part => part.valueQuantity ?? {})]
    expect(outcome(precompiled.QuantityDto, quantities)).toEqual(outcome(engine.QuantityDto, quantities))
    const numbers = read('[1.50, 2.0, 0.10, 3]') as unknown
    expect(outcome(precompiled.DecimalDto, numbers)).toEqual(outcome(engine.DecimalDto, numbers))
    expect(outcome(precompiled.ElementDto, numbers)).toEqual(outcome(engine.ElementDto, numbers))
    const texts = ['final', 'Amended']
    expect(outcome(precompiled.StringDto, texts)).toEqual(outcome(engine.StringDto, texts))
  })

  it('reads negative zero in a decimal element as zero', () => {
    const quantity = { value: -0 }
    const observation = { resourceType: 'Observation', status: 'final', code: {}, valueQuantity: quantity }
    expect(outcome(engine.MeasureRow, observation)).toMatchObject({ number: 0 })
    expect(outcome(precompiled.MeasureRow, observation)).toMatchObject({ number: 0 })
    expect(outcome(engine.QuantityDto, quantity)).toEqual({ number: 0, text: '0' })
    expect(outcome(precompiled.QuantityDto, quantity)).toEqual({ number: 0, text: '0' })
    // A decimal DTO's own subject too, alone and in an array.
    for (const input of [-0, [-0, 1.5]]) {
      expect(outcome(precompiled.DecimalDto, input)).toEqual(outcome(engine.DecimalDto, input))
    }
    expect(outcome(precompiled.DecimalDto, -0)).toEqual({ written: '0', same: 0 })
    // `Element` says nothing of the value, so both sides keep it as it is.
    expect(outcome(engine.ElementDto, -0)).toMatchObject({ self: -0 })
    expect(outcome(precompiled.ElementDto, -0)).toEqual(outcome(engine.ElementDto, -0))
  })

  it('a row holds the number, and a column that calls the column reads the text', () => {
    expect(outcome(precompiled.MeasureRow, parseFhirJson(MEASURED))).toEqual({
      amount: 80.5,
      amountText: '80.50',
      number: 80.5,
      numberText: '80.50',
      text: '80.50',
      written: '80.50',
      same: 80.5,
      kind: 'number',
      high: 90,
      parts: [0.1, 0.1, 0.1, 2, 2],
      distinct: 3,
      whole: 80.5,
      wholeKind: 'number',
      wholes: [0.1, 0.1, 0.1, 2, 2],
      first: 0.1,
      counted: 5,
      quantity: { value: 80.5, unit: 'kg' },
      status: 'FINAL',
      label: 'WEIGHT',
      final: true,
    })
    expect(outcome(precompiled.RangeRow, parseFhirJson(MEASURED))).toMatchObject({ amount: 1, number: 50 })
    expect(outcome(precompiled.QuantityDto, parseFhirJson('{ "value": 80.50 }'))).toEqual({
      number: 80.5,
      text: '80.50',
    })
  })
})

describe('precompiled classes', () => {
  const { engine, precompiled, code } = both(library)
  const options = { env: { patient: amy } }

  it('projects one resource, an array, and a Bundle as the engine does', () => {
    const bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: observations.map(resource => ({ resource })),
    }
    for (const input of [weight, pressure, note, observations, bundle, []]) {
      expect(outcome(precompiled.ObservationRow, input, options)).toEqual(
        outcome(engine.ObservationRow, input, options)
      )
      expect(outcome(precompiled.WeightRow, input, options)).toEqual(outcome(engine.WeightRow, input, options))
    }
    expect(outcome(precompiled.ResourceRow, [amy, weight])).toEqual(outcome(engine.ResourceRow, [amy, weight]))
  })

  it('projects a datatype DTO', () => {
    for (const input of [weight.code, pressure.code, {}]) {
      expect(outcome(precompiled.ConceptDto, input)).toEqual(outcome(engine.ConceptDto, input))
    }
    expect(outcome(precompiled.QuantityDto, weight.valueQuantity)).toEqual({ amount: '80.5', text: '80.5 kg' })
  })

  it('returns instances of the class, so its getters read the row', () => {
    type Row = { summary: string; fhirType: string }
    const row = (precompiled.WeightRow.from as From)(weight, options) as Row
    expect(row).toBeInstanceOf(precompiled.WeightRow)
    expect(row).toBeInstanceOf(precompiled.ResourceRow)
    expect(row.summary).toBe('Weight: 80.5 kg')
    expect(row.summary).toBe(((engine.WeightRow.from as From)(weight, options) as Row).summary)
    expect(precompiled.WeightRow.fhirType).toBe('Observation')
    expect(row.fhirType).toBe('Observation')
  })

  it('holds every column and var in a subclass, those of its bases included', () => {
    for (const column of ['id', 'reading', 'name']) {
      expect(code.WeightRow).toContain(`"${column}": (a, c) =>`)
    }
    // The base's two vars, and then the one the subclass adds.
    expect(code.WeightRow.match(/\["\w+", \(a, c\) =>/g)).toHaveLength(3)
    expect(code.WeightRow).toContain('["kilos", (a, c) =>')
  })

  it('refuses the subjects the engine refuses, with its messages', () => {
    for (const input of [amy, null, 'text', 7, { id: 'x' }, [weight, amy], [weight, [weight]]]) {
      const expected = outcome(engine.ObservationRow, input, options) as { name: string }
      expect(expected.name).toBe('FhirPathTypeError')
      expect(outcome(precompiled.ObservationRow, input, options)).toEqual(expected)
    }
    // A datatype has no resourceType to check, but a resource is never one.
    expect(outcome(precompiled.ConceptDto, amy)).toEqual(outcome(engine.ConceptDto, amy))
    expect(outcome(precompiled.QuantityDto, { resourceType: 'Age' })).toEqual(
      outcome(engine.QuantityDto, { resourceType: 'Age' })
    )
  })

  // Documented in docs/precompiled-dtos.md: an abstract root lists the resource types it excludes.
  it('projects a resource type the model does not define on an abstract root, where the engine refuses it', () => {
    const unknown = { resourceType: 'Citation', id: 'c1' }
    expect(outcome(engine.ResourceRow, unknown)).toMatchObject({
      name: 'FhirPathTypeError',
      message: "project(): row 0 is a Citation, but ResourceRow declares fhirType 'Resource'",
    })
    expect(outcome(precompiled.ResourceRow, unknown)).toEqual({ id: 'c1', updated: undefined })
    expect(outcome(precompiled.ObservationRow, unknown, options)).toEqual(
      outcome(engine.ObservationRow, unknown, options)
    )
  })

  it('reports a failing row through onRowError', () => {
    const twice = { ...weight, id: 'twice', category: [{ text: 'vital-signs' }, { text: 'exam' }] }
    const rows = [weight, twice, amy, note]
    const collect = (cls: object): { rows: unknown; errors: unknown[] } => {
      const errors: unknown[] = []
      const projected = outcome(cls, rows, {
        ...options,
        onRowError: (error: ProjectionRowError) => {
          errors.push({
            message: error.message,
            index: error.index,
            total: error.total,
            column: error.column,
            subject: error.subject,
            cause: (error.cause as Error).message,
            enumerable: Object.keys(error).includes('subject'),
          })
          return 'skip'
        },
      })
      return { rows: projected, errors }
    }
    const expected = collect(engine.ObservationRow)
    expect(expected.errors).toHaveLength(2)
    expect(collect(precompiled.ObservationRow)).toEqual(expected)

    // One subject gives one row, or none when its error is skipped.
    for (const subject of [weight, twice]) {
      const one = { ...options, onRowError: () => 'skip' }
      expect(outcome(precompiled.ObservationRow, subject, one)).toEqual(outcome(engine.ObservationRow, subject, one))
    }

    const stop = (cls: object): unknown => outcome(cls, rows, { ...options, onRowError: () => 'stop' })
    expect(stop(precompiled.ObservationRow)).toEqual(stop(engine.ObservationRow))
    expect(() => (precompiled.ObservationRow.from as From)(rows, { ...options, onRowError: () => 'stop' })).toThrow(
      ProjectionRowError
    )
  })

  it('throws a row error as it is without onRowError', () => {
    const twice = { ...weight, category: [{ text: 'vital-signs' }, { text: 'exam' }] }
    expect(outcome(precompiled.ObservationRow, twice, options)).toEqual(outcome(engine.ObservationRow, twice, options))
    expect(outcome(precompiled.ObservationRow, [weight, twice], options)).toEqual(
      outcome(engine.ObservationRow, [weight, twice], options)
    )
  })

  it('throws as the engine does for a caller env value the call leaves out, and reads one it gives', () => {
    expect(outcome(precompiled.ObservationRow, weight)).toEqual(outcome(engine.ObservationRow, weight))
    expect(outcome(precompiled.ObservationRow, weight)).toMatchObject({
      message: expect.stringContaining('Undefined environment variable %patient'),
    })
    expect(outcome(precompiled.ObservationRow, weight, { env: { '%patient': sparse } })).toEqual(
      outcome(engine.ObservationRow, weight, { env: { '%patient': sparse } })
    )
  })

  it('calls a column whose declared type covers what its expression yields', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class PatientDto extends fp.defineDto('Patient') {
        // A code is a string.
        sex = this.column('gender', { type: 'string' })
        isActive = this.criteria('active')
      }
      class Row extends fp.register(PatientDto).defineView('Patient') {
        shout = this.column('sex().upper()')
        female = this.criteria("sex() = 'female'")
        active = this.criteria('isActive()')
      }
      return { PatientDto, Row }
    })
    for (const patient of patients) {
      expect(outcome(pair.precompiled.Row, patient)).toEqual(outcome(pair.engine.Row, patient))
    }
    expect(outcome(pair.precompiled.Row, amy)).toEqual({ shout: 'FEMALE', female: true, active: true })
  })

  it('reads an env value whose type the engine gives it, declared or not', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({
        model: lib.r4Model,
        env: { rate: 1.5, limit: 1 },
        envTypes: { limit: { type: 'System.Integer' } },
      })
      class Row extends fp.defineView('Patient', { callerEnv: { other: { type: 'Resource' } } }) {
        rate = this.column('%rate.ofType(System.Decimal)')
        given = this.column('name.given.take(%limit)', { collection: true })
        other = this.column('%other.ofType(Patient).id')
      }
      return { Row }
    })
    for (const other of [sparse, weight]) {
      expect(outcome(pair.precompiled.Row, amy, { env: { other } })).toEqual(
        outcome(pair.engine.Row, amy, { env: { other } })
      )
    }
    expect(outcome(pair.precompiled.Row, amy, { env: { other: sparse } })).toEqual({
      rate: 1.5,
      given: ['Amy'],
      other: 'sparse',
    })
  })

  it('reads an env value as its declared type', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({
        model: lib.r4Model,
        env: { owner: { family: 'Shaw' }, rate: 2, kind: 'home', since: '2020-01-31' },
        envTypes: {
          owner: { type: 'HumanName' },
          rate: { type: 'System.Decimal' },
          kind: { type: 'code' },
          since: { type: 'date' },
        },
      })
      class Row extends fp.defineView('Patient', {
        callerEnv: {
          who: { type: 'HumanName' },
          whole: { type: 'integer' },
          part: { type: 'System.Decimal' },
          any: { type: ['Element', 'DomainResource'], collection: true },
        },
      }) {
        owner = this.column('%owner.ofType(HumanName).family')
        rate = this.column('%rate.ofType(System.Decimal)')
        notInteger = this.column('%rate.ofType(System.Integer)', { collection: true })
        kind = this.column('%kind.ofType(code)')
        since = this.column('%since.toString()')
        family = this.column('%who.ofType(HumanName).family')
        whole = this.column('%whole')
        part = this.column('%part')
        any = this.column('%any.count()')
      }
      return { Row }
    })
    const fitting = { who: { family: 'Reyes' }, whole: 3, part: 1.5, any: [{}, sparse, weight] }
    expect(outcome(pair.precompiled.Row, amy, { env: fitting })).toEqual({
      ...{ owner: 'Shaw', rate: 2, notInteger: [], kind: 'home', since: '2020-01-31' },
      ...{ family: 'Reyes', whole: 3, part: 1.5, any: 3 },
    })
    const misfits: Record<string, unknown>[] = [
      { who: 'Reyes' },
      { who: sparse },
      { who: [{}, {}] },
      { whole: 1.5 },
      { whole: '3' },
      { part: '1.5' },
      { any: ['text'] },
      { any: [{ resourceType: 'Bundle' }] },
    ]
    for (const change of [{}, { part: -0 }, { who: undefined }, ...misfits]) {
      const env = { ...fitting, ...change }
      expect(outcome(pair.precompiled.Row, amy, { env })).toStrictEqual(outcome(pair.engine.Row, amy, { env }))
      // An env that does not fit throws before the first row, also without one, and onRowError does not see it.
      const read = (Row: typeof pair.engine.Row, input: unknown[]): unknown => {
        const errors: unknown[] = []
        const onRowError = (error: Error): 'skip' => (errors.push(error.message), 'skip')
        return [outcome(Row, input, { env, onRowError }), errors]
      }
      for (const input of [[], [amy, sparse], [{ resourceType: 'Observation' }, amy]]) {
        const built = read(pair.precompiled.Row, input)
        expect(JSON.stringify(built)).toBe(JSON.stringify(read(pair.engine.Row, input)))
        if (misfits.includes(change)) {
          expect(built).toEqual([{ name: 'FhirPathTypeError', message: expect.any(String) }, []])
        }
      }
      // Without onRowError, both name a wrong subject first.
      const wrong = [{ resourceType: 'Observation' }]
      expect(outcome(pair.precompiled.Row, wrong, { env })).toStrictEqual(outcome(pair.engine.Row, wrong, { env }))
    }
    for (const change of misfits) {
      expect(outcome(pair.precompiled.Row, amy, { env: { ...fitting, ...change } })).toMatchObject({
        message: expect.stringMatching(/does not fit its declared type|but its declaration allows one/),
      })
    }
  })

  it("reads a DTO's own var as its expression yields it, whatever the engine declares for the name", () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model, envTypes: { sex: { type: 'string' } } })
      class Row extends fp.defineView('Patient', { vars: { sex: 'gender' } }) {
        sex = this.column('%sex.ofType(code)')
      }
      return { Row }
    })
    expect(outcome(pair.precompiled.Row, amy)).toEqual(outcome(pair.engine.Row, amy))
    expect(outcome(pair.precompiled.Row, amy)).toEqual({ sex: 'female' })
  })

  it("calls its own class's columns that read its context or define a variable", () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class PatientDto extends fp.defineDto('Patient', { callerEnv: { who: { type: 'Patient' } } }) {
        owner = this.column('%resource.id')
        root = this.column('%rootResource.id')
        whose = this.column('%who.id')
        tagged = this.column("defineVariable('tag', id).select(%tag)")
        every = this.column("owner() & '|' & root() & '|' & whose() & '|' & tagged()")
      }
      return { PatientDto }
    })
    for (const patient of patients) {
      expect(outcome(pair.precompiled.PatientDto, patient, { env: { who: sparse } })).toEqual(
        outcome(pair.engine.PatientDto, patient, { env: { who: sparse } })
      )
    }
    expect(outcome(pair.precompiled.PatientDto, amy, { env: { who: sparse } })).toMatchObject({
      every: `${amy.id}|${amy.id}|sparse|${amy.id}`,
    })
  })

  it.each([{}, { loinc: 'mine', 'vs-x': 'mine too' }])(
    'reads a built-in name in a column and in a call to it, with the engine env %o',
    env => {
      const names = ['loinc', 'ucum', 'sct', 'vs-x', 'ext-x', 'rowIndex', 'rowTotal']
      const path = names.map(name => `%\`${name}\`.toString()`).join(" & '|' & ")
      const pair = both(lib => {
        const fp = new lib.FhirPathEngine({ model: lib.r4Model, env: env as Record<string, unknown> })
        class NameDto extends fp.defineDto('HumanName') {
          read = this.column(path)
        }
        class Row extends fp.register(NameDto).defineView('Patient') {
          own = this.column(path)
          called = this.column('name.first().read()')
        }
        return { NameDto, Row }
      })
      const [loinc, valueSet] =
        'loinc' in env ? ['mine', 'mine too'] : ['http://loinc.org', 'http://hl7.org/fhir/ValueSet/x']
      const read = (index: number) =>
        `${loinc}|http://unitsofmeasure.org|http://snomed.info/sct|${valueSet}|http://hl7.org/fhir/StructureDefinition/x|${index}|2`
      // A row's numbers replace per-call values on both sides.
      for (const options of [undefined, { env: { rowIndex: 7, rowTotal: 7 } }]) {
        for (const { Row } of [pair.engine, pair.precompiled]) {
          expect(outcome(Row, [amy, amy], options)).toEqual(
            [0, 1].map(index => ({ own: read(index), called: read(index) }))
          )
        }
      }
    }
  )

  it("calls a column that calls another class's column, which calls one of its own", () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class NameDto extends fp.defineDto('HumanName') {
        label = this.column('family')
        surname = this.column('label()')
      }
      const named = fp.register(NameDto)
      class PatientDto extends named.defineDto('Patient') {
        title = this.column('name.first().surname()')
        titles = this.column('name.label()', { collection: true })
      }
      class Row extends named.register(PatientDto).defineView('Observation') {
        // A view's column is not a function, so it may share the name of one.
        title = this.column('contained.ofType(Patient).first().title()')
        titles = this.column('contained.ofType(Patient).titles()', { collection: true })
      }
      return { NameDto, PatientDto, Row }
    })
    for (const contained of [[], [sparse], [amy], patients]) {
      const input = { ...weight, contained }
      expect(outcome(pair.precompiled.Row, input)).toEqual(outcome(pair.engine.Row, input))
    }
    expect(outcome(pair.precompiled.Row, { ...weight, contained: [amy] })).toEqual({
      title: 'Shaw',
      titles: ['Shaw', 'Stone'],
    })
  })

  it('calls a column that reads its own env where the caller binds a variable of that name', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class NameDto extends fp.defineDto('HumanName', { env: { wanted: 'official' } }) {
        chosen = this.column('where(use = %wanted).family')
      }
      const named = fp.register(NameDto)
      class VarRow extends named.defineView('Patient', { vars: { wanted: "'maiden'" } }) {
        family = this.column('name.chosen()')
      }
      class DefineRow extends named.defineView('Patient') {
        family = this.column("defineVariable('wanted', 'maiden').name.chosen()")
      }
      return { NameDto, VarRow, DefineRow }
    })
    for (const name of ['VarRow', 'DefineRow'] as const) {
      expect(outcome(pair.precompiled[name], amy)).toEqual({ family: 'Shaw' })
      expect(outcome(pair.precompiled[name], amy)).toEqual(outcome(pair.engine[name], amy))
    }
  })

  it("throws as the engine does where the call's env binds a var's name or a defineVariable() name", () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class VarRow extends fp.defineView('Patient', { vars: { first: 'name.given.first()' } }) {
        first = this.column('%first')
      }
      class DefineRow extends fp.defineView('Patient') {
        tagged = this.column("id.defineVariable('tag', 'x').select(%tag)")
      }
      // The engine checks each var's name as it binds that var, in order.
      class OrderRow extends fp.defineView('Patient', { vars: { family: 'name.single().family', who: "'var'" } }) {
        family = this.column('%family')
        who = this.column('%who')
      }
      return { VarRow, DefineRow, OrderRow }
    })
    const failures = (cls: object, env: object): unknown[] => {
      const errors: unknown[] = []
      const onRowError = (error: ProjectionRowError): 'skip' => {
        errors.push({ index: error.index, column: error.column, cause: (error.cause as Error).message })
        return 'skip'
      }
      return [outcome(cls, patients, { env, onRowError }), errors]
    }
    for (const [name, env, error] of [
      ['VarRow', { first: 'env' }, 'FhirPathTypeError: Cannot override the environment variable %first with a var'],
      ['DefineRow', { tag: 'env' }, 'FhirPathTypeError: Cannot override the environment variable %tag'],
      ['OrderRow', { who: 'env' }, 'FhirPathRuntimeError: single() expects at most one item, found 3'],
    ] as const) {
      const [engine, precompiled] = [pair.engine[name], pair.precompiled[name]]
      const { name: thrown, message } = outcome(precompiled, amy, { env }) as Error
      expect(`${thrown}: ${message}`).toBe(error)
      expect(outcome(precompiled, amy, { env })).toEqual(outcome(engine, amy, { env }))
      expect(failures(precompiled, env)).toEqual(failures(engine, env))
      expect(outcome(precompiled, amy)).toEqual(outcome(engine, amy))
    }
  })

  // The engine reads a typed value with its type and ancestry; a compiled column reads JSON only.
  it('refuses a typed env value by name', () => {
    const typed = r4.evaluateTyped('Patient', amy as never)
    expect(outcome(engine.ObservationRow, weight, { env: { patient: typed } })).toMatchObject({ patientName: 'Shaw' })
    for (const env of [{ patient: typed }, { '%patient': typed[0] }]) {
      expect(outcome(precompiled.ObservationRow, weight, { env })).toEqual({
        name: 'FhirPathTypeError',
        message: 'The env value %patient holds a typed value, which a precompiled class does not read; pass JSON',
      })
    }
  })

  it('runs an inherited column against the columns of the class that projects it', () => {
    const { engine: real, precompiled: light } = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class NameDto extends fp.defineDto('HumanName') {
        family = this.column('family')
        formal = this.column("'Ms. ' & family()")
      }
      class LoudNameDto extends fp.defineDto('HumanName', { base: NameDto }) {
        override family = this.column('family.upper()')
      }
      return { NameDto, LoudNameDto }
    })
    const name = amy.name[0]
    expect(outcome(light.NameDto, name)).toEqual({ family: 'Shaw', formal: 'Ms. Shaw' })
    expect(outcome(light.LoudNameDto, name)).toEqual(outcome(real.LoudNameDto, name))
    expect(outcome(light.NameDto, name)).toEqual(outcome(real.NameDto, name))
  })
})

// A datatype or backbone subject says no type of its own, so both runtimes give it the DTO's root type.
describe('a from() subject takes the type of a root other than a resource', () => {
  type Column = readonly [path: string, value: unknown[]]
  const quantity = { value: 80.5, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' }
  it.each<readonly [root: string, subject: unknown, columns: readonly Column[]]>([
    [
      'Observation.component',
      { code: { text: 'Systolic' }, valueQuantity: quantity },
      [
        ['value.ofType(Quantity).value', [80.5]],
        ['value.ofType(string)', []],
        ['code.text.ofType(System.String)', []],
        ['%context.value.ofType(Quantity).unit', ['kg']],
      ],
    ],
    [
      'Goal.target',
      { detailQuantity: { value: 7 }, dueDate: '2026-03-01' },
      [
        ['detail.ofType(Quantity).value', [7]],
        ['due.ofType(date)', ['2026-03-01']],
        ['due.ofType(Duration).value', []],
      ],
    ],
    [
      'HumanName',
      { id: 'n1', use: 'official', family: 'Shaw', given: ['Amy'] },
      [
        ['$this.ofType(HumanName).family', ['Shaw']],
        ['family.ofType(System.String)', []],
        ['use.ofType(string)', []],
        ['use.ofType(code)', ['official']],
        ['id.ofType(System.String)', []],
      ],
    ],
    [
      'Quantity',
      quantity,
      [
        ['value.ofType(decimal)', [80.5]],
        ['$this.ofType(Quantity).unit', ['kg']],
      ],
    ],
    [
      'Quantity',
      { value: 2 },
      [
        ['value.ofType(decimal)', [2]],
        ['value.ofType(System.Integer)', []],
      ],
    ],
    ['Extension', { url: 'http://example.org/a', valueCode: 'a' }, [['value.ofType(code)', ['a']]]],
    ['Period', { start: '2026-01-01' }, [['start.ofType(dateTime)', ['2026-01-01']]]],
    ['string', 'Shaw', [['$this.ofType(System.String)', []]]],
    ['date', '2026-01-01', [['$this.ofType(date)', ['2026-01-01']]]],
  ])('%s from %o', (root, subject, columns) => {
    const { engine, precompiled } = both(lib => {
      const base = new lib.FhirPathEngine({ model: lib.r4Model }).defineView(root as 'HumanName')
      return Object.fromEntries(
        columns.map(([path], index) => {
          class Row extends (base as unknown as new () => { column(path: string, options: object): unknown }) {
            value = this.column(path, { collection: true })
          }
          return [`Row${index}`, Row]
        })
      )
    })
    columns.forEach(([path, value], index) => {
      const name = `Row${index}`
      for (const [side, cls] of Object.entries({ engine: engine[name], precompiled: precompiled[name] })) {
        expect(outcome(cls as object, subject), `${side}: ${path}`).toEqual({ value })
        expect(outcome(cls as object, [subject, subject]), `${side}: ${path}`).toEqual([{ value }, { value }])
      }
    })
  })

  // `is` does not compile, so only the engine answers it.
  it('answers `is` on the engine as a call to the column does', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class NameDto extends engine.defineDto('HumanName') {
      isString = this.column('family is string')
      isName = this.column('$this is HumanName')
      isSystem = this.column('family is System.String')
    }
    class Row extends engine.register(NameDto).defineView('Patient') {
      isString = this.column('name.isString()')
      isName = this.column('name.isName()')
      isSystem = this.column('name.isSystem()')
    }
    const name = { family: 'Shaw' }
    const expected = { isString: true, isName: true, isSystem: false }
    expect(outcome(NameDto, name)).toEqual(expected)
    expect(outcome(Row, { resourceType: 'Patient', name: [name] })).toEqual(expected)
  })
})

/** The refusal of a call to a column that depends on its caller. */
const dependent = (name: string, cause: string): string =>
  `the compiler does not translate '${name}()': a build compiles a call only to a column that does not depend on its caller, but ${cause}`

describe('%resource in a class on an element', () => {
  const component = { code: { text: 'Systolic' } }
  const { engine, precompiled } = both(lib => {
    const base = new lib.FhirPathEngine({ model: lib.r4Model })
    class ComponentDto extends base.defineDto('Observation.component', {
      callerEnv: { resource: { type: 'Observation' }, rootResource: { type: 'Observation' } },
    }) {
      reportStatus = this.column('%resource.status')
      when = this.column('%rootResource.effective.ofType(dateTime)')
    }
    class ComponentRow extends base.defineView('Observation.component', {
      callerEnv: { resource: { type: 'Observation' } },
    }) {
      status = this.column('%resource.status')
    }
    class SubRow extends base.defineView('Observation.component', { base: ComponentRow }) {
      text = this.column('code.text')
    }
    return { ComponentDto, ComponentRow, SubRow }
  })
  const env = { resource: weight, rootResource: weight }

  it('is the value the projecting call gives', () => {
    for (const { ComponentDto, ComponentRow, SubRow } of [engine, precompiled]) {
      const { status, effectiveDateTime: when } = weight
      expect(outcome(ComponentDto, component, { env })).toEqual({ reportStatus: status, when })
      expect(outcome(ComponentRow, component, { env: { '%resource': weight } })).toEqual({ status })
      expect(outcome(SubRow, component, { env: { resource: weight } })).toEqual({ status, text: 'Systolic' })
    }
  })

  it('throws the same error on the engine and the runtime where the call gives none', () => {
    const missing = outcome(engine.ComponentRow, component)
    expect(missing).toMatchObject({ message: expect.stringContaining('%resource is not available') })
    expect(outcome(precompiled.ComponentRow, component)).toEqual(missing)
    expect(outcome(precompiled.ComponentDto, component, { env: { resource: weight } })).toEqual(
      outcome(engine.ComponentDto, component, { env: { resource: weight } })
    )
    // A class was compiled only for the names it declares.
    expect(outcome(precompiled.ComponentRow, component, { env })).toMatchObject({
      message: 'The env value %rootResource cannot be overridden on a precompiled class',
    })
  })
})

it('reads a declared %context from the projecting call, and without one from the row', () => {
  const { engine, precompiled } = both(lib => {
    class Row extends new lib.FhirPathEngine({ model: lib.r4Model }).defineView('Observation', {
      callerEnv: { context: { type: 'Observation' } },
    }) {
      status = this.column('%context.status')
    }
    return { Row }
  })
  for (const { Row } of [engine, precompiled]) {
    expect(outcome(Row, weight)).toEqual({ status: weight.status })
    expect(outcome(Row, weight, { env: { context: { ...weight, status: 'amended' } } })).toEqual({ status: 'amended' })
  }
})

it('compiles ofType() of a resource on elements joined with resources', () => {
  const { engine, precompiled } = both(lib => {
    class Row extends new lib.FhirPathEngine({ model: lib.r4Model }).defineView('Observation') {
      patient = this.column('component.combine(contained).ofType(Patient).id')
    }
    return { Row }
  })
  const contained = [
    { resourceType: 'Patient', id: 'amy' },
    { resourceType: 'Device', id: 'scale' },
  ]
  const subject = { ...weight, component: [{ id: 'c', code: { text: 'Systolic' } }], contained }
  expect(outcome(engine.Row, subject)).toEqual({ patient: 'amy' })
  expect(outcome(precompiled.Row, subject)).toEqual({ patient: 'amy' })
})

describe('classes the compiler refuses', () => {
  const reasons = (cls: object): string[] =>
    new DtoCompiler().compile(cls as DtoClass).unsupported.map(entry => entry.reason)

  it('an engine without a model', () => {
    class Row extends new FhirPathEngine().defineView('Patient') {
      id = this.column('id')
    }
    expect(reasons(Row)).toEqual(['its engine has no model, so its columns have no types to compile from'])
  })

  it('%resource in a class on an element, read directly or in a called column', () => {
    class ComponentDto extends r4.defineDto('Observation.component') {
      reportStatus = this.column('%resource.status')
    }
    class Row extends r4.register(ComponentDto).defineView('Observation.component') {
      status = this.column('reportStatus()')
    }
    const unavailable = '%resource is not available: the input has no owning resource'
    expect(reasons(ComponentDto)).toEqual([expect.stringContaining(`the checker reports: ${unavailable}`)])
    expect(reasons(Row)).toEqual([expect.stringContaining(`the checker reports: In 'reportStatus()', ${unavailable}`)])
  })

  it('an engine with vars', () => {
    const engine = new FhirPathEngine({ model: r4Model, vars: { first: 'name.first()' } })
    class Row extends engine.defineView('Patient') {
      id = this.column('id')
    }
    expect(reasons(Row)).toEqual(["its engine declares 'vars', which are read against the caller's root"])
  })

  it('an inherited column, unless the subclass redeclares it', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class Base extends engine.defineView('Resource') {
      now = this.column('today()')
    }
    class Row extends engine.defineView('Patient', { base: Base }) {
      id = this.column('id')
    }
    class Redeclared extends engine.defineView('Patient', { base: Base }) {
      override now = this.column('birthDate') as never
    }
    expect(reasons(Row)).toEqual(['the compiler does not translate today()'])
    expect(reasons(Redeclared)).toEqual([])
  })

  it('a call to a column of a DTO that is not compiled', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class NameDto extends engine.defineDto('HumanName') {
      initials = this.column("given.select($this.matches('^A')).first()")
    }
    const fp = engine.register(NameDto)
    class Row extends fp.defineView('Patient') {
      initials = this.column('name.first().initials()')
    }
    expect(reasons(Row)).toEqual([
      "the compiler does not translate 'initials()', a column of NameDto, which is not compiled",
    ])
  })

  // The engine refuses the call on a string value, where a compiled criteria would answer false.
  it('a call to a registered column on a focus that may hold another type', () => {
    const declare = (lib: Lib, path: string) => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class QuantityDto extends fp.defineDto('Quantity') {
        hasCode = this.criteria('code.exists()')
      }
      class Row extends fp.register(QuantityDto).defineView('Observation') {
        coded = this.column(path, { collection: true })
      }
      return { QuantityDto, Row }
    }
    expect(reasons(declare(ENGINE, 'value.hasCode()').Row)).toEqual([
      "the compiler does not translate 'hasCode()' on a focus that may hold a type other than Quantity; narrow it with ofType()",
    ])
    expect(outcome(declare(ENGINE, 'value.hasCode()').Row, note)).toMatchObject({
      message: "Function 'hasCode' expects FHIR.Quantity as input, but the focus is FHIR.string",
    })
    // A focus that holds a Quantity or one of its specializations compiles.
    for (const path of ['value.ofType(Quantity).hasCode()', 'referenceRange.low.hasCode()']) {
      const { engine, precompiled } = both(lib => declare(lib, path))
      for (const observation of observations) {
        expect(outcome(precompiled.Row, observation)).toEqual(outcome(engine.Row, observation))
      }
    }
  })

  // The engine runs a column on any type of its root's value kind, and the body
  // reads the item's own type. The compiled body is for the root type, so each
  // row gives the engine's answer, which that body would not give.
  const location = { resourceType: 'Location', position: { latitude: 1.5, longitude: 2 } }
  const questionnaire = { resourceType: 'Questionnaire', id: 'q', status: 'draft', url: 'http://example.org/q' }
  const twin = { resourceType: 'Patient', multipleBirthInteger: 2 }
  const integerOnly = { message: expect.stringContaining('Expected a value of type System.Integer, but found') }
  it.each([
    ['integer', '$this.ofType(decimal)', 'position.latitude.read()', 'FHIR.decimal', location, { value: [1.5] }],
    ['integer', '%names.take($this)', 'position.latitude.read()', 'FHIR.decimal', location, integerOnly],
    ['decimal', '$this.ofType(decimal)', 'multipleBirth.ofType(integer).read()', 'FHIR.integer', twin, { value: [] }],
    [
      'positiveInt',
      '$this.ofType(positiveInt)',
      'multipleBirth.ofType(integer).read()',
      'FHIR.integer',
      twin,
      { value: [] },
    ],
    ['string', '$this.ofType(uri)', 'url.read()', 'FHIR.uri', questionnaire, { value: ['http://example.org/q'] }],
    // What a function computes is a System value.
    [
      'string',
      '$this.ofType(System.String)',
      'status.upper().read()',
      'System.String',
      questionnaire,
      { value: ['DRAFT'] },
    ],
  ])(
    'a call to a column on a type its root does not cover: a %s DTO reading %s, called as %s',
    (root, body, call, outside, input, answer) => {
      const fp = new FhirPathEngine({ model: r4Model, env: { names: ['a', 'b'] } })
      const base = fp.defineDto(root as 'string') as unknown as new () => {
        column(path: string, options: object): unknown
      }
      class Dto extends base {
        read = this.column(body, { collection: true })
      }
      const registered = fp.register(Dto as never) as typeof fp
      class Row extends registered.defineView(input.resourceType as 'Patient') {
        value = this.column(call as never, { collection: true })
      }
      expect(reasons(Row)).toEqual([
        `the compiler does not translate 'read()' on ${outside}, which the column's root ${root} does not cover`,
      ])
      expect(outcome(Row, input)).toMatchObject(answer)
    }
  )

  // A column with `{ type }` or `{ enum }` compiles using its body's actual
  // analyzed types, so calls match the engine even on `ofType()`.
  const medicated = {
    resourceType: 'Patient',
    contained: [
      { resourceType: 'Patient', id: 'p1' },
      { resourceType: 'Medication', id: 'm1' },
    ],
  }
  it('compiles calls to columns with { type } or { enum } using their real body types', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class ClinicDto extends fp.defineDto('Patient', { callerEnv: { clinic: { type: 'code' } } }) {
        // A call to a column declared later reads what that column's body yields too.
        early = this.column('place().ofType(code)', { collection: true })
        // A caller env value has its declared type; a call reads what the column's body yields.
        place = this.column('%clinic', { type: 'string' })
      }
      class PatientDto extends fp.defineDto('Patient') {
        shout = this.column('gender.upper()', { type: 'string' })
        enumGender = this.column('gender', { enum: ['male', 'female', 'other', 'unknown'] })
        asDecimal = this.column('multipleBirth.ofType(integer)', { type: 'decimal' })
        meds = this.column('contained', { type: 'Medication', collection: true })
      }
      class ResourceDto extends fp.defineDto('Resource') {
        self = this.column('$this', { type: 'Resource' })
      }
      class Row extends fp.register(PatientDto, ResourceDto).defineView('Patient', {
        callerEnv: { clinic: { type: 'string' }, limit: { type: 'decimal' } },
      }) {
        shout = this.column('shout().ofType(System.String)', { collection: true })
        code = this.column('enumGender().ofType(code)', { collection: true })
        notDecimal = this.column('asDecimal().ofType(decimal)', { collection: true })
        medIds = this.column('meds().ofType(Medication).id', { collection: true })
        notMeds = this.column('meds().ofType(Patient).id', { collection: true })
        self = this.column('self().id', { collection: true })
        clinic = this.column('%clinic')
        notCode = this.column('%clinic.ofType(System.String)', { collection: true })
        over = this.criteria('multipleBirth.ofType(integer) > %limit')
        born = this.column('birthDate.toString()')
      }
      return { ClinicDto, PatientDto, ResourceDto, Row }
    })
    expect(outcome(pair.precompiled.ClinicDto, amy, { env: { clinic: 'North' } })).toMatchObject({ early: ['North'] })
    expect(outcome(pair.precompiled.ClinicDto, amy, { env: { clinic: 'North' } })).toEqual(
      outcome(pair.engine.ClinicDto, amy, { env: { clinic: 'North' } })
    )
    for (const input of [amy, twin, medicated]) {
      expect(outcome(pair.precompiled.Row, input, { env: { clinic: 'North', limit: 1.5 } })).toEqual(
        outcome(pair.engine.Row, input, { env: { clinic: 'North', limit: 1.5 } })
      )
    }
    expect(outcome(pair.precompiled.Row, medicated, { env: { clinic: 'North', limit: 1.5 } })).toMatchObject({
      medIds: ['m1'],
      clinic: 'North',
      notCode: [],
    })
    expect(outcome(pair.precompiled.Row, amy, { env: { clinic: 'North', limit: 1.5 } })).toMatchObject({
      shout: ['FEMALE'],
      code: ['female'],
      born: amy.birthDate,
    })
  })

  it('compiles toQuantity() and convertsToQuantity() on FHIR Quantities and primitives', () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class ObsRow extends fp.defineView('Observation') {
        kg = this.column("value.ofType(Quantity).toQuantity('kg').value")
        lbs = this.column("value.ofType(Quantity).toQuantity('[lb_av]').value")
        unit = this.column("value.ofType(Quantity).toQuantity('g').unit")
        quantity = this.column("value.ofType(Quantity).toQuantity('g')")
        convertible = this.criteria("value.ofType(Quantity).convertsToQuantity('kg')")
        notLength = this.criteria("value.ofType(Quantity).convertsToQuantity('m')")
      }
      return { ObsRow }
    })
    const kgObs = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Weight' },
      valueQuantity: { value: 80, unit: 'kg', code: 'kg' },
    }
    const lbObs = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Weight' },
      valueQuantity: { value: 176, unit: 'lb', code: '[lb_av]' },
    }
    for (const obs of [kgObs, lbObs, weight]) {
      expect(outcome(pair.precompiled.ObsRow, obs)).toEqual(outcome(pair.engine.ObsRow, obs))
    }
    const expected = outcome(pair.engine.ObsRow, kgObs) as { lbs: number }
    expect(outcome(pair.precompiled.ObsRow, kgObs)).toEqual({
      kg: 80,
      lbs: expected.lbs,
      unit: 'g',
      quantity: { value: 80000, unit: 'g' },
      convertible: true,
      notLength: false,
    })
  })

  it.each([
    [
      'position.latitude',
      { type: 'integer' },
      '%names.take(typed())',
      location,
      integerOnly,
      /take\(\) with an argument that is Decimal values/,
    ],
    // A native function without a result type yields unknown, so a declared type cannot be proven.
    [
      'word()',
      { type: 'string' },
      'typed().ofType(System.String)',
      questionnaire,
      { value: ['x'] },
      /'typed\(\)', a column declared as string or another String type whose expression yields a value of unknown type/,
    ],
  ])(
    'a call to a column whose real body type causes a refusal: %s as %o',
    (path, declared, call, input, answer, reason) => {
      const fp = new FhirPathEngine({
        model: r4Model,
        env: { names: ['a', 'b'] },
        functions: { word: { fn: () => ['x'] } },
      })
      const base = fp.defineDto(input.resourceType as 'Patient') as unknown as new () => {
        column(path: string, options: object): unknown
      }
      class Dto extends base {
        typed = this.column(path, declared)
      }
      const registered = fp.register(Dto as never) as typeof fp
      class Row extends registered.defineView(input.resourceType as 'Patient') {
        value = this.column(call as never, { collection: true })
      }
      expect(reasons(Row)).toEqual([expect.stringMatching(reason)])
      expect(outcome(Row, input)).toMatchObject(answer)
    }
  )

  // The engine picks the declaration by the focus, and runs the first one on an empty focus.
  it('a call to a name that two DTOs declare', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class NameDto extends engine.defineDto('HumanName') {
      label = this.column("'name'")
    }
    const named = engine.register(NameDto)
    class AddressDto extends named.defineDto('Address') {
      label = this.column('1')
      // The class's own column, whose name its engine already declares.
      labelled = this.criteria('label().exists()')
    }
    class Row extends named.register(AddressDto).defineView('Patient') {
      value = this.column('address.label()', { collection: true })
    }
    const refusal = dependent('label', "'label' has more than one declaration")
    expect(reasons(AddressDto)).toEqual([refusal])
    expect(reasons(Row)).toEqual([refusal])
    expect(outcome(Row, { resourceType: 'Patient', address: [{ city: 'Recife' }] })).toEqual({ value: [1] })
    expect(outcome(Row, sparse)).toEqual({ value: ['name'] })
  })

  describe('a native function with two declarations, where an empty focus runs the first', () => {
    const size = (type: string, result: string, fn: (input: unknown[]) => unknown[]) => ({
      signature: { input: { types: [type] }, result: { types: [result], single: true } },
      fn,
    })
    const overloads = [
      size('Patient', 'System.Integer', input => [input.length]),
      size('Observation', 'System.String', () => ['text']),
    ]
    const pair = (root: string, expression: string, shown = 'id') =>
      compilePair(lib => {
        const base = new lib.FhirPathEngine({ model: lib.r4Model, functions: { size: { overloads } } })
        class ObservationDto extends base.defineDto('Observation') {
          shown = this.column(shown)
        }
        class Row extends base.register(ObservationDto).defineView(root as 'Patient') {
          value = this.column(expression)
        }
        return { ObservationDto, Row }
      })

    it.each([
      ['Patient', 'contained.ofType(Observation).size().ofType(System.Integer)', 0, [/mixes its types/]],
      ['Patient', 'contained.ofType(Observation).size() = 0', true, []],
      ['Patient', 'contained.ofType(Observation).size().toString()', '0', []],
      // The row and the item of a lambda are never empty.
      ['Observation', 'size().upper()', 'TEXT', []],
      ['Observation', 'Observation.size().upper()', 'TEXT', []],
      ['Observation', '%resource.size().upper()', 'TEXT', []],
      ['Observation', 'select(size().upper())', 'TEXT', []],
    ] as const)('on %s: %s', (resourceType, expression, value, refusals) => {
      const { engine, precompiled, unsupported } = pair(resourceType, expression)
      expect(analyzeDto(engine.Row)).toEqual([])
      expect(outcome(engine.Row, { resourceType })).toEqual({ value })
      expect(unsupported.map(({ reason }) => reason)).toEqual(refusals.map(reason => expect.stringMatching(reason)))
      if (unsupported.length === 0) {
        expect(outcome(precompiled.Row, { resourceType })).toEqual({ value })
      }
    })

    // A call can run a registered column on an empty focus.
    it.each([
      ['size().ofType(System.Integer)', false],
      ['iif(true, size().ofType(System.Integer))', false],
      ['size()', true],
    ])('in a column that a call runs: %s', (shown, compiles) => {
      const { engine, precompiled, code } = pair('Patient', 'contained.ofType(Observation).shown()', shown)
      const patient = { resourceType: 'Patient' }
      expect(outcome(engine.Row, patient)).toEqual({ value: 0 })
      expect(code['Row'] !== undefined).toBe(compiles)
      if (compiles) {
        expect(outcome(precompiled.Row, patient)).toEqual({ value: 0 })
      }
    })
  })

  it.each([
    ['date', 'its callerEnv declares %day as date, a type a build does not check a value against'],
    [
      'System.Quantity',
      'its callerEnv declares %day as System.Quantity, a type a build does not check a value against',
    ],
    ['Nope', 'its callerEnv declares %day as Nope, a type a build does not check a value against'],
    [
      ['CodeableConcept', 'Reference'],
      'its callerEnv declares %day as CodeableConcept | Reference, and an object does not say which it is',
    ],
  ])('a class with a callerEnv name declared as %s', (type, reason) => {
    class Row extends new FhirPathEngine({ model: r4Model }).defineView('Patient', {
      callerEnv: { day: { type: type as never } },
    }) {
      value = this.column('gender')
    }
    expect(reasons(Row)).toEqual([reason])
  })

  it('an engine env value declared as a System.Quantity', () => {
    const engine = new FhirPathEngine({
      model: r4Model,
      env: { dose: { value: 2, unit: 'mg' } },
      envTypes: { dose: { type: 'System.Quantity' } },
    })
    class Row extends engine.defineView('Patient') {
      value = this.column('%dose', { collection: true })
    }
    expect(reasons(Row)).toEqual(['the compiler does not translate %dose, declared as System.Quantity'])
    expect(outcome(Row, amy)).toEqual({ value: [{ value: 2, unit: 'mg' }] })
  })

  // In a called column the engine reads these from env, and compiled code reads the built-in value.
  it.each([
    ...['loinc', 'ucum', 'sct', 'vs-x', 'ext-x'].flatMap(name => [
      { name, where: 'env', on: 'view' },
      { name, where: 'callerEnv', on: 'view' },
    ]),
    ...['rowIndex', 'rowTotal'].flatMap(name => [
      { name, where: 'env', on: 'engine' },
      { name, where: 'env', on: 'dto' },
    ]),
  ])('a class whose env binds a built-in name: $name in the $where of its $on', ({ name, where, on }) => {
    const binding = where === 'env' ? { env: { [name]: 'mine' } } : { callerEnv: [name] }
    const options = (at: string): never => (at === on ? binding : {}) as never
    const engine = new FhirPathEngine({ model: r4Model, ...(options('engine') as object) })
    const dtoBase = engine.defineDto('HumanName', options('dto')) as unknown as new () => {
      column(path: string): unknown
    }
    class NameDto extends dtoBase {
      read = this.column(`%\`${name}\``)
    }
    const viewBase = engine
      .register(NameDto as never)
      .defineView('Patient', options('view')) as unknown as typeof dtoBase
    class Row extends viewBase {
      called = this.column('name.first().read()')
    }
    expect(reasons(on === 'view' ? Row : NameDto)).toEqual([
      `its env binds %${name}, a built-in name that a build does not override; rename it`,
    ])
    expect(reasons(Row)).toHaveLength(1)
    expect(outcome(Row, amy, where === 'env' ? undefined : { env: { [name]: 'mine' } })).toEqual({ called: 'mine' })
  })

  // The engine runs a called column with the caller's %context, %resource,
  // %rootResource, and env, and the column's code was compiled for its own
  // class's. An Observation view gives the column another type than its own
  // class does, and a Patient view the same one; a build refuses both.
  const whose = { callerEnv: { who: { type: 'Patient' } } }
  it.each([
    { body: '%resource.ofType(Patient).id', cause: "'value' reads %resource", other: [] },
    { body: '%context.ofType(Patient).id', cause: "'value' reads %context", other: [] },
    { body: '%rootResource.ofType(Patient).id', cause: "'value' reads %rootResource", other: [] },
    { body: '%who.ofType(Patient).id', dto: whose, view: whose, cause: "'value' reads %who", other: [sparse.id] },
    {
      body: "defineVariable('tag', id).select(%tag)",
      cause: "'value' calls defineVariable()",
      other: [sparse.id],
    },
    // A called column does not see its DTO's var, so the engine reads the view's env.
    {
      body: '%key',
      dto: { vars: { key: "'var'" } },
      view: { env: { key: sparse.id } },
      cause: "'value' reads %key",
      other: [sparse.id],
    },
    // Through a column of the same class, and through one of another class.
    { body: 'inner()', cause: "'inner' reads %resource", other: [] },
    { body: 'holder()', cause: "'holder' reads %resource", other: [weight.id], via: true },
  ])(
    "a call to another class's column that depends on its caller: $body",
    ({ body, dto = {}, view = {}, cause, other, via = false }) => {
      const engine = new FhirPathEngine({ model: r4Model })
      class ResourceDto extends engine.defineDto('Resource') {
        holder = this.column('%resource.id')
      }
      const held = engine.register(ResourceDto)
      const dtoBase = held.defineDto('Patient', dto as never) as unknown as new () => {
        column(path: string): unknown
      }
      class PatientDto extends dtoBase {
        inner = this.column('%resource.ofType(Patient).id')
        value = this.column(body)
      }
      const registered = held.register(PatientDto as never)
      const viewOf = (root: 'Observation' | 'Patient', call: string): object => {
        const base = registered.defineView(root, view as never) as unknown as new () => {
          column(path: string, options: object): unknown
        }
        return class extends base {
          value = this.column(call, { collection: true })
        }
      }
      const onObservation = viewOf('Observation', 'contained.ofType(Patient).value()')
      const onPatient = viewOf('Patient', 'value()')
      // Where the class between is refused, so is a call to it.
      const refusal = via
        ? `the compiler does not translate 'value()', a column of PatientDto, which is not compiled`
        : dependent('value', cause)
      expect(reasons(onObservation)).toEqual([refusal])
      expect(reasons(onPatient)).toEqual([refusal])
      expect(reasons(PatientDto)).toEqual(via ? [dependent('holder', cause)] : [])
      const options = 'callerEnv' in view ? { env: { who: sparse } } : undefined
      expect(outcome(onObservation, { ...weight, contained: [sparse] }, options)).toEqual({ value: other })
      expect(outcome(onPatient, sparse, options)).toEqual({ value: [sparse.id] })
    }
  )

  // The engine keeps the functions that are running and throws at a call to
  // one of them. The checker reports a call that always reaches one; the
  // compiler also refuses a call that reaches one for some data.
  const again = (name: string): string =>
    `the compiler does not translate '${name}()', a column that calls '${name}()' again, directly or through another column; the engine refuses a function that calls itself`
  const runningError = (name: string): object => ({
    message: `Expression-defined function '${name}' calls itself, directly or through another function`,
  })
  it('a column that calls itself, directly or through another column', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class PatientDto extends engine.defineDto('Patient') {
      // The engine refuses the inner call, so the base case is never reached.
      loop = this.column('iif(contained.ofType(Patient).exists(), contained.ofType(Patient).loop(), id)')
      ping = this.column('pong()')
      pong = this.column('ping()')
    }
    class Row extends engine.register(PatientDto).defineView('Patient') {
      value = this.column('loop()')
    }
    const always = (name: string): string =>
      `the checker reports: Function '${name}' calls itself, directly or through another function`
    // The checker's errors come first; the compiler reads a class that has none.
    expect(reasons(PatientDto)).toEqual([always('pong'), always('ping')])
    class LoopDto extends engine.defineDto('Patient') {
      loop = this.column('iif(contained.ofType(Patient).exists(), contained.ofType(Patient).loop(), id)')
    }
    expect(reasons(LoopDto)).toEqual([again('loop')])
    expect(analyzeDto(Row)).toEqual([])
    expect(outcome(Row, amy)).toEqual({ value: amy.id })
    expect(outcome(Row, { ...sparse, contained: [amy] })).toMatchObject(runningError('loop'))
  })

  // A called column starts with no variables, also when its own DTO projects; the checker reports the call.
  const varRead = (name: string, variable: string): string =>
    `the checker reports: Column '${name}()' reads %${variable} from its caller's env; the variable '${variable}' does not reach a column that runs as a function`
  const undefinedVariable = (name: string): object => ({ message: `Undefined environment variable %${name}` })
  it('a call to a column that reads a var of its DTO', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class NameDto extends engine.defineDto('HumanName', { vars: { first: 'given.first()' } }) {
      firstGiven = this.column('%first')
      // Through a call, and the only column that reads the var.
      wrapped = this.column('firstGiven()')
    }
    class Row extends engine.register(NameDto).defineView('Patient') {
      first = this.column('name.first().firstGiven()')
    }
    expect(reasons(NameDto)).toEqual([varRead('firstGiven', 'first')])
    expect(reasons(Row)).toEqual([varRead('firstGiven', 'first')])
    expect(outcome(Row, amy)).toMatchObject(undefinedVariable('first'))
    expect(outcome(NameDto, amy.name[0])).toMatchObject(undefinedVariable('first'))
  })

  it('a var that calls a column that reads a var of its DTO', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class PatientDto extends engine.defineDto('Patient', { vars: { v: "'from-var'", w: 'direct()' } }) {
      direct = this.column('%v')
      viaVar = this.column('%w')
    }
    expect(reasons(PatientDto)).toEqual([varRead('direct', 'v')])
    expect(outcome(PatientDto, amy)).toMatchObject(undefinedVariable('v'))
  })

  it("a call to another DTO's column that reads no var compiles, whatever vars the DTO has", () => {
    const pair = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class NameDto extends fp.defineDto('HumanName', { vars: { first: 'given.first()' } }) {
        firstGiven = this.column('%first')
        family = this.column('family')
      }
      class Row extends fp.register(NameDto).defineView('Patient') {
        family = this.column('name.first().family()')
      }
      return { NameDto, Row }
    })
    expect(outcome(pair.precompiled.Row, amy)).toEqual({ family: 'Shaw' })
    expect(outcome(pair.precompiled.Row, amy)).toEqual(outcome(pair.engine.Row, amy))
  })

  it('an expression-defined function of the engine', () => {
    const engine = new FhirPathEngine({ model: r4Model, functions: { firstGiven: { expression: 'given.first()' } } })
    class Row extends engine.defineView('Patient') {
      given = this.column('name.first().firstGiven()')
    }
    expect(reasons(Row)).toEqual([
      "the compiler does not translate 'firstGiven()', an expression-defined function that is not a DTO column",
    ])
  })

  const unresolved = (type: string): ModelProvider => ({
    ...r4Model,
    resolveType: name => (name === type ? undefined : r4Model.resolveType(name)),
  })
  const flat = Object.fromEntries(
    Object.entries(r4Model).filter(([key]) => key !== 'subtypesOf')
  ) as unknown as ModelProvider

  it.each([
    ['its own type', unresolved('Patient')],
    ['Resource', unresolved('Resource')],
    ['subtypesOf()', flat],
  ])('a model that does not give %s', (_missing, model) => {
    class Row extends new FhirPathEngine({ model }).defineView('Patient') {
      text = this.column("'x'")
    }
    expect(reasons(Row)).toEqual([
      'its model does not give the type hierarchy the subject check reads: Patient, Resource, and subtypesOf()',
    ])
  })

  it('a var bound to typed values', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class Row extends engine.defineView('Patient', { vars: { fixed: engine.evaluateTyped("'a'") } }) {
      fixed = this.column('%fixed')
    }
    expect(new DtoCompiler().compile(Row as DtoClass).unsupported).toEqual([
      expect.objectContaining({
        member: 'vars.fixed',
        reason: 'a var bound to typed values has no expression to compile',
      }),
    ])
  })

  it('a var the compiler refuses, once', () => {
    class Row extends new FhirPathEngine({ model: r4Model }).defineView('Patient', { vars: { now: 'today()' } }) {
      id = this.column('id')
    }
    expect(reasons(Row)).toEqual(['the compiler does not translate today()'])
  })

  it('a column with a syntax error', () => {
    class Row extends new FhirPathEngine({ model: r4Model }).defineView('Patient') {
      bad = this.column('name..family')
    }
    expect(reasons(Row)).toEqual([
      "the checker reports: Expected an element or function name after '.', got '.' (line 1, column 6)",
    ])
  })

  it('an environment name the engine declares a type for and no value', () => {
    const engine = new FhirPathEngine({ model: r4Model, envTypes: { later: { type: 'string' } } })
    class Row extends engine.defineView('Patient') {
      later = this.column('%later')
    }
    expect(reasons(Row)).toEqual(['the compiler does not translate %later, which the class does not bind'])
  })

  it('a call to a name that a native function and a DTO declare', () => {
    const engine = new FhirPathEngine({
      model: r4Model,
      functions: {
        label: {
          signature: { input: { types: ['Identifier'] }, result: { types: ['System.String'] } },
          fn: () => ['id'],
        },
      },
    })
    class ConceptDto extends engine.defineDto('CodeableConcept') {
      label = this.column('text')
    }
    class Row extends engine.register(ConceptDto).defineView('Observation') {
      name = this.column('code.label()')
      identified = this.column('identifier.first().label()')
    }
    const refusal = dependent('label', "'label' has more than one declaration")
    expect(reasons(Row)).toEqual([refusal, refusal])
  })

  it('a var bound before the var that reads it is read; a later one is not bound yet', () => {
    const engine = new FhirPathEngine({ model: r4Model })
    class Row extends engine.defineView('Patient', { vars: { first: 'name.first()', family: '%first.family' } }) {
      family = this.column('%family')
    }
    expect(reasons(Row)).toEqual([])
  })
})

describe('the precompiled runtime', () => {
  it('refuses compiled columns for a class of the engine', () => {
    class Row extends new FhirPathEngine({ model: r4Model }).defineView('Patient') {
      id = this.column('id')
    }
    expect(() =>
      runtime.defineCompiled(Row, () => ({ root: { resource: true, only: [] }, vars: [], columns: {} }))
    ).toThrow(FhirPathTypeError)
    expect(() =>
      runtime.defineCompiled(Row, () => ({ root: { resource: true, only: [] }, vars: [], columns: {} }))
    ).toThrow(
      "Row was precompiled, but its engine was constructed outside the precompiled modules; add the module that calls new FhirPathEngine() to the precompile plugin's 'dtos'"
    )
  })

  it('names a class that has no compiled columns', () => {
    class Row extends new PRECOMPILED.FhirPathEngine({ model: PRECOMPILED.r4Model }).defineView('Patient') {
      id = this.column('id')
    }
    expect(() => (Row as unknown as { from: From }).from(amy)).toThrow(
      "Row has no precompiled columns; export it from a module the precompile plugin's 'dtos' match, or build without the plugin"
    )
  })

  it('names a column added after the build', () => {
    class Row extends new PRECOMPILED.FhirPathEngine({ model: PRECOMPILED.r4Model }).defineView('Patient') {
      id = this.column('id')
    }
    runtime.defineCompiled(Row, () => ({ root: { resource: true, only: [] }, vars: [], columns: {} }))
    expect(() => (Row as unknown as { from: From }).from(amy)).toThrow(
      "Row column 'id' was not precompiled; rebuild after changing the class"
    )
  })

  it('declares on the bound r4 engine and projects through engine.project()', () => {
    const { engine, precompiled } = both(lib => {
      class Row extends lib.r4.defineView('Patient') {
        family = this.column('name.family.first()')
      }
      return { Row }
    })
    expect(outcome(precompiled.Row, patients)).toEqual(outcome(engine.Row, patients))
    const rows = (lib: Lib, cls: object): unknown =>
      (lib.r4.project as unknown as (input: unknown, cls: object) => object[])(patients, cls).map(row => ({ ...row }))
    expect(rows(PRECOMPILED, precompiled.Row)).toEqual(rows(ENGINE, engine.Row))
    expect(rows(PRECOMPILED, precompiled.Row)).toEqual([
      { family: 'Shaw' },
      { family: undefined },
      { family: 'Williams' },
    ])
  })

  it('names an engine method that a precompiled module cannot call', () => {
    const engine = new PRECOMPILED.FhirPathEngine({ model: PRECOMPILED.r4Model }) as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >
    for (const method of ['evaluate', 'first', 'test', 'filter', 'compile', 'checkConstraints', 'evaluateTyped']) {
      expect(() => engine[method]?.('id', amy)).toThrow(
        `${method}() needs the engine, which a precompiled module does not have; ` +
          "call it from a module outside the precompile plugin's 'dtos', with its own engine import"
      )
      expect(() => engine[method]?.('id', amy)).toThrow(FhirPathTypeError)
    }
    expect(() => engine['project']?.(amy, { id: 'id' })).toThrow('project() with columns needs the engine')
    class Plain {}
    expect(() => engine['project']?.(amy, Plain)).toThrow('project() with columns needs the engine')
  })

  it('exports the error classes of the engine entry', () => {
    expect(runtime.ProjectionRowError).toBe(ProjectionRowError)
    expect(runtime.FhirPathTypeError).toBe(FhirPathTypeError)
  })

  it('collects every column when a field initializer constructs another class', () => {
    const { engine, precompiled } = both(lib => {
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class Inner extends fp.defineView('Patient') {
        id = this.column('id')
      }
      class Outer extends fp.defineView('Patient') {
        gender = this.column('gender')

        inner = new Inner()

        family = this.column('name.family.first()')
      }
      return { Inner, Outer }
    })
    expect(outcome(precompiled.Outer, amy)).toEqual({ gender: 'female', inner: { id: undefined }, family: 'Shaw' })
    expect(outcome(precompiled.Outer, amy)).toEqual(outcome(engine.Outer, amy))
  })

  it('leaves a row empty when a class is constructed outside a projection', () => {
    const { precompiled } = both(single('Patient', 'id'))
    expect({ ...new (precompiled.Row as new () => object)() }).toEqual({ value: undefined })
  })

  it('copies env records, env arrays, and functions when the engine is built and the class defined, as the engine does', () => {
    const given: { units: string[]; env: Record<string, unknown>; functions: { mark: { fn: () => unknown[] } } }[] = []
    const pair = both(lib => {
      const units = ['g']
      const env: Record<string, unknown> = { site: 'engine' }
      const functions = { mark: { fn: (): unknown[] => ['before'] } }
      given.push({ units, env, functions })
      const fp = new lib.FhirPathEngine({ model: lib.r4Model, env, functions })
      class Row extends fp.defineView('Observation', { env: { units } }) {
        known = this.criteria('value.ofType(Quantity).unit in %units')
        site = this.column('%site')
        mark = this.column('mark()')
      }
      return { Row }
    })
    for (const { units, env, functions } of given) {
      units.push('kg')
      env['site'] = 'changed'
      functions.mark.fn = () => ['after']
    }
    expect(outcome(pair.precompiled.Row, weight)).toEqual({ known: false, site: 'engine', mark: 'before' })
    expect(outcome(pair.precompiled.Row, weight)).toEqual(outcome(pair.engine.Row, weight))
  })

  // A table is copied when a class plans its columns, at its first projection, on either runtime;
  // registering the class or naming it as a base does not plan it.
  it('copies choices and enum tables when a class first projects, as the engine does', () => {
    interface Tables {
      labels: Record<string, string>
      rows: { code: string; label: string }[]
      allowed: string[]
    }
    const given: Tables[] = []
    const pair = both(lib => {
      const tables: Tables = {
        labels: { final: 'Final' },
        rows: [{ code: 'final', label: 'Final' }],
        allowed: ['final'],
      }
      const fp = new lib.FhirPathEngine({ model: lib.r4Model })
      class Looked extends fp.defineView('Observation') {
        fromRecord = this.column('status', { choices: tables.labels, default: 'none' })
        fromTable = this.column('status', { choices: tables.rows, pick: 'label', default: 'none' })
        listed = this.column('status', { enum: tables.allowed, default: 'none' })
      }
      class Sub extends fp.defineView('Observation', { base: Looked }) {
        text = this.column('code.coding.display')
      }
      class Status extends fp.defineDto('Observation') {
        status = this.column('status', { enum: tables.allowed, default: 'none' })
      }
      // Registering Status, and a call to its column, leave its own projection unplanned.
      class Caller extends fp.register(Status).defineView('Observation') {
        shown = this.column('status()')
      }
      given.push(tables)
      return { Looked, Sub, Status, Caller }
    })
    const before = { fromRecord: 'Final', fromTable: 'Final', listed: 'final' }
    for (const classes of [pair.engine, pair.precompiled]) {
      expect(outcome(classes.Looked, weight)).toEqual(before)
      expect(outcome(classes.Caller, weight)).toEqual({ shown: 'final' })
    }
    for (const tables of given) {
      tables.labels['final'] = 'Changed'
      ;(tables.rows[0] as { label: string }).label = 'Changed'
      tables.allowed.length = 0
    }
    for (const classes of [pair.engine, pair.precompiled]) {
      expect(outcome(classes.Looked, weight)).toEqual(before)
      expect(outcome(classes.Sub, weight)).toEqual({
        fromRecord: 'Changed',
        fromTable: 'Changed',
        listed: 'none',
        text: 'Body weight',
      })
      expect(outcome(classes.Status, weight)).toEqual({ status: 'none' })
    }
  })

  it('throws loudly on unsupported from() options and reserved env overrides', () => {
    const { precompiled } = both(single('Patient', 'id'))
    const row = precompiled.Row as unknown as { from(input: unknown, options?: Record<string, unknown>): unknown }
    for (const [key, value] of [
      ['strict', true],
      ['now', new Date()],
      ['trace', () => {}],
      ['vars', { x: 'id' }],
      ['functions', { f: { fn: () => [] } }],
    ] as const) {
      expect(() => row.from(amy, { [key]: value })).toThrow(FhirPathTypeError)
      expect(() => row.from(amy, { [key]: value })).toThrow(`Option '${key}' needs the engine`)
    }
    for (const name of ['context', 'resource', 'rootResource', '%resource', 'loinc', '%ucum', 'sct', 'vs-x', 'ext-x']) {
      expect(() => row.from(amy, { env: { [name]: amy } })).toThrow(FhirPathTypeError)
      expect(() => row.from(amy, { env: { [name]: amy } })).toThrow('cannot be overridden on a precompiled class')
    }
  })
})

describe('moduleAppendix', () => {
  it('imports each helper once, under its prefixed name, and attaches each class', () => {
    expect(
      moduleAppendix([
        { name: 'A', code: '$ => ({})', helpers: ['nav', 'union'] },
        { name: 'B', code: '$ => ({})', helpers: ['nav'] },
      ])
    ).toBe(
      [
        '',
        'import { defineCompiled as $fp_defineCompiled, nav as $fp_nav, union as $fp_union } from "virtual:fhirpath-ts/precompiled";',
        '$fp_defineCompiled(A, $ => ({}));',
        '$fp_defineCompiled(B, $ => ({}));',
        '',
      ].join('\n')
    )
  })
})
