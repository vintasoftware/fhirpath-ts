import { describe, expect, it } from 'vitest'

import { evaluate } from '../api/evaluate.ts'
import { canonicalizeUnit } from './ucum.ts'

describe('unit canonicalization', () => {
  it('resolves prefixed units', () => {
    expect(canonicalizeUnit('mg')?.factor).toEqual({ num: 1n, den: 1000n })
    expect(canonicalizeUnit('kg')?.factor).toEqual({ num: 1000n, den: 1n })
    expect(canonicalizeUnit('cm')?.factor).toEqual({ num: 1n, den: 100n })
    expect(canonicalizeUnit('ms')?.factor).toEqual({ num: 1n, den: 1000n })
  })

  it('keeps atom matches ahead of prefix splits', () => {
    expect(canonicalizeUnit('min')?.dimensions).toEqual({ s: 1 })
    expect(canonicalizeUnit('min')?.factor).toEqual({ num: 60n, den: 1n })
    expect(canonicalizeUnit('mo')?.factor).toEqual({ num: 2629800n, den: 1n })
  })

  it('handles exponents and compound units', () => {
    expect(canonicalizeUnit('m2')?.dimensions).toEqual({ m: 2 })
    expect(canonicalizeUnit('cm2')?.factor).toEqual({ num: 1n, den: 10000n })
    expect(canonicalizeUnit('g/m')?.dimensions).toEqual({ g: 1, m: -1 })
    expect(canonicalizeUnit('kg.m/s2')?.dimensions).toEqual({ g: 1, m: 1, s: -2 })
    expect(canonicalizeUnit('m/m')?.dimensions).toEqual({})
    expect(canonicalizeUnit('/min')?.factor).toEqual({ num: 1n, den: 60n })
    expect(canonicalizeUnit('/h')?.factor).toEqual({ num: 1n, den: 3600n })
    expect(canonicalizeUnit('min-1')?.factor).toEqual({ num: 1n, den: 60n })
  })

  it('handles volumes and dimensionless units', () => {
    expect(canonicalizeUnit('L')?.dimensions).toEqual({ m: 3 })
    expect(canonicalizeUnit('mL')?.factor).toEqual({ num: 1n, den: 1000000n })
    expect(canonicalizeUnit('%')?.dimensions).toEqual({})
    expect(canonicalizeUnit('1')).toEqual({ factor: { num: 1n, den: 1n }, dimensions: {} })
  })

  it('reduces derived force and pressure units through their UCUM definitions', () => {
    expect(canonicalizeUnit('N')).toEqual({
      factor: canonicalizeUnit('kg.m/s2')?.factor,
      dimensions: { g: 1, m: 1, s: -2 },
    })
    expect(canonicalizeUnit('kPa')?.dimensions).toEqual({ g: 1, m: -1, s: -2 })
    expect(canonicalizeUnit('kPa')?.factor).toEqual({ num: 1000000n, den: 1n })
    // UCUM defines the meter of mercury column as 133.3220 kPa; the milli prefix applies to it.
    // Base units are grams, so a pascal is 1000 g/(m.s2).
    expect(canonicalizeUnit('mm[Hg]')?.factor).toEqual({ num: 133322n, den: 1n })
    expect(canonicalizeUnit('cm[Hg]')?.factor).toEqual({ num: 1333220n, den: 1n })
    expect(canonicalizeUnit('m[Hg]2')?.dimensions).toEqual({ g: 2, m: -2, s: -4 })
  })

  it('reads annotations as unity and a missing numerator as one', () => {
    expect(canonicalizeUnit('{beats}/min')).toEqual(canonicalizeUnit('/min'))
    expect(canonicalizeUnit('/min')?.dimensions).toEqual({ s: -1 })
    expect(canonicalizeUnit('{tablet}')?.dimensions).toEqual({})
    expect(canonicalizeUnit('mg{total}')).toEqual(canonicalizeUnit('mg'))
    // An annotation standing as its own term is unity, wherever it stands.
    expect(canonicalizeUnit('mg.{tablet}')).toEqual(canonicalizeUnit('mg'))
    expect(canonicalizeUnit('mg/{tablet}')).toEqual(canonicalizeUnit('mg'))
    expect(evaluate("(5 'mg/{tablet}').toQuantity('mg')")).toEqual([{ value: 5, unit: 'mg' }])
    expect(evaluate("(5 'mg.{tablet}').toQuantity('mg')")).toEqual([{ value: 5, unit: 'mg' }])
    // An annotated Celsius still converts, and is still a special unit.
    expect(evaluate("'0 \\'Cel{body}\\''.toQuantity('K')")).toEqual([{ value: 273.15, unit: 'K' }])
    expect(canonicalizeUnit('')).toBeUndefined()
  })

  it('unknown units stay opaque', () => {
    expect(canonicalizeUnit('[s]')).toBeUndefined()
    expect(canonicalizeUnit('breaths/min')).toBeUndefined()
    expect(canonicalizeUnit('mN[Hg]')).toBeUndefined()
    expect(canonicalizeUnit('bananas')).toBeUndefined()
    expect(canonicalizeUnit('g/bananas')).toBeUndefined()
  })

  it('oversized exponents stay opaque instead of exploding BigInt math', () => {
    // A huge exponent would loop powDecimal over exact decimals — a tiny
    // expression must not be able to hang the process.
    const started = performance.now()
    expect(canonicalizeUnit('kg100000000')).toBeUndefined()
    expect(canonicalizeUnit('m-100000000')).toBeUndefined()
    expect(canonicalizeUnit('kg10')).toBeUndefined()
    expect(performance.now() - started).toBeLessThan(50)
    // A unit is free text in FHIR data, so a long one must not take long to read either.
    for (const text of ['[', '{', '(', 'm1', '1', '/', '{a']) {
      evaluate(`1 '${text.repeat(50_000)}' * 1 '${text.repeat(50_000)}x'`)
    }
    expect(performance.now() - started).toBeLessThan(2000)
    // The realistic range keeps working.
    expect(canonicalizeUnit('m9')?.dimensions).toEqual({ m: 9 })
    expect(evaluate("5 'kg100000000' = 5 'kg'")).toEqual([])
  })
})

