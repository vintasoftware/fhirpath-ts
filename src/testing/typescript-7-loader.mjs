/**
 * Gives the processes that a test starts TypeScript 7 as their `typescript`.
 * The `typescript-7` project of vitest.config.ts passes this file in
 * NODE_OPTIONS, which those processes inherit. It is also the module of hooks
 * it registers.
 */
import { register } from 'node:module'
import { isMainThread } from 'node:worker_threads'

if (isMainThread) {
  register(import.meta.url)
}

export function resolve(specifier, context, nextResolve) {
  return nextResolve(specifier.replace(/^typescript(?=$|\/)/, 'typescript-7-1'), context)
}
