import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { describe, expect, expectTypeOf, it } from 'vitest'

import { analyzeExpression } from '../analyzer/analyze.ts'
import {
  type DtoInput,
  type DtoOptions,
  evaluateAsync,
  FhirPathEngine,
  type FhirTypeName,
  parseFhirJson,
  type ReferenceResolver,
  type TerminologyProvider,
  type ViewBaseClass,
} from '../index.ts'
import type {
  Appointment,
  Bundle,
  Condition,
  DiagnosticReport,
  Extension,
  HumanName,
  MedicationRequest,
  Observation,
  Patient,
  Questionnaire,
  QuestionnaireResponse,
  ServiceRequest,
} from '../r4/generated/type-maps.ts'
import { r4, r4Model } from '../r4/index.ts'
import { sdcScope } from '../sdc/index.ts'
import { createSiteFinder } from '../sites/index.ts'

/**
 * Every snippet in the README's "Usage recipes" section, exercised against the
 * engine. The enforcement suite at the bottom reads the section back: each
 * expression string it can extract must be one this file runs, and must pass
 * the static analyzer clean — so the README and these tests cannot drift apart.
 */

const LOINC = 'http://loinc.org'

const systolicReadings: Observation[] = [
  {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: LOINC, code: '8480-6' }] },
    valueQuantity: { value: 150, unit: 'mmHg', code: 'mm[Hg]' },
    effectiveDateTime: '2026-03-01',
  },
  {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: LOINC, code: '8480-6' }] },
    valueQuantity: { value: 120, unit: 'mmHg', code: 'mm[Hg]' },
    effectiveDateTime: '2026-01-01',
  },
  {
    resourceType: 'Observation',
    status: 'final',
    code: { coding: [{ system: LOINC, code: '8480-6' }] },
    valueQuantity: { value: 135, unit: 'mmHg', code: 'mm[Hg]' },
    issued: '2026-02-01T00:00:00Z',
  },
]

