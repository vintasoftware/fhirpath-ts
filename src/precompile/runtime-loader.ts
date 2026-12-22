/**
 * Module hooks that load a project's modules as a precompiled build bundles
 * them: a matched module gets the source the build appends to it, and reads the
 * precompiled runtime in place of the engine. `load.ts` registers them after
 * `src/cli/ts-loader.mjs`, which resolves and transpiles the modules.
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

let data: RuntimeLoaderData

export const initialize: InitializeHook<RuntimeLoaderData> = input => {
  data = input
}

export const resolve: ResolveHook = async (specifier, context, nextResolve) => {
  if (specifier === data.specifier) {
    return { url: data.runtime, shortCircuit: true }
  }
  const resolved = await nextResolve(specifier, context)
  const matched = context.parentURL !== undefined && data.appendices.has(context.parentURL)
  return matched && data.engines.includes(resolved.url) ? { url: data.runtime, shortCircuit: true } : resolved
}

export const load: LoadHook = async (url, context, nextLoad) => {
  const loaded = await nextLoad(url, context)
  const appendix = data.appendices.get(url)
  if (appendix === undefined || appendix === '') {
    return loaded
  }
  const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source)
  return { ...loaded, source: source + appendix }
}
