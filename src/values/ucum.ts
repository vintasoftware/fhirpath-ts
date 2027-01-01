import { Decimal } from './decimal.ts'

/**
 * Minimal UCUM support: enough units for quantity comparison, conversion, the
 * official test suites, and clinical questionnaires. Factors are exact rational
 * fractions, so `1 'm' = 100 'cm'` and `60 '/min' = 1 'Hz'` hold without float
 * or decimal-division drift. Anything outside this table still works as an
 * opaque unit that only compares with itself.
 *
 * UCUM special units are not ratio scales. The offset temperatures (Celsius,
 * Fahrenheit, Réaumur) convert to kelvin; the others, such as the bel, neper,
 * and pH, compare only with the same unit. None takes part in arithmetic
 * (`isSpecialUnit`).
 */

/** Base dimensions; every known unit reduces to a product of these. */
type Dimension = 'g' | 'm' | 's' | 'mol' | 'K' | 'eq' | 'osm' | 'By' | '1'

interface UnitAtom {
  dimension: Dimension
  /** Factor to the base unit of the dimension, as an exact decimal string. */
  factor: string
  /** Prefixable per UCUM metadata (its metric flag); bracketed units are not. */
  prefixable: boolean
  /**
   * A UCUM special unit. An `offset` unit converts as base = (value + offset) ×
   * factor, standing alone and unprefixed; a `nonratio` unit never converts.
   */
  special?: { kind: 'offset'; offset: string } | { kind: 'nonratio' }
}

const NON_RATIO: UnitAtom = { dimension: '1', factor: '1', prefixable: false, special: { kind: 'nonratio' } }
const NON_RATIO_METRIC: UnitAtom = { ...NON_RATIO, prefixable: true }

const ATOMS: Readonly<Record<string, UnitAtom>> = {
  m: { dimension: 'm', factor: '1', prefixable: true },
  g: { dimension: 'g', factor: '1', prefixable: true },
  s: { dimension: 's', factor: '1', prefixable: true },
  mol: { dimension: 'mol', factor: '1', prefixable: true },
  L: { dimension: 'm', factor: '0.001', prefixable: true }, // handled as m^3 via exponent bump below
  l: { dimension: 'm', factor: '0.001', prefixable: true },
  min: { dimension: 's', factor: '60', prefixable: false },
  h: { dimension: 's', factor: '3600', prefixable: false },
  d: { dimension: 's', factor: '86400', prefixable: false },
  wk: { dimension: 's', factor: '604800', prefixable: false },
  // UCUM's annum is the Julian year; the Julian month is a twelfth of it.
  a: { dimension: 's', factor: '31557600', prefixable: false },
  mo: { dimension: 's', factor: '2629800', prefixable: false },
  '[lb_av]': { dimension: 'g', factor: '453.59237', prefixable: false },
  '[oz_av]': { dimension: 'g', factor: '28.349523125', prefixable: false },
  '[in_i]': { dimension: 'm', factor: '0.0254', prefixable: false },
  '[ft_i]': { dimension: 'm', factor: '0.3048', prefixable: false },
  // Temperature reduces to the Rankine degree, so every factor stays an exact decimal:
  // 1 K = 1.8 °R, and the offset temperatures add their offset first.
  K: { dimension: 'K', factor: '1.8', prefixable: true },
  '[degR]': { dimension: 'K', factor: '1', prefixable: false },
  Cel: { dimension: 'K', factor: '1.8', prefixable: true, special: { kind: 'offset', offset: '273.15' } },
  '[degF]': { dimension: 'K', factor: '1', prefixable: false, special: { kind: 'offset', offset: '459.67' } },
  '[degRe]': { dimension: 'K', factor: '2.25', prefixable: false, special: { kind: 'offset', offset: '218.52' } },
  // UCUM defines both as the mole, but how many a mole gives depends on the substance:
  // 1 mmol of calcium is 2 meq. Each converts only to its own prefixed forms.
  eq: { dimension: 'eq', factor: '1', prefixable: true },
  osm: { dimension: 'osm', factor: '1', prefixable: true },
  // Apart from the numbers: UCUM reads a byte as 8, so `1 'By' = 8` would be true.
  By: { dimension: 'By', factor: '1', prefixable: true },
  bit: { dimension: 'By', factor: '0.125', prefixable: true },
  '1': { dimension: '1', factor: '1', prefixable: false },
  '%': { dimension: '1', factor: '0.01', prefixable: false },
  // UCUM's "the number ten for arbitrary powers": `10*3` is 10^3 once the exponent applies.
  '10*': { dimension: '1', factor: '10', prefixable: false },
  '10^': { dimension: '1', factor: '10', prefixable: false },
  // The other UCUM special units: logarithmic, trigonometric, and root scales.
  B: NON_RATIO_METRIC,
  'B[SPL]': NON_RATIO_METRIC,
  'B[V]': NON_RATIO_METRIC,
  'B[mV]': NON_RATIO_METRIC,
  'B[uV]': NON_RATIO_METRIC,
  'B[10.nV]': NON_RATIO_METRIC,
  'B[W]': NON_RATIO_METRIC,
  'B[kW]': NON_RATIO_METRIC,
  Np: NON_RATIO_METRIC,
  '[pH]': NON_RATIO,
  "[p'diop]": NON_RATIO,
  '%[slope]': NON_RATIO,
  "[hp'_X]": NON_RATIO,
  "[hp'_C]": NON_RATIO,
  "[hp'_M]": NON_RATIO,
  "[hp'_Q]": NON_RATIO,
  '[m/s2/Hz^(1/2)]': NON_RATIO,
  bit_s: NON_RATIO,
}

