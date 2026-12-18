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
 * `'1.50'`, and the boundaries are `1.495` and `1.505`. The text stays with the
 * object or array that held each number and its key there, while the number
 * there equals it; a copy of the result reads every number as the JavaScript
 * number. Where `JSON.parse` does not give a reviver the source text, as in
 * older browsers, every number reads as the JavaScript number. Parsing takes
 * three to seven times as long as `JSON.parse`, the cost of any reviver.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a drop-in for JSON.parse: the caller knows what the text holds
export function parseFhirJson(text: string): any {
  return JSON.parse(text, keepNumberText)
}
