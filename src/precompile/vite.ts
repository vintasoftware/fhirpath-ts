/**
 * The build plugin behind `fhirpath-ts/vite`. It compiles the DTO modules of a
 * production build, so the bundle holds each column as JavaScript and the
 * internal runtime in `src/precompiled`, not the engine and its model.
 *
 * The plugin follows the Rollup plugin interface, which Vite and Rolldown
 * share. Its type is declared here, so this entry needs no bundler installed
 * to typecheck.
 */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_DTO_GLOB } from '../cli/dto-check.ts'
import type { UnsupportedExpression } from './dto.ts'
import { type PrecompiledModules, RUNTIME_SPECIFIER } from './modules.ts'

export interface PrecompileOptions {
  /**
   * Glob pattern(s) of the modules that construct the engine and declare the
   * DTO and view classes, relative to `cwd`. Defaults to `'**\/*.dto.ts'`,
   * matching `fhirpath-check`.
   */
  dtos?: string | readonly string[]
  /** The directory the patterns are relative to. Defaults to the directory the build runs in. */
  cwd?: string
  /**
   * What happens when a column cannot be compiled. `'error'`, the default,
   * fails the build and names the column. `'interpret'` warns and leaves every
   * DTO module on the engine, so the bundle carries the engine again.
   */
  onUnsupported?: 'error' | 'interpret'
  /**
   * Also compile under Vitest, so a test suite runs the columns a production
   * build ships. The modules are read once, when the run starts.
   */
  tests?: boolean
}

