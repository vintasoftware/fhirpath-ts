/**
 * Node module loader for `fhirpath-check` and `precompileDtos()`. Compiles
 * TypeScript modules to ES2022 before importing them, resolves extensionless
 * TypeScript imports, honors `tsconfig.json` `paths` / `baseUrl`, and applies
 * any Vite `resolve.alias` entries forwarded via `FHIRPATH_PRECOMPILE_ALIASES`.
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import ts from 'typescript'

const COMPILER_OPTIONS = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  useDefineForClassFields: true,
  inlineSourceMap: true,
  inlineSources: true,
}

/** Parsed Vite aliases passed from `fhirpath-ts/vite`, when running inside its worker. */
const viteAliases = parseAliases(process.env['FHIRPATH_PRECOMPILE_ALIASES'])

function parseAliases(raw) {
  if (!raw) {
    return []
  }
  try {
    const entries = JSON.parse(raw)
    if (!Array.isArray(entries)) {
      return []
    }
    return entries.flatMap(entry => {
      if (typeof entry?.replacement !== 'string') {
        return []
      }
      if (typeof entry.find === 'string') {
        return [{ find: entry.find, replacement: entry.replacement }]
      }
      if (typeof entry.regex?.source === 'string') {
        return [{ find: new RegExp(entry.regex.source, entry.regex.flags ?? ''), replacement: entry.replacement }]
      }
      return []
    })
  } catch {
    return []
  }
}

function applyAlias(specifier) {
  for (const { find, replacement } of viteAliases) {
    if (typeof find === 'string') {
      if (
        specifier === find ||
        specifier.startsWith(`${find}/`) ||
        (find.endsWith('/') && specifier.startsWith(find))
      ) {
        return replacement + specifier.slice(find.length)
      }
    } else if (find.test(specifier)) {
      return specifier.replace(find, replacement)
    }
  }
  return undefined
}

/** Cached parsed `tsconfig.json` compilerOptions by directory. */
const tsconfigCache = new Map()

function tsconfigOptionsFor(directory) {
  if (tsconfigCache.has(directory)) {
    return tsconfigCache.get(directory)
  }
  const configPath = ts.findConfigFile(directory, ts.sys.fileExists, 'tsconfig.json')
  if (configPath === undefined) {
    tsconfigCache.set(directory, undefined)
    return undefined
  }
  if (tsconfigCache.has(configPath)) {
    const cached = tsconfigCache.get(configPath)
    tsconfigCache.set(directory, cached)
    return cached
  }
  const read = ts.readConfigFile(configPath, ts.sys.readFile)
  if (read.error !== undefined) {
    tsconfigCache.set(configPath, undefined)
    tsconfigCache.set(directory, undefined)
    return undefined
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath))
  tsconfigCache.set(configPath, parsed.options)
  tsconfigCache.set(directory, parsed.options)
  return parsed.options
}

/** A file's URL by its real path, as Node names a module, so a file reached through a link loads once. */
function moduleUrl(filePath) {
  return pathToFileURL(realpathSync(filePath)).href
}

function resolveFileCandidate(filePath) {
  const candidates = /\.[cm]?[jt]sx?$/.test(filePath)
    ? [filePath]
    : [
        filePath,
        `${filePath}.ts`,
        `${filePath}.tsx`,
        `${filePath}.mts`,
        `${filePath}/index.ts`,
        `${filePath}/index.tsx`,
      ]
  for (const candidate of candidates) {
    if (existsSync(candidate) && ts.sys.fileExists(candidate)) {
      return moduleUrl(candidate)
    }
  }
  return undefined
}

/** Where to report each file read and its version, for a caller that follows the project's files. */
let loads

export function initialize(data) {
  loads = data?.loads
}

export async function resolve(specifier, context, nextResolve) {
  const aliased = applyAlias(specifier)
  if (aliased !== undefined) {
    const resolved = isAbsolute(aliased)
      ? resolveFileCandidate(aliased)
      : context.parentURL?.startsWith('file:')
        ? resolveFileCandidate(resolvePath(dirname(fileURLToPath(context.parentURL)), aliased))
        : undefined
    if (resolved !== undefined) {
      return { url: resolved, shortCircuit: true }
    }
    try {
      return await nextResolve(aliased, context)
    } catch {
      // Fall through to standard resolution below.
    }
  }
  try {
    return await nextResolve(specifier, context)
  } catch (error) {
    // A relative import written without an extension: try the TypeScript file
    // the project meant, then its directory index.
    if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`]) {
        try {
          return await nextResolve(candidate, context)
        } catch {
          continue
        }
      }
    }
    // Non-relative specifiers may use tsconfig `paths` / `baseUrl`.
    if (context.parentURL?.startsWith('file:')) {
      const parentFile = fileURLToPath(context.parentURL)
      const options = tsconfigOptionsFor(dirname(parentFile))
      if (options !== undefined && (options.paths !== undefined || options.baseUrl !== undefined)) {
        const result = ts.resolveModuleName(specifier, parentFile, options, ts.sys)
        const fileName = result.resolvedModule?.resolvedFileName
        if (fileName !== undefined && !fileName.endsWith('.d.ts')) {
          return { url: moduleUrl(fileName), shortCircuit: true }
        }
      }
    }
    throw error
  }
}

/** The hash `src/precompile/vite.ts` compares with a later version of the file. */
function hashOf(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

export async function load(url, context, nextLoad) {
  if (loads !== undefined && url.startsWith('file:')) {
    // Taken before the file is read, so a save in between makes the version differ from the file's.
    const file = fileURLToPath(url)
    loads.postMessage({ file, modified: statSync(file).mtimeMs, hash: hashOf(file) })
  }
  if (!url.startsWith('file:') || !/\.[cm]?ts$/.test(url)) {
    return nextLoad(url, context)
  }
  const fileName = fileURLToPath(url)
  const { outputText } = ts.transpileModule(await readFile(fileName, 'utf8'), {
    fileName,
    compilerOptions: COMPILER_OPTIONS,
  })
  return { format: 'module', shortCircuit: true, source: outputText }
}
