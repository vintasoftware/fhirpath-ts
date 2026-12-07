import { recordNumberSource } from '../values/json-numbers.ts'

/** `JSON.parse` passes a reviver each number's source text where it supports it. */
function keepNumberText(this: unknown, key: string, value: unknown, context?: { source?: string }): unknown {
  const source = context?.source
  if (typeof value === 'number' && source !== undefined && source !== String(value)) {
    recordNumberSource(this as object, key, source)
  }
  return value
}

/**
 * Parse FHIR JSON text as `JSON.parse` does, and keep the text of each number
 * for the engine. The result is the same plain JSON, but a decimal reads as
 * written: `1.50` keeps its precision, so `precision()` is 2, `toString()` is
 * `'1.50'`, and the boundaries are `1.495` and `1.505`. A copy of the result,
 * or a number the host changes, reads as the JavaScript number. Where
 * `JSON.parse` does not give a reviver the source text, as in older browsers,
 * every number reads as the JavaScript number. The reviver makes parsing slower
 * than `JSON.parse`, about seven times on a 6 MB Bundle in Node 24.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a drop-in for JSON.parse: the caller knows what the text holds
export function parseFhirJson(text: string): any {
  return JSON.parse(text, keepNumberText)
}
