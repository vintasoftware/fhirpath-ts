/**
 * Imports DTO modules and compiles the classes they export, as `fhirpath-check`
 * imports them to check them. The result holds, for each module, the source to
 * append to it so the classes run on the precompiled runtime.
 */
import { glob, readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MessageChannel, type MessagePort, receiveMessageOnPort } from 'node:worker_threads'

// A default import, as `src/sites/compiler.ts` explains.
import type TS from 'typescript'

import { type DtoClass, isDtoClass } from '../api/dto.ts'
import { loadTypeScript } from '../cli/installed-typescript.ts'
import { type Compiler, compilerOf } from '../sites/compiler.ts'
import { DtoCompiler, HELPER_PREFIX, type UnsupportedExpression } from './dto.ts'

/** Internal virtual specifier the Vite plugin resolves to the precompiled runtime. */
export const RUNTIME_SPECIFIER = 'virtual:fhirpath-ts/precompiled'

const IGNORED = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**']

export interface FileVersion {
  /** The modification time, in milliseconds. */
  modified: number
  /** The hash of the file's text. */
  hash: string
}

export interface PrecompiledModules {
  /**
   * Every matched module that the build points at the runtime, by absolute
   * path, with the source to append to it: none for a module that binds no
   * class. Empty when any class is unsupported.
   */
  modules: Record<string, string>
  /** Every matched module, by absolute path, in a fixed order. */
  files: string[]
  /** Every project file that importing the matched modules read, themselves included, with the version read. */
  dependencies: Record<string, FileVersion>
  /** Every class the modules bind, once for each module it is attached in. */
  classes: { file: string; dto: string }[]
  /** What kept the modules from compiling. One entry is enough to keep them all on the engine. */
  unsupported: (UnsupportedExpression & { file: string })[]
}

interface Exported {
  file: string
  /** The name the class has in its module's scope, which the appended source refers to. */
  local: string
}

/** Receives each file the loader reads, once the loader is registered. */
let loads: MessagePort | undefined

/** This package's own modules, which are not the project's. */
const PACKAGE = fileURLToPath(new URL('..', import.meta.url))

/** A path as Vite writes it: with `/`, on Windows too. */
export const vitePath = (file: string): string => file.replaceAll(sep, '/')

/** The modules matching `patterns` under `cwd`, by absolute path, in a fixed order. */
export async function matchedFiles(patterns: readonly string[], cwd: string): Promise<string[]> {
  const files: string[] = []
  for await (const match of glob([...patterns], { cwd, exclude: IGNORED })) {
    files.push(resolve(cwd, match))
  }
  // A file system lists a directory in its own order; the result must not follow it.
  return files.sort()
}

/**
 * The exports a module declares itself, each with the module-scope name the
 * appended source can refer to: a top-level class or variable. `undefined`
 * marks a default export that has no such name. An export of an imported name,
 * or one with a `from` clause, belongs to another module and is left out.
 *
 * Read from the module's top-level statements, so a class declared inside a
 * function, as a factory declares it, is never taken for a name in scope.
 */
function ownExports({ ts, parse }: Compiler, file: string, source: string): Map<string, string | undefined> {
  const declared = new Set<string>()
  const exported: [name: string, local: string | undefined][] = []
  const has = (statement: TS.Statement, kind: TS.SyntaxKind): boolean =>
    ts.canHaveModifiers(statement) && ts.getModifiers(statement)?.some(modifier => modifier.kind === kind) === true
  const declare = (statement: TS.Statement, local: string | undefined): void => {
    if (local !== undefined) {
      declared.add(local)
    }
    if (has(statement, ts.SyntaxKind.DefaultKeyword)) {
      exported.push(['default', local])
    } else if (local !== undefined && has(statement, ts.SyntaxKind.ExportKeyword)) {
      exported.push([local, local])
    }
  }
  for (const statement of parse(file, source).statements) {
    if (ts.isClassDeclaration(statement)) {
      declare(statement, statement.name?.text)
    } else if (ts.isVariableStatement(statement)) {
      for (const { name } of statement.declarationList.declarations) {
        if (ts.isIdentifier(name)) {
          declare(statement, name.text)
        }
      }
    } else if (ts.isExportAssignment(statement)) {
      exported.push(['default', ts.isIdentifier(statement.expression) ? statement.expression.text : undefined])
    } else if (ts.isExportDeclaration(statement)) {
      // `export *` has no clause, and `export * as` has no list of names.
      const names = statement.exportClause
      if (names !== undefined && ts.isNamedExports(names) && statement.moduleSpecifier === undefined) {
        for (const element of names.elements) {
          exported.push([element.name.text, (element.propertyName ?? element.name).text])
        }
      }
    }
  }
  return new Map(exported.filter(([, local]) => local === undefined || declared.has(local)))
}

/**
 * Imports the modules matching `patterns` under `cwd` and compiles every DTO
 * class they export. The classes share engines, so they compile together or
 * not at all: a build cannot run one module's classes on the engine and
 * another's on the precompiled runtime.
 */
