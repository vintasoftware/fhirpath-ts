/**
 * The project's `typescript` package, as `fhirpath-check`, its module loader,
 * and the build plugin's worker use it: TypeScript 5.4 to 6, or 7.1 and later.
 */
/* v8 ignore file -- runs in the subprocesses that fhirpath-check.test.ts and vite.test.ts start */
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'

// A default import, as `src/sites/compiler.ts` explains.
import type TS from 'typescript'

import type { TypeScriptApi, TypeScriptTypes } from '../sites/typescript-api.ts'

export interface InstalledTypeScript {
  /** What `createSiteScanner` takes. */
  readonly api: TypeScriptApi
  readonly enums: Pick<typeof TS, 'ModuleKind' | 'ModuleResolutionKind' | 'ScriptTarget'>
  /** The types of a program, as `createSiteScanner` takes them. */
  typesOf(rootNames: readonly string[], options: TS.CompilerOptions): TypeScriptTypes
  /** The compiler options of a config file, or undefined for a file that is not valid. */
  optionsOf(configPath: string): TS.CompilerOptions | undefined
  /** The file a specifier names for the module `parentFile`. */
  resolveModule(specifier: string, parentFile: string, options: TS.CompilerOptions): string | undefined
  /** Compiles one module by its text alone. */
  transpile(source: string, fileName: string, options: TS.CompilerOptions): string
}

/** Loads the installed TypeScript. Throws for 7.0, which has no compiler API to use. */
export async function loadTypeScript(): Promise<InstalledTypeScript> {
  const { default: ts } = await import('typescript')
  if ('createProgram' in ts) {
    return typeScript5(ts)
  }
  try {
    return typeScript7(await import('typescript/ast'), await import('typescript/sync'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') {
      throw error
    }
    const { version } = ts as { readonly version: string }
    throw new Error(
      `TypeScript ${version} has no stable compiler API, which reading source needs. ` +
        'Install TypeScript 7.1 or later, or 5.4 to 6.',
      { cause: error }
    )
  }
}

export function typeScript5(ts: typeof TS): InstalledTypeScript {
  return {
    api: ts,
    enums: ts,
    typesOf: (rootNames, options) => ts.createProgram({ rootNames, options }),
    optionsOf: configPath => {
      const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile)
      return error === undefined
        ? ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath), undefined, configPath).options
        : undefined
    },
    resolveModule: (specifier, parentFile, options) =>
      ts.resolveModuleName(specifier, parentFile, options, ts.sys).resolvedModule?.resolvedFileName,
    transpile: (source, fileName, compilerOptions) =>
      ts.transpileModule(source, { fileName, compilerOptions }).outputText,
  }
}

/** The compiler process starts with the first question, and ends with this one. */
export function typeScript7(
  ast: typeof import('typescript/ast'),
  sync: typeof import('typescript/sync')
): InstalledTypeScript {
  const api = new sync.API()
  // The options come from `optionsOf` and `enums` below, so they are this compiler's own.
  const raw = (options: TS.CompilerOptions) => options as unknown as import('typescript/sync').RawCompilerOptions
  const resolvers = new WeakMap<TS.CompilerOptions, import('typescript/sync').ModuleResolver>()
  const resolverFor = (options: TS.CompilerOptions): import('typescript/sync').ModuleResolver => {
    const resolver = resolvers.get(options) ?? api.createModuleResolver(raw(options))
    resolvers.set(options, resolver)
    return resolver
  }
  return {
    api: { ast, sync, api },
    enums: sync as unknown as InstalledTypeScript['enums'],
    typesOf: (rootNames, options) => {
      const snapshot = api.createSnapshot({
        createPrograms: [{ rootFiles: rootNames, compilerOptions: raw(options) }],
      })
      // The checker belongs to the project, which a program does not lead to.
      return snapshot.getProject(snapshot.operation.createdPrograms[0].id)!
    },
    optionsOf: configFileName => {
      const { config, error } = api.readConfigFile(configFileName)
      return error === undefined
        ? (api.parseJsonConfigFileContent(config, { configFileName }).options as unknown as TS.CompilerOptions)
        : undefined
    },
    resolveModule: (specifier, parentFile, options) =>
      resolverFor(options).resolveModuleName(specifier, dirname(parentFile)).resolvedModule?.resolvedFileName,
    transpile: (source, fileName, options) =>
      api.transpileModule(source, { fileName, compilerOptions: raw(options) }).outputText,
  }
}

export function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true
}

/** The `tsconfig.json` of a directory, or of the nearest directory above it that has one. */
export function findConfigFile(directory: string): string | undefined {
  const candidate = join(directory, 'tsconfig.json')
  if (isFile(candidate)) {
    return candidate
  }
  const parent = dirname(directory)
  return parent === directory ? undefined : findConfigFile(parent)
}