describe('README usage recipes', () => {
  it('display text with fallbacks', () => {
    const condition: Condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/p1' },
      code: { coding: [{ code: 'I10', display: 'Hypertension' }] },
    }
    expect(
      r4.first('Condition.code.select(text | coding.display.first() | coding.first().code).first()', condition)
    ).toBe('Hypertension')

    const patient: Patient = {
      resourceType: 'Patient',
      active: true,
      name: [
        { use: 'nickname', given: ['Molly'] },
        { use: 'official', given: ['Mary', 'Ann'], family: 'Miller' },
      ],
    }
    expect(
      r4.first(
        "(Patient.name.where(use = 'official') | Patient.name).first().select(iif(given.exists(), given.first().combine(family).join(' '), (text | family).first()))",
        patient
      )
    ).toBe('Mary Miller')
    expect(r4.evaluate('Patient.name.given', patient)).toEqual(['Molly', 'Mary', 'Ann'])
    expect(r4.first('Patient.name.family', patient)).toBe('Miller')
    expect(r4.test(patient, 'Patient.active = true')).toBe(true)
    expect(r4.evaluate('%threshold + 1', patient, { env: { threshold: 5 } })).toEqual([6])

    // The fallback chain named once, as an expression-defined function.
    const fp = new FhirPathEngine({
      model: r4Model,
      functions: { displayText: { expression: '(text | coding.display.first() | coding.first().code).first()' } },
    })
    const display = fp.first('Condition.code.displayText()', condition)
    expectTypeOf(display).toEqualTypeOf<string | undefined>()
    expect(display).toBe('Hypertension')
  })

  it('filter and sort a worklist', () => {
    const systolic = r4.filter(
      systolicReadings,
      "Observation.code.coding.exists(system = %loinc and code = '8480-6')",
      {
        env: { loinc: LOINC },
      }
    )
    expect(systolic).toHaveLength(3)
    const newestFirst = r4.evaluate(
      'Observation.sort((effective.ofType(dateTime) | issued).first() desc)',
      systolic
    ) as Observation[]
    expect(newestFirst.map(o => o.effectiveDateTime ?? o.issued)).toEqual([
      '2026-03-01',
      '2026-02-01T00:00:00Z',
      '2026-01-01',
    ])
  })

  it('unit-safe quantities', () => {
    const [reading] = systolicReadings
    const above = { ...reading!, valueQuantity: { ...reading!.valueQuantity, comparator: '>' as const } }
    expect(
      r4.filter([...systolicReadings, above], "value.ofType(Quantity).where(comparator.empty()) > 140 'mm[Hg]'")
    ).toHaveLength(1)
    expect(() => r4.filter([above], "value.ofType(Quantity) > 140 'mm[Hg]'")).toThrow('has a comparator')

    const weight: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { coding: [{ system: LOINC, code: '29463-7' }] },
      valueQuantity: { value: 176, unit: 'lb', code: '[lb_av]' },
    }
    const codeless = { ...weight, valueQuantity: { value: 176, unit: 'lbs' } }
    expect(r4.filter([weight, codeless], "value.ofType(Quantity).convertsToQuantity('kg')")).toEqual([weight])
    expect(r4.first("Observation.value.ofType(Quantity).toQuantity('kg').value", weight)).toBeCloseTo(79.83, 2)
  })

  it('reads FHIR JSON text with decimals as written', () => {
    const text = `{"resourceType":"Observation","status":"final","code":{},
      "valueQuantity":{"value":1.50,"unit":"mg","system":"http://unitsofmeasure.org","code":"mg"}}`
    const observation = parseFhirJson(text)
    expect(r4.evaluate('Observation.value.value.precision()', observation)).toEqual([2])
    expect(r4.evaluate('Observation.value.toString()', observation)).toEqual(["1.50 'mg'"])
  })

  it('view rows straight from project()', () => {
    const requests: MedicationRequest[] = [
      {
        resourceType: 'MedicationRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: 'Patient/p1' },
        id: 'm1',
        medicationCodeableConcept: { coding: [{ code: '123', display: 'Lisinopril' }] },
        dosageInstruction: [{ text: 'Take with food' }],
        authoredOn: '2026-05-01',
      },
      { resourceType: 'MedicationRequest', status: 'stopped', intent: 'order', subject: { reference: 'Patient/p1' } },
    ]
    const cards = r4.project(requests, {
      id: { path: '(MedicationRequest.id | %rowIndex.toString()).first()', default: '' },
      name: {
        path: '(MedicationRequest.medication.ofType(CodeableConcept).select(text | coding.display.first()) | MedicationRequest.medication.ofType(Reference).display).first()',
        default: 'Medication',
      },
      sig: { path: 'MedicationRequest.dosageInstruction.first().text', default: '' },
      isActive: { test: "MedicationRequest.status = 'active'" },
      prescribedOn: { path: 'MedicationRequest.authoredOn', default: null },
    })
    expect(cards).toEqual([
      { id: 'm1', name: 'Lisinopril', sig: 'Take with food', isActive: true, prescribedOn: '2026-05-01' },
      { id: '1', name: 'Medication', sig: '', isActive: false, prescribedOn: null },
    ])

    class MedicationRow extends r4.defineView('MedicationRequest') {
      id = this.column('id', { default: '' })

      name = this.column(
        '(medication.ofType(CodeableConcept).select(text | coding.display.first()) | medication.ofType(Reference).display).first()',
        { default: 'Medication' }
      )

      active = this.criteria("status = 'active'")
    }

    expect(r4.project(requests, MedicationRow).map(row => row.name)).toEqual(['Lisinopril', 'Medication'])
  })

  it('checks constraints', () => {
    const patient: Patient = {
      resourceType: 'Patient',
      contact: [{}],
    }
    const result = r4.checkConstraints(patient, [
      {
        key: 'pat-1',
        severity: 'error',
        human: 'Contact needs a name or telecom',
        expression: 'contact.all(name.exists() or telecom.exists())',
      },
    ])
    expect(result.valid).toBe(false)
    expect(result.issues).toHaveLength(1)
    expect(result.toOperationOutcome().issue).toHaveLength(1)
  })

  it('status labels from a code map', () => {
    const statusMeta = [
      { code: 'active', label: 'Active', tone: 'info' },
      { code: 'recurrence', label: 'Recurrence', tone: 'danger' },
      { code: 'resolved', label: 'Resolved', tone: 'neutral' },
    ] as const
    const subject = { reference: 'Patient/p1' }
    const conditions: Condition[] = [
      { resourceType: 'Condition', subject, clinicalStatus: { coding: [{ code: 'active' }] } },
      { resourceType: 'Condition', subject, clinicalStatus: { coding: [{ code: 'recurrence' }] } },
      { resourceType: 'Condition', subject },
    ]
    const rows = r4.project(conditions, {
      label: {
        path: 'Condition.clinicalStatus.coding.first().code',
        choices: statusMeta,
        pick: 'label',
        default: 'Unknown',
      },
      tone: {
        path: 'Condition.clinicalStatus.coding.first().code',
        choices: statusMeta,
        pick: 'tone',
        default: 'neutral' as const,
      },
    })
    expect(rows).toEqual([
      { label: 'Active', tone: 'info' },
      { label: 'Recurrence', tone: 'danger' },
      { label: 'Unknown', tone: 'neutral' },
    ])
  })

  it('join related resources', () => {
    const reports: DiagnosticReport[] = [
      {
        resourceType: 'DiagnosticReport',
        status: 'final',
        code: { text: 'CBC' },
        effectiveDateTime: '2026-01-06',
        basedOn: [{ reference: 'ServiceRequest/sr1' }],
      },
    ]
    const orders: ServiceRequest[] = [
      {
        resourceType: 'ServiceRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: 'Patient/p1' },
        id: 'sr1',
      },
      {
        resourceType: 'ServiceRequest',
        status: 'active',
        intent: 'order',
        subject: { reference: 'Patient/p1' },
        id: 'sr2',
      },
    ]
    const rows = r4.project(
      orders,
      {
        resultDate: {
          path: '(%report.effective.ofType(dateTime) | %report.issued).first()',
          default: null,
        },
        hasResult: { test: '%report.exists()' },
      },
      {
        env: { reports },
        envTypes: { reports: { type: 'DiagnosticReport', collection: true } },
        vars: { report: "%reports.where(basedOn.reference contains 'ServiceRequest/' + %context.id).first()" },
        varTypes: { report: { type: 'DiagnosticReport' } },
      }
    )
    expectTypeOf(rows).toEqualTypeOf<{ resultDate: string | null; hasResult: boolean }[]>()
    expect(rows).toEqual([
      { resultDate: '2026-01-06', hasResult: true },
      { resultDate: null, hasResult: false },
    ])
  })

  it('extensions, including primitive extensions', () => {
    // The generated types omit primitive-extension `_field` siblings, so the fixture casts.
    const patient = {
      resourceType: 'Patient',
      birthDate: '1984-11-02',
      _birthDate: {
        extension: [
          {
            url: 'http://hl7.org/fhir/StructureDefinition/patient-birthTime',
            valueDateTime: '1984-11-02T04:30:00Z',
          },
        ],
      },
      extension: [
        { url: 'http://example.org/fhir/StructureDefinition/preferred-pharmacy', valueString: 'Corner Pharmacy' },
      ],
    } as Patient
    expect(
      r4.first('Patient.extension(%pharmacyUrl).value.ofType(string)', patient, {
        env: { pharmacyUrl: 'http://example.org/fhir/StructureDefinition/preferred-pharmacy' },
      })
    ).toBe('Corner Pharmacy')
    expect(r4.first('Patient.birthDate.extension(%`ext-patient-birthTime`).value.ofType(dateTime)', patient)).toBe(
      '1984-11-02T04:30:00Z'
    )
  })

  it('follow references inside a Bundle', () => {
    const reading: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'BP' },
      subject: { reference: 'Patient/p1' },
    }
    const subject: Patient = { resourceType: 'Patient', id: 'p1', name: [{ family: 'Okoro', given: ['Adaeze'] }] }
    const searchset: Bundle = {
      resourceType: 'Bundle',
      type: 'searchset',
      entry: [{ resource: reading }, { resource: subject }],
    }
    expect(r4.evaluate('Bundle.entry.resource.ofType(Observation).subject.resolve().name.family', searchset)).toEqual([
      'Okoro',
    ])
  })

  it('walk nested structures', () => {
    const questionnaire: Questionnaire = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [
        {
          linkId: 'g1',
          type: 'group',
          item: [
            { linkId: 'q1', type: 'string' },
            { linkId: 'g2', type: 'group', item: [{ linkId: 'q2', type: 'boolean' }] },
          ],
        },
      ],
    }
    expect(r4.evaluate('Questionnaire.repeat(item).linkId', questionnaire)).toEqual(['g1', 'q1', 'g2', 'q2'])
  })

  it('read missing-data reasons', () => {
    const patient = {
      resourceType: 'Patient' as const,
      _birthDate: {
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
      },
      _gender: {
        extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'masked' }],
      },
    }
    expect(r4.evaluate('Patient.birthDate', patient)).toEqual([])
    expect(r4.evaluate('Patient.birthDate.exists() and Patient.birthDate.hasValue().not()', patient)).toEqual([true])
    expect(
      r4.evaluate(
        "Patient.birthDate.extension('http://hl7.org/fhir/StructureDefinition/data-absent-reason').value",
        patient
      )
    ).toEqual(['unknown'])
    expect(r4.evaluate("Patient.gender = 'male'", patient)).toEqual([false])
    expect(r4.evaluate("Patient.gender != 'male'", patient)).toEqual([true])
  })

  it('evaluate at questionnaire items', () => {
    const questionnaire: Questionnaire = {
      resourceType: 'Questionnaire',
      status: 'active',
      item: [
        {
          linkId: 'meds',
          type: 'group',
          repeats: true,
          item: [{ linkId: 'name', type: 'string' }],
        },
      ],
    }
    const response: QuestionnaireResponse = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{ linkId: 'meds', item: [{ linkId: 'name', answer: [{ valueString: 'Aspirin' }] }] }],
    }
    const scope = sdcScope(r4, questionnaire)
    const answers = [...scope.contexts(response)].map(({ context, vars }) =>
      r4.evaluate('answer.value', context, { vars })
    )
    expect(answers).toEqual([[], [], ['Aspirin']])

    const [group] = r4.evaluateTyped("QuestionnaireResponse.item.where(linkId = 'meds')", response)
    expect(r4.evaluate('item.answer.value', [group!])).toEqual(['Aspirin'])
    expect(r4.evaluate('%resource.status', [group!])).toEqual(['completed'])

    const item = response.item![0]!.item![0]!
    expect(r4.evaluate('answer.value', r4.toTyped(item, 'QuestionnaireResponse.item', { in: response }))).toEqual([
      'Aspirin',
    ])
    const declared = r4.compile('answer.value', 'QuestionnaireResponse.item')
    expect(declared.evaluate(r4.evaluateTyped('item.item', response))).toEqual(['Aspirin'])

    const root = r4.evaluateTyped('$this', response)
    const names = r4.evaluateTyped("item.where(linkId = 'meds')", root).map(medication => {
      const context = [medication]
      return r4.first("item.where(linkId = 'name').answer.value", context, { vars: scope.vars(context) })
    })
    expect(names).toEqual(['Aspirin'])

    const typedRoot = r4.toTyped(response, 'QuestionnaireResponse')
    const [meds] = r4.evaluateTyped("item.where(linkId = 'meds')", typedRoot)
    const items = r4.evaluateTyped('item', meds!)
    expect(r4.evaluate('answer.value | %context.linkId', items, { env: { context: meds } })).toEqual([
      'Aspirin',
      'meds',
    ])
    const searchset = r4.toTyped(
      { resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { resourceType: 'Medication', id: 'm1' } }] },
      'Bundle'
    )
    expect(
      r4.evaluate('entry.resource.id | %resource.status', searchset, {
        env: { context: meds, resource: typedRoot, rootResource: typedRoot },
      })
    ).toEqual(['m1', 'completed'])
  })

  it('write results back as FHIR JSON', () => {
    const response: QuestionnaireResponse = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      authored: '2025-09-16T12:34:56.000-07:00',
    }
    const [authored] = r4.evaluateTyped('authored', response)
    expect(r4.toFhirJson(authored!, 'dateTime')).toBe('2025-09-16T12:34:56.000-07:00')
    const [dose] = r4.evaluateTyped("5.5 'mg'")
    expect(r4.toFhirJson(dose!, 'Quantity')).toEqual({
      value: 5.5,
      unit: 'mg',
      system: 'http://unitsofmeasure.org',
      code: 'mg',
    })
    expect(r4.jsonElement('Observation', 'effectiveDateTime')).toEqual({
      key: 'effectiveDateTime',
      type: 'dateTime',
      isCollection: false,
      isPrimitive: true,
    })
  })

  it('build values', () => {
    const patient: Patient = { resourceType: 'Patient', gender: 'female' }
    const codings = r4.evaluate(
      "Patient.select(Coding { system: 'http://hl7.org/fhir/administrative-gender', code: gender })",
      patient
    )
    expectTypeOf(codings).toEqualTypeOf<unknown[]>()
    expect(codings).toEqual([{ system: 'http://hl7.org/fhir/administrative-gender', code: 'female' }])
    const observations = r4.evaluate(
      "Observation { status: 'final', code: CodeableConcept { text: 'BP' }, component: BackboneElement { code: CodeableConcept { text: 'Systolic' }, value: 120 'mm[Hg]' } }",
      patient
    )
    expectTypeOf(observations).toEqualTypeOf<unknown[]>()
    expect(observations).toEqual([
      {
        resourceType: 'Observation',
        status: 'final',
        code: { text: 'BP' },
        component: [
          {
            code: { text: 'Systolic' },
            valueQuantity: { value: 120, unit: 'mm[Hg]', system: 'http://unitsofmeasure.org', code: 'mm[Hg]' },
          },
        ],
      },
    ])
  })

  it('deterministic tests and debugging', () => {
    const patient: Patient = { resourceType: 'Patient', birthDate: '1984-11-02' }
    expect(r4.test(patient, 'birthDate <= today()', { now: new Date('2026-08-04T12:00:00Z') })).toBe(true)

    const traced: string[] = []
    r4.evaluate(
      "Patient.name.trace('names').given",
      { resourceType: 'Patient', name: [{ given: ['A'] }] },
      { trace: name => traced.push(name) }
    )
    expect(traced).toEqual(['names'])

    const named: Patient = { resourceType: 'Patient', name: [{ family: 'Okoro' }, { given: ['Ada'] }] }
    expect(r4.evaluate('Patient.name.where(family.empty()).pathname()', named)).toEqual(['Patient.name[1]'])
  })

  it('covers expressions used by the longer reference docs', () => {
    const patient: Patient = {
      resourceType: 'Patient',
      active: true,
      name: [{ use: 'official', family: 'Okoro', given: ['Adaeze'] }],
    }
    expect(r4.first("name.where(use = 'official').first().family", patient)).toBe('Okoro')
    expect(r4.evaluate('name.given', patient)).toEqual(['Adaeze'])
    expect(r4.test(patient, 'active = true')).toBe(true)
    expect(r4.evaluate("name.trace('names').given", patient, { trace: () => undefined })).toEqual(['Adaeze'])

    const request: MedicationRequest = {
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      subject: { reference: 'Patient/p1' },
    }
    expect(r4.test(request, "(status in ('entered-in-error' | 'draft')).not()")).toBe(true)

    const report: DiagnosticReport = {
      resourceType: 'DiagnosticReport',
      status: 'final',
      code: { coding: [{ system: LOINC, code: '58410-2' }] },
    }
    expect(
      r4.first('code.coding.where(system = %system).first().code', report, {
        env: { system: LOINC },
      })
    ).toBe('58410-2')

    expect(
      r4.test(systolicReadings[0]!, '%limit < value.count()', {
        env: { limit: 0 },
      })
    ).toBe(true)

    const response: QuestionnaireResponse = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{ linkId: 'drug', answer: [{ valueCoding: { code: 'm1' } }] }],
    }
    const [item] = r4.evaluateTyped('item', r4.toTyped(response, 'QuestionnaireResponse'))
    const [coding] = r4.evaluateTyped('answer.value', item!)
    expect(r4.evaluate('code | %context.linkId', coding!, { env: { context: item } })).toEqual(['m1', 'drug'])
    expect(
      analyzeExpression('code | %context.linkId', {
        model: r4Model,
        inputType: ['Coding', 'Quantity'],
        variables: {
          context: { types: ['FHIR.QuestionnaireResponse.item'], single: true },
          resource: { types: ['FHIR.QuestionnaireResponse'], single: true },
        },
      })
    ).toEqual([])

    // Analyze with the values the expression is evaluated with; a value typed from `{}` stands for future data.
    const evaluation = {
      env: { context: r4.toTyped({}, 'QuestionnaireResponse.item'), resource: response },
      vars: { qitem: r4.toTyped({}, 'Questionnaire.item') },
    }
    expect(
      analyzeExpression('answer.value | %qitem.linkId | %context.linkId', {
        model: r4Model,
        inputType: 'QuestionnaireResponse.item',
        ...evaluation,
      })
    ).toEqual([])
    expect(
      analyzeExpression('%qitem.answer', {
        model: r4Model,
        inputType: 'QuestionnaireResponse.item',
        ...evaluation,
      }).map(diagnostic => diagnostic.code)
    ).toEqual(['unknown-element'])
    const qitem = r4.toTyped({ linkId: 'drug', type: 'choice' }, 'Questionnaire.item')
    expect(
      r4.evaluate('answer.value | %qitem.linkId | %context.linkId', [item!], {
        env: { context: item, resource: response },
        vars: { qitem },
      })
    ).toEqual([{ code: 'm1' }, 'drug'])
  })

  it('checks the operand a type test guards against the types the test leaves', () => {
    const effective = r4.evaluateTyped(
      'effective',
      r4.toTyped(
        { resourceType: 'Observation', status: 'final', code: {}, effectivePeriod: { start: '2020-01-01' } },
        'Observation'
      )
    )
    expect(r4.evaluate('$this is dateTime implies $this.toString().exists()', effective)).toEqual([true])
    expect(
      analyzeExpression('$this is dateTime implies $this.toString().exists()', { model: r4Model, inputType: 'Period' })
    ).toEqual([])
  })

  it('covers API reference expressions in their runtime contexts', () => {
    const patient: Patient = {
      resourceType: 'Patient',
      id: 'p1',
      birthDate: '1980-01-01',
      gender: 'female',
      name: [{ family: 'Okoro' }],
    }
    expect(r4.test(patient, 'birthDate < @1990-01-01')).toBe(true)
    expect(r4.evaluate('Patient.id', patient)).toEqual(['p1'])
    expect(r4.first('Patient.name.family.first()', patient)).toBe('Okoro')
    expect(r4.evaluate('Patient.birthDate', patient)).toEqual(['1980-01-01'])
    expect(r4.evaluate('Patient.gender', patient)).toEqual(['female'])
    expect(r4.evaluate('Patient.name', patient)).toEqual([{ family: 'Okoro' }])

    const weight: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Body weight' },
      valueQuantity: { value: 80, unit: 'kg', code: 'kg' },
      effectiveDateTime: '2026-08-01T12:00:00Z',
      note: [{ text: 'Scale calibrated' }],
    }
    expect(r4.first("value.ofType(Quantity).toQuantity('[lb_av]').value", weight)).toBeCloseTo(176.3698)
    expect(r4.first('(effective.ofType(dateTime) | issued).first()', weight)).toBe('2026-08-01T12:00:00Z')
    expect(r4.evaluate('note.text', weight)).toEqual(['Scale calibrated'])
    expect(r4.test(weight, "status = 'final'")).toBe(true)
    expect(
      r4.first('(text | coding.display.first() | coding.first().code).first()', weight.code, { type: 'string' })
    ).toBe('Body weight')

    const order: ServiceRequest = {
      resourceType: 'ServiceRequest',
      id: 'order-1',
      status: 'active',
      intent: 'order',
      code: {},
      subject: { reference: 'Patient/p1' },
    }
    const report: DiagnosticReport = {
      resourceType: 'DiagnosticReport',
      status: 'final',
      code: {},
    }
    expect(
      r4.evaluate('%reports.where(orderId = %context.id).report', order, {
        env: { reports: [{ orderId: 'order-1', report }] },
      })
    ).toEqual([report])
    expect(r4.evaluate('%report.status', order, { env: { report } })).toEqual(['final'])
    expect(r4.test(patient, '$this is Patient')).toBe(true)

    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'searchset',
      entry: [{ resource: patient }],
    }
    expect(r4.evaluate('Bundle.entry.resource.ofType(Patient).name.family', bundle)).toEqual(['Okoro'])
    expect(r4.first('entry.count()', bundle)).toBe(1)
    expect(r4.filter(bundle, 'birthDate < @1990-01-01')).toEqual([patient])
    expect(r4.project(bundle, { id: 'id' })).toEqual([{ id: 'p1' }])
  })

  it('runs the API reference terminology example', async () => {
    const vitals = 'http://hl7.org/fhir/ValueSet/observation-vitalsignresult'
    const terminology: TerminologyProvider = {
      validateVS: async (valueSet, coded) => ({
        resourceType: 'Parameters',
        parameter: [
          { name: 'result', valueBoolean: valueSet === vitals && (coded as { code?: string }).code === '29463-7' },
        ],
      }),
    }
    const observation: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: {
        coding: [
          { system: LOINC, code: '29463-7' },
          { system: LOINC, code: '1234-5' },
        ],
      },
    }
    await expect(
      evaluateAsync('Observation.code.coding.where(memberOf(%vitals)).code', observation, {
        model: r4Model,
        terminology,
        env: { vitals },
      })
    ).resolves.toEqual(['29463-7'])
  })

  it('runs the API reference resolver example', async () => {
    const patient: Patient = { resourceType: 'Patient', id: '123', name: [{ given: ['Ana'] }] }
    const requests: [string, string | undefined][] = []
    const resolver: ReferenceResolver = async (reference, base) => {
      requests.push([reference, base])
      return reference === 'Patient/123' ? patient : undefined
    }
    const observation: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Body weight' },
      subject: { reference: 'Patient/123' },
    }
    await expect(
      evaluateAsync('Observation.subject.resolve().name.given', observation, { model: r4Model, resolver })
    ).resolves.toEqual(['Ana'])
    expect(requests).toEqual([['Patient/123', undefined]])
  })

  it('runs the type name and declared root examples', () => {
    const named = r4.compile('Patient.name.family')
    const declared = r4.compile('name.family', 'Patient')
    const practitioner = JSON.parse('{"resourceType":"Practitioner","name":[{"family":"Lee"}]}')
    expect(named.evaluate(practitioner)).toEqual([])
    expect(declared.evaluate(practitioner)).toEqual(['Lee'])
    expect(() => named.evaluate(practitioner, { strict: true })).toThrow(
      "Element 'Patient' is not defined on FHIR.Practitioner"
    )

    const name: HumanName = { given: ['Peter', 'James'] }
    expect(r4.compile('given', 'HumanName').evaluate(r4.toTyped(name, 'HumanName'))).toEqual(['Peter', 'James'])
    expect(r4.evaluate('HumanName.given', name)).toEqual([])
    const declaredEnv = { env: { who: { family: 'Doe' } }, envTypes: { who: { type: 'HumanName' } } } as const
    const family = r4.evaluate('%who.ofType(HumanName).family', undefined, declaredEnv)
    expectTypeOf(family).toEqualTypeOf<string[]>()
    expect(family).toEqual(['Doe'])

    const nickname: Extension = { url: 'http://example.org/nickname', valueString: 'Pete' }
    const patient: Patient = { resourceType: 'Patient', extension: [nickname] }
    expect(r4.compile("extension('http://example.org/nickname').value", 'Patient').evaluate(patient)).toEqual(['Pete'])
    expect(r4.compile('value', 'Extension').evaluate(r4.toTyped(nickname, 'Extension', { in: patient }))).toEqual([
      'Pete',
    ])
  })

  it('runs the README and API reference registration examples', () => {
    class CodeableConceptDto extends r4.defineDto('CodeableConcept') {
      displayText = this.column('(text | coding.display.first() | coding.first().code).first()')
    }
    const withConcepts = r4.register(CodeableConceptDto)
    class MedicationRequestDto extends withConcepts.defineDto('MedicationRequest') {
      medicationName = this.column('medication.ofType(CodeableConcept).displayText()')
    }
    const fp = withConcepts.register(MedicationRequestDto)
    class ProblemRow extends fp.defineView('Condition') {
      name = this.column('code.displayText()', { default: 'Condition' })
    }
    const condition: Condition = {
      resourceType: 'Condition',
      subject: { reference: 'Patient/p1' },
      code: { coding: [{ display: 'Hypertension' }] },
    }
    const request: MedicationRequest = {
      resourceType: 'MedicationRequest',
      status: 'active',
      intent: 'order',
      subject: { reference: 'Patient/p1' },
      medicationCodeableConcept: { text: 'Lisinopril' },
    }
    expectTypeOf(fp.first('Condition.code.displayText()', condition)).toEqualTypeOf<string | undefined>()
    expect(fp.first('Condition.code.displayText()', condition)).toBe('Hypertension')
    expectTypeOf(new MedicationRequestDto().medicationName).toEqualTypeOf<string | undefined>()
    expect(fp.project(request, MedicationRequestDto).medicationName).toBe('Lisinopril')
    expect(fp.project(condition, ProblemRow).name).toBe('Hypertension')
  })

  it('runs the API reference DTO examples', () => {
    class ReportRow extends r4.defineView('DiagnosticReport') {
      issued: string | undefined = this.column('issued')
    }
    const report: DiagnosticReport = {
      resourceType: 'DiagnosticReport',
      status: 'final',
      code: {},
      issued: '2026-08-01T12:00:00Z',
    }
    expect(r4.project(report, ReportRow).issued).toBe('2026-08-01T12:00:00Z')

    class ObservationRow extends r4.defineView('Observation') {
      at = this.column('(effective.ofType(dateTime) | issued).first()', { as: 'Date' })
    }
    class HeightRow extends ObservationRow {
      meters = this.column("value.ofType(Quantity).toQuantity('m').value", { default: 0 })
    }
    const height: Observation = {
      resourceType: 'Observation',
      status: 'final',
      code: { text: 'Body height' },
      valueQuantity: { value: 172, unit: 'cm', system: 'http://unitsofmeasure.org', code: 'cm' },
      effectiveDateTime: '2026-08-01T12:00:00Z',
    }
    const heightRow = r4.project(height, HeightRow)
    expectTypeOf(heightRow.meters).toEqualTypeOf<number>()
    expect(heightRow).toMatchObject({ at: new Date('2026-08-01T12:00:00Z'), meters: 1.72 })

    class ResourceDto extends r4.defineDto('Resource') {
      id = this.column('id', { required: true })

      lastUpdated = this.column('meta.lastUpdated')
    }
    class ProblemRow extends r4.defineView('Condition', { base: ResourceDto }) {
      status = this.column('clinicalStatus.coding.first().code')
    }
    const problems: (Condition & { id: string })[] = [
      { resourceType: 'Condition', id: 'c1', subject: {}, clinicalStatus: { coding: [{ code: 'active' }] } },
      { resourceType: 'Condition', id: 'c2', subject: {} },
    ]
    const problemRows = ProblemRow.from(problems)
    expectTypeOf(problemRows[0]!.status).toEqualTypeOf<string | undefined>()
    expectTypeOf(problemRows[0]!.id).toExtend<string>()
    expect(problemRows).toEqual([
      expect.objectContaining({ id: 'c1', lastUpdated: undefined, status: 'active' }),
      expect.objectContaining({ id: 'c2', status: undefined }),
    ])
    expect(ResourceDto.from({ resourceType: 'Patient', id: 'p1' }).id).toBe('p1')

    class Reports extends r4.defineDto('DiagnosticReport') {
      reportBadge = this.column("iif(status = 'final', 'Final', 'Pending')")
    }
    const fp = r4.register(Reports)
    function badgedRow<const Root extends FhirTypeName, const Options extends DtoOptions = DtoOptions>(
      fhirType: Root,
      options?: Options
    ): ViewBaseClass<typeof fp, Root, Options, { badge: string }> {
      return class BadgedRow extends fp.defineView(fhirType, options) {
        badge = this.column('%badge', { type: 'string', default: '' })
      }
    }
    class LabRow extends badgedRow('DiagnosticReport', { vars: { badge: 'reportBadge()' } }) {
      name = this.column('code.text')
    }
    expect(LabRow.from({ resourceType: 'DiagnosticReport', status: 'final', code: { text: 'CBC' } })).toEqual(
      expect.objectContaining({ badge: 'Final', name: 'CBC' })
    )
  })
})

