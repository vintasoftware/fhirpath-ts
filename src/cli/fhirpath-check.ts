#!/usr/bin/env node
/**
 * Checks source literals with the TypeScript site finder, then imports DTO
 * modules for checks that need their engine context. Errors produce a non-zero
 * exit status. Use `--no-import` for source only and `--dtos` to change the DTO
 * module glob.
 *
 * Usage: fhirpath-check [--dtos <glob>]... [--no-import] [--local-imports] [--strict] <file or glob...>
 */
/* v8 ignore file -- covered end-to-end as a subprocess in fhirpath-check.test.ts */
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'

import type TS from 'typescript'

import { analyzeSite, usesUntypedInput } from '../analyzer/analyze.ts'
import { r4Model } from '../r4/index.ts'
import {
  createSiteScanner,
  type ExpressionSite,
  type SiteScanner,
  type SiteScanResult,
  type TypeScriptTypes,
} from '../sites/index.ts'
import {
  checkDtoModules,
  DEFAULT_DTO_GLOB,
  type DtoCheckResult,
  type DtoFinding,
  EngineMergeError,
  IGNORED,
} from './dto-check.ts'
import { findConfigFile, type InstalledTypeScript, loadTypeScript } from './installed-typescript.ts'

interface Args {
  files: string[]
  dtoGlobs: string[]
  imports: boolean
  localImports: boolean
  strict: boolean
}

function parseArgs(argv: readonly string[]): Args {
  const args: Args = { files: [], dtoGlobs: [], imports: true, localImports: false, strict: false }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--no-import') {
      args.imports = false
    } else if (arg === '--local-imports') {
      args.localImports = true
    } else if (arg === '--strict') {
      args.strict = true
    } else if (arg === '--dtos') {
      const glob = argv[++index]
      if (glob === undefined) {
        console.error('fhirpath-check: --dtos needs a glob')
        process.exit(2)
      }
      args.dtoGlobs.push(glob)
    } else {
      args.files.push(arg)
    }
  }
  return args
}

/** The files a glob selects, for a shell that passes the pattern on, as it does a quoted one. */
function filesOf(argument: string): string[] {
  if (existsSync(argument)) {
    return [argument]
  }
  const files = globSync(argument, { exclude: IGNORED }).sort()
  if (files.length === 0) {
    console.error(`fhirpath-check: no file matches ${argument}`)
    process.exit(2)
  }
  return files
}

const args = parseArgs(process.argv.slice(2))
args.files = args.files.flatMap(filesOf)
if (args.files.length === 0 && !args.imports) {
  console.error('usage: fhirpath-check [--dtos <glob>]... [--no-import] [--local-imports] [--strict] <file or glob...>')
  process.exit(2)
}
const dtoGlobs = args.dtoGlobs.length > 0 ? args.dtoGlobs : [DEFAULT_DTO_GLOB]