/**
 * Units UCUM defines from other units, as its table writes them: the value and
 * the unit it is measured in. These are the pressure, energy, and enzyme units
 * of clinical results, and the US volumes of doses. Each reduces once, in table
 * order, so a definition may name an earlier entry. UCUM's bracketed customary
 * units (`customary`) take no prefix; the others do.
 */
const DERIVED: Readonly<Record<string, { factor: string; unit: string; customary?: true }>> = {
  Hz: { factor: '1', unit: '1/s' },
  N: { factor: '1', unit: 'kg.m/s2' },
  Pa: { factor: '1', unit: 'N/m2' },
  // UCUM defines the meter of mercury column as 133.3220 kPa.
  'm[Hg]': { factor: '133.322', unit: 'kPa' },
  'm[H2O]': { factor: '9.80665', unit: 'kPa' },
  bar: { factor: '100000', unit: 'Pa' },
  J: { factor: '1', unit: 'N.m' },
  W: { factor: '1', unit: 'J/s' },
  cal: { factor: '4.184', unit: 'J' },
  '[Cal]': { factor: '1', unit: 'kcal', customary: true },
  kat: { factor: '1', unit: 'mol/s' },
  U: { factor: '1', unit: 'umol/min' },
  '[gal_us]': { factor: '231', unit: '[in_i]3', customary: true },
  '[qt_us]': { factor: '0.25', unit: '[gal_us]', customary: true },
  '[pt_us]': { factor: '0.5', unit: '[qt_us]', customary: true },
  '[cup_us]': { factor: '0.5', unit: '[pt_us]', customary: true },
  '[foz_us]': { factor: '0.125', unit: '[cup_us]', customary: true },
  '[tbs_us]': { factor: '0.5', unit: '[foz_us]', customary: true },
  // A third of a tablespoon, written in cubic inches to stay an exact decimal.
  '[tsp_us]': { factor: '0.30078125', unit: '[in_i]3', customary: true },
}

/** Units that are volumes even though their atom row reduces through meters. */
const VOLUME_ATOMS = new Set(['L', 'l'])

