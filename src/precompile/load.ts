/**
 * The process a production build runs to load the compiled DTO modules on the
 * precompiled runtime. It finds the classes the runtime refuses when their module
 * loads: those on an engine that no matched module constructs.
 *
 * It reports nothing else. This process is neither the browser nor the server the
 * bundle is for, so any other error may be one the bundle does not have.
 *
 * Standard input is `PrecompiledModules['modules']`, and standard output the
 * `LoadError`s, both as JSON. What the modules print is dropped: the worker ran
 * the same modules and passed it on.
 */
/* v8 ignore file -- runs as a subprocess of the build plugin, which its own test exercises */
import { readFileSync } from 'node:fs'
import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { RUNTIME_SPECIFIER } from './modules.ts'
import type { RuntimeLoaderData } from './runtime-loader.ts'

export interface LoadError {
  /** The module that binds the class. */
  file: string
  message: string
}

const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
const sibling = (path: string): string => new URL(`${path}.${extension}`, import.meta.url).href

const modules = JSON.parse(readFileSync(0, 'utf8')) as Record<string, string>
const data: RuntimeLoaderData = {
  specifier: RUNTIME_SPECIFIER,
  runtime: sibling('../precompiled/index'),
  engines: [sibling('../index'), sibling('../r4/index')],
  appendices: new Map(Object.entries(modules).map(([file, code]) => [pathToFileURL(file).href, code])),
}
register(new URL('../cli/ts-loader.mjs', import.meta.url))
register(sibling('./runtime-loader'), { data })

const print = process.stdout.write.bind(process.stdout)
process.stdout.write = () => true
process.stderr.write = () => true
process.on('uncaughtException', () => undefined)
const recorded: { url: string; message: string }[] = []
Object.assign(globalThis, { fhirpathLoadErrors: recorded })
for (const file of Object.keys(modules)) {
  await import(pathToFileURL(file).href).catch(() => undefined)
}
const errors: LoadError[] = recorded.map(({ url, message }) => ({ file: fileURLToPath(url), message }))
print(JSON.stringify(errors), () => process.exit())
