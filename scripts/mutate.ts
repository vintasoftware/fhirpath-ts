/**
 * Runs mutation testing on part of the source and lists the changes that no
 * test noticed. See docs/mutation-testing.md.
 *
 * Usage:
 *   node scripts/mutate.ts changed [base]   the lines changed since `base`, a tag or a branch (origin/main)
 *   node scripts/mutate.ts sweep [month]    one twelfth of the runtime, by month (1 to 12)
 *   node scripts/mutate.ts files <path...>  whole files, or lines such as src/values/ucum.ts:10-40 or :12
 *
 * It exits with an error when Stryker cannot run, never because of a survivor.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const REPORT = resolve(ROOT, 'reports/mutation/mutation.json')
const SURVIVORS = resolve(ROOT, 'reports/mutation/survivors.md')

/** The code that decides what an expression returns. The sweep goes through it in a year. */
const RUNTIME = ['src/engine', 'src/fhir', 'src/functions', 'src/precompiled', 'src/values']

/** Source with no behavior to change, or whose tests a mutation run leaves out (vitest.mutation.config.ts). */
const LEFT_OUT = /\.test\.ts$|\/generated\/|^src\/(cli|eslint|sites|testing|typed)\//

interface Mutant {
  mutatorName: string
  status: string
  replacement?: string
  location: { start: { line: number; column: number }; end: { line: number; column: number } }
}

interface MutationReport {
  files: Record<string, { source: string; mutants: Mutant[] }>
}

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e9 })
}

function lines(text: string): string[] {
  return text.split('\n').filter(line => line !== '')
}

/** The changed lines of the working tree against its common ancestor with `base`, and every line of a new file. */
function changedRanges(base: string): string[] {
  const ancestor = git('merge-base', base, 'HEAD').trim()
  const ranges: string[] = []
  let file = ''
  for (const line of lines(git('diff', '-U0', '--no-ext-diff', '--diff-filter=d', ancestor, '--', 'src'))) {
    if (line.startsWith('+++ b/')) {
      file = line.slice('+++ b/'.length)
      continue
    }
    const hunk = /^@@ \S+ \+(\d+)(?:,(\d+))? @@/.exec(line)
    const count = Number(hunk?.[2] ?? 1)
    // A hunk that only deletes lines has none left to change.
    if (hunk !== null && count > 0 && file.endsWith('.ts') && !LEFT_OUT.test(file)) {
      const start = Number(hunk[1])
      ranges.push(`${file}:${start}-${start + count - 1}`)
    }
  }
  const untracked = lines(git('ls-files', '--others', '--exclude-standard', '--', 'src'))
  return [...ranges, ...untracked.filter(path => path.endsWith('.ts') && !LEFT_OUT.test(path))]
}

/** The files of one month: the runtime in path order, cut into twelve parts of about the same number of lines. */
function sweepFiles(month: number): string[] {
  const files = lines(git('ls-files', '--', ...RUNTIME)).filter(path => path.endsWith('.ts') && !LEFT_OUT.test(path))
  const sizes = files.map(path => readFileSync(resolve(ROOT, path), 'utf8').split('\n').length)
  const total = sizes.reduce((sum, size) => sum + size, 0)
  let before = 0
  return files.filter((_path, index) => {
    const part = Math.floor((12 * before) / total) + 1
    before += sizes[index] ?? 0
    return part === month
  })
}

/** The first line of the text a mutant replaces, or puts in its place. */
function firstLine(text: string): string {
  const [first = '', ...rest] = text.trim().split('\n')
  return rest.length === 0 ? first : `${first} ...`
}

function describe(source: string[], { location: { start, end }, ...mutant }: Mutant): string {
  const last = start.line === end.line ? end.column - 1 : undefined
  const original = (source[start.line - 1] ?? '').slice(start.column - 1, last)
  const text = firstLine(start.line === end.line ? original : `${original}\n...`)
  const uncovered = mutant.status === 'NoCoverage' ? ' (no test runs it)' : ''
  return `${start.line}: ${mutant.mutatorName}${uncovered}: ${text}  =>  ${firstLine(mutant.replacement ?? '')}`
}

function survivorsReport(report: MutationReport): string {
  const sections: string[] = []
  let caught = 0
  let missed = 0
  for (const [path, { source, mutants }] of Object.entries(report.files).sort(([a], [b]) => a.localeCompare(b))) {
    caught += mutants.filter(({ status }) => status === 'Killed' || status === 'Timeout').length
    const survivors = mutants
      .filter(({ status }) => status === 'Survived' || status === 'NoCoverage')
      .sort((a, b) => a.location.start.line - b.location.start.line)
    if (survivors.length > 0) {
      missed += survivors.length
      const sourceLines = source.split('\n')
      sections.push(
        [`### ${path}`, '', '~~~text', ...survivors.map(mutant => describe(sourceLines, mutant)), '~~~'].join('\n')
      )
    }
  }
  const summary = `The tests noticed ${caught} of ${caught + missed} changes to the source. They passed with each change listed here.`
  return `${[summary, ...sections].join('\n\n')}\n`
}

function run(mutate: string[]): void {
  if (mutate.length === 0) {
    process.stdout.write('No runtime source to mutate.\n')
    return
  }
  // A failed run writes no report, and must not leave an earlier one to be read as its own.
  for (const path of [REPORT, SURVIVORS]) {
    rmSync(path, { force: true })
  }
  const { status } = spawnSync('pnpm', ['exec', 'stryker', 'run', '--mutate', mutate.join(',')], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  if (status !== 0 || !existsSync(REPORT)) {
    process.exitCode = 1
    return
  }
  const survivors = survivorsReport(JSON.parse(readFileSync(REPORT, 'utf8')) as MutationReport)
  writeFileSync(SURVIVORS, survivors)
  process.stdout.write(`\n${survivors}`)
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'changed') {
  run(changedRanges(rest[0] ?? 'origin/main'))
} else if (mode === 'sweep') {
  const month = Number(rest[0] ?? new Date().getUTCMonth() + 1)
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`Expected a month from 1 to 12, found ${rest[0]}`)
  }
  run(sweepFiles(month))
} else if (mode === 'files' && rest.length > 0) {
  // Stryker reads `file.ts:12` as a file name, and leaves it out with a warning.
  run(rest.map(path => path.replace(/:(\d+)$/, ':$1-$1')))
} else {
  throw new Error('Usage: node scripts/mutate.ts changed [base] | sweep [month] | files <path...>')
}
