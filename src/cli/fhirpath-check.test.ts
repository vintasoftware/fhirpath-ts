import { spawnSync } from 'node:child_process'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { describe, expect, it } from 'vitest'

import { tempDirectory } from '../testing/temp-directory.ts'

// Each test spawns the CLI, and a run whose files need types also builds a
// TypeScript program, as the program-backed tests in sites.test.ts do.
describe('fhirpath-check CLI', { timeout: 15_000 }, () => {
  const cli = resolve(import.meta.dirname, 'fhirpath-check.ts')

  function run(args: string[], cwd?: string): { status: number; output: string } {
    // The file half needs no imports; every test that only checks literals passes
    // --no-import so a stray *.dto.ts in the working directory cannot affect it.
    const result = spawnSync(process.execPath, [cli, ...args], {
      encoding: 'utf8',
      ...(cwd !== undefined && { cwd }),
    })
    return { status: result.status ?? 0, output: `${result.stdout}${result.stderr}` }
  }

  it("resolves calls between a file's own DTO columns, and flags a near-miss", () => {
    const directory = tempDirectory('fhirpath-check-dto-')
    const dto = (call: string): string =>
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "class ConceptDto extends r4.defineDto('CodeableConcept') {",
        "  displayText = this.column('(text | coding.display.first()).first()')",
        '}',
        'const fp = r4.register(ConceptDto)',
        "class WeightRow extends fp.defineView('Observation') {",
        `  name = this.column('${call}', { type: 'string', default: '' })`,
        '}',
      ].join('\n')
    const good = join(directory, 'good.ts')
    writeFileSync(good, dto('code.displayText()'))
    expect(run(['--no-import', good]).status).toBe(0)
    const typo = join(directory, 'typo.ts')
    writeFileSync(typo, dto('code.displayTxt()'))
    const result = run(['--no-import', typo])
    expect(result.status).toBe(1)
    expect(result.output).toContain("Unrecognized function 'displayTxt' — did you mean 'displayText'?")
  })

  it('passes clean files and fails files with bad expressions', () => {
    const directory = tempDirectory('fhirpath-check-')
    const clean = join(directory, 'clean.ts')
    writeFileSync(clean, 'const q = fhirpath`Patient.name.given`\n')
    const dirty = join(directory, 'dirty.ts')
    writeFileSync(
      dirty,
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        'const bad = fhirpath`Patient.nope`',
        "const worse = compile('Patient.name.frobnicate()')",
        "const rows = r4.project(patients, { given: 'name..given' })",
        "const checked = r4.checkConstraints(patient, [{ key: 'x-1', expression: 'name.frobnicate()' }])",
        '',
      ].join('\n')
    )

    const ok = run(['--no-import', clean])
    expect(ok.status).toBe(0)
    expect(ok.output).toContain('no problems found')

    const failed = run(['--no-import', clean, dirty])
    expect(failed.status).toBe(1)
    expect(failed.output).toContain('dirty.ts:2:')
    expect(failed.output).toContain('unknown-element')
    expect(failed.output).toContain('unknown-function')
    expect(failed.output).toContain('dirty.ts:4:')
    expect(failed.output).toContain('syntax')
    expect(failed.output).toContain('dirty.ts:5:')
    expect(failed.output).toContain('4 problem(s) found')
  })

  it("discovers, imports and analyzes the project's *.dto.ts modules", () => {
    const directory = tempDirectory('fhirpath-check-project-')
    // A package link, so the DTO module's `fhirpath-ts` import resolves the way
    // it would in a real project.
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'patient.dto.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        '',
        'const base = new FhirPathEngine({ model: r4Model })',
        '',
        "export class ConceptDto extends base.defineDto('CodeableConcept') {",
        "  displayText = this.column('(text | coding.display.first()).first()')",
        '}',
        '',
        '// Module-private on purpose: each DTO carries the engine it was defined on,',
        '// so the engine does not have to be exported to be found.',
        'const fp = base.register(ConceptDto)',
        '',
        "export class ProblemRow extends fp.defineView('Condition') {",
        '  // Resolves only through the engine above.',
        "  name = this.column('code.displayText()', { default: '' })",
        '',
        "  statusCode = this.column('clinicalStatus.coding.first().codee')",
        '}',
        '',
        'export const rows = (input: unknown[]): unknown => fp.project(input, ProblemRow)',
      ].join('\n')
    )
    const result = run([], directory)
    expect(result.status).toBe(1)
    // The valid cross-DTO call is silent; the typo is reported with a position
    // and the member it came from.
    expect(result.output).not.toContain('displayText')
    expect(result.output).toMatch(/patient\.dto\.ts:\d+:\d+ ProblemRow\.statusCode \[unknown-element\]/)
    expect(result.output).toContain('analyzed 2 DTO(s) from 1 module(s)')
  })

  it('checks each DTO against the engine it was defined on, not the others', () => {
    const directory = tempDirectory('fhirpath-check-own-engine-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'shared.dto.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        '',
        "const reports = new FhirPathEngine({ model: r4Model, envTypes: { report: { type: 'DiagnosticReport' } } })",
        'const subjects = new FhirPathEngine({',
        '  model: r4Model,',
        "  vars: { subject: '{}', loose: '{}' },",
        "  varTypes: { subject: { type: 'Patient' } },",
        '})',
        '',
        "export class ReportRow extends reports.defineView('Observation') {",
        "  statusLength = this.column('%report.status.first().length()', { type: 'integer' })",
        '}',
        '',
        "export class SubjectRow extends subjects.defineView('Observation') {",
        "  given = this.column('%subject.name.given')",
        '',
        "  loose = this.column('%loose')",
        '',
        '  // Declared by the other engine only.',
        "  report = this.column('%report.status')",
        '}',
      ].join('\n')
    )

    const result = run([], directory)
    expect(result.status).toBe(1)
    expect(result.output).toMatch(/shared\.dto\.ts:\d+:\d+ SubjectRow\.report \[unknown-variable\]/)
    expect(result.output).not.toContain('ReportRow')
    expect(result.output).toContain('analyzed 2 DTO(s) from 1 module(s)')
  })

  it('reports a registered column called on a focus its own fhirType rules out', () => {
    const directory = tempDirectory('fhirpath-check-input-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'patient.dto.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        '',
        "export class ConceptDto extends r4.defineDto('CodeableConcept') {",
        "  displayText = this.column('(text | coding.display.first()).first()')",
        '}',
        '',
        'const fp = r4.register(ConceptDto)',
        '',
        "export class ProblemRow extends fp.defineView('Condition') {",
        '  // A CodeableConcept column, reached on a string.',
        "  name = this.column('subject.reference.displayText()', { type: 'string', default: '' })",
        '}',
        '',
        'export const rows = (input: unknown[]): unknown => fp.project(input, ProblemRow)',
      ].join('\n')
    )
    const result = run([], directory)
    expect(result.status).toBe(1)
    expect(result.output).toMatch(/patient\.dto\.ts:\d+:\d+ ProblemRow\.name \[input-type\]/)
    expect(result.output).toContain('displayText() expects FHIR.CodeableConcept as input, found FHIR.string')
  })

  it('says so when nothing matches, and skips the DTO half on --no-import', () => {
    const directory = tempDirectory('fhirpath-check-empty-')
    writeFileSync(join(directory, 'plain.ts'), 'const q = fhirpath`Patient.name.given`\n')
    const matched = run([], directory)
    expect(matched.status).toBe(0)
    expect(matched.output).toContain('no DTO modules matched **/*.dto.ts')
    const skipped = run(['--no-import', 'plain.ts'], directory)
    expect(skipped.status).toBe(0)
    expect(skipped.output).not.toContain('no DTO modules matched')
  })

  it('expands a glob the shell passes on, and says so when it selects no file', () => {
    const directory = tempDirectory('fhirpath-check-glob-')
    for (const folder of ['src/deep', 'node_modules/other']) {
      mkdirSync(join(directory, folder), { recursive: true })
    }
    writeFileSync(join(directory, 'src/a.ts'), 'const q = fhirpath`Patient.nme`\n')
    writeFileSync(join(directory, 'src/deep/b.ts'), 'const q = fhirpath`Patient.gendr`\n')
    writeFileSync(join(directory, 'node_modules/other/c.ts'), 'const q = fhirpath`Patient.actve`\n')
    const { status, output } = run(['--no-import', '**/*.ts'], directory)
    expect(status).toBe(1)
    expect(output).toContain(`${join('src', 'a.ts')}:1`)
    expect(output).toContain(`${join('src', 'deep', 'b.ts')}:1`)
    expect(output).not.toContain('c.ts')
    const none = run(['--no-import', 'lib/**/*.ts'], directory)
    expect(none.status).toBe(2)
    expect(none.output).toContain('no file matches lib/**/*.ts')
  })

  it('exits with usage when there is nothing to do', () => {
    const result = run(['--no-import'])
    expect(result.status).toBe(2)
    expect(result.output).toContain('usage:')
  })

  it('resolves an engine imported from another local module', () => {
    const directory = tempDirectory('fhirpath-check-imported-engine-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({ model: r4Model })',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'shared.ts'),
      [
        "import { fp } from './engine.ts'",
        "const patient = { resourceType: 'Patient' as const }",
        "fp.compile('Patient.nam1')",
        "fp.evaluate('Patient.nam2', patient)",
        "fp.first('Patient.nam3', patient)",
        "fp.test(patient, 'Patient.nam4.exists()')",
        "fp.filter([patient], 'Patient.nam5.exists()')",
        "fp.project([patient], { x: 'Patient.nam6' })",
        "fp.evaluateTyped('Patient.nam7', patient)",
      ].join('\n')
    )

    const result = run(['--no-import', 'shared.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output.match(/\[unknown-element\]/g)).toHaveLength(7)
    expect(result.output).not.toContain('[warning:skipped]')
  })

  it('checks relative expressions against a typed input, and reports the ones it cannot type', () => {
    const directory = tempDirectory('fhirpath-check-input-type-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        "const fp = new FhirPathEngine({ model: r4Model, env: { loinc: 'http://loinc.org' } })",
        "const condition = { resourceType: 'Condition' as const, subject: {} }",
        "const observation = { resourceType: 'Observation' as const, status: 'final' as const, code: {} }",
        'declare const untyped: unknown',
        "fp.first('clinicalStatuz.coding.first().code', condition)",
        "fp.test(condition, 'clinicalStatuz.exists()')",
        "fp.first('code.coding.where(system = %loinc).code', observation)",
        "fp.first('code.coding.where(system = %nope).code', observation)",
        "fp.first('code.coding', untyped)",
        "fp.evaluate('clinicalStatus', [condition])",
      ].join('\n')
    )

    // The typed input gives each relative path its root, the call's own
    // variables are still checked, a lowercase root is an element, and the
    // two inputs that give no single type are warnings.
    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output.split('\n').map(line => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'source.ts:7:11 [unknown-element]',
      'source.ts:8:21 [unknown-element]',
      'source.ts:10:38 [unknown-variable]',
      'source.ts:11:11 [warning:unchecked-navigation]',
      'source.ts:12:14 [warning:unchecked-navigation]',
      'fhirpath-check: 3',
      '',
    ])

    const strict = run(['--strict', '--no-import', 'source.ts'], directory)
    expect(strict.output).toContain('source.ts:12:14 [unchecked-navigation]')
    expect(strict.output).toContain('5 problem(s) found')
  })

  it.each([
    ['first().statuss', "[unknown-element] Element 'statuss' is not defined on FHIR.ServiceRequest"],
    ['where(statuss = %wanted.status)', "[unknown-element] Element 'statuss' is not defined on FHIR.ServiceRequest"],
    ['first().toString()', '[operand-type] toString() converts primitive values'],
  ])('checks a typed input that only a function reads in %s', (expression, message) => {
    const directory = tempDirectory('fhirpath-check-function-input-')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "const order = { resourceType: 'ServiceRequest' as const }",
        `r4.evaluate('${expression}', order, { env: { wanted } })`,
      ].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain(message)
  })

  it('checks a compiled expression where it is compiled, not where it is evaluated', () => {
    const directory = tempDirectory('fhirpath-check-compiled-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { compile, CompiledExpression } from 'fhirpath-ts'",
        "import { r4 } from 'fhirpath-ts/r4'",
        "const condition = { resourceType: 'Condition' as const, subject: {} }",
        "const status = compile('clinicalStatuz.coding.first().code', 'Condition')",
        "const bound = r4.compile('clinicalStatuz', 'Condition')",
        "const built = new CompiledExpression('Condition.clinicalStatuz')",
        'declare const text: string',
        'const dynamic = compile(text)',
        'r4.evaluate(status, condition)',
        'r4.first(built, condition)',
        'r4.evaluate(dynamic, condition)',
        'bound.evaluate(condition)',
      ].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.output.split('\n').map(line => line.split(' ').slice(0, 2).join(' '))).toEqual([
      'source.ts:4:25 [unknown-element]',
      'source.ts:5:27 [unknown-element]',
      'source.ts:6:49 [unknown-element]',
      'source.ts:8:25 [warning:skipped]',
      'fhirpath-check: 3',
      '',
    ])
  })

  it('does not trust an unrelated type merely named FhirPathEngine', () => {
    const directory = tempDirectory('fhirpath-check-foreign-engine-')
    writeFileSync(
      join(directory, 'foreign.ts'),
      [
        'export class FhirPathEngine {',
        '  first(_expression: string, _input: unknown): unknown { return undefined }',
        '}',
        'export const fp = new FhirPathEngine()',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      ["import { fp } from './foreign.ts'", "fp.first('Patient.nam1', patient)"].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).toBe('fhirpath-check: no problems found\n')
  })

  it('imports DTO modules matched by an absolute --dtos pattern', () => {
    const directory = tempDirectory('fhirpath-check-absolute-dtos-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'problem.dto.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "export class ProblemRow extends r4.defineView('Condition') {",
        "  status = this.column('clinicalStatus.codingg.first().code')",
        '}',
      ].join('\n')
    )
    // The pattern is absolute and the process runs elsewhere, so a match joined
    // onto the working directory would not exist.
    const result = run(['--dtos', join(directory, '*.dto.ts')], tmpdir())
    expect(result.status).toBe(1)
    expect(result.output).toContain('analyzed 1 DTO(s) from 1 module(s)')
    expect(result.output).toContain("Element 'codingg' is not defined on FHIR.CodeableConcept")
  })

  it('uses imported engine environment for source sites', () => {
    const directory = tempDirectory('fhirpath-check-source-env-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'new FhirPathEngine({ model: r4Model, env: { known: 1 } })',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      ["import { fhirpath } from 'fhirpath-ts'", "fhirpath('%known = %misspelled', 'Patient')"].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain('Undefined environment variable %misspelled')
    expect(result.output).not.toContain('Undefined environment variable %known')
  })

  // A called column binds no variable: neither the engine's vars nor the call's own hide its read.
  it('reports a source call to a column that reads a var, whatever vars the engine or the call declare', () => {
    const directory = tempDirectory('fhirpath-check-called-var-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'status.dto.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        "const base = new FhirPathEngine({ model: r4Model, vars: { ev: 'status' } })",
        "export class StatusDto extends base.defineDto('Observation') {",
        "  status = this.column('%ev')",
        '}',
        'export const fp = base.register(StatusDto)',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'use.ts'),
      [
        "import { fp } from './status.dto.ts'",
        "const obs = { resourceType: 'Observation', status: 'final', code: { text: 'w' } } as const",
        "fp.evaluate('status()', obs)",
        "fp.evaluate('status()', obs, { vars: { ev: 'status' } })",
        "fp.evaluate('%ev', obs)",
      ].join('\n')
    )

    const result = run(['use.ts'], directory)
    expect(result.status).toBe(1)
    const reports = result.output.match(
      /Column 'status\(\)' reads %ev from its caller's env; the variable 'ev' does not reach a column that runs as a function/g
    )
    expect(reports).toHaveLength(2)
    expect(result.output).not.toContain('Undefined environment variable %ev')
  })

  it('keeps loaded default vars ordered when per-call vars replace their declarations', () => {
    const directory = tempDirectory('fhirpath-check-source-var-order-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({',
        '  model: r4Model, strict: true,',
        "  vars: { a: '%resource' },",
        "  varTypes: { a: { type: 'Patient' } },",
        '})',
        "const observation = { resourceType: 'Observation', status: 'final' }",
        "fp.evaluate('%b', observation, {",
        "  vars: { b: '%a.status', a: '%resource' },",
        "  varTypes: { a: { type: 'Observation' } },",
        '})',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { fp } from './engine.ts'",
        "fp.evaluate('%b', observation, {",
        "  vars: { b: '%a.status', a: '%resource' },",
        "  varTypes: { a: { type: 'Observation' } },",
        '})',
      ].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).toContain('no problems found')
    expect(result.output).not.toContain('unknown-element')
  })

  it("keeps the engine's varTypes under a call's, as an evaluation merges them", () => {
    const directory = tempDirectory('fhirpath-check-merged-var-types-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({',
        '  model: r4Model,',
        "  vars: { p: '%resource' },",
        "  varTypes: { p: { type: 'Patient' } },",
        '})',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { fp } from './engine.ts'",
        "fp.evaluate('%p.status', patient, { vars: { q: '1' }, varTypes: { q: { type: 'System.Integer' } } })",
        "fp.evaluate('%p.status', patient, { varTypes: { [name]: { type: 'Observation' } } })",
      ].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain("source.ts:2:17 [unknown-element] Element 'status' is not defined on FHIR.Patient")
    // The unnamed declaration may be of %p, so the element is unchecked.
    expect(result.output).toContain('source.ts:3:17 [warning:unchecked-navigation]')
  })

  it('does not give an analyzeExpression call the engine default varTypes', () => {
    const directory = tempDirectory('fhirpath-check-analyzer-var-types-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({',
        '  model: r4Model,',
        "  vars: { p: '%resource' },",
        "  varTypes: { p: { type: 'Patient' } },",
        '})',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { analyzeExpression } from 'fhirpath-ts/analyzer'",
        "import { fp } from './engine.ts'",
        "analyzeExpression('%p.status', { inputType: 'Patient', variables: { p: {} } })",
      ].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('unknown-element')
  })

  it('drops default function declarations when a call may replace them', () => {
    const directory = tempDirectory('fhirpath-check-open-functions-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({',
        '  model: r4Model,',
        '  functions: {',
        "    myFn: { fn: () => [], minArity: 0, maxArity: 0, signature: { result: { types: ['Patient'], single: true } } },",
        '  },',
        '})',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { fp } from './engine.ts'",
        "fp.evaluate('myFn(1).status', patient, { functions: hostFunctions })",
        "fp.evaluate('myFn().status', patient, { ...options })",
        "fp.evaluate('myFn().status', patient)",
      ].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).not.toContain('wrong-arity')
    expect(result.output).not.toContain('source.ts:2:')
    expect(result.output).not.toContain('source.ts:3:')
    expect(result.output).toContain("source.ts:4:21 [unknown-element] Element 'status' is not defined on FHIR.Patient")
  })

  it('drops stale default varTypes when an options spread may replace them', () => {
    const directory = tempDirectory('fhirpath-check-source-var-spread-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({',
        '  model: r4Model, strict: true,',
        "  vars: { a: '%resource' },",
        "  varTypes: { a: { type: 'Patient' } },",
        '})',
        "const observation = { resourceType: 'Observation', status: 'final' }",
        "const shared = { varTypes: { a: { type: 'Observation' } } }",
        "fp.evaluate('%b', observation, {",
        '  ...shared,',
        "  vars: { a: '%resource', b: '%a.status' },",
        '})',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { fp } from './engine.ts'",
        "const shared = { varTypes: { a: { type: 'Observation' } } }",
        "fp.evaluate('%b', observation, {",
        '  ...shared,',
        "  vars: { a: '%resource', b: '%a.status' },",
        '})',
      ].join('\n')
    )

    const result = run(['--dtos', 'engine.ts', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).toContain('warning:unchecked-navigation')
    expect(result.output).not.toContain('unknown-element')
  })

  it('associates project columns with inline env and vars without false unknown-variable errors', () => {
    const directory = tempDirectory('fhirpath-check-project-vars-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'recipe.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'const r4 = new FhirPathEngine({ model: r4Model })',
        'r4.project(orders, {',
        "  resultDate: { path: '(%report.effective.ofType(dateTime) | %report.issued).first()', default: null },",
        "  hasResult: { test: '%report.exists()' },",
        '}, {',
        '  env: { reports },',
        "  vars: { report: '%reports.where(orderId = %context.id).report' },",
        '})',
      ].join('\n')
    )

    const result = run(['--no-import', 'recipe.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).not.toContain('unknown-variable')
    expect(result.output).toContain('warning:unchecked-navigation')
  })

  it('checks var expressions on non-project EvaluateOptions calls', () => {
    const directory = tempDirectory('fhirpath-check-evaluate-vars-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "const patient = { resourceType: 'Patient' as const }",
        "r4.evaluate('%v.exists()', patient, { vars: { v: 'Patient.nam1' } })",
      ].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain("Element 'nam1' is not defined on FHIR.Patient")
    expect(result.output).not.toContain('[warning:skipped]')
  })

  it('reports variables hidden by computed env keys as unchecked, not unknown', () => {
    const directory = tempDirectory('fhirpath-check-open-vars-')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "const patient = { resourceType: 'Patient' as const }",
        "r4.evaluate('%hidden.exists()', patient, { env: { [key]: 1 } })",
      ].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).toContain('warning:unchecked-variable')
    expect(result.output).toContain('%hidden')
    expect(result.output).not.toContain('unknown-variable')

    const strict = run(['--strict', '--no-import', 'source.ts'], directory)
    expect(strict.status).toBe(1)
    expect(strict.output).toContain('[unchecked-variable]')
  })

  it('does not trust declarations or var bodies that a spread may overwrite', () => {
    const directory = tempDirectory('fhirpath-check-overwritten-options-')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "r4.evaluate('%x.status', patient, {",
        "  env: { x: observation }, envTypes: { x: { type: 'Patient' } }, ...unknownOptions,",
        '})',
        "r4.evaluate('%bad', patient, { vars: { bad: '%typo', ...{ bad: 'true' } } })",
      ].join('\n')
    )

    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(0)
    expect(result.output).toContain('warning:unchecked-variable')
    expect(result.output).toContain('warning:skipped')
    expect(result.output).not.toContain('unknown-element')
    expect(result.output).not.toContain('%typo')
  })

  it('reads the types and the positions of a file that starts with a byte order mark', () => {
    const directory = tempDirectory('fhirpath-check-bom-')
    writeFileSync(
      join(directory, 'source.ts'),
      [
        '\uFEFFdeclare class FhirPathEngine { first(expression: unknown, input?: unknown): unknown }',
        "declare const patient: { resourceType: 'Patient' }",
        'const fp = new FhirPathEngine()',
        "fp.first('nam1', patient)",
      ].join('\n')
    )
    const result = run(['--no-import', 'source.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain("source.ts:4:11 [unknown-element] Element 'nam1' is not defined on FHIR.Patient")
  })

  it('resolves tsconfig paths from the config file directory, not the working directory', () => {
    const directory = tempDirectory('fhirpath-check-tsconfig-paths-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    mkdirSync(join(directory, 'lib'))
    mkdirSync(join(directory, 'app'))
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          strict: true,
          allowImportingTsExtensions: true,
          noEmit: true,
          baseUrl: '.',
          paths: { '@app/*': ['./lib/*'] },
        },
      })
    )
    writeFileSync(
      join(directory, 'lib', 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({ model: r4Model })',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'app', 'shared.ts'),
      [
        "import { fp } from '@app/engine.ts'",
        "const patient = { resourceType: 'Patient' as const }",
        "fp.first('Patient.nam1', patient)",
      ].join('\n')
    )

    // The tsconfig sits in an ancestor of the working directory, so its paths
    // only resolve when parsed relative to its own directory.
    const result = run(['--no-import', 'shared.ts'], join(directory, 'app'))
    expect(result.status).toBe(1)
    expect(result.output).toContain("Element 'nam1' is not defined on FHIR.Patient")
    expect(result.output).not.toContain('[warning:skipped]')
  })

  it("uses each selected source file's nearest tsconfig in a monorepo", () => {
    const directory = tempDirectory('fhirpath-check-monorepo-tsconfigs-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { strict: true, module: 'esnext', moduleResolution: 'bundler' },
      })
    )

    const sources: string[] = []
    for (const packageName of ['one', 'two']) {
      const packageDirectory = join(directory, 'packages', packageName)
      mkdirSync(join(packageDirectory, 'src'), { recursive: true })
      writeFileSync(
        join(packageDirectory, 'tsconfig.json'),
        JSON.stringify({
          extends: '../../tsconfig.json',
          compilerOptions: {
            allowImportingTsExtensions: true,
            noEmit: true,
            baseUrl: '.',
            paths: { [`@${packageName}-engine`]: ['./src/engine.ts'] },
          },
        })
      )
      writeFileSync(
        join(packageDirectory, 'src', 'engine.ts'),
        [
          "import { FhirPathEngine } from 'fhirpath-ts'",
          "import { r4Model } from 'fhirpath-ts/r4'",
          'export const fp = new FhirPathEngine({ model: r4Model })',
        ].join('\n')
      )
      const source = join('packages', packageName, 'src', 'source.ts')
      sources.push(source)
      writeFileSync(
        join(directory, source),
        [
          `import { fp } from '@${packageName}-engine'`,
          "const patient = { resourceType: 'Patient' as const }",
          `fp.first('Patient.${packageName}Typo', patient)`,
        ].join('\n')
      )
    }

    // The command runs at the workspace root, but each package owns the paths
    // needed to prove that its locally imported receiver is a FhirPathEngine.
    const result = run(['--no-import', ...sources], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain(
      `${join('packages', 'one', 'src', 'source.ts')}:3:19 [unknown-element] Element 'oneTypo'`
    )
    expect(result.output).toContain(
      `${join('packages', 'two', 'src', 'source.ts')}:3:19 [unknown-element] Element 'twoTypo'`
    )
    expect(result.output).not.toContain('[warning:skipped]')
  })

  it('keeps its resolution defaults under a partial tsconfig', () => {
    const directory = tempDirectory('fhirpath-check-tsconfig-partial-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    // A config declaring neither module nor moduleResolution must not discard
    // the NodeNext pair the checker needs to follow package exports.
    writeFileSync(join(directory, 'tsconfig.json'), JSON.stringify({ compilerOptions: { strict: true } }))
    writeFileSync(
      join(directory, 'engine.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'export const fp = new FhirPathEngine({ model: r4Model })',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'shared.ts'),
      [
        "import { fp } from './engine.ts'",
        "const patient = { resourceType: 'Patient' as const }",
        "fp.first('Patient.nam1', patient)",
      ].join('\n')
    )

    const result = run(['--no-import', 'shared.ts'], directory)
    expect(result.status).toBe(1)
    expect(result.output).toContain("Element 'nam1' is not defined on FHIR.Patient")
    expect(result.output).not.toContain('[warning:skipped]')
  })

  it('rejects engines constructed over different models as a configuration error', () => {
    const directory = tempDirectory('fhirpath-check-mixed-models-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'mixed.dto.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'new FhirPathEngine({ model: r4Model })',
        'new FhirPathEngine({})',
      ].join('\n')
    )

    const result = run([], directory)
    expect(result.status).toBe(2)
    expect(result.output).toContain('different ModelProvider instances')
    expect(result.output).not.toContain('cannot import DTO modules')

    // Two wrappers around the same logical model have no provable equivalence.
    writeFileSync(
      join(directory, 'mixed.dto.ts'),
      [
        "import { FhirPathEngine } from 'fhirpath-ts'",
        "import { r4Model } from 'fhirpath-ts/r4'",
        'new FhirPathEngine({ model: r4Model })',
        'new FhirPathEngine({ model: { ...r4Model } })',
      ].join('\n')
    )
    expect(run([], directory).status).toBe(2)
  })

  it('reports skipped dynamic expressions and module-local DTOs, with strict opt-in failure', () => {
    const directory = tempDirectory('fhirpath-check-coverage-')
    mkdirSync(join(directory, 'node_modules'), { recursive: true })
    symlinkSync(resolve(import.meta.dirname, '../..'), join(directory, 'node_modules', 'fhirpath-ts'), 'dir')
    writeFileSync(
      join(directory, 'private.dto.ts'),
      [
        "import { r4 } from 'fhirpath-ts/r4'",
        "const keyedRow = (type: 'Condition') => r4.defineView(type)",
        "class ProblemRow extends keyedRow('Condition') {",
        "  status = this.column('clinicalStatus.coding.first().code')",
        '}',
      ].join('\n')
    )
    writeFileSync(
      join(directory, 'dynamic.ts'),
      ["import { fhirpath } from 'fhirpath-ts'", "const expr = 'Patient.name'", "fhirpath(expr, 'Patient')"].join('\n')
    )

    const warned = run(['--dtos', 'private.dto.ts', 'dynamic.ts'], directory)
    expect(warned.status).toBe(0)
    expect(warned.output).toContain('[warning:skipped]')
    expect(warned.output).toContain('[warning:unloaded-dto]')
    expect(warned.output).toContain('2 warning(s), no errors found')

    const strict = run(['--strict', '--dtos', 'private.dto.ts', 'dynamic.ts'], directory)
    expect(strict.status).toBe(1)
    expect(strict.output).toContain('[skipped]')
    expect(strict.output).toContain('[unloaded-dto]')
  })
})
