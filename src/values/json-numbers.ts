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

export function copyNumberSources(from: object, to: object): void {
  const sources = NUMBER_SOURCES.get(from)
  if (sources !== undefined) {
    NUMBER_SOURCES.set(to, new Map(sources))
  }
}

/**
 * The JSON value at `holder[key]`. A number whose text `parseFhirJson` recorded
 * there comes back as the Decimal that text gives, so `1.50` keeps both decimal
 * places, while the number at that key still equals the text. Any other value
 * comes back as it is. Read a JSON number through this, not as `holder[key]`:
 * the text belongs to the holder and key, so the number alone cannot find it.
 */
export function jsonValue(holder: object, key: string | number): unknown {
  const value = (holder as Record<string | number, unknown>)[key]
  if (typeof value !== 'number') {
    return value
  }
  const source = NUMBER_SOURCES.get(holder)?.get(String(key))
  return (source !== undefined && Number(source) === value ? Decimal.fromString(source) : undefined) ?? value
}
