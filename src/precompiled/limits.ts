/**
 * What a precompiled module cannot do. The runtime throws these messages, and
 * the build plugin reports the same ones for a call it can see in the source
 * (`src/precompile/boundary.ts`).
 */

/** The engine methods that evaluate, which a precompiled engine does not have. */
export const ENGINE_ONLY_METHODS: readonly string[] = [
  'evaluate',
  'evaluateTyped',
  'evaluateTypedAsync',
  'evaluateXFhirQuery',
  'first',
  'test',
  'filter',
  'checkConstraints',
  'compile',
  'toTyped',
  'toFhirJson',
  'jsonElement',
]

/** The options `from()` and `project()` take on a precompiled class. */
export const PRECOMPILED_OPTIONS: ReadonlySet<string> = new Set(['env', 'onRowError'])

/** Environment variables a precompiled projection cannot replace per call. */
export const RESERVED_CALL_ENV: ReadonlySet<string> = new Set(['context', 'resource', 'rootResource'])

export function engineOnlyMessage(what: string): string {
  return (
    `${what} needs the engine, which a precompiled module does not have; ` +
    "call it from a module outside the precompile plugin's 'dtos', with its own engine import"
  )
}

export function unsupportedOptionMessage(key: string): string {
  return `Option '${key}' needs the engine, which a precompiled class does not support; remove it or build without precompileDtos()`
}

export function reservedEnvMessage(name: string): string {
  return `The env value %${name} cannot be overridden on a precompiled class`
}

export function noColumnsMessage(dto: string): string {
  return `${dto} has no precompiled columns; add its module to the precompile plugin's 'dtos', or build without the plugin`
}

export function engineOutsideMessage(dto: string): string {
  return (
    `${dto} was precompiled, but its engine was constructed outside the precompiled modules; ` +
    "add the module that calls new FhirPathEngine() to the precompile plugin's 'dtos'"
  )
}

/** A name without its leading `%`s, as the engine's `bareEnvironmentName` gives it. */
export function bareName(name: string): string {
  let start = 0
  while (name.charCodeAt(start) === 37) {
    start++
  }
  return start === 0 ? name : name.slice(start)
}
