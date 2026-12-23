import { expect } from 'vitest'

import type { DtoClass } from '../api/dto.ts'
import { FhirPathEngine } from '../api/engine.ts'
import { type CompiledClass, DtoCompiler, HELPER_PREFIX } from '../precompile/dto.ts'
import * as runtime from '../precompiled/index.ts'
import { r4, r4Model } from '../r4/index.ts'

/**
 * What a DTO module imports. A test declares its classes twice from one
 * function: on the engine, and on the precompiled runtime that a build points
 * the same imports at.
 */
export interface Lib {
  FhirPathEngine: typeof FhirPathEngine
  r4Model: typeof r4Model
  r4: typeof r4
}

export const ENGINE: Lib = { FhirPathEngine, r4Model, r4 }
export const PRECOMPILED = {
  FhirPathEngine: runtime.FhirPathEngine,
  r4Model: runtime.r4Model,
  r4: runtime.r4,
} as unknown as Lib

type Classes = Record<string, object>
export type From = (input: unknown, options?: unknown) => unknown

/** Runs the compiled source the way a module does: each helper bound under its import name. */
export function attach(cls: object, compiled: CompiledClass): void {
  const names = compiled.helpers.map(name => HELPER_PREFIX + name)
  const values = compiled.helpers.map(name => (runtime as unknown as Record<string, unknown>)[name])
  // The source is the compiler's own output for the classes of the test.
  const build = new Function(...names, `return ${compiled.code}`)(...values) as Parameters<
    typeof runtime.defineCompiled
  >[1]
  runtime.defineCompiled(cls, build)
}

/** Declares the classes on both sides and attaches the compiled columns to the precompiled ones. */
export function both<T extends Classes>(
  declare: (lib: Lib) => T
): { engine: T; precompiled: T; code: Record<keyof T, string> } {
  const engine = declare(ENGINE)
  const precompiled = declare(PRECOMPILED)
  const compiler = new DtoCompiler()
  const code: Record<string, string> = {}
  for (const [name, cls] of Object.entries(engine)) {
    const result = compiler.compile(cls as DtoClass)
    expect(result.unsupported).toEqual([])
    const compiled = result.compiled as CompiledClass
    attach(precompiled[name] as object, compiled)
    code[name] = compiled.code
  }
  return { engine, precompiled, code: code as Record<keyof T, string> }
}

/** A projection's rows as plain objects, or the error it threw. */
export function outcome(cls: object, input: unknown, options?: unknown): unknown {
  try {
    const result = (cls as { from: From }).from(input, options)
    return Array.isArray(result) ? result.map((row: object) => ({ ...row })) : { ...(result as object) }
  } catch (error) {
    const { name, message, cause } = error as Error
    return { name, message, cause: cause instanceof Error ? `${cause.name}: ${cause.message}` : undefined }
  }
}
