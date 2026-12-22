import { describe, expect, it } from 'vitest'

import { evaluate } from '../api/evaluate.ts'
import { R4_PRIMITIVE_PATTERNS } from './generated/primitive-patterns.ts'
import { r4Model } from './index.ts'

describe('r4Model type resolution', () => {
  it('resolves resources, datatypes, and primitives', () => {
    expect(r4Model.resolveType('Patient')).toBe('FHIR.Patient')
    expect(r4Model.resolveType('HumanName')).toBe('FHIR.HumanName')
    expect(r4Model.resolveType('string')).toBe('FHIR.string')
    expect(r4Model.resolveType('Nope')).toBeUndefined()
  })

  it('knows the type hierarchy', () => {
    expect(r4Model.isSubtypeOf('FHIR.Patient', 'FHIR.DomainResource')).toBe(true)
    expect(r4Model.isSubtypeOf('FHIR.Patient', 'FHIR.Resource')).toBe(true)
    expect(r4Model.isSubtypeOf('FHIR.Patient', 'FHIR.Patient')).toBe(true)
    expect(r4Model.isSubtypeOf('FHIR.Patient', 'FHIR.Observation')).toBe(false)
    expect(r4Model.isSubtypeOf('FHIR.Quantity', 'FHIR.Element')).toBe(true)
    expect(r4Model.isSubtypeOf('System.Integer', 'FHIR.Resource')).toBe(false)
  })

  it('lists the subtypes of a type', () => {
    expect(r4Model.subtypesOf?.('FHIR.Resource')).toEqual(expect.arrayContaining(['FHIR.Patient', 'FHIR.Bundle']))
    expect(r4Model.subtypesOf?.('DomainResource')).not.toContain('FHIR.Bundle')
    expect(r4Model.subtypesOf?.('Quantity')).toEqual(expect.arrayContaining(['FHIR.Age', 'FHIR.Duration']))
    expect(r4Model.subtypesOf?.('Patient')).toEqual([])
    expect(r4Model.subtypesOf?.('Nope')).toBeUndefined()
  })
})