let typescript: InstalledTypeScript
try {
  typescript = await loadTypeScript()
} catch (error) {
  console.error(`fhirpath-check: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(2)
}

/** Types let the site finder follow imported and aliased engine receivers. */
function sourceTypes(files: readonly string[], configPath: string | undefined): TypeScriptTypes {
  const { ModuleKind, ModuleResolutionKind, ScriptTarget } = typescript.enums
  const defaults: TS.CompilerOptions = {
    allowJs: true,
    skipLibCheck: true,
    target: ScriptTarget.Latest,
  }
  const nodeNext: TS.CompilerOptions = {
    module: ModuleKind.NodeNext,
    moduleResolution: ModuleResolutionKind.NodeNext,
  }
  // Layer the declared options over the defaults instead of replacing them —
  // a `strict`-only tsconfig must not lose the module resolution the
  // checker needs to follow package exports. The NodeNext pair applies
  // only when the config declares neither half, so an explicit
  // module/moduleResolution keeps TypeScript's own pairing rules.
  const declared = (configPath === undefined ? undefined : typescript.optionsOf(configPath)) ?? {}
  const resolution = declared.module === undefined && declared.moduleResolution === undefined ? nodeNext : {}
  return typescript.typesOf(
    files.map(file => resolve(file)),
    { ...defaults, ...resolution, ...declared }
  )
}

/**
 * One semantic scanner per tsconfig project. A monorepo command may select
 * files from packages whose aliases and module settings differ, so each file
 * starts its config search in its own directory. Files sharing a config share
 * one Program and TypeChecker.
 */
function sourceScanners(files: readonly string[]): ReadonlyMap<string, SiteScanner> {
  const filesByConfig = new Map<string | undefined, string[]>()
  for (const file of files) {
    const absolute = resolve(file)
    const configPath = findConfigFile(dirname(absolute))
    const grouped = filesByConfig.get(configPath)
    if (grouped === undefined) {
      filesByConfig.set(configPath, [absolute])
    } else {
      grouped.push(absolute)
    }
  }

  const scannersByFile = new Map<string, SiteScanner>()
  for (const [configPath, groupedFiles] of filesByConfig) {
    const scanner = createSiteScanner(typescript.api, sourceTypes(groupedFiles, configPath))
    for (const file of groupedFiles) {
      scannersByFile.set(file, scanner)
    }
  }
  return scannersByFile
}

const syntaxScanner = createSiteScanner(typescript.api)
let semanticScannersByFile: ReadonlyMap<string, SiteScanner> = new Map()

let failures = 0
let warnings = 0

function report(location: string, diagnostic: { severity: 'error' | 'warning'; code: string; message: string }): void {
  const severity = args.strict && diagnostic.severity === 'warning' ? 'error' : diagnostic.severity
  if (severity === 'error') {
    failures += 1
  } else {
    warnings += 1
  }
  const prefix = severity === 'warning' ? 'warning:' : ''
  console.error(`${location} [${prefix}${diagnostic.code}] ${diagnostic.message}`)
}

/**
 * Where a diagnostic falls in the file, given the site its expression came from.
 * A span's own line/column are relative to the expression text, so only a
 * first-line column is an offset from the site's; a later line starts at its own
 * column 1.
 */
function positionIn(site: { line: number; column: number }, span: { line: number; column: number }): string {
  const line = site.line + (span.line - 1)
  const column = span.line === 1 ? site.column + span.column - 1 : span.column
  return `${line}:${column}`
}

/** Source scans cached so each file is read once. */
const scansByFile = new Map<string, SiteScanResult>()

function scanOf(file: string): SiteScanResult {
  const cached = scansByFile.get(file)
  if (cached !== undefined) {
    return cached
  }
  const absolute = resolve(file)
  const scanner = semanticScannersByFile.get(absolute) ?? syntaxScanner
  // A program's text has no byte order mark, and neither do the columns an editor shows.
  const scan = scanner(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''), absolute, {
    ...(args.localImports && { localImports: true }),
  })
  scansByFile.set(file, scan)
  return scan
}

function sitesOf(file: string): ExpressionSite[] {
  return scanOf(file).sites
}

// Extract source sites before executing project modules. Analysis waits until
// after the import pass so those sites can use the engines' real environment.
for (const file of args.files) {
  try {
    scanOf(file)
  } catch (error) {
    console.error(`fhirpath-check: cannot read ${file}: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(2)
  }
}
/**
 * A site whose path, operator, or function reads an input of unknown type. A
 * typed input argument may supply that type.
 *
 * Two sites load no types, to keep clean runs fast, so a finding on them depends
 * on the rest of the file. One is a path that starts at a type name:
 * `Patient.name` on a typed Condition is an error only with the types. The other
 * is a host function called on anything but the input, whose body is unknown here.
 */
function readsUntypedInput(site: ExpressionSite): boolean {
  return (
    site.inputType === undefined &&
    site.dto !== true &&
    (usesUntypedInput(site.expression, r4Model) ||
      analyzeSite(site, { model: r4Model, reportUnchecked: true }).some(
        diagnostic => diagnostic.code === 'unchecked-navigation'
      ))
  )
}

/**
 * What the types may settle: a receiver the syntax could not prove, an argument
 * that may be a compiled expression rather than dynamic text, or a site that
 * reads an untyped input.
 */