export async function precompileDtoModules(patterns: readonly string[], cwd: string): Promise<PrecompiledModules> {
  // Loaded here and not at the top: the build's own process imports this file
  // for `RUNTIME_SPECIFIER` and must not load TypeScript. This function runs in
  // the worker, whose module loader needs TypeScript already.
  const typescript = compilerOf((await loadTypeScript()).api)
  if (loads === undefined) {
    const { port1, port2 } = new MessageChannel()
    register(new URL('../cli/ts-loader.mjs', import.meta.url), { data: { loads: port2 }, transferList: [port2] })
    loads = port1
    loads.unref()
  }
  const files = await matchedFiles(patterns, cwd)
  // A class is attached in every module that binds it, so its columns are in
  // the bundle whenever one of those modules is: an application may import the
  // module that declares the class and not one that binds it again. A
  // re-export has no binding.
  const exported = new Map<DtoClass, [Exported, ...Exported[]]>()
  const unbound = new Map<DtoClass, { file: string; name: string; unnamed: boolean }>()
  for (const file of files) {
    const own = ownExports(typescript, file, await readFile(file, 'utf8'))
    const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>
    for (const [name, value] of Object.entries(module)) {
      if (!isDtoClass(value)) {
        continue
      }
      const local = own.get(name)
      const bindings = exported.get(value)
      if (local === undefined) {
        // A default export without a name is declared here, so no other module will bind it.
        if (unbound.get(value)?.unnamed !== true) {
          unbound.set(value, { file, name, unnamed: own.has(name) })
        }
      } else if (bindings === undefined) {
        exported.set(value, [{ file, local }])
      } else if (bindings.every(binding => binding.file !== file)) {
        // One name for the class is enough in each module.
        bindings.push({ file, local })
      }
    }
  }
  const dependencies: Record<string, FileVersion> = {}
  for (let read = receiveMessageOnPort(loads); read !== undefined; read = receiveMessageOnPort(loads)) {
    const { file, ...version } = read.message as FileVersion & { file: string }
    if (!file.includes(`${sep}node_modules${sep}`) && !file.startsWith(PACKAGE)) {
      dependencies[file] = version
    }
  }
  const compiler = new DtoCompiler()
  const unsupported: PrecompiledModules['unsupported'] = []
  const refuse = (dto: string, file: string, reason: string): void => {
    unsupported.push({ dto, member: undefined, expression: undefined, reason, span: undefined, file })
  }
  for (const [cls, { file, name, unnamed }] of unbound) {
    if (!exported.has(cls)) {
      refuse(
        name,
        file,
        unnamed
          ? 'it is a default export with no name in the module; declare it as a named class or a const'
          : 'it is exported here, but no module matching the patterns declares it as a top-level class or variable'
      )
    }
  }
  const byFile = new Map<string, { name: string; code: string; helpers: string[] }[]>()
  for (const [cls, bindings] of exported) {
    const result = compiler.compile(cls)
    // Reported once, as its first module names it: classes made by one factory share a class name.
    const [{ file, local }] = bindings
    unsupported.push(...result.unsupported.map(entry => ({ ...entry, dto: local, file })))
    if (result.compiled === undefined) {
      continue
    }
    for (const needed of result.compiled.needs) {
      if (!exported.has(needed)) {
        refuse(local, file, `it needs ${needed.name}, which no module matching the patterns exports`)
      }
    }
    for (const binding of bindings) {
      const classes = byFile.get(binding.file) ?? []
      classes.push({ name: binding.local, code: result.compiled.code, helpers: result.compiled.helpers })
      byFile.set(binding.file, classes)
    }
  }
  const modules: Record<string, string> = {}
  if (unsupported.length === 0) {
    // Every matched module, also one that binds no class: it may construct the
    // engine or hold a factory, and its classes run on the runtime's engine only.
    for (const file of files) {
      const classes = byFile.get(file)
      modules[file] = classes === undefined ? '' : moduleAppendix(classes)
    }
  }
  return {
    modules,
    files,
    dependencies,
    classes: [...exported.values()].flatMap(bindings => bindings.map(({ file, local }) => ({ file, dto: local }))),
    unsupported,
  }
}

/** The source appended to one module: the runtime imports, then one `defineCompiled()` per class. */
export function moduleAppendix(classes: readonly { name: string; code: string; helpers: readonly string[] }[]): string {
  const helpers = [...new Set(['defineCompiled', ...classes.flatMap(entry => entry.helpers)])].sort()
  const imports = helpers.map(name => `${name} as ${HELPER_PREFIX}${name}`).join(', ')
  return [
    '',
    `import { ${imports} } from ${JSON.stringify(RUNTIME_SPECIFIER)};`,
    ...classes.map(entry => `${HELPER_PREFIX}defineCompiled(${entry.name}, ${entry.code});`),
    '',
  ].join('\n')
}
