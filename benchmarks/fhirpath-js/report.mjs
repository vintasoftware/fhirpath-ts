/**
 * Reports result directories as Markdown.
 *
 *   node report.mjs <dir> [--worst=N]
 *
 * `dir` holds one directory for each runner, with `<engine>-<round>.json` files
 * from run.mjs or usecases.mjs, where engine is `js`, `base`, or `head`. A ratio
 * compares two engines on one runner; the report gives the median ratio of the
 * runners, so runners of different speeds do not mix.
 */
import { readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

const [root] = process.argv.slice(2)
const worst = Number(process.argv.find(arg => arg.startsWith('--worst='))?.slice(8) ?? '25')
const SLOWER = 0.95
/** How many changed answers are named. */
const LISTED = 20

const json = file => JSON.parse(readFileSync(file, 'utf8'))
const median = list => {
  const sorted = [...list].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}
const quantile = (list, p) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * p)]
const geomean = list => Math.exp(list.reduce((sum, x) => sum + Math.log(x), 0) / list.length)
const time = ns =>
  ns >= 1e6 ? `${(ns / 1e6).toFixed(2)} ms` : ns >= 1000 ? `${(ns / 1000).toFixed(2)} µs` : `${ns.toFixed(0)} ns`
const times = x => `${x.toFixed(2)}x`
const row = cells => console.log(`| ${cells.join(' | ')} |`)
const table = headers => {
  row(headers)
  row(headers.map((_, i) => (i === 0 ? '---' : '---:')))
}
/** Cell text for an expression: one line, with the pipes a table would split on escaped. */
const code = text => `\`${text.replace(/\s+/g, ' ').replaceAll('`', "'").replaceAll('|', '\\|').slice(0, 110)}\``

/** rows by case key: { info, runners: [{ js, base, head }] } with each engine's median record over its rounds. */
function collect(prefix, keyOf, metrics) {
  const cases = new Map()
  for (const runner of readdirSync(root).filter(name => name.startsWith(prefix))) {
    const rounds = {}
    for (const file of readdirSync(path.join(root, runner)).sort()) {
      const engine = file.match(/^(js|base|head)-\d+\.json$/)?.[1]
      if (engine) (rounds[engine] ??= []).push(json(path.join(root, runner, file)).rows)
    }
    for (const [engine, runs] of Object.entries(rounds)) {
      runs[0].forEach((first, i) => {
        const key = keyOf(first)
        if (!cases.has(key)) cases.set(key, { info: first, runners: new Map() })
        const { runners } = cases.get(key)
        if (!runners.has(runner)) runners.set(runner, {})
        const record = { ...first }
        for (const metric of metrics) {
          if (first[metric] !== undefined) record[metric] = median(runs.map(rows => rows[i][metric]))
        }
        runners.get(runner)[engine] = record
      })
    }
  }
  return [...cases.values()].map(({ info, runners }) => ({ info, runners: [...runners.values()] }))
}
/** Speed of `engine` relative to `other`: above 1 is faster. */
const speed = (entry, metric, engine, other) =>
  median(entry.runners.map(runner => runner[other][metric] / runner[engine][metric]))
const typical = (entry, metric, engine) => median(entry.runners.map(runner => runner[engine][metric]))

