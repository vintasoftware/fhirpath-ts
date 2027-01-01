/**
 * Times a fresh Node process that imports a library and evaluates one
 * expression, as a CLI or a serverless cold start does. The libraries take
 * turns, so a slow moment of the machine reaches all of them.
 *
 *   node startup.mjs <out> <label>=<ts|js>:<libDir> ...
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const RUNS = 25
const [outPath, ...targets] = process.argv.slice(2)
const url = (lib, file) => JSON.stringify(pathToFileURL(path.resolve(lib, file)).href)
const patient = `{ resourceType: 'Patient', name: [{ use: 'official', family: 'A' }] }`
const expression = `"Patient.name.where(use = 'official').family"`
const programs = targets.map(target => {
  const [label, engine, lib] = target.match(/^([^=]+)=(ts|js):(.*)$/).slice(1)
  const code =
    engine === 'ts'
      ? `import { r4 } from ${url(lib, 'dist/r4/index.js')}; r4.evaluate(${expression}, ${patient})`
      : `import f from ${url(lib, 'esm/fhirpath.mjs')}; import m from ${url(lib, 'fhir-context/r4/index.mjs')}; f.evaluate(${patient}, ${expression}, {}, m)`
  return { label, code, samples: [] }
})
programs.push({ label: 'node alone', code: '', samples: [] })
for (let run = 0; run < RUNS; run++) {
  for (const { code, samples } of programs) {
    const started = performance.now()
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=module', '-e', code])
    samples.push(performance.now() - started)
    if (status !== 0) throw new Error(String(stderr))
  }
}
const median = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
writeFileSync(outPath, JSON.stringify(programs.map(({ label, samples }) => ({ label, ms: median(samples) }))))
