/**
 * The checks that read the dogfood DTOs with the engine: the analyzer, the
 * `fhirpath-check` CLI, and the precompiler. They stay out of
 * `patient-view-mappers.test.ts`, which also runs against the compiled
 * columns (`vitest.config.ts`).
 */
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { analyzeEngineDtos } from 'fhirpath-ts/analyzer'
import { describe, expect, it } from 'vitest'

import { fp } from './patient-view.dto.ts'

describe('static analysis', () => {
  // The engine carries what the checks need — its model, the functions its
  // registered DTOs contribute, its env — so nothing is threaded in by hand, and
  // a DTO's per-call env is its own `callerEnv` declaration.
  it('the engine sweep covers every DTO it registered', () => {
    expect(analyzeEngineDtos(fp)).toEqual([])
  })

  // In the process it is meant to run in: `fhirpath-check`
  // discovers this directory's `*.dto.ts`, imports it, finds the engine it
  // constructs and analyzes every DTO it exports — including the base classes no
  // list would have mentioned. Runs the real command, so the convention itself
  // is under test: stop exporting a DTO, or move it out of a `*.dto.ts` file,
  // and the count drops.
  it('fhirpath-check discovers and analyzes the DTOs of this directory', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const cli = fileURLToPath(new URL('../src/cli/fhirpath-check.ts', import.meta.url))
    const result = spawnSync(process.execPath, [cli, '--dtos', 'dogfood/**/*.dto.ts'], {
      cwd: root,
      encoding: 'utf8',
    })
    const output = `${result.stdout}${result.stderr}`
    expect(output, output).toMatch(/analyzed 14 DTO\(s\) from 1 module\(s\)/)
    expect(result.status, output).toBe(0)
  })

  it('every DTO and view in dogfood compiles with the precompile plugin', async () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const { precompileDtoModules } = await import('../src/precompile/modules.ts')
    const compiled = await precompileDtoModules(['dogfood/patient-view.dto.ts'], root)
    expect(compiled.unsupported).toEqual([])
    expect(compiled.classes).toHaveLength(14)
  })
})
