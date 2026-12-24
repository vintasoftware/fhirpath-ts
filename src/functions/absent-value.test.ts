import { expect, it } from 'vitest'

import { FhirPathEngine } from '../api/engine.ts'
import { FhirPathError } from '../errors.ts'
import { r4Model } from '../r4/index.ts'
import { functions } from './registry.ts'

const engine = new FhirPathEngine({ model: r4Model })
const absent = {
  extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }],
}
const patient = {
  resourceType: 'Patient',
  _active: absent,
  _birthDate: absent,
  _gender: absent,
  _multipleBirthInteger: absent,
}
const observation = { resourceType: 'Observation', valueQuantity: { _value: absent, unit: 'mg' } }

const FOCUSES = [
  ...['active', 'birthDate', 'gender', 'multipleBirth'].map(path => [path, patient] as const),
  ['value.value', observation] as const,
]
const ARGUMENTS = ['', '1', "'a'", "'a', 'b'", "'yyyy'", "'mg'", 'today()', "today(), 'day'", "$this, 'day'", '$this']

/** Functions that read the item itself, or do not read their input at all. Their own tests hold what they give. */
const READ_THE_ITEM = [
  ...['aggregate', 'all', 'children', 'coalesce', 'combine', 'count', 'defineVariable', 'descendants', 'distinct'],
  ...['empty', 'exclude', 'exists', 'extension', 'first', 'hasValue', 'iif', 'intersect', 'isDistinct', 'join', 'last'],
  ...['now', 'ofType', 'pathname', 'repeat', 'repeatAll', 'select', 'single', 'skip', 'sort', 'subsetOf'],
  ...['supersetOf', 'tail', 'take', 'timeOfDay', 'today', 'trace', 'type', 'union', 'where', 'getReferenceKey'],
]
/** Functions that answer `false`: a missing value is no Boolean, and converts to nothing. */
const ANSWER_FALSE = [
  ...['allFalse', 'allTrue', 'anyFalse', 'anyTrue', 'not'],
  ...[...functions.keys()].filter(name => name.startsWith('convertsTo')),
]

it.each([...functions.keys()].sort())('%s() reads a primitive without a value as empty', name => {
  const given = new Set<unknown>()
  for (const [path, input] of FOCUSES) {
    for (const args of ARGUMENTS) {
      try {
        engine.evaluate(`${path}.${name}(${args})`, input).forEach(value => given.add(value))
      } catch (error) {
        // A FHIRPath error names what the function refuses, such as a missing argument. Any other error is a crash.
        expect(error, `${path}.${name}(${args})`).toBeInstanceOf(FhirPathError)
      }
    }
  }
  if (!READ_THE_ITEM.includes(name)) {
    expect([...given]).toEqual(ANSWER_FALSE.includes(name) ? [false] : [])
  }
})
