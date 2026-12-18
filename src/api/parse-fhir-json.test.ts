import { describe, expect, it } from 'vitest'

import { FhirPathTypeError } from '../errors.ts'
import { r4 } from '../r4/index.ts'
import { MAX_NUMBER_SOURCE_LENGTH } from '../values/json-numbers.ts'
import { evaluate } from './evaluate.ts'
import { parseFhirJson } from './parse-fhir-json.ts'
import { compileXFhirQuery } from './x-fhir-query.ts'

const UCUM = 'http://unitsofmeasure.org'
const observationText = `{
  "resourceType": "Observation",
  "status": "final",
  "code": { "text": "level" },
  "valueQuantity": { "value": 1.50, "unit": "mg", "system": "${UCUM}", "code": "mg" },
  "extension": [
    { "url": "http://example.org/precise", "valueDecimal": 0.12345678901234567890 },
    { "url": "http://example.org/huge", "valueDecimal": 1e999 }
  ]
}`

describe('parseFhirJson', () => {
  it('returns the JSON that JSON.parse returns', () => {
    expect(parseFhirJson(observationText)).toEqual(JSON.parse(observationText))
    expect(parseFhirJson('[1.50, "a", null, true]')).toEqual([1.5, 'a', null, true])
    expect(parseFhirJson('2.0')).toBe(2)
  })

  it('keeps the precision of a decimal element', () => {
    const exact = parseFhirJson(observationText)
    const plain = JSON.parse(observationText)
    expect(r4.evaluate('Observation.value.value.precision()', exact)).toEqual([2])
    expect(r4.evaluate('Observation.value.value.precision()', plain)).toEqual([1])
    expect(r4.evaluate('Observation.value.value.toString()', exact)).toEqual(['1.50'])
    expect(r4.evaluate('Observation.value.toString()', exact)).toEqual(["1.50 'mg'"])
    expect(r4.evaluate('Observation.value.value.lowBoundary(3).toString()', exact)).toEqual(['1.495'])
    expect(r4.evaluate('Observation.value.value.lowBoundary(3).toString()', plain)).toEqual(['1.450'])
    expect(r4.evaluate("Observation.value = 1.5 'mg'", exact)).toEqual([true])
    expect(
      r4.evaluate("Observation.extension.where(url = 'http://example.org/precise').value.toString()", exact)
    ).toEqual(['0.12345678901234567890'])
  })

  it('reads a number without a model from its text', () => {
    const exact = parseFhirJson('{ "count": 2.0, "values": [1.10, 2.50, 3], "nested": { "x": 0.50 } }')
    expect(evaluate('count is Decimal', exact)).toEqual([true])
    expect(evaluate('count is Decimal', JSON.parse('{ "count": 2.0 }'))).toEqual([false])
    expect(evaluate('values.select($this.toString())', exact)).toEqual(['1.10', '2.50', '3'])
    expect(evaluate('nested.children().toString()', exact)).toEqual(['0.50'])
    expect(evaluate('descendants().where($this is Decimal).select($this.toString())', exact)).toEqual([
      '2.0',
      '1.10',
      '2.50',
      '0.50',
    ])
    // An array passed as input or as an env value is the holder of its numbers.
    expect(evaluate('select($this.toString())', exact.values)).toEqual(['1.10', '2.50', '3'])
    expect(evaluate('%xs.select($this.toString())', undefined, { env: { xs: exact.values } })).toEqual([
      '1.10',
      '2.50',
      '3',
    ])
  })

  it('reads a weight as written', () => {
    const questionnaire = parseFhirJson(`{
      "resourceType": "Questionnaire",
      "status": "active",
      "item": [{ "linkId": "q", "type": "choice", "answerOption": [{
        "valueCoding": { "system": "urn:scores", "code": "a" },
        "extension": [{ "url": "http://hl7.org/fhir/StructureDefinition/itemWeight", "valueDecimal": 1.50 }]
      }] }]
    }`)
    const response = {
      resourceType: 'QuestionnaireResponse',
      status: 'completed',
      item: [{ linkId: 'q', answer: [{ valueCoding: { system: 'urn:scores', code: 'a' } }] }],
    } as const
    expect(r4.evaluate('item.answer.value.weight().toString()', response, { env: { questionnaire } })).toEqual(['1.50'])
  })

  it('leaves a number no Decimal holds as JSON.parse reads it', () => {
    const exact = parseFhirJson(observationText)
    expect(() => r4.evaluate("Observation.extension.where(url = 'http://example.org/huge').value + 1", exact)).toThrow(
      FhirPathTypeError
    )
    const long = `0.${'1'.repeat(MAX_NUMBER_SOURCE_LENGTH)}`
    expect(evaluate('x.toString()', parseFhirJson(`{ "x": ${long} }`))).toEqual([String(Number(long))])
  })

  it('keeps the text with its key while the number there equals it', () => {
    const exact = parseFhirJson(observationText) as { resourceType: 'Observation'; valueQuantity: { value: number } }
    expect(r4.evaluate('Observation.value.value.precision()', structuredClone(exact))).toEqual([1])
    exact.valueQuantity.value = 2.5
    expect(r4.evaluate('Observation.value.value.toString()', exact)).toEqual(['2.5'])
    // The text follows the array index, not the number: the 2.5 shifted into index 0 reads as that index's 2.50.
    const values = parseFhirJson('[2.50, 2.5]') as number[]
    values.shift()
    expect(evaluate('select($this.toString())', values)).toEqual(['2.50'])
  })

  it('writes the decimal text of a Quantity into an x-fhir-query', () => {
    const exact = parseFhirJson(observationText)
    const query = compileXFhirQuery('Observation?value-quantity={{ %v }}')
    expect(query.substitute([r4.evaluateTyped('Observation.value', exact)])).toBe(
      `Observation?value-quantity=1.50|${UCUM}|mg`
    )
  })
})