describe('cross-unit quantity semantics', () => {
  it.each([
    ["1 'm' = 100 'cm'", [true]],
    ["1 'm' = 10 'cm'", [false]],
    ["4000.0 'mg' = 4.0 'g'", [true]],
    ["4040 'mg' = 4.0 'g'", [false]],
    ["1 'm' < 2 'cm'", [false]],
    ["18 'cm' < 1 'm'", [true]],
    ["1 '[in_i]' = 2.54 'cm'", [true]],
    ["185 '[lb_av]' > 80 'kg'", [true]],
    ["1 'm' = 1 's'", []],
    ["1 'bananas' = 1 'bananas'", [true]],
    ["1 'bananas' = 1 'apples'", []],
    ["1 'wk' = 7 'd'", [true]],
    ["1 'a' = 12 'mo'", [true]],
    ["1 'm' ~ 100 'cm'", [true]],
    ['1 week = 7 days', [true]],
    ['2 hours = 120 minutes', [true]],
    ['1 second = 1000 milliseconds', [true]],
    // FHIRPath 3.0.0 "Time-valued unit conversions": 1 year is 12 months or 365 days, 1 month is 30 days.
    ['1 year = 365 days', [true]],
    ['1 month = 30 days', [true]],
    ['12 months = 365 days', [false]],
    ['400 days < 2 years', [true]],
    ['2 years > 104 weeks', [true]],
    ['1 year ~ 365 days', [true]],
    ['100.5 years = 36682.5 days', [true]],
    ['100.5 years ~ 36682.5 days', [true]],
    // A calendar year or month and a UCUM unit still do not compare.
    ["1 year = 365 'd'", []],
    ["1 year > 300 'd'", []],
    ["1 year = 1 'a'", []],
    ["1 'kBy' = 1000 'By'", [true]],
    ["1 'By' = 8 'bit'", [true]],
    ["1 'By' = 8", []],
    ["1 'U/L' = 1000 'mU/L'", [true]],
    ["1 'kat' = 60000000 'U'", [true]],
    ["1000 'meq/L' = 1 'eq/L'", [true]],
    // How many equivalents a mole gives depends on the substance.
    ["2 'meq/L' = 1 'mmol/L'", []],
    ["290 'mosm/kg' = 0.29 'osm/kg'", [true]],
    ["1 'kcal' = 4.184 'kJ'", [true]],
    ["1 '[Cal]' = 1 'kcal'", [true]],
    ["10 'cm[H2O]' = 0.980665 'kPa'", [true]],
    ["1 'fL' = 1 'um3'", [true]],
    ["1 '[tbs_us]' = 3 '[tsp_us]'", [true]],
    ["1 '[gal_us]' = 128 '[foz_us]'", [true]],
    ["1 'k[foz_us]' = 1000 '[foz_us]'", []],
  ])('%s -> %j', (expression, expected) => {
    expect(evaluate(expression)).toEqual(expected)
  })

  it('addition aligns on the more granular unit', () => {
    expect(evaluate("1 'm' + 20 'cm'")).toEqual([{ value: 120, unit: 'cm' }])
    expect(evaluate("20 'cm' + 1 'm'")).toEqual([{ value: 120, unit: 'cm' }])
    expect(evaluate("1 'kg' - 100 'g'")).toEqual([{ value: 900, unit: 'g' }])
    expect(evaluate('1 year + 6 months')).toEqual([{ value: 18, unit: 'months' }])
    expect(evaluate('1 week + 1 day')).toEqual([{ value: 8, unit: 'days' }])
    expect(evaluate("1 'mg' + 1 'bananas'")).toEqual([])
    expect(evaluate('1 year + 1 day')).toEqual([])
    // Calendar week-and-below are exact UCUM twins, so mixed addition converts.
    expect(evaluate("1 day + 1 'd'")).toEqual([{ value: 2, unit: 'd' }])
    expect(evaluate("1 year + 1 'a'")).toEqual([])
    expect(evaluate("1 year + 12 'mo'")).toEqual([])
    // Spec "+ (addition)": UCUM 'a'/'mo' + or - a calendar duration requires explicit conversion,
    // including annotated and compound UCUM spellings that reference 'a' or 'mo'.
    for (const expression of [
      "1 'a' + 1 second",
      "1 'a' - 1 second",
      "1 second + 1 'a'",
      "1 second - 1 'a'",
      "1 'mo' + 1 day",
      "1 day - 1 'mo'",
      "1 'a{mean}' + 1 second",
      "1 second + 1 'a{mean}'",
      "1 'mo{synodic}' + 1 day",
      "1 day - 1 'mo{synodic}'",
      "1 'a.1' + 1 second",
      "1 'a/1' - 1 second",
      "1 'a2/a' + 1 second",
      "1 'a.g/g' + 1 second",
      "(1 'a{mean}' | 1 second).sum()",
      "(1 'mo{synodic}' | 1 day).avg()",
    ]) {
      expect(evaluate(expression), expression).toEqual([])
    }
    // Annotated definite UCUM time units still add with calendar durations.
    expect(evaluate("1 'd{mean}' + 1 second")).toEqual([{ value: 86401, unit: 's' }])
    // UCUM-to-UCUM year/month addition still converts through exact Julian factors.
    expect(evaluate("1 'a' + 6 'mo'")).toEqual([{ value: 18, unit: 'mo' }])
    expect(evaluate("1 'a{mean}' + 6 'mo'")).toEqual([{ value: 18, unit: 'mo' }])
  })

  it('a calendar result takes the word for its value, whichever operation made it', () => {
    expect(evaluate('(1 day + 1 day).unit')).toEqual(['days'])
    expect(evaluate('(2 days - 1 day).unit')).toEqual(['day'])
    expect(evaluate('(1 day | 2 days).sum().unit')).toEqual(['days'])
    expect(evaluate('(1 year | 6 months).sum().unit')).toEqual(['months'])
    expect(evaluate('(1 day | 3 days).avg().unit')).toEqual(['days'])
    expect(evaluate('(1 year / 2).unit')).toEqual(['years'])
    expect(evaluate('(1 day * 2).unit')).toEqual(['days'])
    expect(evaluate('(2 days / 2).unit')).toEqual(['day'])
    expect(evaluate('(1.4 days).round().unit')).toEqual(['day'])
  })

  it('powers of ten are dimensionless units', () => {
    expect(canonicalizeUnit('10*3')?.factor).toEqual({ num: 1000n, den: 1n })
    expect(canonicalizeUnit('10^-3')?.factor).toEqual({ num: 1n, den: 1000n })
    expect(canonicalizeUnit('10*3/L')?.dimensions).toEqual({ m: -3 })
    expect(evaluate("1 '10*3' + 1")).toEqual([{ value: 1001, unit: '1' }])
    expect(evaluate("1 '10*3' = 1000 '1'")).toEqual([true])
    expect(evaluate("1 '10*3/L' + 1 '/mL'")).toEqual([{ value: 2, unit: '10*3/L' }])
  })

  it('compares and deduplicates frequency units (/min, /h, /d, /s, Hz) exactly', () => {
    for (const [expression, expected] of [
      ["60 '/min' = 1 'Hz'", [true]],
      ["60 '/min' = 1 '/s'", [true]],
      ["60 '/min' <= 1 'Hz'", [true]],
      ["60 '/min' > 1 'Hz'", [false]],
      ["60 '/min' < 1 'Hz'", [false]],
      ["60 '/min' >= 1 'Hz'", [true]],
      ["61 '/min' > 1 'Hz'", [true]],
      ["59 '/min' < 1 'Hz'", [true]],
      ["3600 '/h' = 1 'Hz'", [true]],
      ["3600 '/h' <= 1 'Hz'", [true]],
      ["3600 '/h' > 1 'Hz'", [false]],
      ["86400 '/d' = 1 'Hz'", [true]],
      ["60 '/min' ~ 1 'Hz'", [true]],
      ["3600 '/h' ~ 1 'Hz'", [true]],
      ["60 '/min' ~ 1 '/s'", [true]],
      ["(60 '/min' | 1 'Hz').count()", [1]],
      ["(60 '/min').combine(1 'Hz').distinct().count()", [1]],
      ["(3600 '/h' | 60 '/min' | 86400 '/d' | 1 '/s' | 1 'Hz').distinct().count()", [1]],
      ["(60 '/min').toQuantity('Hz') = 1 'Hz'", [true]],
      ["(60 '/min').toQuantity('/s') = 1 '/s'", [true]],
      ["(3600 '/h').toQuantity('Hz') = 1 'Hz'", [true]],
      ["1 'a' / (-2 'a')", [{ value: -0.5, unit: '1' }]],
    ] as [string, unknown[]][]) {
      expect(evaluate(expression), expression).toEqual(expected)
    }
  })

  it('calendar division scales only by a dimensionless quantity and gives empty otherwise', () => {
    // Scaling by a dimensionless number or dimensionless UCUM quantity keeps the calendar unit.
    expect(evaluate('1 year / 2')).toEqual([{ value: 0.5, unit: 'years' }])
    expect(evaluate("1 year / 2 '1'")).toEqual([{ value: 0.5, unit: 'years' }])
    expect(evaluate("1 year / 2000 'g/kg'")).toEqual([{ value: 0.5, unit: 'years' }])
    expect(evaluate('1 year / 0')).toEqual([])
    expect(evaluate('(1 year / 0).exists()')).toEqual([false])
    expect(evaluate('1 year * 2')).toEqual([{ value: 2, unit: 'years' }])
    expect(evaluate('2 * 1 year')).toEqual([{ value: 2, unit: 'years' }])
    expect(evaluate("1 year * 1 'm'")).toEqual([])
    // Dividing by a calendar duration or any dimensioned quantity gives empty (spec "/ (division)").
    for (const expression of [
      '1 year / 6 months',
      '1 year / (-2 years)',
      '3 years / 1.5 years',
      "3 minutes / 1 's'",
      "1 'kg' / 3 months",
      '1 / 3 months',
      "1 year / 1 'a'",
      "1 'a' / 1 year",
      "1 week / 1 'wk'",
      "3 's' / 3 milliseconds",
    ]) {
      expect(evaluate(expression), expression).toEqual([])
    }
  })

  it("keeps UCUM 'a'/'mo' comparable with calendar day and second units (Time-valued unit conversions)", () => {
    expect(evaluate("1 'a' > 1 day")).toEqual([true])
    expect(evaluate("1 'a'.comparable(1 second)")).toEqual([true])
    expect(evaluate("1 'mo' = 30 days")).toEqual([false])
    expect(evaluate("1 'a' = 365.25 days")).toEqual([true])
    expect(evaluate("1 year = 1 'a'")).toEqual([])
    expect(evaluate("1 year ~ 1 'a'")).toEqual([true])
  })

  it('an annotation or percent unit meets a plain number in its own unit', () => {
    expect(evaluate("1 + 2 '{tablets}'")).toEqual([{ value: 3, unit: '{tablets}' }])
    expect(evaluate("2 '{tablets}' + 1")).toEqual([{ value: 3, unit: '{tablets}' }])
    expect(evaluate("5 '%' + 1")).toEqual([{ value: 105, unit: '%' }])
  })

  it('multiplication and division compose units', () => {
    expect(evaluate("4.0 'g' / 2.0 'm'")).toEqual([{ value: 2, unit: 'g/m' }])
    expect(evaluate("4 'g' / 2 'g'")).toEqual([{ value: 2, unit: '1' }])
    expect(evaluate("2 'm' * 3 'm'")).toEqual([{ value: 6, unit: 'm2' }])
    expect(evaluate("2 'm' * 3 '1'")).toEqual([{ value: 6, unit: 'm' }])
    expect(evaluate("2 '1' * 3 'm'")).toEqual([{ value: 6, unit: 'm' }])
    expect(evaluate("6 'm' / 3 '1'")).toEqual([{ value: 2, unit: 'm' }])
    expect(evaluate("4 'g' / 0 'm'")).toEqual([])
  })

  it.each([
    // The exponents of one symbol add up, and terms that cancel disappear.
    ["5 'mg/kg' * 70 'kg'", 350, 'mg'],
    ["1 'mg/dL' * 2 'dL'", 2, 'mg'],
    ["100 'mg' / 20 'mg/mL'", 5, 'mL'],
    ["6 'm3' / 2 'm'", 3, 'm2'],
    ["6 'm' / 2 'm3'", 3, '/m2'],
    ["2 'm.s-1' * 3 's'", 6, 'm'],
    ["2 '10*3/uL' * 3 '10*3'", 6, '10*6/uL'],
    ["8 '/min' / 2 '/min'", 4, '1'],
    // Different symbols stay apart, whatever they measure.
    ["2 'mg/dL' * 3 'L'", 6, 'mg.L/dL'],
    ["10 'mg/kg/d' * 70 'kg'", 700, 'mg/d'],
    // An annotation is part of its symbol.
    ["2 '{tablet}/d' * 10 'd'", 20, '{tablet}'],
    ["2 'mg{dose}' * 3 'mg{dose}'", 6, 'mg2{dose}'],
    ["6 '/100{WBC}' * 2 '100{WBC}'", 12, '1'],
    // A unit the engine does not know, or that brackets hide, composes by its text.
    ["2 'puffs/d' * 3 'd'", 6, 'puffs'],
    ["2 'mg/(kg.d)' * 3 '(kg.d)'", 6, 'mg'],
  ])('%s = %d %s', (expression, value, unit) => {
    expect(evaluate(expression)).toEqual([{ value, unit }])
  })

  it('reads a unit from left to right, as UCUM does', () => {
    expect(evaluate("1 'm/s.kg' = 1 'm.kg/s'")).toEqual([true])
    expect(evaluate("1 'm/s.kg' = 1 'm/s/kg'")).toEqual([])
    expect(canonicalizeUnit('.m')).toBeUndefined()
    expect(canonicalizeUnit('m/')).toBeUndefined()
  })

  it('composed units compare through canonicalization', () => {
    expect(evaluate("(2 'm' * 3 'm') = 6 'm2'")).toEqual([true])
    expect(evaluate("(4.0 'g' / 2.0 'm') = 2 'g/m'")).toEqual([true])
  })

  it('toQuantity converts across comparable units and between calendar year/month and day/time words', () => {
    expect(evaluate("1 '[in_i]'.toQuantity('cm')")).toEqual([{ value: 2.54, unit: 'cm' }])
    expect(evaluate("2 weeks.toQuantity('d')")).toEqual([{ value: 14, unit: 'd' }])
    // Spec conversion table: 1 year = 365 days, 1 month = 30 days.
    expect(evaluate("(1 year).toQuantity('seconds')")).toEqual([{ value: 31536000, unit: 'seconds' }])
    expect(evaluate("(1 year).toQuantity('days')")).toEqual([{ value: 365, unit: 'days' }])
    expect(evaluate("(1 month).toQuantity('days')")).toEqual([{ value: 30, unit: 'days' }])
    expect(evaluate("(1 month).toQuantity('seconds')")).toEqual([{ value: 2592000, unit: 'seconds' }])
    expect(evaluate("(365 days).toQuantity('year')")).toEqual([{ value: 1, unit: 'year' }])
    expect(evaluate("(30 days).toQuantity('month')")).toEqual([{ value: 1, unit: 'month' }])
    expect(evaluate("(31536000 seconds).toQuantity('years')")).toEqual([{ value: 1, unit: 'years' }])
    expect(evaluate("(1 year).convertsToQuantity('seconds')")).toEqual([true])
    expect(evaluate("(30 days).convertsToQuantity('months')")).toEqual([true])
    // Same-family year/month conversion stays exact (12 months), not 365/30.
    expect(evaluate("(1 year).toQuantity('months')")).toEqual([{ value: 12, unit: 'months' }])
    expect(evaluate("(12 months).toQuantity('year')")).toEqual([{ value: 1, unit: 'year' }])
  })

  it.each([
    // Between the systems, the source's own system does the conversion: a calendar year is 365 days.
    ["(1 year).toQuantity('a')", 1, 'a'],
    ["(1 year).toQuantity('mo')", 12, 'mo'],
    ["(1 year).toQuantity('d')", 365, 'd'],
    ["(1 month).toQuantity('d')", 30, 'd'],
    ["(1 year).toQuantity('s')", 31536000, 's'],
    ["(1 minute).toQuantity('us')", 60000000, 'us'],
    // A UCUM year is 365.25 days.
    ["(1 'a').toQuantity('year')", 1, 'year'],
    ["(1 'a').toQuantity('months')", 12, 'months'],
    ["(1 'a').toQuantity('days')", 365.25, 'days'],
    ["(1 'mo').toQuantity('month')", 1, 'month'],
  ])('%s is %d %s', (expression, value, unit) => {
    expect(evaluate(expression)).toEqual([{ value, unit }])
  })

  it('converts no duration to another dimension', () => {
    expect(evaluate("(1 year).toQuantity('m')")).toEqual([])
    expect(evaluate("(1 day).convertsToQuantity('kg')")).toEqual([false])
    expect(evaluate("(1 'm').toQuantity('year')")).toEqual([])
  })

  it('converts blood pressure between millimeters of mercury and kilopascals exactly', () => {
    expect(evaluate("(1 'mm[Hg]').toQuantity('kPa').toString()")).toEqual(["0.133322 'kPa'"])
    expect(evaluate("(120 'mm[Hg]').toQuantity('kPa').value")).toEqual([15.99864])
    expect(evaluate("(13.3322 'kPa').toQuantity('mm[Hg]').value")).toEqual([100])
    expect(evaluate("120 'mm[Hg]' > 15 'kPa'")).toEqual([true])
    expect(evaluate("1 'Pa' = 1 'N/m2'")).toEqual([true])
    expect(evaluate("1 'N' = 1 'kg.m/s2'")).toEqual([true])
    expect(evaluate("(72 '{beats}/min') = 72 '/min'")).toEqual([true])
    expect(evaluate("(60 '/min').toQuantity('/s').value")).toEqual([1])
    expect(evaluate("(120 'mm[Hg]').convertsToQuantity('bar')")).toEqual([true])
    expect(evaluate("(120 'mm[Hg]').convertsToQuantity('atm')")).toEqual([false])
  })
})

