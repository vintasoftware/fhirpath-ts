/**
 * The build plugin behind `fhirpath-ts/vite`. It compiles the DTO modules of a
 * production build, so the bundle holds each column as JavaScript and the
 * internal runtime in `src/precompiled`, not the engine and its model. The
 * development server runs the same columns on the same runtime, and tests can.
 *
 * The plugin follows the Rollup plugin interface, which Vite and Rolldown
 * share. Its type is declared here, so this entry needs no bundler installed
 * to typecheck.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULT_DTO_GLOB } from '../cli/dto-check.ts'
import type { UnsupportedExpression } from './dto.ts'
import type { LoadError } from './load.ts'
import { type FileVersion, matchedFiles, type PrecompiledModules, RUNTIME_SPECIFIER } from './modules.ts'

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
  /**
   * Whether the development server compiles too, so the browser runs the columns
   * a production build ships, and code that needs the engine throws there as it
   * does in production. The server restarts when a DTO module changes. On by
   * default; `false` keeps the engine.
   */
  dev?: boolean
}

interface PluginContext {
  error(message: string): never
  warn(message: string): void
  resolve(source: string, importer?: string, options?: { skipSelf?: boolean }): Promise<{ id: string } | null>
}

interface ResolvedConfigLike {
  command?: string
  /** The files Vite restarts its development server for. */
  configFileDependencies?: string[]
  logger?: { warn(message: string): void }
  resolve?: {
    alias?: readonly { find?: string | RegExp; replacement?: string }[] | Record<string, string>
  }
}

interface DevServerLike {
  config: { configFileDependencies: string[] }
  watcher: { on(event: 'add', listener: (file: string) => void): unknown }
  restart(): Promise<void>
}

/** The Rollup-compatible plugin `precompileDtos()` returns. */
export interface PrecompilePlugin {
  name: string
  /** Before the bundler's own resolver, which would resolve the engine imports first. */
  enforce: 'pre'
  apply(config: unknown, env: { command: string; isPreview?: boolean }): boolean
  config(config: unknown, env: { command: string }): { optimizeDeps: { exclude: string[] } } | null
  /** After other plugins' own, where one that generates code may write its files. */
  configResolved: { order: 'post'; handler(config: ResolvedConfigLike): void }
  configureServer(server: DevServerLike): void
  buildStart(this: PluginContext): void
  resolveId(
    this: PluginContext,
    source: string,
    importer: string | undefined,
    options?: { ssr?: boolean }
  ): Promise<string | null>
  transform(
    this: PluginContext,
    code: string,
    id: string,
    options?: { ssr?: boolean }
  ): { code: string; map: null } | null
  generateBundle(
    this: PluginContext,
    options: unknown,
    bundle: Record<
      string,
      { type: string; modules?: Record<string, unknown>; imports?: string[]; dynamicImports?: string[] }
    >
  ): void
}

/** The engine entries a DTO module imports, which a compiled module reads from the precompiled runtime. */
const ENGINE_SPECIFIERS: ReadonlySet<string> = new Set(['fhirpath-ts', 'fhirpath-ts/r4'])

/** Internal path to the precompiled runtime entry, resolved next to this plugin. */
const RUNTIME_ENTRY = fileURLToPath(
  /* v8 ignore next -- the tests run the source; `pnpm check:package` runs the built plugin */
  new URL(import.meta.url.endsWith('.ts') ? '../precompiled/index.ts' : '../precompiled/index.js', import.meta.url)
)

