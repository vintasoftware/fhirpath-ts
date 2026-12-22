/**
 * The plugin behind `fhirpath-ts/vite`. It compiles a project's DTO modules, so
 * a bundle holds each column as JavaScript and the internal runtime in
 * `src/precompiled`, not the engine and its model. The development server runs
 * the same columns on the same runtime, so what a production build refuses at
 * run time fails there first.
 *
 * The plugin follows the Rollup plugin interface, which Vite and Rolldown
 * share. Its type is declared here, so this entry needs no bundler installed
 * to typecheck.
 */
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_DTO_GLOB } from '../cli/dto-check.ts'
import type { UnsupportedExpression } from './dto.ts'
import type { LoadError } from './load.ts'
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
   * fails the build and names the column; the development server shows the error. `'interpret'` warns and leaves every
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
  command?: string
  resolve?: {
    alias?: readonly { find?: string | RegExp; replacement?: string }[] | Record<string, string>
  }
}

/** A module of a Vite development server's graph. */
interface ServedModule {
  file: string | null
  importers: Set<this>
}

/** The part of a Vite development environment the plugin updates modules in. */
interface ServedEnvironment<Module extends ServedModule> {
  moduleGraph: {
    getModulesByFile(file: string): Set<Module> | undefined
    invalidateAll(): void
  }
  hot: { send(payload: { type: 'full-reload' }): void }
}

interface HotUpdate<Module extends ServedModule> {
  type: 'create' | 'update' | 'delete'
  file: string
  timestamp: number
  modules: Module[]
}

/** The Rollup-compatible plugin `precompileDtos()` returns. */
export interface PrecompilePlugin {
  name: string
  /** Before the bundler's own resolver, which would resolve the engine imports first. */
  enforce: 'pre'
  apply(config: unknown, env: { command: string; isPreview?: boolean }): boolean
  config(config: unknown, env: { command: string }): { optimizeDeps: { exclude: string[] } } | null
  configResolved(config: ResolvedConfigLike): void
  buildStart(this: PluginContext): void
  resolveId(this: PluginContext, source: string, importer: string | undefined): Promise<string | null>
  transform(this: PluginContext, code: string, id: string): { code: string; map: null } | null
  generateBundle(
    this: PluginContext,
    options: unknown,
    bundle: Record<string, { type: string; modules?: Record<string, unknown> }>
  ): void
  /** Called for each environment, with the modules of that environment the change reaches. */
  hotUpdate<Module extends ServedModule>(
    this: PluginContext & { environment: ServedEnvironment<Module> },
    update: HotUpdate<Module>
  ): Module[]
}

/** A script module, by its name. */
const SCRIPT = /\.[cm]?[jt]sx?$/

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

