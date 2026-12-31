import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { RESOLVED_INFERENCE_CAPABILITIES } from '../src/typed/generated/capabilities.ts'

interface PerfBudget {
  tolerancePct: number
  compilers: Record<string, { commonPath: number; fullLanguage: number; apiSurface: number }>
  fullLanguageLimit: number
  perCaseLimit: number
  perCaseCapabilities: { id: string; member: 'expression' | 'composition' }[]
}

const root = fileURLToPath(new URL('..', import.meta.url))
const budgetPath = new URL('./type-perf-budget.json', import.meta.url)
const budget = JSON.parse(readFileSync(budgetPath, 'utf8')) as PerfBudget

const longestCases = [
  ...new Set(
    Object.values(RESOLVED_INFERENCE_CAPABILITIES).flatMap(capability => [
      capability.expression,
      capability.composition,
    ])
  ),
]
  .sort((a, b) => b.length - a.length || a.localeCompare(b))
  .slice(0, 5)
const pinnedCases = budget.perCaseCapabilities.map(({ id, member }) => {
  const capability = RESOLVED_INFERENCE_CAPABILITIES[id as keyof typeof RESOLVED_INFERENCE_CAPABILITIES]
  if (capability === undefined) {
    throw new Error(`Unknown per-case performance capability: ${id}`)
  }
  return capability[member]
})
const expensiveCases = [...new Set([...pinnedCases, ...longestCases])]

let failed = false
const measurements: PerfBudget['compilers'] = {}
for (const [compilerPackage, compilerBudget] of Object.entries(budget.compilers)) {
  const commonPath = measureProject(compilerPackage, 'tsconfig.perf.json')
  const fullLanguage = measureProject(compilerPackage, 'tsconfig.perf-full.json')
  const apiSurface = measureProject(compilerPackage, 'tsconfig.perf-api.json')
  const perCase = expensiveCases.map(expression => ({
    expression,
    instantiations: measureExpression(compilerPackage, expression),
  }))
  const worstCase = perCase.reduce((best, current) => (current.instantiations > best.instantiations ? current : best))
  measurements[compilerPackage] = { commonPath, fullLanguage, apiSurface }

  const commonLimit = Math.round(compilerBudget.commonPath * (1 + budget.tolerancePct / 100))
  const fullRelativeLimit = Math.round(compilerBudget.fullLanguage * (1 + budget.tolerancePct / 100))
  const apiLimit = Math.round(compilerBudget.apiSurface * (1 + budget.tolerancePct / 100))
  const fullLimit = Math.min(fullRelativeLimit, budget.fullLanguageLimit)
  const commonDelta = ((commonPath - compilerBudget.commonPath) / compilerBudget.commonPath) * 100
  const fullDelta = ((fullLanguage - compilerBudget.fullLanguage) / compilerBudget.fullLanguage) * 100
  const apiDelta = ((apiSurface - compilerBudget.apiSurface) / compilerBudget.apiSurface) * 100
  const commonSummary = `${compilerPackage} common path: ${commonPath} instantiations (baseline ${compilerBudget.commonPath}, ${signed(commonDelta)}%, limit ${commonLimit})`
  const fullSummary = `${compilerPackage} full language: ${fullLanguage} instantiations (baseline ${compilerBudget.fullLanguage}, ${signed(fullDelta)}%, limit ${fullLimit})`
  const apiSummary = `${compilerPackage} API surface: ${apiSurface} instantiations (baseline ${compilerBudget.apiSurface}, ${signed(apiDelta)}%, limit ${apiLimit})`
  const caseSummary = `${compilerPackage} worst registered case: ${worstCase.instantiations} instantiations (ceiling ${budget.perCaseLimit}) — ${JSON.stringify(worstCase.expression)}`

  if (process.argv.includes('--update')) {
    console.log(`${commonSummary} — baseline updated`)
    console.log(`${fullSummary} — baseline updated`)
    console.log(`${apiSummary} — baseline updated`)
    continue
  }

  failed = report(commonPath <= commonLimit, commonSummary) || failed
  failed = report(fullLanguage <= fullLimit, fullSummary) || failed
  failed = report(apiSurface <= apiLimit, apiSummary) || failed
  failed = report(worstCase.instantiations <= budget.perCaseLimit, caseSummary) || failed
}

if (process.argv.includes('--update')) {
  writeFileSync(budgetPath, `${JSON.stringify({ ...budget, compilers: measurements }, null, 2)}\n`)
} else if (failed) {
  console.error('If the increase is intended, run this with --update and explain it in the same change.')
  process.exit(1)
}

/** Runs one compiler in `cwd` and reads how many types it instantiated. */
function measure(compilerPackage: string, cwd: string, args: string[]): number {
  const directory = join(root, 'node_modules', compilerPackage)
  const { version } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8')) as { version: string }
  // TypeScript 7 checks files in parallel, and each checker instantiates the types it shares with the others.
  const singleThreaded = version.startsWith('7.') ? ['--singleThreaded'] : []
  const output = execFileSync(
    process.execPath,
    [join(directory, 'bin', 'tsc'), '--noEmit', '--extendedDiagnostics', ...singleThreaded, ...args],
    { cwd, encoding: 'utf8' }
  )
  const match = /^Instantiations:\s+(\d+)/m.exec(output)
  if (!match?.[1]) throw new Error(`Could not find an Instantiations line:\n${output}`)
  return Number(match[1])
}

function measureProject(compilerPackage: string, config: string): number {
  return measure(compilerPackage, root, ['-p', config])
}

function measureExpression(compilerPackage: string, expression: string): number {
  const directory = mkdtempSync(join(tmpdir(), 'fhirpath-type-perf-'))
  try {
    const fixture = join(directory, 'case.ts')
    const inferPath = `${root}/src/typed/infer.ts`
    writeFileSync(
      fixture,
      `import type { FhirpathResult } from ${JSON.stringify(inferPath)}\nexport type Result = FhirpathResult<${JSON.stringify(expression)}>\n`
    )
    // TypeScript 7 refuses a file on the command line in a directory that has a tsconfig.json.
    return measure(compilerPackage, directory, [
      '--strict',
      '--skipLibCheck',
      '--target',
      'es2022',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      '--allowImportingTsExtensions',
      fixture,
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function signed(value: number): string {
  return `${value >= 0 ? '+' : ''}${value.toFixed(1)}`
}

function report(ok: boolean, summary: string): boolean {
  const log = ok ? console.log : console.error
  log(`${summary} — ${ok ? 'OK' : 'FAIL'}`)
  return !ok
}