function needsTypes(scan: SiteScanResult): boolean {
  return (
    scan.skipped.some(
      skipped =>
        skipped.reason === 'dynamic-expression' || (!args.localImports && skipped.reason === 'unrecognized-receiver')
    ) || scan.sites.some(readsUntypedInput)
  )
}
const unresolvedFiles = args.files.filter(file => needsTypes(scanOf(file)))
if (unresolvedFiles.length > 0) {
  // Pay the Program/TypeChecker cost only for files whose syntax-only pass
  // left something the types can settle.
  semanticScannersByFile = sourceScanners(unresolvedFiles)
  scansByFile.clear()
  for (const file of args.files) {
    scanOf(file)
  }
}

let dtoResult: DtoCheckResult | undefined
if (args.imports) {
  try {
    dtoResult = await checkDtoModules(dtoGlobs, process.cwd())
  } catch (error) {
    if (error instanceof EngineMergeError) {
      console.error(`fhirpath-check: ${error.message}`)
    } else {
      console.error(
        `fhirpath-check: cannot import DTO modules (${dtoGlobs.join(', ')}): ${error instanceof Error ? error.message : String(error)}`
      )
    }
    process.exit(2)
  }
}

// Check source literals first.
for (const file of args.files) {
  const sites = sitesOf(file)
  for (const site of sites) {
    for (const diagnostic of analyzeSite(site, {
      model: r4Model,
      ...dtoResult?.sourceOptions,
      reportUnchecked: true,
    })) {
      report(`${file}:${positionIn(site, diagnostic.span)}`, diagnostic)
    }
  }
  for (const skipped of scanOf(file).skipped) {
    report(`${file}:${skipped.line}:${skipped.column}`, {
      severity: 'warning',
      code: 'skipped',
      message: skipped.message,
    })
  }
}

/**
 * A DTO finding's position in source: `analyzeDto` knows the member and the
 * expression, and the site finder knows where each expression literal sits, so
 * the expression text joins the two. Identical expressions in one file share the
 * first match — a cosmetic tie, not a wrong finding. A file that cannot be read,
 * or an expression with no literal to point at (one built at runtime), degrades
 * to naming the member.
 */
function locate(finding: DtoFinding): string {
  const member = `${finding.dto}.${finding.member}`
  let site: ExpressionSite | undefined
  try {
    site = sitesOf(finding.file).find(candidate => candidate.expression === finding.expression)
  } catch {
    return `${finding.file} ${member}`
  }
  return site === undefined
    ? `${finding.file} ${member}`
    : `${finding.file}:${positionIn(site, finding.span)} ${member}`
}

// --- 2. the project's DTO modules, imported ---
if (dtoResult !== undefined) {
  const result = dtoResult
  for (const file of result.files) {
    let scan: SiteScanResult
    try {
      scan = scanOf(file)
    } catch {
      continue
    }
    for (const dto of scan.dtoDeclarations) {
      if (!dto.loadable) {
        report(`${file}:${dto.line}:${dto.column}`, {
          severity: 'warning',
          code: 'unloaded-dto',
          message: `DTO ${dto.name} is module-local and was not loaded for full analysis; export it or an extending class`,
        })
      }
    }
  }
  for (const finding of result.findings) {
    report(locate(finding), finding)
  }
  if (result.files.length === 0) {
    console.error(
      `fhirpath-check: no DTO modules matched ${dtoGlobs.join(', ')} — DTOs live in *.dto.ts, or pass --dtos <glob>`
    )
  } else if (result.dtos.length === 0) {
    console.error(`fhirpath-check: ${result.files.length} DTO module(s) matched but export no DTO class`)
  } else {
    console.log(`fhirpath-check: analyzed ${result.dtos.length} DTO(s) from ${result.files.length} module(s)`)
  }
}

if (failures > 0) {
  console.error(`fhirpath-check: ${failures} problem(s) found`)
  process.exit(1)
}
console.log(
  warnings > 0 ? `fhirpath-check: ${warnings} warning(s), no errors found` : 'fhirpath-check: no problems found'
)