describe('UCUM special units', () => {
  it('converts Celsius, Fahrenheit, and kelvin exactly through their offsets', () => {
    expect(evaluate("'0 \\'Cel\\''.toQuantity('K')")).toEqual([{ value: 273.15, unit: 'K' }])
    expect(evaluate("'23 \\'Cel\\''.toQuantity('[degF]')")).toEqual([{ value: 73.4, unit: '[degF]' }])
    expect(evaluate("'-40 \\'[degF]\\''.toQuantity('Cel')")).toEqual([{ value: -40, unit: 'Cel' }])
    expect(evaluate("'80 \\'[degRe]\\''.toQuantity('Cel')")).toEqual([{ value: 100, unit: 'Cel' }])
    expect(evaluate("'1000 \\'mK\\''.toQuantity('K')")).toEqual([{ value: 1, unit: 'K' }])
    expect(evaluate("0 'Cel' = 273.15 'K'")).toEqual([true])
    expect(evaluate("23 'Cel' = 73.4 '[degF]'")).toEqual([true])
    expect(evaluate("(23 'Cel' | 73.4 '[degF]').count()")).toEqual([1])
    expect(evaluate("23 'Cel' > 72 '[degF]'")).toEqual([true])
    expect(evaluate("-1 'Cel' < 32 '[degF]'")).toEqual([true])
  })

  it('takes no arithmetic or sums, temperatures and logarithmic units alike', () => {
    for (const expression of [
      "1 'Cel' + 1 'Cel'",
      "1 'Cel' + 1 'K'",
      "2 'Cel' * 2",
      "1 'dB' - 1 'dB'",
      "1 'B' / 2 '1'",
      "2 '[pH]' * 1",
      "1 'mCel' + 1 'mCel'",
      "1 '[degRe]' + 1 '[degRe]'",
      "1 'bit_s' + 1 'bit_s'",
      "1 '[p\\'diop]' * 2",
      "(1 'Cel' | 2 'Cel').sum()",
      "1 'Cel{body}' + 2 'Cel{body}'",
    ]) {
      expect(evaluate(expression), expression).toEqual([])
      // evaluate() leaves out an item without a value, so ask the expression too.
      expect(evaluate(`(${expression}).exists()`), expression).toEqual([false])
    }
    expect(evaluate("1 'K' + 1 'K'")).toEqual([{ value: 2, unit: 'K' }])
  })

  it('compares logarithmic units only with the same unit', () => {
    expect(evaluate("1 'B' = 1 'B'")).toEqual([true])
    expect(evaluate("1 'B' < 2 'B'")).toEqual([true])
    expect(evaluate("1 'B' = 10 'dB'")).toEqual([])
    expect(evaluate("'1 \\'B\\''.toQuantity('dB')")).toEqual([])
  })

  it('converts to the least granular unit for ~, whichever side it is on', () => {
    for (const [left, right, equivalent] of [
      ["4 'g'", "4040 'mg'", true],
      ["4040 'mg'", "4.0409 'g'", true],
      ["4040 'mg'", "4.0404 'g'", true],
      ["4 'g'", "4600 'mg'", false],
      ["23 'Cel'", "73.4 '[degF]'", true],
      ["23 'Cel'", "74 '[degF]'", true],
      ["23.0 'Cel'", "74 '[degF]'", true],
      ["23.1 'Cel'", "74 '[degF]'", false],
      ["274.4 'K'", "1 'Cel'", true],
      ["274 'K'", "1.2 'Cel'", true],
      ["274 'K'", "1.25 'Cel'", true],
      ["274 'K'", "1.4 'Cel'", false],
      ["273 'K'", "0.1 'Cel'", true],
      ["273.15 'K'", "0.01 'Cel'", false],
      ["273.15 'K'", "0.4 'Cel'", false],
      ["459.67 '[degR]'", "0.01 '[degF]'", false],
      ["460 '[degR]'", "0.1 '[degF]'", true],
      ["2 '/min'", "0.0333333333333333 'Hz'", true],
      ["1 'Hz'", "1 '1/s'", true],
      ["2 '[degR]'", "1.111111111111111 'K'", true],
      ['1 year', "1 'a'", true],
      ["1 'B'", "1.0 'B'", true],
      ["1 'g'", "1 's'", false],
    ] as const) {
      expect(evaluate(`${left} ~ ${right}`), `${left} ~ ${right}`).toEqual([equivalent])
      expect(evaluate(`${right} ~ ${left}`), `${right} ~ ${left}`).toEqual([equivalent])
    }
  })

  it('keeps offset units whole: no powers, compounds, or prefixes', () => {
    for (const unit of ['Cel2', 'Cel/s', 'g.Cel', 'mCel']) {
      expect(canonicalizeUnit(unit), unit).toBeUndefined()
    }
    expect(canonicalizeUnit('K/s')?.dimensions).toEqual({ K: 1, s: -1 })
  })
})
