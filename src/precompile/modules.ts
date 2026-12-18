/**
 * Imports DTO modules and compiles the classes they export, as `fhirpath-check`
 * imports them to check them. The result holds, for each module, the source to
 * append to it so the classes run on the precompiled runtime.
 */
import { glob, readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// A default import, as `src/sites/index.ts` explains.
import type TS from 'typescript'

import { type DtoClass, isDtoClass } from '../api/dto.ts'
import { DtoCompiler, HELPER_PREFIX, type UnsupportedExpression } from './dto.ts'

/** The package entry the appended source imports the runtime from. */
export const RUNTIME_SPECIFIER = 'fhirpath-ts/precompiled'

const IGNORED = ['**/node_modules/**', '**/dist/**', '**/build/**', '**/coverage/**']

export interface PrecompiledModules {
  /** Source to append to each DTO module, by absolute path. Empty when any class is unsupported. */
  modules: Record<string, string>
  /** Every matched module, by absolute path, whether or not it exports a DTO. */
  files: string[]
  /** Every compiled class, with the module it is attached in. */
  classes: { file: string; dto: string }[]
  /** What kept the modules from compiling. One entry is enough to keep them all on the engine. */
  unsupported: (UnsupportedExpression & { file: string })[]
}

interface Exported {
  file: string
  /** The name the class has in its module's scope, which the appended source refers to. */
  local: string
}

let loaderRegistered = false

/**
 * The exports a module declares itself, each with the module-scope name the
 * appended source can refer to: a top-level class or variable. `undefined`
 * marks a default export that has no such name. An export of an imported name,
 * or one with a `from` clause, belongs to another module and is left out.
 *
 * Read from the module's top-level statements, so a class declared inside a
 * function, as a factory declares it, is never taken for a name in scope.
 */
function ownExports(ts: typeof TS, file: string, source: string): Map<string, string | undefined> {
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
  for (const statement of ts.createSourceFile(file, source, ts.ScriptTarget.Latest).statements) {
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
  if (!loaderRegistered) {
    register(new URL('../cli/ts-loader.mjs', import.meta.url))
    loaderRegistered = true
  }
  // Imported here and not at the top: the build's own process imports this file
  // for `RUNTIME_SPECIFIER` and must not load TypeScript. This function runs in
  // the worker, whose module loader needs TypeScript already.
  const { default: ts } = await import('typescript')
  const files: string[] = []
  // A class is attached in the module that declares it, where its name is in scope; a re-export has no binding.
  const exported = new Map<DtoClass, Exported>()
  const unbound = new Map<DtoClass, { file: string; name: string; unnamed: boolean }>()
  for await (const match of glob([...patterns], { cwd, exclude: IGNORED })) {
    const file = resolve(cwd, match)
    files.push(file)
    const own = ownExports(ts, file, await readFile(file, 'utf8'))
    const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>
    for (const [name, value] of Object.entries(module)) {
      if (!isDtoClass(value) || exported.has(value)) {
        continue
      }
      const local = own.get(name)
      if (local === undefined) {
        // A default export without a name is declared here, so no other module will bind it.
        if (unbound.get(value)?.unnamed !== true) {
          unbound.set(value, { file, name, unnamed: own.has(name) })
        }
      } else {
        exported.set(value, { file, local })
      }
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
  for (const [cls, { file, local }] of exported) {
    const result = compiler.compile(cls)
    // Named as the module names it: classes made by one factory share a class name.
    unsupported.push(...result.unsupported.map(entry => ({ ...entry, dto: local, file })))
    if (result.compiled === undefined) {
      continue
    }
    for (const needed of result.compiled.needs) {
      if (!exported.has(needed)) {
        refuse(local, file, `it needs ${needed.name}, which no module matching the patterns exports`)
      }
    }
    const classes = byFile.get(file) ?? []
    classes.push({ name: local, code: result.compiled.code, helpers: result.compiled.helpers })
    byFile.set(file, classes)
  }
  const modules: Record<string, string> = {}
  if (unsupported.length === 0) {
    for (const [file, classes] of byFile) {
      modules[file] = moduleAppendix(classes)
    }
  }
  return {
    modules,
    files,
    classes: [...exported.values()].map(({ file, local }) => ({ file, dto: local })),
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