/** Runs a script next to this file in a Node process of its own, and reads the JSON it prints. */
function runScript(
  name: string,
  args: readonly string[],
  cwd: string,
  aliases: SerializedAlias[],
  input = ''
): unknown {
  // The scripts are in `src` as TypeScript and in `dist` as JavaScript.
  /* v8 ignore next -- the tests run the source; `pnpm check:package` runs the built plugin */
  const file = `${name}.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`
  const { status, stdout, stderr, error } = spawnSync(
    process.execPath,
    [fileURLToPath(new URL(file, import.meta.url)), ...args],
    {
      cwd,
      env: aliases.length > 0 ? { ...process.env, FHIRPATH_PRECOMPILE_ALIASES: JSON.stringify(aliases) } : process.env,
      encoding: 'utf8',
      input,
      maxBuffer: 256 * 1024 * 1024,
    }
  )
  if (status !== 0) {
    // What the process printed says which module failed to import, and why.
    throw new Error(`fhirpath-ts precompile: the DTO modules cannot be read:\n${error?.message ?? stderr}`)
  }
  process.stderr.write(stderr)
  return JSON.parse(stdout)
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
 * Compiles DTO columns. Add it to the Vite config's plugins:
 *
 *     precompileDtos()
 *
 * By default it matches `'**\/*.dto.ts'`, like `fhirpath-check`; pass `dtos`
 * when views or the engine live in other modules. The modules are imported in a
 * separate process, to read their classes: once for a build, and again on the
 * development server when one of them changes. Tests keep the engine unless
 * `tests` is set.
 */
export function precompileDtos(options: PrecompileOptions = {}): PrecompilePlugin {
  const patterns =
    options.dtos === undefined
      ? [DEFAULT_DTO_GLOB]
      : typeof options.dtos === 'string'
        ? [options.dtos]
        : [...options.dtos]
  const cwd = resolve(options.cwd ?? process.cwd())
  // Every matched module of a build that compiled, with the source to append to
  // it. Each one reads the runtime in place of the engine, also a module that
  // only constructs the engine: a class defined on the real engine cannot take
  // compiled columns.
  let modules = new Map<string, string>()
  // Every matched module, also when `onUnsupported: 'interpret'` keeps them on the engine.
  let matched = new Set<string>()
  let loadErrors: LoadError[] = []
  let command = 'build'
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

  const compile = (context: Pick<PluginContext, 'warn'>): void => {
    const result = runScript('worker', [cwd, ...patterns], cwd, serializedAliases) as PrecompiledModules
    if (result.classes.length === 0) {
      throw new Error(
        `fhirpath-ts precompile: no DTO class found in ${result.files.length} module(s) matching ${patterns.join(', ')} under ${cwd}. ` +
          'The modules must export classes that extend defineDto() or defineView() of the same fhirpath-ts installation as this plugin.'
      )
    }
    if (result.unsupported.length > 0) {
      const message = `fhirpath-ts precompile: ${result.unsupported.length} expression(s) cannot be compiled:\n${describe(result.unsupported, cwd)}`
      if (options.onUnsupported !== 'interpret') {
        throw new Error(`${message}\nRewrite them, or set onUnsupported: 'interpret' to keep the engine in the bundle.`)
      }
      context.warn(`${message}\nEvery DTO module stays on the engine.`)
    }
    // A bundler names a module by its real path.
    matched = new Set(result.files.map(file => realpathSync(file)))
    modules = new Map(Object.entries(result.modules).map(([file, appendix]) => [realpathSync(file), appendix]))
    engineFiles = undefined
  }

  // The development server compiles again when a module changes, and keeps
  // running when that fails: the failure is what the DTO modules answer until
  // they compile.
  let serving = false
  let failure: string | undefined
  // Whether a module changed since the last compile, without a loaded DTO module importing it.
  let stale = false
  let lastChange: { timestamp: number; modules: Map<string, string>; failed: boolean } | undefined
  const recompile = (context: Pick<PluginContext, 'warn'>): void => {
    stale = false
    try {
      compile(context)
      failure = undefined
    } catch (error) {
      failure = (error as Error).message
    }
  }

  return {
    name: 'fhirpath-ts:precompile',
    enforce: 'pre',
    apply: (_config, env) =>
      process.env['VITEST'] === undefined || env.command === 'build' ? env.isPreview !== true : options.tests === true,
    // Pre-bundled, the engine entries would hold a second copy of the modules
    // they share with the runtime, such as the number text parseFhirJson() keeps.
    config: (_config, env) => (env.command === 'serve' ? { optimizeDeps: { exclude: ['fhirpath-ts'] } } : null),
    configResolved(config) {
      serializedAliases = serializeAliases(config.resolve?.alias)
      command = config.command ?? 'build'
      serving = command === 'serve' && process.env['VITEST'] === undefined
    },
    buildStart() {
      if (serving) {
        recompile(this)
        return
      }
      try {
        compile(this)
      } catch (error) {
        this.error((error as Error).message)
      }
      loadErrors =
        command === 'build' && modules.size > 0
          ? (runScript('load', [], cwd, serializedAliases, JSON.stringify(Object.fromEntries(modules))) as LoadError[])
          : []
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
      const file = fileOf(id)
      if (stale && matched.has(file)) {
        recompile(this)
      }
      // Until a first compile succeeds, no module is known to be a DTO module.
      if (failure !== undefined && (matched.size === 0 ? SCRIPT.test(file) && !isInstalled(file) : matched.has(file))) {
        this.error(failure)
      }
      const appendix = modules.get(file)
      // Appending keeps every existing position, so the module's source map still holds.
      return appendix === undefined || appendix === '' ? null : { code: code + appendix, map: null }
    },
    // Only a module that reached the bundle fails the build: a pattern may match one the application never loads.
    generateBundle(_options, bundle) {
      const bundled = new Set(Object.values(bundle).flatMap(output => Object.keys(output.modules ?? {})))
      const errors = loadErrors.filter(error => bundled.has(error.file))
      if (errors.length > 0) {
        const lines = errors.map(error => `  ${relative(cwd, error.file)}: ${error.message}`)
        this.error(
          `fhirpath-ts precompile: ${errors.length} module(s) throw when the bundle loads:\n${lines.join('\n')}`
        )
      }
    },
    hotUpdate(update) {
      if (update.timestamp !== lastChange?.timestamp) {
        lastChange = { timestamp: update.timestamp, modules, failed: failure !== undefined }
        stale = true
      }
      const { moduleGraph, hot } = this.environment
      if (stale && (failure !== undefined || update.type !== 'update' || reaches(update, matched))) {
        const compiledBefore = matched.size > 0
        recompile(this)
        if (!compiledBefore) {
          moduleGraph.invalidateAll()
          hot.send({ type: 'full-reload' })
          return []
        }
      }
      // A change in one DTO module may change the columns compiled for another.
      const { modules: before, failed } = lastChange
      const changed = [...matched].filter(
        file => failed || failure !== undefined || before.get(file) !== modules.get(file)
      )
      return [
        ...new Set([...update.modules, ...changed.flatMap(file => [...(moduleGraph.getModulesByFile(file) ?? [])])]),
      ]
    },
  }
}

export default precompileDtos

function isInstalled(file: string): boolean {
  return /[\\/]node_modules[\\/]/.test(file)
}

/** Whether a changed file is one of `files`, or a loaded module that one of them imports. */
function reaches<Module extends ServedModule>(update: HotUpdate<Module>, files: ReadonlySet<string>): boolean {
  const seen = new Set<ServedModule>()
  const queue: ServedModule[] = [...update.modules]
  for (const module of queue) {
    if (module.file !== null && files.has(module.file)) {
      return true
    }
    if (!seen.has(module)) {
      seen.add(module)
      queue.push(...module.importers)
    }
  }
  return files.has(update.file)
}