const PREFIXES: Readonly<Record<string, string>> = {
  T: '1000000000000',
  G: '1000000000',
  M: '1000000',
  k: '1000',
  h: '100',
  da: '10',
  d: '0.1',
  c: '0.01',
  m: '0.001',
  u: '0.000001',
  n: '0.000000001',
  p: '0.000000000001',
  f: '0.000000000000001',
}

/** Every spelling of a special unit, prefixed ones included, derived from `ATOMS`. */
const SPECIAL_UNITS: ReadonlySet<string> = new Set(
  Object.entries(ATOMS).flatMap(([key, atom]) =>
    atom.special === undefined ? [] : [key, ...(atom.prefixable ? Object.keys(PREFIXES).map(p => p + key) : [])]
  )
)

/** Exact rational fraction `num / den` in lowest terms with `den > 0`. */
export interface Rational {
  readonly num: bigint
  readonly den: bigint
}

const ZERO: Rational = { num: 0n, den: 1n }
const ONE: Rational = { num: 1n, den: 1n }

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    const remainder = x % y
    x = y
    y = remainder
  }
  return x
}

function reduce(num: bigint, den: bigint): Rational {
  if (num === 0n) {
    return ZERO
  }
  if (den === 1n) {
    return { num, den }
  }
  const sign = den < 0n ? -1n : 1n
  const n = sign * num
  const d = sign * den
  const divisor = gcd(n, d)
  return { num: n / divisor, den: d / divisor }
}

function decimalStringToRational(text: string): Rational {
  const decimal = Decimal.fromString(text) as Decimal
  return reduce(decimal.digits, 10n ** BigInt(decimal.scale))
}

function multiplyRational(a: Rational, b: Rational): Rational {
  return reduce(a.num * b.num, a.den * b.den)
}

function divideRational(a: Rational, b: Rational): Rational {
  return reduce(a.num * b.den, a.den * b.num)
}

function powRational(base: Rational, exponent: number): Rational {
  if (exponent === 0) {
    return ONE
  }
  const power = BigInt(Math.abs(exponent))
  const num = base.num ** power
  const den = base.den ** power
  // `base` is already in lowest terms, so `num` and `den` remain coprime.
  return exponent < 0 ? { num: den, den: num } : { num, den }
}

/** Exact cross-multiplied comparison of two rationals with positive denominators. */
export function compareRational(a: Rational, b: Rational): -1 | 0 | 1 {
  const left = a.num * b.den
  const right = b.num * a.den
  return left < right ? -1 : left > right ? 1 : 0
}

function rationalToDecimal(value: Rational, minScale = 0): Decimal {
  if (value.num === 0n) {
    return Decimal.zero()
  }
  let den = value.den
  let twos = 0
  while (den % 2n === 0n) {
    den /= 2n
    twos += 1
  }
  let fives = 0
  while (den % 5n === 0n) {
    den /= 5n
    fives += 1
  }
  const exactScale = Math.max(twos, fives)
  const scaledNum = value.num * 2n ** BigInt(exactScale - twos) * 5n ** BigInt(exactScale - fives)
  const decimal = new Decimal(scaledNum, exactScale)
  if (den === 1n) {
    return decimal
  }
  // Non-terminating decimal (denominator has prime factors other than 2 and 5).
  const numerator = exactScale >= minScale ? decimal : decimal.withScale(minScale)
  return numerator.divide(new Decimal(den, 0)) as Decimal
}

export interface CanonicalUnit {
  /** Multiplier to base units, exact rational fraction. */
  factor: Rational
  /** Added before the factor, for an offset temperature. */
  offset?: Decimal
  /** Dimension exponents, e.g. `g/m` → { g: 1, m: -1 }. Dimensionless entries are dropped. */
  dimensions: Readonly<Record<string, number>>
}

/**
 * Real UCUM exponents are single-digit (m2, cm3, s2). Larger ones would make
 * powRational build huge exact BigInts — a tiny expression could hang the
 * process — so anything past this stays an opaque unit.
 */
const MAX_EXPONENT_MAGNITUDE = 9