/** The engine's own module in this package. */
const ENGINE_ENTRY = fileURLToPath(
  /* v8 ignore next -- the tests run the source; `pnpm check:package` runs the built plugin */
  new URL(import.meta.url.endsWith('.ts') ? '../api/engine.ts' : '../api/engine.js', import.meta.url)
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
 * Compiles DTO columns at build time. Add it to a production build's plugins:
 *
 *     precompileDtos()
 *
 * By default it matches `'**\/*.dto.ts'`, like `fhirpath-check`; pass `dtos`
 * when views or the engine live in other modules. The modules are imported in a
 * separate process, to read their classes. The development server compiles them
 * too unless `dev` is `false`. Tests keep the engine unless `tests` is set.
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
  let serving = false
  let dependencies: PrecompiledModules['dependencies'] = {}
  let loadErrors: LoadError[] | undefined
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

  // On the development server, server rendering keeps the engine: Vite loads the
  // engine for it with Node, out of this plugin's reach, so its classes cannot
  // take compiled columns.
  const keepsEngine = (hookOptions: { ssr?: boolean } | undefined): boolean => serving && hookOptions?.ssr === true
  const compile = (warn: (message: string) => void): void => {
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
      warn(`${message}\nEvery DTO module stays on the engine.`)
    }
    // A bundler names a module by its real path.
    modules = new Map(Object.entries(result.modules).map(([file, appendix]) => [realpathSync(file), appendix]))
    dependencies = result.dependencies
    engineFiles = undefined
    loadErrors = undefined
  }
  return {
    name: 'fhirpath-ts:precompile',
    enforce: 'pre',
    apply(_config, env) {
      if (env.command === 'build') {
        return true
      }
      return process.env['VITEST'] === undefined
        ? options.dev !== false && env.isPreview !== true
        : options.tests === true
    },
    // Pre-bundled, the engine entries would hold a second copy of the modules
    // they share with the runtime, such as the number text parseFhirJson() keeps.
    config: (_config, env) => (env.command === 'serve' ? { optimizeDeps: { exclude: ['fhirpath-ts'] } } : null),
    configResolved: {
      order: 'post',
      handler(config) {
        serializedAliases = serializeAliases(config.resolve?.alias)
        serving = config.command === 'serve' && process.env['VITEST'] === undefined
        if (serving) {
          // Compiled once for each start. Vite restarts for these files as for its
          // own config, and keeps the running server when the new one cannot start.
          compile(message => {
            config.logger?.warn(message)
          })
          config.configFileDependencies?.push(...Object.keys(dependencies))
        }
      },
    },
    configureServer(server) {
      // Under Vitest the modules are read once, when the run starts.
      if (!serving) {
        return
      }
      // One walk once the files settle: a code generator or a branch switch adds many at a time.
      let settled: NodeJS.Timeout | undefined
      server.watcher.on('add', () => {
        clearTimeout(settled)
        settled = setTimeout(() => {
          void matchedFiles(patterns, cwd).then(files => {
            // The running server learns of the new files too: they may not compile
            // yet, and it then keeps running until one of them changes.
            const known = server.config.configFileDependencies
            const added = files.map(file => realpathSync(file)).filter(file => !known.includes(file))
            known.push(...added)
            return added.length > 0 ? server.restart() : undefined
          })
        }, 100)
      })
    },
    buildStart() {
      if (serving) {
        return
      }
      try {
        compile(message => {
          this.warn(message)
        })
      } catch (error) {
        this.error((error as Error).message)
      }
    },
    async resolveId(source, importer, resolveOptions) {
      if (source === RUNTIME_SPECIFIER) {
        return RUNTIME_ENTRY
      }
      if (importer === undefined || !modules.has(fileOf(importer)) || keepsEngine(resolveOptions)) {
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
    transform(code, id, transformOptions) {
      const file = fileOf(id)
      const appendix = keepsEngine(transformOptions) ? undefined : modules.get(file)
      if (serving && appendix !== undefined) {
        // A restart may be off, fail to compile, or merge with one that already read the files.
        const changed = Object.entries(dependencies).find(([name, version]) => !isCurrent(name, version))?.[0]
        if (changed !== undefined) {
          this.error(
            `fhirpath-ts precompile: ${relative(cwd, changed)} changed after the DTO columns were compiled. ` +
              'If the server printed an error for it, fix that; otherwise restart the server.'
          )
        }
      }
      // Appending keeps every existing position, so the module's source map still holds.
      return appendix === undefined || appendix === '' ? null : { code: code + appendix, map: null }
    },
    generateBundle(_options, bundle) {
      const outputs = Object.values(bundle)
      const bundled = new Set(outputs.flatMap(output => Object.keys(output.modules ?? {})))
      const imported = outputs.flatMap(output => [...(output.imports ?? []), ...(output.dynamicImports ?? [])])
      // A class on an engine that no matched module constructs needs the engine itself, in the bundle or beside it.
      // An import from outside the bundle may bring it, also through another package.
      if (!bundled.has(ENGINE_ENTRY) && imported.every(name => name in bundle)) {
        return
      }
      const input = JSON.stringify(Object.fromEntries(modules))
      loadErrors ??= runScript('load', [], cwd, serializedAliases, input) as LoadError[]
      // Only a module that reached the bundle fails the build: a pattern may
      // match one the application never loads, or that the bundler dropped.
      const errors = loadErrors.filter(error => bundled.has(error.file))
      if (errors.length > 0) {
        const lines = errors.map(error => `  ${relative(cwd, error.file)}: ${error.message}`)
        this.error(
          `fhirpath-ts precompile: ${errors.length} class(es) throw when the bundle loads:\n${lines.join('\n')}`
        )
      }
    },
  }
}

export default precompileDtos

/**
 * Whether a file still has the text that was compiled. A tool that generates code
 * may write the same text again, which changes only the time; that time is then
 * kept, so the text is compared once.
 */
function isCurrent(file: string, version: FileVersion): boolean {
  const modified = statSync(file, { throwIfNoEntry: false })?.mtimeMs
  if (modified === undefined || modified === version.modified) {
    return modified !== undefined
  }
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== version.hash) {
    return false
  }
  version.modified = modified
  return true
}