describe('API reference DTO input examples', () => {
  it('runs the Inputs and Required columns examples', () => {
    class PatientRow extends r4.defineView('Patient') {
      id = this.column('id', { default: '' })
    }
    const matched: Patient = { resourceType: 'Patient', id: 'p1' }
    const searchset: Bundle = {
      resourceType: 'Bundle',
      type: 'searchset',
      entry: [
        { resource: matched, search: { mode: 'match' } },
        { resource: { resourceType: 'Organization' }, search: { mode: 'include' } },
      ],
    }
    const patients = r4.evaluate('Bundle.entry.resource.ofType(Patient)', searchset)
    expectTypeOf(patients).toEqualTypeOf<Patient[]>()
    expect(PatientRow.from(patients)).toEqual([expect.objectContaining({ id: 'p1' })])

    class ScheduledAppointmentRow extends r4.defineView('Appointment') {
      id = this.column('id', { required: true })

      start = this.column('start', { required: true })

      lastUpdated = this.column('meta.lastUpdated', { required: true })

      end = this.column('end')
    }
    type ScheduledAppointment = DtoInput<typeof ScheduledAppointmentRow>
    const appointment: ScheduledAppointment = {
      resourceType: 'Appointment',
      id: 'a1',
      start: '2026-03-01T09:00:00Z',
      meta: { lastUpdated: '2026-02-01T00:00:00Z' },
    }
    const row = ScheduledAppointmentRow.from(appointment)
    expectTypeOf(row.start).toExtend<string>()
    expectTypeOf(row.end).toEqualTypeOf<string | undefined>()
    const start: string = row.start
    expect(start).toBe('2026-03-01T09:00:00Z')
    expect(row).toEqual(expect.objectContaining({ id: 'a1', lastUpdated: '2026-02-01T00:00:00Z', end: undefined }))

    // A class with a required column takes no Bundle; the entries are read and
    // narrowed with a named guard, as a mapper module writes it.
    function isScheduled(appointment: Appointment): appointment is Appointment & ScheduledAppointment {
      return (
        appointment.id !== undefined && appointment.start !== undefined && appointment.meta?.lastUpdated !== undefined
      )
    }
    const booked: Appointment = {
      resourceType: 'Appointment',
      id: 'a1',
      status: 'booked',
      start: '2026-03-01T09:00:00Z',
      meta: { lastUpdated: '2026-02-01T00:00:00Z' },
      participant: [],
    }
    const proposed: Appointment = { resourceType: 'Appointment', id: 'a2', status: 'proposed', participant: [] }
    const bundle: Bundle = {
      resourceType: 'Bundle',
      type: 'collection',
      entry: [{ resource: booked }, { resource: proposed }],
    }
    // @ts-expect-error -- a Bundle entry cannot prove `start`
    expect(ScheduledAppointmentRow.from(bundle)).toHaveLength(2)
    const appointments = r4.evaluate('Bundle.entry.resource.ofType(Appointment)', bundle)
    expect(ScheduledAppointmentRow.from(appointments.filter(isScheduled)).map(item => item.id)).toEqual(['a1'])
    // For one resource, a spread carries the narrowed properties into a new object.
    const { id: bookedId, start: bookedStart } = booked
    const lastUpdated = booked.meta?.lastUpdated
    if (bookedId !== undefined && bookedStart !== undefined && lastUpdated !== undefined) {
      const one = ScheduledAppointmentRow.from({
        ...booked,
        id: bookedId,
        start: bookedStart,
        meta: { ...booked.meta, lastUpdated },
      })
      expectTypeOf(one).toEqualTypeOf<ScheduledAppointmentRow>()
      expect(one.start).toBe('2026-03-01T09:00:00Z')
    }
  })
})

