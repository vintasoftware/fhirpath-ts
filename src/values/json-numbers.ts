import { Decimal } from './decimal.ts'

/**
 * The source text of numbers `parseFhirJson` read, keyed by the object or array
 * that holds each one and its key there. Only numbers whose text a JavaScript
 * number does not keep are recorded, such as `1.50`, `2.0`, or `1e999`.
 */
const NUMBER_SOURCES = new WeakMap<object, Map<string, string>>()

/**
 * The longest number text recorded. No real decimal needs more, and a longer one
 * would make every BigInt operation on it slow: such a number reads as the
 * JavaScript number `JSON.parse` gives.
 */
export const MAX_NUMBER_SOURCE_LENGTH = 100

export function recordNumberSource(holder: object, key: string, source: string): void {
  if (source.length > MAX_NUMBER_SOURCE_LENGTH) {
    return
  }
  let sources = NUMBER_SOURCES.get(holder)
  if (sources === undefined) {
    sources = new Map()
    NUMBER_SOURCES.set(holder, sources)
  }
  sources.set(key, source)
}

/**
 * The exact Decimal for the number `value` found at `holder[key]`, from the text
 * `parseFhirJson` recorded: `1.50` keeps both decimal places. Undefined when no
 * text was recorded, or when the number there no longer matches it because the
 * host changed it after parsing.
 */
export function exactDecimal(holder: unknown, key: string | number, value: unknown): Decimal | undefined {
  if (typeof value !== 'number' || typeof holder !== 'object' || holder === null) {
    return undefined
  }
  const source = NUMBER_SOURCES.get(holder)?.get(String(key))
  return source !== undefined && Number(source) === value ? Decimal.fromString(source) : undefined
}
