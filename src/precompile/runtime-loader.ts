/**
 * Module hooks that load a project's modules as a precompiled build bundles
 * them: a matched module gets the source the build appends to it, and reads the
 * precompiled runtime in place of the engine. `load.ts` registers them after
 * `src/cli/ts-loader.mjs`, which resolves and transpiles the modules.
 *
 * The appended source calls a `defineCompiled()` that records what the runtime's
 * own throws, with the module it is thrown in, and lets the module go on. So a
 * module that only imports the one that throws has no error of its own.
 */
/* v8 ignore file -- runs in the module hooks of a subprocess, which the build plugin's own test exercises */
import type { InitializeHook, LoadHook, ResolveHook } from 'node:module'

export interface RuntimeLoaderData {
  /** The specifier the appended source imports the runtime by. */
  specifier: string
  /** The runtime's URL. */
  runtime: string
  /** The URLs of the engine entries, which a matched module reads the runtime for. */
  engines: readonly string[]
  /** The source to append to each matched module, by URL. */
  appendices: ReadonlyMap<string, string>
}

/** The URL scheme of the runtime as the appended source of one module reads it. */
const RECORDING = 'fhirpath-ts-recording:'

let data: RuntimeLoaderData

export const initialize: InitializeHook<RuntimeLoaderData> = input => {
  data = input
}

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  if (specifier === data.specifier) {
    return { url: `${RECORDING}${context.parentURL}`, shortCircuit: true }
  }
  if (context.parentURL?.startsWith(RECORDING)) {
    return { url: specifier, shortCircuit: true }
  }
  const resolved = await nextResolve(specifier, context)
  const matched = context.parentURL !== undefined && data.appendices.has(context.parentURL)
  return matched && data.engines.includes(resolved.url) ? { url: data.runtime, shortCircuit: true } : resolved
}

export const load: LoadHook = async (url, context, nextLoad) => {
  if (url.startsWith(RECORDING)) {
    const source = [
      `export * from ${JSON.stringify(data.runtime)}`,
      `import { defineCompiled as define } from ${JSON.stringify(data.runtime)}`,
      'export function defineCompiled(cls, build) {',
      '  try { define(cls, build) }',
      `  catch (error) { globalThis.fhirpathLoadErrors.push({ url: ${JSON.stringify(url.slice(RECORDING.length))}, message: error.message }) }`,
      '}',
    ].join('\n')
    return { format: 'module', source, shortCircuit: true }
  }
  const loaded = await nextLoad(url, context)
  const appendix = data.appendices.get(url)
  if (appendix === undefined || appendix === '') {
    return loaded
  }
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source)
  return { ...loaded, source: source + appendix }
}