describe('r4Model element lookup', () => {
  it('finds plain elements with cardinality', () => {
    expect(r4Model.getElement('FHIR.Patient', 'birthDate')).toEqual({
      types: ['date'],
      isCollection: false,
      isChoice: false,
    })
    expect(r4Model.getElement('FHIR.Patient', 'name')).toEqual({
      types: ['HumanName'],
      isCollection: true,
      isChoice: false,
    })
    expect(r4Model.getElement('FHIR.HumanName', 'given')).toEqual({
      types: ['string'],
      isCollection: true,
      isChoice: false,
    })
    expect(r4Model.getElement('FHIR.Patient', 'nope')).toBeUndefined()
    expect(r4Model.getElement('FHIR.Nope', 'x')).toBeUndefined()
  })

  it('marks required elements, choice elements included', () => {
    expect(r4Model.getElement('FHIR.Observation', 'code')?.isRequired).toBe(true)
    expect(r4Model.getElement('FHIR.Observation', 'subject')?.isRequired).toBeUndefined()
    expect(r4Model.getElement('FHIR.MedicationRequest', 'medication')?.isRequired).toBe(true)
    expect(r4Model.getElement('FHIR.Observation.component', 'code')?.isRequired).toBe(true)
  })

  it('resolves choice elements by stem name', () => {
    const value = r4Model.getElement('FHIR.Observation', 'value')
    expect(value?.isCollection).toBe(false)
    expect(value?.types).toContain('Quantity')
    expect(value?.types).toContain('string')
    expect(value?.types).toContain('CodeableConcept')
    const deceased = r4Model.getElement('FHIR.Patient', 'deceased')
    expect(deceased?.types).toEqual(['boolean', 'dateTime'])
    expect(deceased?.isChoice).toBe(true)
    expect(value?.isChoice).toBe(true)
  })

  it('types backbone elements by their path and finds their children', () => {
    expect(r4Model.getElement('FHIR.Patient', 'contact')?.types).toEqual(['Patient.contact'])
    expect(r4Model.getElement('Patient.contact', 'name')?.types).toEqual(['HumanName'])
  })

  it('gives inline components the correct base: Element vs BackboneElement', () => {
    // Patient.contact is a BackboneElement; Timing.repeat is a plain Element. The
    // generator must not hardcode BackboneElement for every inline component.
    expect(r4Model.isSubtypeOf('Patient.contact', 'BackboneElement')).toBe(true)
    expect(r4Model.isSubtypeOf('Timing.repeat', 'Element')).toBe(true)
    expect(r4Model.isSubtypeOf('Timing.repeat', 'BackboneElement')).toBe(false)
  })

  it('follows contentReference recursion', () => {
    expect(r4Model.getElement('FHIR.Questionnaire', 'item')?.types).toEqual(['Questionnaire.item'])
    expect(r4Model.getElement('Questionnaire.item', 'item')?.types).toEqual(['Questionnaire.item'])
    expect(r4Model.getElement('Questionnaire.item', 'text')?.types).toEqual(['string'])
  })

  // R4 gives these a System type code and names their FHIR type in the
  // structuredefinition-fhir-type extension.
  it.each([
    ['Patient', 'id', 'string'],
    ['HumanName', 'id', 'string'],
    ['Patient.contact', 'id', 'string'],
    ['date', 'id', 'string'],
    ['xhtml', 'id', 'string'],
    ['DeviceDefinition.classification', 'id', 'id'],
    ['Extension', 'url', 'uri'],
  ])('types %s.%s with its FHIR type, %s', (type, element, expected) => {
    expect(r4Model.getElement(`FHIR.${type}`, element)?.types).toEqual([expected])
  })

  it('keeps the System type of the value a primitive holds', () => {
    expect(r4Model.getElement('FHIR.code', 'value')?.types).toEqual(['System.String'])
    expect(r4Model.getElement('FHIR.date', 'value')?.types).toEqual(['System.Date'])
  })

  it('answers type tests on id and Extension.url from their FHIR type', () => {
    const extended = {
      resourceType: 'Patient',
      id: 'p',
      birthDate: '1970',
      _birthDate: { id: 'b' },
      extension: [{ url: 'http://example.org/a', valueString: 'a' }],
    }
    const options = { model: r4Model }
    for (const [path, type, value] of [
      ['id', 'string', 'p'],
      ['birthDate.id', 'string', 'b'],
      ['extension.url', 'uri', 'http://example.org/a'],
    ]) {
      expect(evaluate(`Patient.${path} is ${type}`, extended, options)).toEqual([true])
      expect(evaluate(`Patient.${path} as ${type}`, extended, options)).toEqual([value])
      expect(evaluate(`Patient.${path}.ofType(${type})`, extended, options)).toEqual([value])
      expect(evaluate(`Patient.${path} is System.String`, extended, options)).toEqual([false])
      expect(evaluate(`Patient.${path}.type().name`, extended, options)).toEqual([type])
    }
    // children() reads a primitive's id as navigation does.
    expect(evaluate('Patient.birthDate.children().ofType(string)', extended, options)).toEqual(['b'])
    // A uri derives from Element, not from string.
    expect(evaluate('Patient.extension.url.ofType(string)', extended, options)).toEqual([])
  })

  it('inherits elements from base types', () => {
    expect(r4Model.getElement('FHIR.Patient', 'extension')?.isCollection).toBe(true)
    expect(r4Model.getElement('FHIR.Observation', 'contained')?.types).toEqual(['Resource'])
  })
})

describe('r4Model bound code systems', () => {
  it('names the one code system of a required code binding, through inherited and backbone elements', () => {
    expect(r4Model.boundCodeSystem?.('FHIR.Patient', 'gender')).toBe('http://hl7.org/fhir/administrative-gender')
    expect(r4Model.boundCodeSystem?.('Patient.contact', 'gender')).toBe('http://hl7.org/fhir/administrative-gender')
    expect(r4Model.boundCodeSystem?.('FHIR.QuestionnaireResponse', 'status')).toBe(
      'http://hl7.org/fhir/questionnaire-answers-status'
    )
    expect(r4Model.boundCodeSystem?.('FHIR.Observation', 'status')).toBe('http://hl7.org/fhir/observation-status')
    expect(r4Model.boundCodeSystem?.('FHIR.Timing.repeat', 'durationUnit')).toBe('http://unitsofmeasure.org')
  })

  it('gives none for a binding over several code systems, a non-code element, or an unknown one', () => {
    // task-intent includes request-intent as well.
    expect(r4Model.boundCodeSystem?.('FHIR.Task', 'intent')).toBeUndefined()
    expect(r4Model.boundCodeSystem?.('FHIR.Patient', 'birthDate')).toBeUndefined()
    expect(r4Model.boundCodeSystem?.('FHIR.Patient', 'maritalStatus')).toBeUndefined()
    expect(r4Model.boundCodeSystem?.('FHIR.Patient', 'nothing')).toBeUndefined()
    expect(r4Model.boundCodeSystem?.('FHIR.Nothing', 'status')).toBeUndefined()
  })
})

