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
 * The text of a JSON number that `String(value)` does not give back: one with
 * an exponent (`1e2`), a fraction that ends in 0 (`1.50`), more than 15 digits,
 * a value below 1e-6 (`0.0000001`, which `String` writes with an exponent), or
 * `-0`. A number with at most 15 digits and none of these forms is the shortest
 * text of its double, which is what `String` writes.
 */
const TEXT_TO_KEEP = String.raw`-0(?![.\deE])|-?(?:\d+(?:\.\d+)?[eE]|\d+\.\d*0(?!\d)|0\.0{6}|\d{16}|[\d.]{17})`

/**
 * Matches every number `keepNumberText` would record. A number inside an
 * object or array follows `:`, `,`, or `[` and ends before `,`, `]`, or `}`; a
 * number that is the whole text has no holder to record its text on. Requiring
 * both ends keeps the times in dateTime strings (`10:20:30.000Z`) from matching.
 * A match inside a string only costs the reviver. The lookahead and
 * backreference take the whitespace after the delimiter in one step: with a
 * plain `\s*`, each failed test steps back one space and retries, which on
 * indented JSON costs more than `JSON.parse`.
 */
const NUMBER_TEXT_TO_KEEP = new RegExp(
  String.raw`[:,[](?=(?<space>\s*))\k<space>(?=${TEXT_TO_KEEP})-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\s*[,\]}]`
)

/**
 * Parse FHIR JSON text as `JSON.parse` does, and keep the text of each number
 * for the engine. The result is the same plain JSON, but a decimal reads as
 * written: `1.50` keeps its precision, so `precision()` is 2, `toString()` is
 * `'1.50'`, and the boundaries are `1.495` and `1.505`. The text stays with the
 * object or array that held each number and its key there, while the number
 * there equals it; a copy of the result reads every number as the JavaScript
 * number. Where `JSON.parse` does not give a reviver the source text, as in
 * older browsers, every number reads as the JavaScript number. A text with no
 * number to keep parses with plain `JSON.parse` after a scan; any other text
 * takes three to seven times as long as `JSON.parse`, the cost of any reviver.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a drop-in for JSON.parse: the caller knows what the text holds
export function parseFhirJson(text: string): any {
  return NUMBER_TEXT_TO_KEEP.test(text) ? JSON.parse(text, keepNumberText) : JSON.parse(text)
}