/** One unit term reduced to base dimensions, before its exponent is applied. */
interface ResolvedUnit {
  symbol: string
  factor: Rational
  dimensions: Readonly<Record<string, number>>
  special?: UnitAtom['special']
}

/** An operator and its term. Brackets, braces, and parentheses may hold a `.` or `/` of their own. */
const UNIT_TERM = /(^|[./])((?:\[[^[\]]*\]|\{[^{}]*\}|\([^()]*\)|[^./])*)/g

const UNITY: CanonicalUnit = { factor: ONE, dimensions: {} }

const PREFIX_FACTORS = Object.entries(PREFIXES).map(
  ([prefix, factor]) => [prefix, decimalStringToRational(factor)] as const
)

/** Units already reduced. Units come from data and expressions, so a cap bounds how many are kept. */
const canonicalUnits = new Map<string, CanonicalUnit>()
const MAX_CACHED_UNITS = 1024
/** Longer than any real unit: the cap on entries alone would not bound the memory they hold. */
const MAX_CACHED_UNIT_LENGTH = 64

/** Every unit symbol reduced to base dimensions, and whether it takes a prefix. */
const UNITS = new Map<string, ResolvedUnit & { prefixable: boolean }>()
for (const [key, atom] of Object.entries(ATOMS)) {
  const exponent = VOLUME_ATOMS.has(key) ? 3 : 1
  UNITS.set(key, {
    symbol: key,
    factor: decimalStringToRational(atom.factor),
    dimensions: atom.dimension === '1' ? {} : { [atom.dimension]: exponent },
    prefixable: atom.prefixable,
    ...(atom.special !== undefined && { special: atom.special }),
  })
}
for (const [key, { factor, unit, customary }] of Object.entries(DERIVED)) {
  // Every definition reduces; a table error fails here, when the module loads.
  const definition = canonicalizeUnit(unit) as CanonicalUnit
  UNITS.set(key, {
    symbol: key,
    factor: multiplyRational(definition.factor, decimalStringToRational(factor)),
    dimensions: definition.dimensions,
    prefixable: customary !== true,
  })
}

/** One term optionally followed by an integer exponent, e.g. `m2`, `cm3`, or `kPa`. */
function parseComponent(text: string): ResolvedUnit | undefined {
  // Whole-text units first, so '1' is the unity unit rather than an empty atom with exponent 1.
  const whole = resolveUnit(text)
  if (whole) {
    return whole
  }
  const match = /^(.*?)(-?\d+)?$/.exec(text)
  /* v8 ignore next 3 -- the regex cannot fail on any string */
  if (!match) {
    return undefined
  }
  const [, unitText = '', exponentText] = match
  const exponent = exponentText === undefined ? 1 : Number.parseInt(exponentText, 10)
  if (Math.abs(exponent) > MAX_EXPONENT_MAGNITUDE) {
    return undefined
  }
  const resolved = resolveUnit(unitText)
  // A special unit has no powers: 'Cel2' means nothing.
  if (!resolved || resolved.special !== undefined) {
    return undefined
  }
  return {
    symbol: resolved.symbol,
    factor: powRational(resolved.factor, exponent),
    dimensions: scaled(resolved.dimensions, exponent),
  }
}

/** A unit symbol, optionally after a prefix its unit takes. */
function resolveUnit(text: string): ResolvedUnit | undefined {
  const direct = UNITS.get(text)
  if (direct) {
    return direct
  }
  for (const [prefix, prefixFactor] of PREFIX_FACTORS) {
    const unit = text.startsWith(prefix) ? UNITS.get(text.slice(prefix.length)) : undefined
    if (unit?.prefixable) {
      return { ...unit, factor: multiplyRational(unit.factor, prefixFactor) }
    }
  }
  return undefined
}

function scaled(dimensions: Readonly<Record<string, number>>, exponent: number): Record<string, number> {
  return Object.fromEntries(Object.entries(dimensions).map(([dimension, power]) => [dimension, power * exponent]))
}