describe('model-aware evaluation', () => {
  const patient = { resourceType: 'Patient', id: 'p', name: [{ given: ['Ann'] }] }

  it('the root type rule uses the hierarchy', () => {
    expect(evaluate('Resource.id', patient, { model: r4Model })).toEqual(['p'])
    expect(evaluate('DomainResource.name.given', patient, { model: r4Model })).toEqual(['Ann'])
    // A mismatched root type navigates to empty (the analyzer flags it statically).
    expect(evaluate('Observation.id', patient, { model: r4Model })).toEqual([])
  })

  it('is resolves model types for resources', () => {
    // Model-typed navigation of non-resource elements (name -> HumanName) arrives
    // with the FHIR-extras phase; resources already carry their type here.
    expect(evaluate('$this is DomainResource', patient, { model: r4Model })).toEqual([true])
    expect(evaluate('$this is Observation', patient, { model: r4Model })).toEqual([false])
  })
})

describe('r4Model value patterns', () => {
  const regexOf = (type: string) => new RegExp(`^(?:${r4Model.valuePattern?.(type) ?? ''})$`)

  it('gives each primitive the pattern its value matches whole', () => {
    expect(r4Model.valuePattern?.('FHIR.positiveInt')).toBe('[1-9][0-9]*')
    expect(r4Model.valuePattern?.('FHIR.xhtml')).toBeUndefined()
    expect(r4Model.valuePattern?.('FHIR.Coding')).toBeUndefined()
    expect(r4Model.valuePattern?.('constructor')).toBeUndefined()
  })

  it('reads whitespace as Java does, so Unicode spaces are ordinary characters', () => {
    // A JS \s also matches U+00A0 and U+3000, which would reject valid strings.
    for (const pattern of Object.values(R4_PRIMITIVE_PATTERNS)) {
      expect(pattern).not.toMatch(/\\[sS]/)
    }
    for (const type of ['string', 'markdown', 'code']) {
      for (const valid of ['a b', 'Yamada　Taro', 'A B']) {
        expect([type, valid, regexOf(type).test(valid)]).toEqual([type, valid, true])
      }
    }
    expect(regexOf('string').test('a\nb\tc')).toBe(true)
    expect(regexOf('string').test('a\fb')).toBe(false)
    expect(regexOf('code').test('a  b')).toBe(false)
    expect(regexOf('code').test(' a')).toBe(false)
    expect(regexOf('uri').test('urn:a b')).toBe(false)
  })

  it('matches every pattern in linear time', () => {
    // Runs of whitespace before an invalid character make an ambiguous pattern
    // backtrack exponentially; FHIR's own base64Binary pattern takes minutes here.
    const inputs = [
      `${'AAAA  '.repeat(2000)}!`,
      `${'a '.repeat(5000)} `,
      `${'0'.repeat(10000)}x`,
      `${'.0'.repeat(5000)}!`,
    ]
    for (const type of Object.keys(R4_PRIMITIVE_PATTERNS)) {
      const pattern = regexOf(type)
      const start = performance.now()
      for (const input of inputs) {
        pattern.test(input)
      }
      expect([type, performance.now() - start < 200]).toEqual([type, true])
    }
  })

  it('keeps the strings FHIR base64Binary matches', () => {
    const pattern = regexOf('base64Binary')
    for (const valid of ['QUJD', ' QUJD ', 'QUJD\nQUJD', 'QU==', 'QUJDQUJD']) {
      expect([valid, pattern.test(valid)]).toEqual([valid, true])
    }
    for (const invalid of ['QUJ', 'QU JD', '', 'QUJD!', 'QUJD QU']) {
      expect([invalid, pattern.test(invalid)]).toEqual([invalid, false])
    }
  })
})
