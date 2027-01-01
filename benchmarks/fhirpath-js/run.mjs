/**
 * Times one engine over results/workload.json, in its own process so the other
 * engine's calls do not shape its compiled code.
 *
 *   node run.mjs <ts|js> <libDir> <workload> <out> [--suites=a,b] [--quick]
 *
 * `libDir` is a directory with a built `dist` for `ts`, and the `fhirpath`
 * package for `js`.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { pathToFileURL } from 'node:url'

const [engine, lib, workloadPath, outPath] = process.argv.slice(2)
const flag = name => process.argv.find(arg => arg.startsWith(`--${name}`))
const suites = flag('suites')?.split('=')[1].split(',')
const quick = flag('quick') !== undefined
const load = p => import(pathToFileURL(path.join(lib, p)).href)

let adapter
if (engine === 'ts') {
  const { compile, evaluate } = await load('dist/index.js')
  const { r4Model } = await load('dist/r4/index.js')
  adapter = {
    compile: expr => compile(expr),
    // Options objects are built once per case, as a host with fixed settings does.
    prepare: (expr, model, env) => {
      const compiled = compile(expr)
      const options = { ...(model && { model: r4Model }), ...(env && { env }) }
      return input => compiled.evaluate(input, options)
    },
    oneShot: (expr, model, env) => {
      const options = { ...(model && { model: r4Model }), ...(env && { env }) }
      return input => evaluate(expr, input, options)
    },
    // The report compares these between two builds, types included.
    types: (expr, model, env, input) =>
      compile(expr)
        .evaluateTyped(input, { ...(model && { model: r4Model }), ...(env && { env }) })
        .map(item => item.type),
  }
} else {
  const fhirpath = (await load('esm/fhirpath.mjs')).default
  const r4 = (await load('fhir-context/r4/index.mjs')).default
  const options = process.argv.includes('--precise') ? { preciseMath: true } : undefined
  adapter = {
    compile: expr => fhirpath.compile(expr, r4, options),
    prepare: (expr, model, env) => {
      const compiled = fhirpath.compile(expr, model ? r4 : undefined, options)
      return input => compiled(input, env)
    },
    oneShot: (expr, model, env) => input => fhirpath.evaluate(input, expr, env, model ? r4 : undefined, options),
  }
}

const workload = JSON.parse(readFileSync(workloadPath, 'utf8'))
const resolveEnv = env =>
  env &&
  Object.fromEntries(
    Object.entries(env).map(([name, value]) => [
      name,
      value?.$res !== undefined ? workload.resources[value.$res] : value,
    ])
  )
const cases = workload.cases.filter(c => suites === undefined || suites.includes(c.suite))

// trace() writes to the console in fhirpath.js; it must not be timed.
const realLog = console.log
console.log = () => {}
console.info = () => {}
console.warn = () => {}

const canonical = value => {
  try {
    return JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? `${v}` : v))
  } catch (error) {
    return `unserializable: ${error.message}`
  }
}

let sink = 0
const results = []
const live = []
const coldStart = performance.now()
for (const c of cases) {
  const record = { suite: c.suite, name: c.name, expr: c.expr, model: c.model, ok: false, result: null, error: null }
  results.push(record)
  const input = workload.resources[c.res]
  const env = resolveEnv(c.env)
  try {
    const run = adapter.prepare(c.expr, c.model, env)
    const value = run(input)
    if (typeof value?.then === 'function') throw new Error('async result')
    record.value = value
    record.types = adapter.types?.(c.expr, c.model, env, input).join()
    record.ok = true
    live.push({ c, record, run, input, env })
  } catch (error) {
    record.error = String(error?.message ?? error).slice(0, 160)
  }
}
const coldMs = performance.now() - coldStart
for (const record of results) {
  if (record.ok) record.result = canonical(record.value)
  delete record.value
}

// Each engine evaluates all but a few cases; fewer means the harness is broken.
if (live.length < cases.length * 0.9) throw new Error(`only ${live.length} of ${cases.length} cases ran`)

const median = list => {
  const sorted = [...list].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

// Warm every case in a mixed order, as a server that evaluates many expressions does.
for (let pass = 0; pass < (quick ? 10 : 60); pass++) {
  for (const { run, input } of live) sink += run(input).length
}

/** Median time per call over `batches` batches of about `batchNs` each. */
function perOp(fn, batchNs = quick ? 3e5 : 1e6, batches = quick ? 5 : 11) {
  let n = 1
  let ns
  for (;;) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink += fn()
    ns = (performance.now() - t) * 1e6
    if (ns >= batchNs || n >= 1 << 20) break
    n = Math.min(1 << 20, Math.max(n * 2, Math.ceil((n * batchNs) / Math.max(ns, 1))))
  }
  const samples = []
  for (let b = 0; b < batches; b++) {
    const t = performance.now()
    for (let i = 0; i < n; i++) sink += fn()
    samples.push(((performance.now() - t) * 1e6) / n)
  }
  return median(samples)
}

for (const { record, run, input } of live) record.evalNs = perOp(() => run(input).length)

// Parsing and the string API differ by an order of magnitude, so shorter batches settle them.
const seen = new Map()
const distinct = live.filter(({ c }) => !seen.has(c.expr) && seen.set(c.expr, true))
for (let pass = 0; pass < (quick ? 1 : 3); pass++) for (const { c } of distinct) adapter.compile(c.expr)
const parse = new Map()
for (const { c } of distinct) {
  parse.set(
    c.expr,
    perOp(() => (adapter.compile(c.expr) ? 1 : 0), 3e5, 5)
  )
}
for (const { c, record, input, env } of live) {
  record.parseNs = parse.get(c.expr)
  const once = adapter.oneShot(c.expr, c.model, env)
  record.oneShotNs = perOp(() => once(input).length, 3e5, 5)
}

writeFileSync(outPath, JSON.stringify({ engine, coldMs, sink, rows: results }))
realLog(
  `${engine}: ${live.length}/${results.length} evaluated, first pass ${coldMs.toFixed(0)} ms -> ${path.basename(outPath)}`
)