const close = (a, b) => {
  if (a === b) return true
  if (typeof a === 'number' && typeof b === 'number') {
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b))
  }
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => close(a[key], b[key]))
}
const CLOCK = /\b(now|today|timeOfDay)\(/
const agree = (a, b) =>
  a.ok && b.ok && (CLOCK.test(a.expr) || a.result === b.result || close(JSON.parse(a.result), JSON.parse(b.result)))

const METRICS = { evalNs: 'Evaluate a compiled expression', oneShotNs: 'evaluate(string)', parseNs: 'Parse' }
const cases = collect('corpus', row => `${row.suite}/${row.name}/${row.expr}`, Object.keys(METRICS))
if (cases.length > 0) {
  const suites = [...new Set(cases.map(({ info }) => info.suite))]
  const comparable = cases.filter(({ runners: [first] }) => agree(first.head, first.js))
  console.log(`## Conformance corpora and FHIR expressions\n`)
  console.log(`Timed: the ${comparable.length} of ${cases.length} cases where both libraries give the same answer.\n`)

  const changed = cases.filter(({ runners }) =>
    runners.some(
      ({ base, head }) =>
        !CLOCK.test(base.expr) &&
        (base.result !== head.result || base.error !== head.error || base.types !== head.types)
    )
  )
  console.log(`Cases where this branch answers differently from the base build: ${changed.length}\n`)
  for (const { info } of changed.slice(0, LISTED)) console.log(`- ${info.suite}/${info.name}: ${code(info.expr)}`)
  if (changed.length > LISTED) console.log(`- and ${changed.length - LISTED} more`)

  for (const [metric, title] of Object.entries(METRICS)) {
    console.log(`\n### ${title}\n`)
    console.log('Speed relative to fhirpath.js; above 1 means fhirpath-ts is faster.\n')
    table([
      'suite',
      'cases',
      'fhirpath.js',
      'base',
      'branch',
      'base geomean',
      'branch geomean',
      'branch total',
      'base slower',
      'branch slower',
      'branch worst',
    ])
    for (const suite of [...suites, 'all']) {
      const group = comparable.filter(({ info }) => suite === 'all' || info.suite === suite)
      const base = group.map(entry => speed(entry, metric, 'base', 'js'))
      const head = group.map(entry => speed(entry, metric, 'head', 'js'))
      const total = engine => group.reduce((sum, entry) => sum + typical(entry, metric, engine), 0)
      row([
        suite,
        group.length,
        ...['js', 'base', 'head'].map(engine => time(median(group.map(entry => typical(entry, metric, engine))))),
        times(geomean(base)),
        times(geomean(head)),
        times(total('js') / total('head')),
        base.filter(x => x < SLOWER).length,
        head.filter(x => x < SLOWER).length,
        times(Math.min(...head)),
      ])
    }
    const slow = comparable
      .map(entry => ({ entry, ratio: speed(entry, metric, 'head', 'js') }))
      .filter(({ ratio }) => ratio < SLOWER)
      .sort((a, b) => a.ratio - b.ratio)
    if (slow.length > 0) {
      const lost = entry => typical(entry, metric, 'head') - typical(entry, metric, 'js')
      console.log(
        `\nSlower than fhirpath.js: ${slow.length}; at least 1 µs slower: ${slow.filter(({ entry }) => lost(entry) >= 1000).length}\n`
      )
      table(['expression', 'suite', 'speed', 'base speed', 'fhirpath.js', 'branch'])
      const seen = new Set()
      for (const { entry, ratio } of slow) {
        if (seen.has(entry.info.expr) || seen.size >= worst) continue
        seen.add(entry.info.expr)
        row([
          code(entry.info.expr),
          entry.info.suite,
          times(ratio),
          times(speed(entry, metric, 'base', 'js')),
          time(typical(entry, metric, 'js')),
          time(typical(entry, metric, 'head')),
        ])
      }
    }
  }
  const noise = comparable.map(entry => speed(entry, 'evalNs', 'head', 'base'))
  console.log(
    `\nBranch against base, evaluation: geomean ${times(geomean(noise))}, 5th percentile ${times(quantile(noise, 0.05))}, 95th ${times(quantile(noise, 0.95))}`
  )
}

const usecases = collect('usecases', row => row.name, ['ns'])
if (usecases.length > 0) {
  console.log('\n## Application use cases\n')
  console.log('Speed relative to fhirpath.js; above 1 means fhirpath-ts is faster.\n')
  table([
    'use case',
    'fhirpath.js',
    'base',
    'branch',
    'base speed',
    'branch speed',
    'range over runners',
    'same answer',
  ])
  for (const entry of usecases) {
    const each = entry.runners.map(({ js, head }) => js.ns / head.ns)
    const answer = ({ result, size }) => `${result}#${size}`
    const same = entry.runners.every(({ js, head }) => answer(js) === answer(head))
    row([
      entry.info.name,
      ...['js', 'base', 'head'].map(engine => time(typical(entry, 'ns', engine))),
      times(speed(entry, 'ns', 'base', 'js')),
      times(speed(entry, 'ns', 'head', 'js')),
      `${times(Math.min(...each))}–${times(Math.max(...each))}`,
      same ? 'yes' : 'NO',
    ])
  }
  const startups = readdirSync(root)
    .filter(name => name.startsWith('usecases'))
    .map(name => json(path.join(root, name, 'startup.json')))
  console.log('\n### Start a process, import, evaluate once\n')
  table(['library', 'median'])
  startups[0].forEach(({ label }, i) => row([label, `${median(startups.map(list => list[i].ms)).toFixed(0)} ms`]))
}