describe('README usage recipes: enforcement', () => {
  const readme = readFileSync(fileURLToPath(new URL('../../README.md', import.meta.url)), 'utf8')
  const sectionStart = readme.indexOf('\n## Usage recipes')
  const section = readme.slice(sectionStart + 1, readme.indexOf('\n## ', sectionStart + 1))
  // The fences omit the import boilerplate the section's intro relies on; the
  // walker needs it to trust `r4`, so scan each fence with it prepended.
  const IMPORT_HEADER = "import { r4 } from 'fhirpath-ts/r4'\n"
  const findExpressionSites = createSiteFinder(ts)
  const readmeExpressions = [...section.matchAll(/```ts\n([\s\S]*?)```/g)].flatMap(fence =>
    findExpressionSites(IMPORT_HEADER + fence[1]!, 'recipe.ts').map(site => site.expression)
  )

  it('extracts the section and its expression strings', () => {
    expect(sectionStart).toBeGreaterThan(-1)
    expect(readmeExpressions.length).toBeGreaterThanOrEqual(15)
  })

  it('runs every static README expression in this file', () => {
    const tested = new Set(
      findExpressionSites(readFileSync(fileURLToPath(import.meta.url), 'utf8'), 'recipes.test.ts', {
        localImports: true,
      }).map(site => site.expression)
    )
    for (const expression of readmeExpressions) {
      expect(tested.has(expression), `README expression not exercised by these tests: ${expression}`).toBe(true)
    }
  })

  it('every static README expression passes the analyzer', () => {
    // What the snippets' surrounding code passes via `env`, `vars`, and
    // `functions` (plus project()'s row variables), declared the way a
    // consumer's CI would.
    const variables = {
      loinc: { types: ['System.String'], single: true },
      pharmacyUrl: { types: ['System.String'], single: true },
      reports: {},
      report: {},
      rowIndex: { types: ['System.Integer'], single: true },
      rowTotal: { types: ['System.Integer'], single: true },
    }
    const functions = {
      displayText: { expression: '(text | coding.display.first() | coding.first().code).first()' },
    }
    for (const expression of readmeExpressions) {
      expect(analyzeExpression(expression, { model: r4Model, variables, functions }), expression).toEqual([])
    }
  })
})
