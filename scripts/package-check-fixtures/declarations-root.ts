// As declarations.ts, for a library that imports only the root entry, such as one
// whose engine comes from another package.
import { compile, FhirPathEngine, type ModelProvider } from 'fhirpath-ts'

declare const model: ModelProvider

export const configured = new FhirPathEngine({
  model,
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
