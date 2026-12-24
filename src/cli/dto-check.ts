/**
 * Imports DTO modules, checks each exported DTO against the engine it was
 * defined on, and records the engines the modules create for the source pass. The default module pattern is `*.dto.ts`.
 * Importing runs module initialization; `--no-import` skips this pass.
 */
/* v8 ignore file -- covered end-to-end as a subprocess in fhirpath-check.test.ts, which is the only way to exercise a module loader and engine discovery in a fresh process */
import { glob } from 'node:fs/promises'
import { register } from 'node:module'
import { relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

import type { AnalyzeOptions } from '../analyzer/analyze.ts'
import { type AnalyzedContext, analyzeDto, type DtoDiagnostic } from '../analyzer/analyze-dto.ts'
import { analyzerEnvironmentVariables, analyzerVariables } from '../analyzer/declarations.ts'
import { SOURCE_VARIABLE_DEFAULTS } from '../analyzer/source-options.ts'
import { type DtoClass, isDtoClass } from '../api/dto.ts'
import { type FhirPathEngine, recordEngines } from '../api/engine.ts'

/** Where DTO classes live unless `--dtos` says otherwise. */
export const DEFAULT_DTO_GLOB = '**/*.dto.ts'

/**
 * A checker configuration problem, not an expression finding: the imported
 * modules constructed engines whose contexts cannot be merged.
 */
export class EngineMergeError extends Error {}

/** What no glob of the command line selects. */
export const IGNORED = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**']

/** One finding, with the DTO and file it belongs to and the expression that produced it. */
export interface DtoFinding extends DtoDiagnostic {
  /** The DTO class name. */
  dto: string
  /** The module the DTO was imported from, relative to the working directory. */
  file: string
}

export interface DtoCheckResult {
  findings: DtoFinding[]
  /** Modules that matched and were imported, relative to the working directory. */
  files: string[]
  /** Every DTO analyzed, by module. */
  dtos: { file: string; dto: string }[]
  /** Merged engine declarations that make ordinary source-site checks complete. */
  sourceOptions: AnalyzeOptions | undefined
}

/** Imports matching modules and checks their exported DTOs against their own engines. */
export async function checkDtoModules(patterns: readonly string[], cwd: string): Promise<DtoCheckResult> {
  const recorded = recordEngines()
  register(new URL('ts-loader.mjs', import.meta.url))
  const files: string[] = []
  const dtos: { file: string; dto: string; cls: DtoClass }[] = []
  for await (const match of glob(patterns.length > 0 ? [...patterns] : [DEFAULT_DTO_GLOB], { cwd, exclude: IGNORED })) {
    // An absolute pattern matches absolute paths; `resolve` keeps those and
    // anchors relative ones at the working directory.
    const path = resolve(cwd, match)
    const file = relative(cwd, path)
    files.push(file)
    const module: Record<string, unknown> = await import(pathToFileURL(path).href)
    for (const [name, value] of Object.entries(module)) {
      if (isDtoClass(value)) {
        dtos.push({ file, dto: value.name || name, cls: value })
      }
    }
  }
  const engines = recorded()
  assertSharedModel(engines)
  const findings = dtos.flatMap(({ file, dto, cls }) =>
    analyzeDto(cls, { reportUnchecked: true }).map(finding => ({ ...finding, dto, file }))
  )
  return {
    findings,
    files,
    dtos: dtos.map(({ file, dto }) => ({ file, dto })),
    sourceOptions: engines.length === 0 ? undefined : optionsForSource(merged(engines)),
  }
}

/**
 * Merged source analysis (`sourceOptions`) uses the first engine's model for
 * every declaration, so all engines must share one `ModelProvider`
 * instance — a declaration analyzed under another engine's type hierarchy would
 * produce wrong element, subtype, and Reference-target findings. Identity is
 * the only equivalence a `ModelProvider` offers, so two wrappers around the
 * same logical model are still rejected; check such projects in separate runs.
 */
function assertSharedModel(engines: readonly FhirPathEngine[]): void {
  const model = engines[0]?.defaults.model
  if (engines.some(engine => engine.defaults.model !== model)) {
    throw new EngineMergeError(
      'the imported modules constructed engines with different ModelProvider instances; ' +
        'source analysis needs one shared model — check projects with different models in separate runs'
    )
  }
}

/**
 * Every engine's context as one: the union of their registered functions,
 * environment declarations, and vars. The first engine's `model` stands for
 * all of them — `assertSharedModel` has proven they all carry the same one.
 */
function merged(engines: readonly FhirPathEngine[]): AnalyzedContext {
  return {
    defaults: {
      ...engines[0]?.defaults,
      functions: Object.assign({}, ...engines.map(engine => engine.defaults.functions)),
      env: Object.assign({}, ...engines.map(engine => engine.defaults.env)),
      envTypes: Object.assign({}, ...engines.map(engine => engine.defaults.envTypes)),
      vars: Object.assign({}, ...engines.map(engine => engine.defaults.vars)),
      varTypes: Object.assign({}, ...engines.map(engine => engine.defaults.varTypes)),
    },
  }
}

/** Turn merged engine runtime defaults into the declarations accepted by analyzeSite(). */
function optionsForSource(engine: AnalyzedContext): AnalyzeOptions {
  const { model, functions, env, envTypes, vars, varTypes } = engine.defaults
  const options = {
    ...(model !== undefined && { model }),
    ...(functions !== undefined && { functions }),
    variables: analyzerEnvironmentVariables(env, envTypes, model),
    [SOURCE_VARIABLE_DEFAULTS]: {
      values: Object.keys(analyzerVariables(vars, undefined)),
      declarations: analyzerVariables(undefined, varTypes),
    },
  }
  return options
}
