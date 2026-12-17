import { compile, FhirPathEngine } from 'fhirpath-ts'
import { analyzeExpression } from 'fhirpath-ts/analyzer'
import plugin from 'fhirpath-ts/eslint'
import { r4 } from 'fhirpath-ts/r4'
import { createSiteFinder } from 'fhirpath-ts/sites'
import { precompileDtos } from 'fhirpath-ts/vite'
import ts from 'typescript'

new FhirPathEngine().evaluate('1 + 1')
r4.evaluate('Patient.active', { resourceType: 'Patient', active: true })
analyzeExpression('Patient.active')
createSiteFinder(ts)
void plugin.rules['no-invalid-expressions']
export const precompile = precompileDtos({ dtos: ['src/**/*.dto.ts'], onUnsupported: 'interpret' })

// A declared `type` with a compiled expression and a literal `resourceType`
// reaches the `NoInfer` overloads, the reason for the TypeScript peer floor.
const condition = {
  resourceType: 'Condition' as const,
  subject: { reference: 'Patient/example' },
  clinicalStatus: { coding: [{ code: 'active' }] },
}
const status = compile('clinicalStatus.coding.first().code', 'Condition')
export const codes: string[] = r4.evaluate(status, condition, { type: 'code' })
export const code: string | undefined = r4.first(compile('clinicalStatus.coding.code'), condition, { type: 'code' })
// @ts-expect-error a Patient expression does not accept a Condition
r4.evaluate('Patient.name.given', condition, { type: 'string' })
// @ts-expect-error a Condition-rooted expression does not accept a Patient
r4.evaluate(status, { resourceType: 'Patient' as const })
// A union of rooted expressions compares through its declared roots on every supported compiler.
const ids = { Patient: compile('id', 'Patient'), Condition: compile('id', 'Condition') }
export function idOf(resource: typeof condition | { resourceType: 'Patient' }): string | undefined {
  return r4.first(ids[resource.resourceType], resource)
}
// test() and filter() hold the input to the declared root, and filter() keeps the item type.
export const kept: (typeof condition)[] = r4.filter(
  [condition],
  compile("clinicalStatus.coding.code = 'active'", 'Condition')
)
// @ts-expect-error a Condition-rooted expression does not accept a Patient
r4.test({ resourceType: 'Patient' as const }, status)