/**
 * The unit an annotated UCUM expression means. An annotation that stands as a
 * term of its own (`{tablet}`, `mg/{tablet}`, `{beats}/min`) is unity; one
 * written after a symbol (`Cel{body}`, `mg{dose}`) is dropped.
 */
function withoutAnnotations(unit: string): string {
  return unit.includes('{') ? unit.replace(/(^|[./])\{[^{}]*\}/g, '$11').replace(/\{[^{}]*\}/g, '') : unit
}

/** One term of a unit, and whether the operator before it multiplies (1) or divides (-1). */
interface UnitTerm {
  text: string
  sign: 1 | -1
}

/** The terms of a unit, which UCUM reads from left to right: `mg/kg.d` is `(mg/kg).d`. */
function unitTerms(unit: string): UnitTerm[] {
  const complete = unit.startsWith('/') ? `1${unit}` : unit
  return Array.from(complete.matchAll(UNIT_TERM), ([, operator, text = '']) => ({
    text,
    sign: operator === '/' ? -1 : 1,
  }))
}

/** The symbol, exponent, and annotation of a term such as `cm2{skin}`. A plain number does not match. */
const TERM_PARTS = /^(.*?[^\d+-])([+-]?\d+)?(\{[^{}]*\})?$/

/**
 * The unit of a product or a quotient: the exponents of one symbol add up, so
 * `cm` times `cm` is `cm2` and `mg/kg` times `kg` is `mg`. Different symbols
 * stay apart, even for one dimension: `mg/dL` times `L` is `mg.L/dL`.
 */
export function composeUnits(operator: '*' | '/', a: string, b: string): string {
  if (b === '1') {
    return a
  }
  if (a === '1' && operator === '*') {
    return b
  }
  const powers = new Map<string, { symbol: string; annotation: string; exponent: number }>()
  const add = (unit: string, direction: 1 | -1): void => {
    for (const { text, sign } of unitTerms(unit)) {
      const [, symbol = text, exponent = '1', annotation = ''] = TERM_PARTS.exec(text) ?? []
      const power = powers.get(symbol + annotation) ?? { symbol, annotation, exponent: 0 }
      power.exponent += direction * sign * Number(exponent)
      powers.set(symbol + annotation, power)
    }
  }
  add(a, 1)
  add(b, operator === '*' ? 1 : -1)
  powers.delete('1')
  let numerator = ''
  let denominator = ''
  for (const { symbol, annotation, exponent } of powers.values()) {
    const size = Math.abs(exponent)
    const term = `${symbol}${size === 1 ? '' : size}${annotation}`
    if (exponent > 0) {
      numerator += numerator === '' ? term : `.${term}`
    } else if (exponent < 0) {
      denominator += `/${term}`
    }
  }
  return numerator + denominator || '1'
}

/**
 * Reduce a UCUM expression (`mg`, `m2`, `g/m`, `kg.m/s2`, `/min`, `{beats}/min`)
 * to base dimensions. An annotation in braces means unity, as UCUM defines it,
 * and a term before the first `/` may be absent. Undefined for units outside
 * the table, and for special units other than an offset temperature standing
 * alone and unprefixed — they stay opaque.
 */
export function canonicalizeUnit(unit: string): CanonicalUnit | undefined {
  // The unit of a plain number, which deduplication asks for with every number.
  if (unit === '1') {
    return UNITY
  }
  const known = canonicalUnits.get(unit)
  if (known !== undefined) {
    return known
  }
  const canonical = reduceUnit(unit)
  // Never text from the data other than UCUM symbols: an unknown unit and an annotation may hold anything.
  if (
    canonical !== undefined &&
    unit.length <= MAX_CACHED_UNIT_LENGTH &&
    !unit.includes('{') &&
    canonicalUnits.size < MAX_CACHED_UNITS
  ) {
    canonicalUnits.set(unit, canonical)
  }
  return canonical
}