interface PluginContext {
  error(message: string): never
  warn(message: string): void
  resolve(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>
}

interface ResolvedConfigLike {
  resolve?: {
    alias?: readonly { find?: string | RegExp; replacement?: string }[] | Record<string, string>
  }
}

/** The Rollup-compatible plugin `precompileDtos()` returns. */
export interface PrecompilePlugin {
  name: string
  /** Before the bundler's own resolver, which would resolve the engine imports first. */
  enforce: 'pre'
  apply(config: unknown, env: { command: string }): boolean
  configResolved(config: ResolvedConfigLike): void
  buildStart(this: PluginContext): void
  resolveId(this: PluginContext, source: string, importer: string | undefined): Promise<string | null>
  transform(this: PluginContext, code: string, id: string): { code: string; map: null } | null
}

/** The engine entries a DTO module imports, which a compiled module reads from the precompiled runtime. */
const ENGINE_SPECIFIERS: ReadonlySet<string> = new Set(['fhirpath-ts', 'fhirpath-ts/r4'])

/** Internal path to the precompiled runtime entry, resolved next to this plugin. */
const RUNTIME_ENTRY = fileURLToPath(
  /* v8 ignore next -- the tests run the source; `pnpm check:package` runs the built plugin */
  new URL(import.meta.url.endsWith('.ts') ? '../precompiled/index.ts' : '../precompiled/index.js', import.meta.url)
)

/** A module id without the query a bundler may add. */
function fileOf(id: string): string {
  const query = id.indexOf('?')
  return query === -1 ? id : id.slice(0, query)
}

/** One line per refused expression, with its module's path from `cwd`. */
function describe(unsupported: readonly (UnsupportedExpression & { file: string })[], cwd: string): string {
  return unsupported
    .map(entry => {
      const where = entry.member === undefined ? entry.dto : `${entry.dto}.${entry.member}`
      return `  ${where} (${relative(cwd, entry.file)}): ${entry.reason}`
    })
    .join('\n')
}

interface SerializedAlias {
  find?: string
  regex?: { source: string; flags: string }
  replacement: string
}

/** Extracts user-configured Vite aliases to forward to the worker's Node module loader. */
function serializeAliases(alias: NonNullable<ResolvedConfigLike['resolve']>['alias']): SerializedAlias[] {
  if (alias === undefined) {
    return []
  }
  const list = Array.isArray(alias)
    ? alias
    : Object.entries(alias).map(([find, replacement]) => ({ find, replacement }))
  const out: SerializedAlias[] = []
  for (const entry of list) {
    if (typeof entry.replacement !== 'string') {
      continue
    }
    if (typeof entry.find === 'string') {
      out.push({ find: entry.find, replacement: entry.replacement })
    } else if (entry.find instanceof RegExp) {
      out.push({ regex: { source: entry.find.source, flags: entry.find.flags }, replacement: entry.replacement })
    }
  }
  return out
}

/**
 * Compiles DTO columns at build time. Add it to a production build's plugins:
 *
 *     precompileDtos()
 *
 * By default it matches `'**\/*.dto.ts'`, like `fhirpath-check`; pass `dtos`
 * when views or the engine live in other modules. The modules are imported
 * once, in a separate process, to read their classes. The development server
 * keeps the engine, and so do tests unless `tests` is set.
 */
export function precompileDtos(options: PrecompileOptions = {}): PrecompilePlugin {
  const patterns =
    options.dtos === undefined
      ? [DEFAULT_DTO_GLOB]
      : typeof options.dtos === 'string'
        ? [options.dtos]
        : [...options.dtos]
  // Every matched module of a build that compiled, with the source to append to
  // it. Each one reads the runtime in place of the engine, also a module that
  // only constructs the engine: a class defined on the real engine cannot take
  // compiled columns.
  let modules = new Map<string, string>()
  let serializedAliases: SerializedAlias[] = []
  // What the engine entries resolve to in this build, for a build that aliases them before this plugin sees the import.
  let engineFiles: Promise<Set<string>> | undefined
  const resolvedEngineFiles = async (context: PluginContext, importer: string): Promise<Set<string>> => {
    // Resolved from a file name no module has: an alias plugin passes the
    // resolution back through this plugin's resolveId, which must not wait on
    // the result it is computing.
    const from = join(dirname(fileOf(importer)), 'fhirpath-ts-precompile-probe.js')
    const files = new Set<string>()
    for (const specifier of ENGINE_SPECIFIERS) {
      const resolved = await context.resolve(specifier, from, { skipSelf: true })
      if (resolved !== null) {
        files.add(fileOf(resolved.id))
      }
    }
    return files
  }
  return {
    name: 'fhirpath-ts:precompile',
    enforce: 'pre',
    apply: (_config, env) => env.command === 'build' || (options.tests === true && process.env['VITEST'] !== undefined),
    configResolved(config) {
      serializedAliases = serializeAliases(config.resolve?.alias)
    },
    buildStart() {
      const cwd = resolve(options.cwd ?? process.cwd())
      // The worker sits next to this file, in `src` as TypeScript and in `dist` as JavaScript.
      /* v8 ignore next 3 -- the tests run the source; `pnpm check:package` runs the built plugin */
      const worker = fileURLToPath(
        new URL(import.meta.url.endsWith('.ts') ? 'worker.ts' : 'worker.js', import.meta.url)
      )
      const env =
        serializedAliases.length > 0
          ? { ...process.env, FHIRPATH_PRECOMPILE_ALIASES: JSON.stringify(serializedAliases) }
          : process.env
      const output = execFileSync(process.execPath, [worker, cwd, ...patterns], {
        cwd,
        env,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      const result = JSON.parse(output) as PrecompiledModules
      if (result.classes.length === 0) {
        this.error(
          `fhirpath-ts precompile: no DTO class found in ${result.files.length} module(s) matching ${patterns.join(', ')} under ${cwd}. ` +
            'The modules must export classes that extend defineDto() or defineView() of the same fhirpath-ts installation as this plugin.'
        )
      }
      if (result.unsupported.length > 0) {
        const message = `fhirpath-ts precompile: ${result.unsupported.length} expression(s) cannot be compiled:\n${describe(result.unsupported, cwd)}`
        if (options.onUnsupported !== 'interpret') {
          this.error(`${message}\nRewrite them, or set onUnsupported: 'interpret' to keep the engine in the bundle.`)
        }
        this.warn(`${message}\nEvery DTO module stays on the engine.`)
      }
      // A bundler names a module by its real path.
      modules = new Map(Object.entries(result.modules).map(([file, appendix]) => [realpathSync(file), appendix]))
      engineFiles = undefined
    },
    async resolveId(source, importer) {
      if (source === RUNTIME_SPECIFIER) {
        return RUNTIME_ENTRY
      }
      if (importer === undefined || !modules.has(fileOf(importer))) {
        return null
      }
      if (!ENGINE_SPECIFIERS.has(source)) {
        if (!isAbsolute(source)) {
          return null
        }
        engineFiles ??= resolvedEngineFiles(this, importer)
        if (!(await engineFiles).has(fileOf(source))) {
          return null
        }
      }
      return RUNTIME_ENTRY
    },
    transform(code, id) {
      const appendix = modules.get(fileOf(id))
      // Appending keeps every existing position, so the module's source map still holds.
      return appendix === undefined || appendix === '' ? null : { code: code + appendix, map: null }
    },
  }
}

export default precompileDtos
