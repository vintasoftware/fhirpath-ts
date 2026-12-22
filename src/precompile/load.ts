/**
 * The process a production build runs to load the compiled DTO modules on the
 * precompiled runtime, as the bundle will. The worker loaded the same modules on
 * the engine, so an error here is one that only the precompiled build has, such
 * as a class whose engine no matched module constructs. Running the modules is
 * the whole check: nothing about it is read from their source.
 *
 * Standard input is `PrecompiledModules['modules']`, and standard output the
 * `LoadError`s, both as JSON.
 */
/* v8 ignore file -- runs as a subprocess of the build plugin, which its own test exercises */
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { pathToFileURL } from 'node:url'

import { RUNTIME_SPECIFIER } from './modules.ts'
import type { RuntimeLoaderData } from './runtime-loader.ts'

export interface LoadError {
  file: string
  message: string
}

const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
const sibling = (path: string): string => new URL(`${path}.${extension}`, import.meta.url).href

const modules = JSON.parse(readFileSync(0, 'utf8')) as Record<string, string>
const appendices = new Map(Object.entries(modules).map(([file, code]) => [pathToFileURL(file).href, code]))
const data: RuntimeLoaderData = {
  specifier: RUNTIME_SPECIFIER,
  runtime: sibling('../precompiled/index'),
  engines: [sibling('../index'), sibling('../r4/index')],
  appendices,
}
register(new URL('../cli/ts-loader.mjs', import.meta.url))
register(sibling('./runtime-loader'), { data })

const errors: LoadError[] = []
for (const file of Object.keys(modules)) {
  try {
    await import(pathToFileURL(file).href)
  } catch (error) {
    errors.push({ file, message: error instanceof Error ? error.message : String(error) })
  }
}
process.stdout.write(JSON.stringify(errors))