function reduceUnit(unit: string): CanonicalUnit | undefined {
  let factor = ONE
  let offset: Decimal | undefined
  const dimensions: Record<string, number> = {}
  const terms = unitTerms(withoutAnnotations(unit))
  for (const { text, sign } of terms) {
    const component = parseComponent(text)
    if (!component) {
      return undefined
    }
    const { special } = component
    if (special !== undefined) {
      // 'Cel' converts; 'mCel', 'Cel/s', and every non-ratio unit do not.
      if (special.kind !== 'offset' || terms.length > 1 || !(text in ATOMS)) {
        return undefined
      }
      offset = Decimal.fromString(special.offset) as Decimal
    }
    factor = sign === 1 ? multiplyRational(factor, component.factor) : divideRational(factor, component.factor)
    for (const [dimension, power] of Object.entries(component.dimensions)) {
      const next = (dimensions[dimension] ?? 0) + sign * power
      if (next === 0) {
        delete dimensions[dimension]
      } else {
        dimensions[dimension] = next
      }
    }
  }
  return offset === undefined ? { factor, dimensions } : { factor, offset, dimensions }
}

/** True when a UCUM expression references any of the given atom symbols (ignoring `{...}` annotations). */
export function usesUnitAtom(unit: string, atoms: ReadonlySet<string>): boolean {
  return unitTerms(withoutAnnotations(unit)).some(({ text }) => {
    const symbol = parseComponent(text)?.symbol
    return symbol !== undefined && atoms.has(symbol)
  })
}

function toBaseUnreduced(value: Decimal, unit: CanonicalUnit): Rational {
  const shifted = unit.offset === undefined ? value : value.add(unit.offset)
  return { num: shifted.digits * unit.factor.num, den: 10n ** BigInt(shifted.scale) * unit.factor.den }
}

/** Exact comparison of `(a, unitA)` and `(b, unitB)` in base units, with no rounding. */
export function compareInBase(a: Decimal, unitA: CanonicalUnit, b: Decimal, unitB: CanonicalUnit): -1 | 0 | 1 {
  return compareRational(toBaseUnreduced(a, unitA), toBaseUnreduced(b, unitB))
}

/** Canonical reduced fraction key in base units; two same-dimension quantities share a key iff `compareInBase` is 0. */
export function baseEqualityKey(value: Decimal, unit: CanonicalUnit): string {
  const raw = toBaseUnreduced(value, unit)
  const reduced = reduce(raw.num, raw.den)
  return `${reduced.num}/${reduced.den}`
}

/** Convert `value` from `source` to `target` in one exact rational step (rounding only if the converted value is non-terminating). */
export function convertUnitValue(value: Decimal, source: CanonicalUnit, target: CanonicalUnit): Decimal {
  const shifted = source.offset === undefined ? value : value.add(source.offset)
  const ratio = reduce(
    shifted.digits * source.factor.num * target.factor.den,
    10n ** BigInt(shifted.scale) * source.factor.den * target.factor.num
  )
  const converted = rationalToDecimal(ratio, shifted.scale)
  return target.offset === undefined ? converted : converted.subtract(target.offset)
}

/** A value in base units as a Decimal: `(value + offset) × factor`. */
export function toBase(value: Decimal, unit: CanonicalUnit): Decimal {
  const raw = toBaseUnreduced(value, unit)
  return rationalToDecimal(reduce(raw.num, raw.den), value.scale)
}

/**
 * A UCUM special unit, prefixed or not. Its values are not ratio-scale, so
 * quantity arithmetic and sums give empty.
 */
export function isSpecialUnit(unit: string): boolean {
  return SPECIAL_UNITS.has(withoutAnnotations(unit))
}

export function sameDimensions(a: CanonicalUnit, b: CanonicalUnit): boolean {
  if (a === b) {
    return true
  }
  const keysA = Object.keys(a.dimensions)
  const keysB = Object.keys(b.dimensions)
  return keysA.length === keysB.length && keysA.every(key => a.dimensions[key] === b.dimensions[key])
}
