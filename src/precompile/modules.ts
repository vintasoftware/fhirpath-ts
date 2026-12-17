/**
 * Imports DTO modules and compiles the classes they export, as `fhirpath-check`
 * imports them to check them. The result holds, for each module, the source to
 * append to it so the classes run on the precompiled runtime.
 */
import { glob, readFile } from 'node:fs/promises'
import { register } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** True when the module's source declares a class or a variable with this name. */
function declares(source: string, name: string): boolean {
  return (
    /^[A-Za-z_$][\w$]*$/.test(name) &&
    new RegExp(`(?:^|[^\\w$.])(?:class|const|let|var)\\s+${escapeRegExp(name)}(?![\\w$])`).test(source)
  )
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
  const files: string[] = []
  // A class is attached in the module that declares it, where its name is in scope; a re-export has no binding.
  const exported = new Map<DtoClass, Exported>()
  const reexported = new Map<DtoClass, string>()
  for await (const match of glob([...patterns], { cwd, exclude: IGNORED })) {
    const file = resolve(cwd, match)
    files.push(file)
    const source = await readFile(file, 'utf8')
    const module = (await import(pathToFileURL(file).href)) as Record<string, unknown>
    for (const [name, value] of Object.entries(module)) {
      if (!isDtoClass(value) || exported.has(value)) {
        continue
      }
      const local = [value.name, name].find(candidate => declares(source, candidate))
      if (local === undefined) {
        reexported.set(value, file)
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
  for (const [cls, file] of reexported) {
    if (!exported.has(cls)) {
      refuse(cls.name, file, 'it is exported here, but no module matching the patterns declares it')
    }
  }
  const byFile = new Map<string, { name: string; code: string; helpers: string[] }[]>()
  for (const [cls, { file, local }] of exported) {
    const result = compiler.compile(cls)
    unsupported.push(...result.unsupported.map(entry => ({ ...entry, file })))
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
