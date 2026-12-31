import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { FhirPathEngine } from 'fhirpath-ts'
import { analyzeExpression } from 'fhirpath-ts/analyzer'
import plugin from 'fhirpath-ts/eslint'
import { fhirClient, medplumTerminology } from 'fhirpath-ts/medplum'
import packageMetadata from 'fhirpath-ts/package.json' with { type: 'json' }
import { r4 } from 'fhirpath-ts/r4'
import { sdcScope } from 'fhirpath-ts/sdc'
import { createSiteFinder } from 'fhirpath-ts/sites'
import { precompileDtos } from 'fhirpath-ts/vite'
import ts from 'typescript'

assert.equal(typeof FhirPathEngine, 'function')
assert.equal(typeof medplumTerminology(fhirClient('http://localhost')).lookup, 'function')
assert.deepEqual(
  r4.evaluate('Patient.name.given', {
    resourceType: 'Patient',
    name: [{ given: ['Ada'] }],
  }),
  ['Ada']
)
assert.deepEqual(analyzeExpression('Patient.name'), [])
assert.equal(plugin.meta.name, packageMetadata.name)
assert.equal(plugin.meta.version, packageMetadata.version)
const source = "import { compile } from 'fhirpath-ts'\nconst path = compile('Patient.name')"
if ('createSourceFile' in ts) {
  assert.equal(createSiteFinder(ts)(source, 'consumer.ts').length, 1)
} else {
  const ast = await import('typescript/ast')
  const sync = await import('typescript/sync')
  const api = new sync.API()
  assert.equal(createSiteFinder({ ast, sync, api })(source, 'consumer.ts').length, 1)
  api.close()
  assert.throws(() => createSiteFinder(ts), /pass `\{ ast, sync, api \}`/)
}
const sdcResponse = { resourceType: 'QuestionnaireResponse', item: [{ linkId: 'q', answer: [{ valueInteger: 2 }] }] }
const sdcQuestionnaire = { resourceType: 'Questionnaire', item: [{ linkId: 'q', type: 'integer' }] }
const [, item] = sdcScope(r4, sdcQuestionnaire).contexts(sdcResponse)
assert.deepEqual(r4.evaluate('answer.value + %qitem.linkId.length()', item.context, { vars: item.vars }), [3])

// The build plugin runs its worker from the built package, which imports the
// DTO fixture through the consumer's TypeScript and compiles its column, and
// resolves its internal virtual runtime entry without exposing a public subpath.
const precompile = precompileDtos({ dtos: 'patient.dto.fixture.ts' })
const hooks = {
  error: message => {
    throw new Error(message)
  },
  warn: message => {
    throw new Error(message)
  },
  resolve: () => Promise.resolve(null),
}
await precompile.buildStart.call(hooks)
const fixture = realpathSync(join(process.cwd(), 'patient.dto.fixture.ts'))
const compiled = await precompile.transform.call(hooks, '', fixture)
assert.match(compiled.code, /from "virtual:fhirpath-ts\/precompiled";/)
assert.match(compiled.code, /\$fp_defineCompiled\(PatientRow, /)
const runtimePath = await precompile.resolveId.call(hooks, 'virtual:fhirpath-ts/precompiled', fixture)
assert.equal(typeof runtimePath, 'string')
const precompiled = await import(pathToFileURL(runtimePath).href)
for (const helper of compiled.code.matchAll(/(\w+) as \$fp_/g)) {
  assert.notEqual(precompiled[helper[1]], undefined, helper[1])
}
