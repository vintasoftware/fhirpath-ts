// A library built on fhirpath-ts exports its engines, DTOs, and expressions with
// `declaration: true`. The compiler then writes each inferred type into a .d.ts,
// and fails with TS2742 when no entry point exports a type it must name. This
// file imports only the r4 entry, as such a library may. Add an export here when
// the API gains a new kind of value that a library can export.
import { r4 } from 'fhirpath-ts/r4'

export class NameDto extends r4.defineDto('HumanName') {
  readonly family = this.column('family')
  readonly period = this.column('period')
  readonly hasFamily = this.criteria('family.exists()')
}
export class ConceptDto extends r4.defineDto('CodeableConcept', { env: { system: 'http://loinc.org' } }) {
  readonly code = this.column('coding.where(system = %system).code.first()')
}
export const engine = r4.register(NameDto, ConceptDto)

export class ResourceRow extends engine.defineView('Resource') {
  readonly id = this.column('id', { required: true })
}
export class PatientRow extends engine.defineView('Patient', {
  base: ResourceRow,
  env: { use: 'official' },
  vars: { official: 'name.where(use = %use).first()' },
  callerEnv: { clinic: { type: 'Organization' } },
}) {
  readonly family = this.column('%official.family()')
  readonly clinic = this.column('%clinic.name', { default: '' })
  readonly gender = this.column('gender', { choices: { male: 'M', female: 'F' } })
  readonly born = this.column('birthDate', { as: 'Date' })
  readonly names = this.column('name', { collection: true })
}
export class ComponentRow extends engine.defineView('Observation.component') {
  readonly value = this.column('value.ofType(Quantity).value')
}

export const compiled = r4.compile('Patient.name.given')
export const rooted = r4.compile('name.given', 'Patient')
export const datatype = r4.compile('given', 'HumanName')
export const names = r4.evaluate('Patient.name', { resourceType: 'Patient' })
export const typed = r4.evaluateTyped('Patient.name', { resourceType: 'Patient' })
export const constraints = r4.checkConstraints({ resourceType: 'Patient' }, [])
export const rows = engine.project([{ resourceType: 'Patient' as const, id: 'p' }], { id: 'id', active: 'active' })
export const patientRows = PatientRow.from([{ resourceType: 'Patient' as const, id: 'p' }])
