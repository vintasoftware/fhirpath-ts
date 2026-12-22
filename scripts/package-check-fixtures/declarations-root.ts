// As declarations.ts, for a library that builds its engine from the root entry.
import { compile, FhirPathEngine } from 'fhirpath-ts'
import { r4Model } from 'fhirpath-ts/r4'

export const configured = new FhirPathEngine({
  model: r4Model,
  env: { limit: 1, '%label': 'x' },
  envTypes: { patient: { type: 'Patient' } },
  vars: { next: '%limit + 1' },
  functions: {
    twice: {
      signature: { result: { types: ['System.Integer'], single: true } },
      fn: (input: unknown[]) => [...input, ...input],
    },
  },
})
export class LimitRow extends configured.defineView('Patient', { callerEnv: ['who'], vars: { own: '%limit' } }) {
  readonly sum = this.column('%limit + %own')
  readonly name = this.column('name.first()')
}
export const compiledName = compile('Patient.name')
export const rootedName = compile('name', 'Patient')
export const called = configured.compile('Patient.birthDate.twice()')
