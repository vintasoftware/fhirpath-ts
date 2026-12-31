import { describe, expect, it } from 'vitest'

import { r4, r4Model } from '../r4/index.ts'
import {
  analyzeExpression,
  analyzeExpressionDetailed,
  type AnalyzerDiagnostic,
  analyzeSite,
  usesUntypedInput,
} from './analyze.ts'
import { OPERATOR_RESULT_RULES } from './operator-rules.ts'
import { FUNCTION_SIGNATURES } from './signatures.ts'
import { SOURCE_VARIABLE_DEFAULTS } from './source-options.ts'

const options = { model: r4Model, inputType: 'Patient' }

function codes(expression: string, analyzeOptions: Parameters<typeof analyzeExpression>[1] = options): string[] {
  return analyzeExpression(expression, analyzeOptions).map(diagnostic => diagnostic.code)
}

function messages(expression: string, analyzeOptions: Parameters<typeof analyzeExpression>[1] = options): string[] {
  return analyzeExpression(expression, analyzeOptions).map(diagnostic => diagnostic.message)
}

describe('clean expressions produce no diagnostics', () => {
  it.each([
    ["Patient.name.where(use = 'official').given.first()"],
    ['Patient.birthDate < today()'],
    ['name.given.count() > 0'],
    ['Patient.deceased.ofType(boolean)'],
    ['Patient.name.exists() implies Patient.name.first().family.exists()'],
    ["Patient.identifier.where(system = 'urn:x').value"],
    ['Patient.contact.name.family'],
    ["Patient.telecom.where(system = 'phone').value.first().length() > 3"],
    ['Patient.name.given.aggregate($total + $this)'],
    ["Patient.extension('http://x').value.ofType(Quantity).comparable(1 'kg')"],
    ['Patient.children().count()'],
    ['Patient.descendants().ofType(Reference).reference'],
    ['%resource.id'],
    ['Patient.birthDate + 3 months'],
    ["Patient.name.family.first() & ' ' & Patient.name.given.first()"],
    // The empty literal is statically at most one item, so it satisfies singleton
    // operands (spec-legal; regression for the analyzer treating {} as a collection).
    ['{} + 1'],
    ['{} and true'],
    ['{} = 1'],
    // System.Quantity's components navigate, like the runtime's raw {value, unit} read.
    ["(1.5 'kg').value + 1"],
    ["(1.5 'kg').unit.length()"],
  ])('%s', expression => {
    expect(analyzeExpression(expression, options)).toEqual([])
  })
})

describe('type safety and strict evaluation rules', () => {
  it('flags unknown elements, including choice-key misuse', () => {
    expect(codes('Patient.nope')).toEqual(['unknown-element'])
    expect(codes("(1 'kg').nope")).toEqual(['unknown-element'])
    expect(codes('Observation.valueQuantity.unit', { model: r4Model, inputType: 'Observation' })).toEqual([
      'unknown-element',
    ])
    expect(codes('Patient.name.gven')).toEqual(['unknown-element'])
    expect(codes('Patient.name.active')).toEqual(['unknown-element'])
  })

  it('types what extension() returns as Extension, with no claim about how many items', () => {
    const call = "extension('http://example.org/a')"
    expect(analyzeExpressionDetailed(`Patient.${call}`, options).result).toMatchObject({
      types: ['FHIR.Extension'],
      single: undefined,
    })
    expect(analyzeExpressionDetailed(`Patient.birthDate.${call}.url`, options).result.types).toEqual(['FHIR.uri'])
    // The element is `value`; `valueString` is its JSON key.
    expect(messages(`Patient.${call}.valueString`)).toEqual([expect.stringContaining("'valueString' is not defined")])
    expect(codes(`Patient.${call}.valueString`)).toEqual(['unknown-element'])
    expect(codes(`Patient.${call}.value.ofType(string)`)).toEqual([])
    // One URL may select one item or several, so a singleton function after it is not an error.
    expect(codes(`Patient.${call}.url.lower()`)).toEqual([])
    // Without a model there are no elements to check.
    expect(codes(`${call}.valueString`, {})).toEqual([])
  })

  it('suggests the closest name for a mistyped element', () => {
    expect(messages('Patient.name.gven')).toEqual([
      "Element 'gven' is not defined on FHIR.HumanName — did you mean 'given'?",
    ])
    expect(messages('Patient.name.active')).toEqual(["Element 'active' is not defined on FHIR.HumanName"])
    expect(messages('Patient.nome')).toEqual(["Element 'nome' is not defined on FHIR.Patient — did you mean 'name'?"])
    // No suggestion when nothing is a plausible typo, and the choice hint wins over it.
    expect(messages('Patient.nope')).toEqual(["Element 'nope' is not defined on FHIR.Patient"])
    expect(messages('Observation.valueQuantity', { model: r4Model, inputType: 'Observation' })).toEqual([
      "Element 'valueQuantity' is not defined on FHIR.Observation; choice elements use their stem name",
    ])
  })

  it('suggests the closest name for a mistyped function', () => {
    expect(messages('Patient.name.given.lengthx()')).toEqual([
      "Unrecognized function 'lengthx' — did you mean 'length'?",
    ])
    expect(messages('Patient.name.frobnicate()')).toEqual(["Unrecognized function 'frobnicate'"])
  })

  it('spells out how to fix a singleton misuse', () => {
    expect(messages('Patient.name.given.substring(1)')).toEqual([
      'substring() expects a single item as input, but this is a collection (FHIRPath strict evaluation) — narrow it to one item with first(), last(), or single()',
    ])
  })

  it('names both types in an incompatible equality', () => {
    expect(messages('Patient.gender = 5')).toEqual([
      'String and Numeric operands can never be equal (FHIRPath strict evaluation)',
    ])
  })

  it('lets a number meet a Quantity in +, -, comparison, and equality, as the evaluator does', () => {
    // Integer and Decimal convert implicitly to a Quantity; whether the units agree is a runtime answer.
    for (const expression of ["5 '%' + 1", "1 - 3 'mg'", "1 'mg' >= 0", "1 '1' = 1", "1 = 1 'mg'", "1 'mg' ~ 1"]) {
      expect(codes(expression), expression).toEqual([])
    }
    const types = (expression: string) => analyzeExpressionDetailed(expression, options).result.types
    expect(types("1 + 2 '{tablets}'")).toEqual(['System.Quantity'])
    expect(types("1 'mg' - 1")).toEqual(['System.Quantity'])
    expect(types('@2014-01-01 + 1 day')).toEqual(['System.Date'])
    // A string is still no number.
    expect(codes("1 'mg' + 'a'")).toEqual(['operand-type'])
    expect(codes("1 'mg' = 'a'")).toEqual(['equality-incompatible'])
  })

  it('flags unknown functions and wrong arity', () => {
    expect(codes('Patient.name.frobnicate()')).toEqual(['unknown-function'])
    expect(codes('Patient.name.take()')).toEqual(['wrong-arity'])
    expect(codes('Patient.name.given.substring(1, 2, 3)')).toContain('wrong-arity')
  })

  it('rule 1: singleton-input functions on collections', () => {
    expect(codes('Patient.name.given.substring(1)')).toEqual(['singleton-required'])
    expect(codes('Patient.name.family.length()')).toEqual(['singleton-required'])
    expect(codes('Patient.name.first().family.length()')).toEqual([])
  })

  it('rule 2/3: argument cardinality and types', () => {
    expect(codes('Patient.name.given.first().startsWith(Patient.name.given)')).toEqual(['argument-singleton'])
    expect(codes('Patient.name.first().family.startsWith(1)')).toEqual(['operand-type'])
    expect(codes('Patient.name.skip(true)')).toEqual(['operand-type'])
  })

  it('rule 4: operators need single-item operands', () => {
    expect(codes('Patient.name.given + Patient.name.family')).toContain('singleton-required')
    expect(codes("Patient.name.given in 'a'")).toEqual(['singleton-required'])
    // & and the comparison operators throw on multi-item at runtime, so the
    // analyzer must flag them too (they previously slipped through).
    expect(codes("Patient.name.given & 'x'")).toEqual(['singleton-required'])
    expect(codes("Patient.name.given < 'x'")).toEqual(['singleton-required'])
    expect(codes('Patient.name.given >= 1')).toContain('singleton-required')
  })

  it('rule 5: operator operand types', () => {
    expect(codes('Patient.birthDate * 2')).toEqual(['operand-type'])
    expect(codes('1 + true')).toEqual(['operand-type'])
    expect(codes("'a' < 1")).toEqual(['operand-type'])
    expect(codes('Patient.name and true')).toEqual(['singleton-required'])
    expect(codes('-Patient.name.first().family')).toEqual(['operand-type'])
  })

  it('rule 6: equality that can never hold', () => {
    expect(codes("1 = 'one'")).toEqual(['equality-incompatible'])
    expect(codes('Patient.birthDate = 5')).toEqual(['equality-incompatible'])
    expect(codes("Patient.active != 'x'")).toEqual(['equality-incompatible'])
    expect(codes('Patient.birthDate = @1974-12-25')).toEqual([])
  })

  it('unknown type names in is/as/ofType', () => {
    expect(codes('Patient.name.ofType(HumanNam)')).toEqual(['unknown-type'])
    expect(codes('Patient.deceased is Banana')).toEqual(['unknown-type'])
    expect(codes('Patient.deceased as System.Banana')).toEqual(['unknown-type'])
    expect(codes('1.is(Integer)')).toEqual([])
    // FHIR defines no `Integer`, so the name is the System type.
    expect(analyzeExpressionDetailed('1.ofType(Integer)', options).result.types).toEqual(['System.Integer'])
  })

  it('without a model, does not report a type name that a model may define', () => {
    expect(codes('1 is Integer', {})).toEqual([])
    expect(codes('1 is Banana', {})).toEqual([])
    expect(codes('1 is FHIR.Banana', {})).toEqual([])
    expect(codes('1 is System.Banana', {})).toEqual(['unknown-type'])
  })

  it.each(['is NAME', '.is(NAME)', 'as NAME', '.as(NAME)', '.ofType(NAME)'])(
    'reports a type name exactly when the engine refuses it: active %s',
    test => {
      const known = ['boolean', 'FHIR.boolean', 'Boolean', 'System.Boolean', 'System.Any', 'FHIR.Quantity']
      const unknown = ['FHIR.Boolean', 'FHIR.Any', 'FHIR.BOOLEAN', 'System.boolean', 'Foo.boolean', 'Foo']
      for (const name of [...known, ...unknown]) {
        const expression = `active ${test.replace('NAME', name)}`.replace(' .', '.')
        const evaluate = () => r4.evaluate(expression, { resourceType: 'Patient', active: true })
        expect(codes(expression, { model: r4Model, inputType: 'Patient' }).includes('unknown-type'), expression).toBe(
          unknown.includes(name)
        )
        if (unknown.includes(name)) {
          expect(evaluate, expression).toThrow('received an unknown type name')
        } else {
          expect(evaluate, expression).not.toThrow()
        }
      }
    }
  )

  it('is/as need a single item', () => {
    expect(codes('Patient.name is HumanName')).toEqual(['singleton-required'])
    expect(codes('Patient.name.first() is HumanName')).toEqual([])
  })

  it('syntax errors surface as diagnostics with positions', () => {
    const diagnostics = analyzeExpression('Patient..name', options)
    expect(diagnostics).toHaveLength(1)
    expect((diagnostics[0] as AnalyzerDiagnostic).code).toBe('syntax')
    expect((diagnostics[0] as AnalyzerDiagnostic).span.column).toBe(9)
  })

  it('unknown regions mute checks until narrowed, as the spec prescribes', () => {
    expect(codes('Patient.children().nope')).toEqual([])
    expect(codes("children().defineVariable('var').select(%var.anything.goes)")).toEqual([])
    expect(codes('Patient.descendants().ofType(HumanName).given.single().length()')).toEqual([])
  })

  it('without a model, only structural checks run', () => {
    expect(codes('whatever.path', {})).toEqual([])
    expect(codes('whatever.frobnicate()', {})).toEqual(['unknown-function'])
    expect(codes("1 = 'one'", {})).toEqual(['equality-incompatible'])
  })
})

describe('FHIRPath 3.0.0 literal arguments', () => {
  it('checks regex flags', () => {
    expect(codes("Patient.name.first().family.matches('a', 'im')")).toEqual([])
    expect(codes("Patient.name.first().family.replaceMatches('a', 'b', 'g')")).toEqual(['invalid-argument'])
    expect(messages("'a'.matchesFull('a', 'x')", {})).toEqual([
      "matchesFull() received an invalid regex flag 'x'; the flags are 'i' and 'm'",
    ])
    // The backtracking check still reads the pattern next to a flags argument.
    expect(codes("'a'.matches('(a+)+', 'i')", {})).toEqual(['regex-backtracking'])
  })

  it('warns where a Quantity that has a unit meets a plain number', () => {
    const observation = { model: r4Model, inputType: 'Observation' }
    expect(codes('value > 100', observation)).toEqual(['quantity-unit'])
    expect(codes('100 < value.ofType(Quantity)', observation)).toEqual(['quantity-unit'])
    expect(codes('value = 7', observation)).toEqual(['quantity-unit'])
    expect(codes('dispenseRequest.quantity > 30', { model: r4Model, inputType: 'MedicationRequest' })).toEqual([
      'quantity-unit',
    ])
    expect(codes("value > 100 'mg/dL'", observation)).toEqual([])
    expect(codes('value.ofType(Quantity).value > 100', observation)).toEqual([])
    expect(codes('value.ofType(integer) > 100', observation)).toEqual([])
    // An answer may be a decimal, so a plain number is right for it.
    expect(codes('item.answer.value > 5', { model: r4Model, inputType: 'QuestionnaireResponse' })).not.toContain(
      'quantity-unit'
    )
    // A quotient of quantities may have the unit '1'.
    expect(codes("(value.ofType(Quantity) / 2 'mg') > 3", observation)).toEqual([])
  })

  it('checks duration() and difference() precisions against the operand types', () => {
    expect(codes("Patient.birthDate.duration(today(), 'year')")).toEqual([])
    expect(codes("Patient.birthDate.duration(today(), 'hour')")).toEqual(['invalid-argument'])
    expect(codes("Patient.birthDate.duration(now(), 'hour')")).toEqual([])
    expect(codes("@T10:00.difference(@T11:00, 'day')", {})).toEqual(['invalid-argument'])
    expect(codes("Patient.birthDate.duration(today(), 'years')")).toEqual(['invalid-argument'])
    // An operand of unknown type checks only the precision word.
    expect(codes("Patient.children().duration(today(), 'hour')")).toEqual([])
    expect(codes("Patient.children().duration(today(), 'fortnight')")).toEqual(['invalid-argument'])
    expect(codes("Patient.birthDate.duration(Patient.active, 'year')")).toEqual(['operand-type'])
    expect(messages("@T10:00.duration(@2025-01-01, 'hour')", {})).toEqual([
      'duration() cannot measure between a Time and a Date or DateTime',
    ])
    // Without a literal precision the operand kinds are still checked.
    expect(
      codes('Patient.birthDate.difference(@T10:00, %precision)', { ...options, variables: { precision: {} } })
    ).toEqual(['operand-type'])
  })

  it('checks literal encode()/decode() formats and escape()/unescape() targets', () => {
    expect(codes("'a'.encode('ascii')", {})).toEqual([])
    expect(messages("'a'.decode('ascii')", {})).toEqual(["decode() does not support the format 'ascii'"])
    expect(messages("'a'.unescape('xml')", {})).toEqual(["unescape() does not support the target 'xml'"])
    expect(codes("'a'.encode('constructor')", {})).toEqual(['invalid-argument'])
  })

  it('checks literal date formats when the input can be a String', () => {
    expect(codes("'150124'.toDate('ddMMyy')", {})).toEqual([])
    expect(codes("'x'.toDateTime('yyyy-MM-dd h')", {})).toEqual(['invalid-argument'])
    expect(messages("'x'.convertsToDate('MM-dd')", {})).toEqual([
      "convertsToDate() received an invalid format 'MM-dd': it has no year",
    ])
    // A Date input ignores the format.
    expect(codes("Patient.birthDate.toDate('MM-dd')")).toEqual([])
  })
})

describe('repeat() and repeatAll() projections', () => {
  const response = { model: r4Model, inputType: 'QuestionnaireResponse' }

  it.each(['repeat', 'repeatAll'])('%s() reads the projection against every round of items', name => {
    // Later rounds run on items, which have answer; the response itself does not.
    expect(codes(`${name}(item | answer.item).linkId`, response)).toEqual([])
    expect(codes(`${name}(item | bogus).linkId`, response)).toEqual(['unknown-element'])
    expect(codes(`${name}(answer)`, response)).toEqual(['unknown-element'])
  })
})

describe('literal types', () => {
  it('widens an integer literal past 32 bits as the runtime does', () => {
    expect(analyzeExpressionDetailed('2147483647', {}).result.types).toEqual(['System.Integer'])
    expect(analyzeExpressionDetailed('2147483648', {}).result.types).toEqual(['System.Long'])
    expect(analyzeExpressionDetailed('9223372036854775808', {}).result.types).toEqual(['System.Decimal'])
    expect(codes('integer { value: 2147483648 }')).toEqual(['operand-type'])
  })

  it('reads a minus sign before an integer literal as one negative literal', () => {
    expect(analyzeExpressionDetailed('-2147483648', {}).result.types).toEqual(['System.Integer'])
    expect(analyzeExpressionDetailed('-2147483649', {}).result.types).toEqual(['System.Long'])
    expect(codes('integer { value: -2147483648 }')).toEqual([])
    expect(analyzeExpressionDetailed('-(2147483648)', {}).result.types).toEqual(['System.Long'])
  })
})

describe('math and aggregate result types', () => {
  const typesOf = (expression: string) => analyzeExpressionDetailed(expression, options).result.types

  it('types the rounding functions and avg() by their input kind', () => {
    expect(typesOf('1.5.ceiling()')).toEqual(['System.Integer'])
    expect(typesOf("(1.5 'mg').ceiling()")).toEqual(['System.Quantity'])
    expect(typesOf("(1.5 'mg').round(1)")).toEqual(['System.Quantity'])
    expect(typesOf('1.5.round(1)')).toEqual(['System.Decimal'])
    expect(typesOf("(1 'mg' | 2 'mg').avg()")).toEqual(['System.Quantity'])
    expect(typesOf('(1 | 2).avg()')).toEqual(['System.Decimal'])
    expect(typesOf('Observation.value.ceiling()')).toEqual(['System.Integer', 'System.Quantity'])
  })

  it('types power() as Decimal and min()/max() as the input item', () => {
    expect(typesOf('2.power(3)')).toEqual(['System.Decimal'])
    expect(typesOf('Patient.name.given.min()')).toEqual(['FHIR.string'])
    expect(typesOf('(@2012 | @2013).max()')).toEqual(['System.Date'])
    expect(codes("('b' | 'a').min()")).toEqual([])
  })

  it('rejects min() and max() on items the comparison operators cannot order', () => {
    expect(codes('true.min()')).toEqual(['operand-type'])
    expect(codes('Patient.active.max()')).toEqual(['operand-type'])
    expect(codes('Patient.name.max()')).toEqual(['operand-type'])
    expect(codes('Patient.birthDate.min()')).toEqual([])
    expect(codes("(1 'mg' | 2 'mg').max()")).toEqual([])
  })

  it('reads names on Object.prototype as unknown elements', () => {
    expect(codes('Patient.constructor')).toEqual(['unknown-element'])
    expect(codes("Coding { toString: 'a' }")).toEqual(['unknown-element'])
    expect(codes('unsignedInt { value: 1 }')).toEqual([])
  })
})

describe('collection ordering', () => {
  it.each(['first()', 'last()', 'tail()', 'skip(1)', 'take(1)'])(
    'rejects %s on the unordered children() result',
    operation => {
      expect(codes(`Patient.children().${operation}`)).toEqual(['order-dependent'])
    }
  )

  it('treats indexing as order-dependent', () => {
    expect(codes('Patient.children()[0]')).toEqual(['order-dependent'])
  })

  it('marks every unordered tree traversal result', () => {
    expect(codes('Patient.descendants().first()')).toEqual(['order-dependent'])
    expect(codes('Patient.repeat(name).last()')).toEqual(['order-dependent'])
  })

  it.each([
    'Patient.children().where($this.exists()).skip(1)',
    'Patient.children().ofType(HumanName).given.first()',
    'Patient.children().select($this).take(1)',
    "Patient.children().extension('url').first()",
    '(Patient.children() | Patient.name).last()',
  ])('preserves unordered state through %s', expression => {
    expect(codes(expression)).toEqual(['order-dependent'])
  })

  it('lets sort() and singleton narrowing establish a usable order', () => {
    expect(codes('Patient.children().sort().skip(1)')).toEqual([])
    expect(codes('Patient.children().single().first()')).toEqual([])
    // Aggregates yield at most one item, so their results need no input order.
    expect(codes('Patient.children().min().first()')).toEqual([])
  })

  it('keeps the order of a combine() result with or without preserveOrder', () => {
    expect(codes('Patient.name.combine(Patient.telecom).first()')).toEqual([])
    expect(codes('Patient.name.combine(Patient.telecom, false).first()')).toEqual([])
    expect(codes('Patient.children().combine(Patient.name, true).first()')).toEqual(['order-dependent'])
    expect(codes("Patient.name.combine(Patient.telecom, 'yes')")).toEqual(['operand-type'])
  })

  it('unions alternative branches: unordered only when every branch is', () => {
    expect(codes('iif(true, Patient.children(), Patient.descendants()).first()')).toEqual(['order-dependent'])
    expect(codes('iif(true, Patient.children(), Patient.name).first()')).toEqual([])
    expect(codes('iif(true, {}, {}).first()')).toEqual([])
  })

  it('lets custom functions require an ordered input', () => {
    const functions = {
      pick: { minArity: 0, maxArity: 0, signature: { input: { ordered: true } } },
    }
    expect(codes('Patient.children().pick()', { model: r4Model, functions })).toEqual(['order-dependent'])
    expect(codes('Patient.name.pick()', { model: r4Model, inputType: 'Patient', functions })).toEqual([])
  })

  it('keeps the ordered requirement when every overload requires it', () => {
    const overload = (ordered: boolean) => ({
      pick: {
        overloads: [
          { minArity: 0, maxArity: 0, signature: { input: { ordered: true } } },
          { minArity: 1, maxArity: 1, signature: ordered ? { input: { ordered: true } } : {} },
        ],
      },
    })
    expect(codes('Patient.children().pick()', { model: r4Model, functions: overload(true) })).toEqual([
      'order-dependent',
    ])
    // One overload without the requirement widens it away, like the type merge.
    expect(codes('Patient.children().pick()', { model: r4Model, functions: overload(false) })).toEqual([])
  })

  it('honors declared variable ordering', () => {
    const variables = { rows: { types: ['HumanName'], single: false, ordered: false } }
    expect(codes('%rows.skip(1)', { model: r4Model, variables })).toEqual(['order-dependent'])
    expect(codes('%rows.sort().skip(1)', { model: r4Model, variables })).toEqual([])
  })

  it('does not reject unknown ordering and honors custom ordering declarations', () => {
    const custom = (ordered?: boolean) => ({
      model: r4Model,
      functions: {
        names: {
          minArity: 0,
          maxArity: 0,
          signature: { result: { types: ['HumanName'], single: false, ...(ordered !== undefined && { ordered }) } },
        },
      },
    })

    expect(codes('names().skip(1)', custom())).toEqual([])
    expect(codes('names().skip(1)', custom(true))).toEqual([])
    expect(codes('names().skip(1)', custom(false))).toEqual(['order-dependent'])
  })

  it('propagates ordering inferred from expression-defined functions', () => {
    expect(
      codes('Patient.names().skip(1)', {
        model: r4Model,
        functions: { names: { expression: 'children()' } },
      })
    ).toEqual(['order-dependent'])
  })
})

describe('signature results feed later checks', () => {
  it.each([
    ['Patient.name.given.first().toChars().count() = 5'],
    ["Patient.name.given.first().split('-').count() > 0"],
    ["Patient.name.given.join(',').length() > 0"],
    ['Patient.name.given.first().trim().upper().lower()'],
    ["Patient.name.given.first().replace('a', 'b').matches('x')"],
    ["Patient.name.given.first().encode('hex').decode('hex')"],
    ['(1.5).round(2).ceiling() + (2.5).floor()'],
    ['(4.0).sqrt().exp().ln() < 10'],
    ['16.log(2) = 4.0'],
    ['(1 | 2 | 3).avg() > 1'],
    ['(1 | 2).sum().toString()'],
    ['Patient.birthDate.toDateTime().yearOf() > 1900'],
    ['now().dateOf() = today()'],
    ['timeOfDay().hourOf() >= 0'],
    ['@2014.lowBoundary(6).toString()'],
    ['1.587.precision() = 3'],
    ['Patient.name.sort(family).first().family'],
    ['Patient.name.given.distinct().isDistinct()'],
    ['Patient.name.tail().skip(1).take(1).count() = 0'],
    ["defineVariable('x', name.first()).select(%x).exists()"],
    ["Patient.name.trace('names', given).count() = 2"],
    ["Patient.telecom.value.first().toQuantity('mg').exists() or true"],
    ['Patient.name.first().hasValue().not()'],
    ['Patient.gender.getValue()'],
  ])('%s', expression => {
    const diagnostics = analyzeExpression(expression, options)
    expect(diagnostics.filter(d => d.code !== 'operand-type')).toEqual([])
  })

  it('remaining structural branches', () => {
    expect(codes('Patient.name[true]')).toEqual(['operand-type'])
    expect(codes('{}.count() = 0')).toEqual([])
    expect(codes('@2014 is Banana')).toEqual(['unknown-type'])
    expect(codes('Patient.deceased as boolean')).toEqual([])
    expect(codes('Patient.name.first() as FHIR.HumanName')).toEqual([])
    expect(codes('Patient.name.first() as Nope.HumanName')).toEqual(['unknown-type'])
    expect(codes('1.combine(2).union(3)')).toEqual([])
    expect(codes('Patient.name.given.first().substring({}.count())')).toEqual([])
    expect(codes("'a'.indexOf('a') >= 0 xor false")).toEqual([])
    expect(codes('(3 | 1).sort(-$this).first() = 3')).toEqual([])
    expect(codes('Patient.name.allTrue()')).toEqual(['operand-type'])
    expect(codes('$total.empty() or $index > 0', options)).toEqual([])
  })
})

describe('analyzer edge branches', () => {
  it('mixed-kind choice unions mute kind checks', () => {
    expect(codes('Patient.deceased + 1')).toEqual([])
    expect(codes('Patient.deceased = Patient.deceased')).toEqual([])
  })

  it('malformed type arguments are unknown types', () => {
    expect(codes('1.ofType(exists().x)')).toEqual(['unknown-type'])
  })

  it('conversion signature results flow onward', () => {
    expect(codes("'5'.toLong() > 4")).toEqual([])
    expect(codes("'2014'.toDate() < today()")).toEqual([])
    expect(codes("'2014'.toDateTime().monthOf()")).toEqual([])
    expect(codes("'10:00'.toTime().hourOf()")).toEqual([])
    expect(codes('now().timeOf() > @T00:00')).toEqual([])
    expect(codes("1.toQuantity('mg').comparable(1 'g')")).toEqual([])
  })
})

describe('coverage completion', () => {
  it('literal states for every literal kind', () => {
    expect(codes('@2014T < now()')).toEqual([])
    expect(codes('@T10:00 > timeOfDay() or true')).toEqual([])
    expect(codes("1 'mg' + 1 'mg'")).toEqual([])
    expect(codes("2 'mg' * 2")).toEqual([])
    expect(codes('4 div 2 + 4 mod 2')).toEqual([])
    expect(codes('{} = {}')).toEqual([])
  })

  it('inputType without a model stays unresolved but harmless', () => {
    expect(analyzeExpression('name.given', { inputType: 'Patient' })).toEqual([])
  })

  it('$this at the root uses the input state', () => {
    expect(codes('$this.name.count() >= 0')).toEqual([])
  })

  it('a type-name root that does not match the input is an unknown element', () => {
    expect(codes('Group.member')).toEqual(['unknown-element'])
  })

  it('unknown functions still walk their arguments', () => {
    expect(codes('frobnicate(name.nope)').sort()).toEqual(['unknown-element', 'unknown-function'])
  })

  it('malformed and misnamespaced type arguments', () => {
    expect(codes('1.is(exists().x)')).toEqual(['unknown-type'])
    expect(codes('1.ofType(a.exists())')).toEqual(['unknown-type'])
    expect(codes('1 is Nope.Thing')).toEqual(['unknown-type'])
    expect(codes("defineVariable('v').select(%v is Patient)")).toEqual([])
  })

  it('contains demands a single right operand', () => {
    expect(codes("'a' contains Patient.name.given")).toEqual(['singleton-required'])
    expect(codes("Patient.name.given contains 'a'")).toEqual([])
  })

  it('same-kind unions keep their kind', () => {
    expect(codes('(Patient.name.given | Patient.name.family).count() > 0')).toEqual([])
    expect(codes('(Patient.name.given | Patient.name.family).first().length()')).toEqual([])
  })

  it('boolean comparisons are flagged', () => {
    expect(codes('true < false')).toEqual(['operand-type'])
  })
})

it('a backbone element named like a primitive type is not that primitive', () => {
  const specification = { model: r4Model, inputType: 'SubstanceSpecification' }
  expect(codes('code.first().upper()', specification)).toEqual(['operand-type'])
  expect(codes('code.first().comment.upper()', specification)).toEqual([])
})

describe('type-name roots on non-resource inputs', () => {
  const datatype = { model: r4Model, inputType: 'CodeableConcept' }

  it('flags a root naming the datatype input, which the runtime navigates to empty on JSON', () => {
    const diagnostics = analyzeExpression('CodeableConcept.text', datatype)
    expect(diagnostics.map(d => [d.severity, d.code])).toEqual([['error', 'datatype-root']])
    expect(diagnostics[0]?.message).toBe(
      "'CodeableConcept' is not a resource type, and a type-name root matches JSON input only by its resourceType, so this is empty on JSON input — navigate from the input with a relative path"
    )
  })

  it('flags a root naming a non-resource supertype of the input', () => {
    expect(codes('Element.id', datatype)).toEqual(['datatype-root'])
  })

  it('keeps checking the rest of the path after the flagged root', () => {
    expect(codes('CodeableConcept.nope', datatype).sort()).toEqual(['datatype-root', 'unknown-element'])
  })

  it('relative paths on datatype inputs stay diagnostic-free', () => {
    // CodeableConceptDTO's displayText column (dogfood) — the recommended style.
    expect(codes('(text | coding.display.first() | coding.first().code).first()', datatype)).toEqual([])
  })

  it('resource-name roots on resource inputs stay accepted, including supertypes', () => {
    expect(codes('Patient.name.given', options)).toEqual([])
    expect(codes('Resource.id', options)).toEqual([])
    expect(codes('DomainResource.contained.count()', options)).toEqual([])
  })

  it('a resource name narrows an abstract focus to that type, as ofType() does', () => {
    const analyze = (expression: string, inputType: string) =>
      analyzeExpressionDetailed(expression, { model: r4Model, inputType })
    for (const [expression, inputType, types] of [
      ['contained.where(Medication.code.exists()).id', 'MedicationRequest', ['FHIR.string']],
      ['entry.resource.select(Patient.name.family)', 'Bundle', ['FHIR.string']],
      ['Patient.name', 'Resource', ['FHIR.HumanName']],
      ['Patient.name', 'DomainResource', ['FHIR.HumanName']],
    ] as const) {
      expect(analyze(expression, inputType), expression).toMatchObject({ diagnostics: [], result: { types } })
    }
    // The rest of the path is checked on the named type, and an unrelated name stays an error.
    expect(codes('entry.resource.select(Patient.nope)', { model: r4Model, inputType: 'Bundle' })).toEqual([
      'unknown-element',
    ])
    expect(codes('Patient.name', { model: r4Model, inputType: 'Observation' })).toEqual(['unknown-element'])
    // A datatype name still never matches JSON input.
    expect(codes('Quantity.value', { model: r4Model, inputType: 'Element' })).toEqual(['datatype-root'])
  })

  it('a datatype name mid-chain still self-matches, like the runtime', () => {
    // After model navigation items carry their model types, so the runtime's
    // type-name match succeeds there — only the raw root input lacks one.
    expect(codes('code.CodeableConcept.text', { model: r4Model, inputType: 'Observation' })).toEqual([])
  })

  it('a DTO column does not flag it, because a projection gives its subject the root type', () => {
    const column = { inputType: 'CodeableConcept', dto: true } as const
    expect(analyzeSite({ ...column, expression: 'CodeableConcept.text' }, options)).toEqual([])
    expect(analyzeSite({ ...column, expression: 'CodeableConcept.nope' }, options).map(d => d.code)).toEqual([
      'unknown-element',
    ])
  })

  it('%context on a datatype input is the same raw value, so it flags too', () => {
    expect(codes('%context.CodeableConcept.text', datatype)).toEqual(['datatype-root'])
  })
})

describe('type narrowing (ofType/as)', () => {
  it('ofType() narrows to the named type so checks resume', () => {
    expect(codes('Patient.deceased.ofType(boolean).not()')).toEqual([])
    expect(codes('Patient.deceased.ofType(dateTime).yearOf()')).toEqual([])
    expect(codes('Patient.deceased.ofType(boolean).nope')).toEqual(['unknown-element'])
  })

  it('narrowing an unknown region resumes checking without claiming a cardinality', () => {
    expect(codes('Patient.children().ofType(HumanName).nope')).toEqual(['unknown-element'])
    // Cardinality after children() is unknown, so no singleton diagnostic either way.
    expect(codes('Patient.children().ofType(HumanName).use.single().length()')).toEqual([])
  })

  it('the as operator and function intersect with the known candidates', () => {
    expect(codes('(Patient.deceased as dateTime).yearOf()')).toEqual([])
    expect(codes('Patient.deceased.as(dateTime).yearOf()')).toEqual([])
    expect(codes('(Patient.deceased as dateTime).nope')).toEqual(['unknown-element'])
  })

  it('an impossible narrowing warns that the result is always empty', () => {
    const diagnostics = analyzeExpression('Patient.name.first().ofType(Quantity)', options)
    expect(diagnostics.map(d => [d.severity, d.code])).toEqual([['warning', 'always-empty']])
    expect(codes('(Patient.birthDate as Quantity)')).toEqual(['always-empty'])
  })
})

describe('toString() input', () => {
  it('reports a focus whose every candidate is a complex type', () => {
    expect(codes('Patient.name.first().toString()')).toEqual(['operand-type'])
    expect(messages('Patient.name.first().toString()')).toEqual([
      'toString() converts primitive values and quantities, found FHIR.HumanName',
    ])
    expect(codes('Patient.toString()')).toEqual(['operand-type'])
  })

  it('accepts primitives, quantities, and types whose subtypes convert', () => {
    expect(codes('Patient.birthDate.toString()')).toEqual([])
    expect(codes("(1 'mg').toString()")).toEqual([])
    expect(codes('onset.ofType(Age).toString()', { model: r4Model, inputType: 'Condition' })).toEqual([])
    expect(codes('effective.toString()', { model: r4Model, inputType: 'Observation' })).toEqual([])
    // Element has the primitive types among its subtypes.
    expect(codes('toString()', { model: r4Model, inputType: 'Element' })).toEqual([])
    expect(codes('Patient.name.first().children().toString()')).toEqual([])
  })

  it('needs a model to call a type complex', () => {
    expect(codes('toString()', { inputType: 'HumanName' })).toEqual([])
  })
})

describe('type guards', () => {
  const periodOrTiming = { model: r4Model, inputType: ['Period', 'Timing'] }
  const period = { model: r4Model, inputType: 'Period' }

  it('checks the right operand of implies and and with the types the test keeps', () => {
    expect(codes('$this is Period implies $this.toString().exists()', periodOrTiming)).toEqual(['operand-type'])
    expect(codes('$this is dateTime implies $this.toString().exists()', periodOrTiming)).toEqual([])
    expect(codes('$this.is(dateTime) and toString().exists()', period)).toEqual([])
    expect(codes('is(Period) implies toString().exists()', periodOrTiming)).toEqual(['operand-type'])
    // A supertype test keeps the candidate.
    expect(codes('$this is Element implies $this.toString().exists()', period)).toEqual(['operand-type'])
  })

  it('checks the right operand of or with the types the test drops', () => {
    expect(codes('$this is Period or $this.toString().exists()', period)).toEqual([])
    expect(codes('$this is Period or $this.toString().exists()', periodOrTiming)).toEqual(['operand-type'])
    expect(codes('$this is Period or $this is Timing or $this.toString().exists()', periodOrTiming)).toEqual([])
  })

  it('combines not(), and, and or in the test', () => {
    expect(codes('($this is Period).not() implies $this.toString().exists()', periodOrTiming)).toEqual(['operand-type'])
    expect(codes('($this is Period).not() implies $this.toString().exists()', period)).toEqual([])
    expect(codes('($this is dateTime or $this is instant) implies $this.toString().exists()', period)).toEqual([])
    expect(codes('($this is Period or $this is Timing) implies $this.toString().exists()', periodOrTiming)).toEqual([
      'operand-type',
    ])
    expect(codes("($this is dateTime and %resource.id = 'x') implies $this.toString().exists()", period)).toEqual([])
    // A false `and` holds when either side is false, so a side that tests nothing about the focus keeps every type.
    expect(codes("($this is Period and %resource.id = 'x') or $this.toString().exists()", periodOrTiming)).toEqual([
      'operand-type',
    ])
    expect(codes('($this is Period and $this is Timing) or $this.toString().exists()', periodOrTiming)).toEqual([
      'operand-type',
    ])
    expect(codes("($this is dateTime or %resource.id = 'x') implies $this.toString().exists()", period)).toEqual([
      'operand-type',
    ])
  })

  it('narrows the iif() branches by the criterion', () => {
    expect(codes('iif($this is dateTime, $this.toString().exists(), true)', period)).toEqual([])
    expect(codes('iif($this is Period, true, $this.toString().exists())', period)).toEqual([])
    expect(codes('iif($this is Period, $this.toString().exists(), true)', period)).toEqual(['operand-type'])
  })

  it('narrows nothing for a test of another value, an unknown type, or xor', () => {
    expect(codes('$this.start is dateTime implies $this.toString().exists()', period)).toEqual(['operand-type'])
    expect(codes('$this is Nope implies $this.toString().exists()', period)).toEqual(['unknown-type', 'operand-type'])
    expect(codes('$this is dateTime xor $this.toString().exists()', period)).toEqual(['operand-type'])
    expect(codes('$this.not() implies $this.toString().exists()', period)).toEqual(['operand-type'])
    expect(codes('$this.is(dateTime).not(true) implies $this.toString().exists()', period)).toContain('operand-type')
  })

  it('narrows the item inside a lambda and leaves an unknown focus alone', () => {
    expect(codes('Patient.name.where($this is HumanName implies $this.toString().exists())')).toEqual(['operand-type'])
    expect(codes('Patient.name.where($this is Period implies $this.toString().exists())')).toEqual([])
    expect(codes('$this is Period implies $this.toString().exists()', { model: r4Model })).toEqual([])
  })

  it('tests a type as the runtime is does, so a FHIR string is not a System String', () => {
    const string = { model: r4Model, inputType: 'string' }
    // The invalid `string + 1` is reported once: its result is unknown, so `> 0` has nothing to check.
    expect(codes('iif($this is String, true, ($this + 1) > 0)', string)).toEqual(['operand-type'])
    expect(codes('$this is System.String or ($this + 1) > 0', string)).toEqual(['operand-type'])
    expect(codes('iif($this is String, ($this + 1) > 0, true)', string)).toEqual([])
    expect(codes('$this is string or ($this + 1) > 0', string)).toEqual([])
  })

  it('narrows a supertype to the tested subtype', () => {
    const bundle = { model: r4Model, inputType: 'Bundle' }
    expect(codes('entry.resource.where($this is Patient implies $this.birthDate.exists())', bundle)).toEqual([])
    expect(codes('entry.resource.where($this is Observation implies $this.birthDate.exists())', bundle)).toEqual([
      'unknown-element',
    ])
  })

  it('keeps $index undefined in a guarded sort() key', () => {
    expect(codes('Patient.name.sort($this is HumanName and $index > 0)')).toEqual(['unknown-variable'])
  })
})

describe('lambda result typing', () => {
  it.each([{}, { signature: { args: ['any' as const] } }])(
    'reads an argument of a custom function on the current item, declared as %j',
    declared => {
      const options = {
        model: r4Model,
        inputType: 'Patient',
        functions: { near: { minArity: 1, maxArity: 1, ...declared } },
      }
      expect(codes('name.near(birthDate)', options)).toEqual([])
      expect(codes('name.near(family)', options)).toEqual(['unknown-element'])
      expect(codes('name.where(given.near(family).exists())', options)).toEqual([])
    }
  )

  it('select() returns the projection type', () => {
    expect(codes('Patient.name.select(given.first()).substring(1)')).toEqual(['singleton-required'])
    expect(codes('Patient.name.first().select(family).substring(1)')).toEqual([])
    expect(codes('Patient.name.select(nope)')).toEqual(['unknown-element'])
  })

  it('iif() returns the union of its branch types', () => {
    expect(codes("iif(Patient.active, 'yes', 'no').length()")).toEqual([])
    expect(codes("iif(Patient.active, 'yes', 'no') + 1")).toEqual(['operand-type'])
    // Mixed-kind branches mute kind checks, exactly like a mixed union.
    expect(codes("iif(Patient.active, 1, 'no') + 1")).toEqual([])
    // A missing else-branch contributes empty, which any operand accepts.
    expect(codes('iif(Patient.active, 1) + 1')).toEqual([])
  })

  it('iif() checks its criterion for cardinality and Boolean-ness', () => {
    expect(codes('iif(Patient.name.given, 1, 2)')).toEqual(['singleton-required'])
    expect(codes("iif('nope', 1, 2)")).toEqual(['operand-type'])
    expect(codes('iif({} | true, 1, 2)')).toEqual([])
  })

  it('coalesce() returns the union of its arguments', () => {
    expect(codes("coalesce(Patient.name.family.first(), 'unknown').length()")).toEqual([])
  })

  it('as() does not match a FHIR primitive to its System twin, as at run time', () => {
    expect(codes('Patient.gender.as(System.String)')).toEqual(['always-empty'])
    expect(codes('(Patient.deceased as System.Boolean).not()')).toEqual(['always-empty'])
    expect(analyzeExpressionDetailed('Patient.active as System.Boolean', options).result.types).toEqual([])
    expect(codes('Patient.gender.ofType(System.String)')).toEqual(['always-empty'])
    // The FHIR type and a System value still match.
    expect(analyzeExpressionDetailed('Patient.gender.as(code)', options).result.types).toEqual(['FHIR.code'])
    expect(analyzeExpressionDetailed('Patient.gender.toString().as(System.String)', options).result.types).toEqual([
      'System.String',
    ])
  })

  it('reads an element that only some focus types have as any subtype of the others may define it', () => {
    const account = { model: r4Model, inputType: 'Account' }
    const subject = '$this.combine(contained).subject'
    const definition = { resourceType: 'ActivityDefinition', subjectCodeableConcept: { text: 'Adults' } }
    const data = { resourceType: 'Account', contained: [definition] }
    for (const expression of [`${subject}.text`, `${subject}.ofType(CodeableConcept).text`]) {
      expect(r4.evaluate(expression, data)).toEqual(['Adults'])
      expect(analyzeExpression(expression, account)).toEqual([])
    }
    expect(analyzeExpressionDetailed(subject, account).result.types).toEqual(['FHIR.Reference', 'FHIR.CodeableConcept'])
    // No resource has these, and only subtypes have the last.
    expect(analyzeExpression(`${subject}.nope`, account).map(d => d.code)).toEqual(['unknown-element'])
    expect(analyzeExpression('contained.subject', account).map(d => d.code)).toEqual(['subtype-element'])
  })

  it('leaves the cardinality unknown when only some types repeat an element', () => {
    // An Observation's `subject` is one Reference, and an Account's a list.
    const observation = { model: r4Model, inputType: 'Observation' }
    const expression = "$this.combine(contained).where(subject.reference.startsWith('Patient/')).id"
    expect(analyzeExpression(expression, observation)).toEqual([])
    const data = { resourceType: 'Observation', id: 'o1', subject: { reference: 'Patient/1' } }
    expect(r4.evaluate(expression, data, { strict: true })).toEqual(['o1'])
    const first = (path: string) => analyzeExpressionDetailed(`$this.combine(contained).first().${path}`, observation)
    expect(first('subject').result.single).toBeUndefined()
    expect(first('status').result.single).toBe(true)
    expect(first('category').result.single).toBe(false)

    // `source` may be the element of an AuditEvent, whose `type` repeats, or a Consent's Reference.
    const consent = { resourceType: 'Consent', sourceReference: { type: 'DocumentReference' } }
    const type = '$this.combine(contained).first().source.type.upper()'
    expect(r4.evaluate(type, consent, { strict: true })).toEqual(['DOCUMENTREFERENCE'])
  })

  it('ofType() and as() select a FHIR primitive by exact type, as at run time', () => {
    const patient = { resourceType: 'Patient', gender: 'male' } as const
    for (const expression of [
      'Patient.gender.ofType(string)',
      'Patient.gender.ofType(FHIR.string)',
      'Patient.gender.as(string)',
      'Patient.gender as string',
    ]) {
      expect(r4.evaluate(expression, patient)).toEqual([])
      expect(codes(expression)).toEqual(['always-empty'])
      expect(analyzeExpressionDetailed(expression, options).result.types).toEqual([])
    }
    const appointment = { model: r4Model, inputType: 'Appointment' }
    expect(analyzeExpression('minutesDuration.ofType(integer)', appointment).map(d => d.code)).toEqual(['always-empty'])
    // `is` matches a subtype, `uri` takes its specializations, and a supertype may hold the named type.
    expect(codes('Patient.gender is string')).toEqual([])
    expect(codes('Patient.photo.url.ofType(uri)')).toEqual([])
    expect(codes('Patient.extension.value.ofType(string)')).toEqual([])
    expect(codes('Patient.descendants().ofType(string)')).toEqual([])
  })

  // Every operand shape against every other, through every arithmetic operator and the unary
  // signs. The evaluator reads each pair of items on its own, so a choice element, a Quantity
  // profile (Age), a path from an untyped root, and a literal each decide their own result.
  // Whatever the evaluator returns, the analyzer must report no error and no always-empty
  // warning, its result types must hold the type of each item, and `ofType()` of an item's type
  // must keep the value.
  describe('arithmetic result types cover what the evaluator builds', () => {
    const literals = ['1', '1.5', '5L', "'x'", '1 day', '10 years', "2 'mg'", '@2020-01-01', '@T10:00:00', '{}']
    const operators = ['+', '-', '*', '/', 'div', 'mod', '<', '>', '<=', '>=']
    const resources = [
      {
        inputType: 'Observation',
        input: {
          resourceType: 'Observation',
          issued: '2020-01-01T10:00:00Z',
          effectiveDateTime: '2020-01-01T09:00:00Z',
          valueQuantity: { value: 185, unit: 'kg', system: 'http://unitsofmeasure.org', code: 'kg' },
          component: [{ valueInteger: 2 }, { valueString: 'abc' }, { valueTime: '10:00:00' }],
        },
        paths: [
          'value',
          'value.ofType(Quantity)',
          'value.ofType(Quantity).value',
          'component[0].value.ofType(integer)',
          'component[1].value.ofType(string)',
          'component[2].value.ofType(time)',
          'issued',
          'effective.ofType(dateTime)',
        ],
      },
      {
        inputType: 'Condition',
        input: {
          resourceType: 'Condition',
          onsetAge: { value: 30, unit: 'a', system: 'http://unitsofmeasure.org', code: 'a' },
          recordedDate: '2020-01-01',
        },
        paths: ['onset', 'onset.ofType(Age)', 'recordedDate'],
      },
      {
        inputType: 'Patient',
        input: {
          resourceType: 'Patient',
          birthDate: '1974-12-25',
          multipleBirthInteger: 2,
          deceasedDateTime: '2020-01-01',
          name: [{ given: ['Peter'], family: 'Chalmers' }],
        },
        paths: ['birthDate', 'multipleBirth', 'deceased', 'name.family.first()'],
      },
    ]
    // Each resource runs once, whichever test asks first.
    const runs = new Map<(typeof resources)[number], { problems: string[]; evaluated: number; seen: Set<string> }>()
    const runMatrix = (resource: (typeof resources)[number]) => {
      const known = runs.get(resource)
      if (known !== undefined) {
        return known
      }
      const { inputType, input, paths } = resource
      const problems: string[] = []
      const seen = new Set<string>()
      let evaluated = 0
      const analyze = (expression: string, typed: boolean) => {
        const { diagnostics, result } = analyzeExpressionDetailed(expression, {
          model: r4Model,
          ...(typed && { inputType }),
        })
        for (const diagnostic of diagnostics) {
          if (diagnostic.severity === 'error' || diagnostic.code === 'always-empty') {
            problems.push(`${expression}: ${diagnostic.code}`)
          }
        }
        return result.types
      }
      const check = (expression: string, typed: boolean) => {
        let items: { type: string }[]
        try {
          items = r4.evaluateTyped(expression, input)
        } catch {
          return
        }
        if (items.length === 0) {
          return
        }
        evaluated += 1
        const types = analyze(expression, typed)
        for (const type of new Set(items.map(item => item.type))) {
          if (types !== undefined && !types.includes(type)) {
            problems.push(`${expression}: ${type} is not in ${types.join(' | ')}`)
          }
          seen.add(type)
          const narrowed = `(${expression}).ofType(${type})`
          analyze(narrowed, typed)
          if (r4.evaluateTyped(narrowed, input).length === 0) {
            problems.push(`${narrowed}: the evaluator keeps no value`)
          }
        }
      }
      // The typed form names the resource, as `Observation.value`; the untyped form leaves the root
      // unknown, as `value`.
      const forms = (path: string) => [[`${inputType}.${path}`, true] as const, [path, false] as const]
      const operands = [...paths.flatMap(forms), ...literals.map(literal => [literal, true] as const)]
      for (const [left, leftTyped] of operands) {
        check(`(-${left})`, leftTyped)
        check(`(+${left})`, leftTyped)
        for (const [right, rightTyped] of operands) {
          for (const operator of operators) {
            check(`(${left} ${operator} ${right})`, leftTyped && rightTyped)
          }
        }
      }
      const run = { problems, evaluated, seen }
      runs.set(resource, run)
      return run
    }

    it.each(resources)('covers what the evaluator builds from $inputType operands', resource => {
      const { problems, evaluated } = runMatrix(resource)
      expect(problems).toEqual([])
      // A matrix that evaluated little would pass without checking much.
      expect(evaluated).toBeGreaterThan(100)
    })

    it('builds every kind of System value the pair rules name', () => {
      const seen = new Set(resources.flatMap(resource => [...runMatrix(resource).seen]))
      expect([...seen].sort()).toEqual(
        expect.arrayContaining([
          'System.Date',
          'System.DateTime',
          'System.Decimal',
          'System.Integer',
          'System.Long',
          'System.Quantity',
          'System.String',
        ])
      )
    })

    // `Age` and `Duration` are Quantities to the evaluator, so they get a Quantity's diagnostics.
    const quantityOperands = [
      'Observation.value.ofType(Quantity)',
      'Condition.onset.ofType(Age)',
      'MedicationRequest.dispenseRequest.expectedSupplyDuration',
    ]
    it.each([
      ['$ div 2', ['operand-type']],
      ['$ mod 2', ['operand-type']],
      ["$ + 'x'", ['operand-type']],
      ['$ = true', ['equality-incompatible']],
      ['$ * 2', []],
      ['$ - 1', []],
      ['$ > 10 years', []],
      ['$ <= 2 days', []],
      ['$.min()', []],
    ])('gives a Quantity profile the diagnostics a Quantity gets: %s', (template, expected) => {
      for (const operand of quantityOperands) {
        const { diagnostics } = analyzeExpressionDetailed(template.replace('$', operand), { model: r4Model })
        expect(
          diagnostics.map(diagnostic => diagnostic.code),
          operand
        ).toEqual(expected)
      }
    })

    it('leaves a result unknown when an operand pair has no type the checker can name', () => {
      const types = (expression: string) => analyzeExpressionDetailed(expression, { model: r4Model }).result.types
      expect(types('Patient.birthDate + 1 day')).toEqual(['System.Date'])
      expect(types('{} + 1')).toEqual([])
      // A choice element of mixed kinds, and an operand of unknown type, may each be a Quantity.
      expect(types('Patient.multipleBirth + 1')).toBeUndefined()
      expect(types('Observation.value / 2')).toBeUndefined()
      expect(types('value / 2')).toBeUndefined()
      // A Quantity profile is a Quantity.
      expect(types('MedicationRequest.dispenseRequest.expectedSupplyDuration / 2')).toEqual(['System.Quantity'])
    })

    it('keeps the FHIR type of a unary plus and makes a unary minus a System number', () => {
      const types = (expression: string) => analyzeExpressionDetailed(expression, { model: r4Model }).result.types
      expect(types('+Patient.multipleBirth.ofType(integer)')).toEqual(['FHIR.integer'])
      expect(types('-Patient.multipleBirth.ofType(integer)')).toEqual(['System.Integer'])
      expect(types("-(2 'mg')")).toEqual(['System.Quantity'])
    })

    it('types either sign on a FHIR Quantity as a System Quantity', () => {
      const types = (expression: string) => analyzeExpressionDetailed(expression, { model: r4Model }).result.types
      for (const sign of ['-', '+']) {
        expect(types(`${sign}Observation.value.ofType(Quantity)`)).toEqual(['System.Quantity'])
        expect(types(`${sign}Condition.onset.ofType(Age)`)).toEqual(['System.Quantity'])
        // A choice element may hold a type that takes no sign.
        expect(types(`${sign}Observation.value`)).toBeUndefined()
      }
    })
  })

  it('narrows a declared System result to a FHIR primitive, which the value it yields may be', () => {
    const functions = {
      statusText: { minArity: 0, maxArity: 0, signature: { result: { types: ['System.String'], single: true } } },
    }
    const declared = { ...options, functions }
    expect(analyzeExpressionDetailed('Patient.statusText().ofType(code)', declared)).toMatchObject({
      diagnostics: [],
      result: { types: ['FHIR.code'] },
    })
    expect(codes('Patient.statusText().ofType(System.String)', declared)).toEqual([])
  })

  it('aggregate() returns the aggregator result or its initializer for empty input', () => {
    expect(codes('Patient.name.aggregate($this.given.first()).length()')).toEqual([])
    expect(codes('Patient.name.aggregate($this.given.first()) + 1')).toEqual(['operand-type'])
    expect(codes('Patient.name.aggregate($this.given.first(), 0) + 1')).toEqual([])
    expect(analyzeExpressionDetailed('Patient.name.aggregate($this.given.first(), 0)', options).result).toEqual({
      types: ['FHIR.string', 'System.Integer'],
      single: true,
      ordered: true,
    })
  })

  it('sort() keys accept a top-level descending minus on any type', () => {
    expect(codes('Patient.name.sort(-family, given.first()).first().use')).toEqual([])
    expect(codes('Patient.name.sort(-nope)')).toEqual(['unknown-element'])
  })

  it('sort() keys take asc and desc and must be single', () => {
    expect(codes('Patient.name.sort(family desc, given.first() asc).first().use')).toEqual([])
    expect(codes('Patient.name.sort(nope desc)')).toEqual(['unknown-element'])
    expect(codes('Patient.name.sort(-family desc)')).toEqual(['operand-type'])
    expect(codes('Patient.name.sort(given)')).toEqual(['singleton-required'])
    expect(codes('Patient.name.sort(given desc)')).toEqual(['singleton-required'])
  })

  it('reports $index inside a sort() key, where the runtime hides it', () => {
    expect(codes('(3 | 1 | 2).sort($index)')).toEqual(['unknown-variable'])
    expect(codes('Patient.name.select(given.sort($index))')).toEqual(['unknown-variable'])
    // A where() inside the key binds its own $index.
    expect(codes('Patient.name.sort(given.where($index = 0).first() desc)')).toEqual([])
    expect(codes('Patient.name.select($index)')).toEqual([])
  })
})

describe('variable tracking', () => {
  it('flags undefined environment variables like the runtime does', () => {
    expect(codes('%nope.value')).toEqual(['unknown-variable'])
  })

  it('resolves built-in variables with their types', () => {
    expect(codes('%resource.name.given')).toEqual([])
    expect(codes('%resource.nope')).toEqual(['unknown-element'])
    expect(codes("%ucum = 'http://unitsofmeasure.org' and %sct.length() > 0 and %loinc.exists()")).toEqual([])
    expect(codes('%`vs-administrative-gender`.length() > 0')).toEqual([])
    expect(codes('%`ext-patient-birthTime`.length() > 0')).toEqual([])
  })

  it('defineVariable() bindings carry the analyzed state of their value', () => {
    expect(codes("Patient.name.first().defineVariable('n').select(%n.family.substring(1))")).toEqual([])
    expect(codes("defineVariable('given', Patient.name.first().given).select(%given.substring(1))")).toEqual([
      'singleton-required',
    ])
    expect(codes("defineVariable('x', name.first()).select(%x.nope)")).toEqual(['unknown-element'])
  })

  it('flags redefinition and overriding environment variables', () => {
    expect(codes("defineVariable('v').defineVariable('v')")).toEqual(['variable-redefined'])
    expect(codes("defineVariable('context', 'oops')")).toEqual(['variable-override'])
  })

  it('scopes variables to their chain, like the runtime', () => {
    // A variable defined in one union operand is not visible in the other.
    expect(codes("(defineVariable('n1').active | %n1)")).toEqual(['unknown-variable'])
    // A variable defined inside a function argument does not leak out.
    expect(codes("select(defineVariable('inner').active).where(%inner)")).toEqual(['unknown-variable'])
    // Dynamic names cannot be tracked: nothing is registered, and undefined-variable
    // errors are muted for the rest of that chain (the dynamic name may have bound one).
    expect(codes('defineVariable(name.family.first()).count() > 0')).toEqual([])
    expect(codes('defineVariable(name.family.first()).select(%whatever)')).toEqual([])
    // The muting is scoped: a sibling operand still gets the error.
    expect(codes('defineVariable(name.family.first()).active | %whatever')).toEqual(['unknown-variable'])
  })
})

describe('several input types and a declared %context', () => {
  const union = { model: r4Model, inputType: ['FHIR.boolean', 'FHIR.Coding'] }

  it('accepts an element of any one input type', () => {
    expect(analyzeExpressionDetailed('display', union)).toMatchObject({
      diagnostics: [],
      result: { types: ['FHIR.string'], single: true },
    })
    expect(messages('family', union)).toEqual(["Element 'family' is not defined on FHIR.boolean | FHIR.Coding"])
    expect(codes('family', { model: r4Model, inputType: ['HumanName', 'HumanName'] })).toEqual([])
  })

  it('types %context apart from the input when it is declared', () => {
    const declared = {
      model: r4Model,
      inputType: ['FHIR.Coding'],
      variables: {
        context: { types: ['FHIR.QuestionnaireResponse.item'], single: true },
        resource: { types: ['FHIR.QuestionnaireResponse'], single: true },
      },
    }
    expect(codes('code | %context.linkId | %resource.authored', declared)).toEqual([])
    expect(codes('%context.lnkId', declared)).toEqual(['unknown-element'])
  })
})

describe('elements of subtypes', () => {
  const bundle = { model: r4Model, inputType: 'Bundle' }

  it('reports an element only a subtype of an abstract type has, apart from unknown ones', () => {
    expect(messages('entry.resource.name', bundle)).toEqual([
      "Element 'name' is not defined on FHIR.Resource, only on subtypes such as FHIR.Account, FHIR.ActivityDefinition, FHIR.CapabilityStatement; select one with ofType()",
    ])
    expect(codes('entry.resource.name', bundle)).toEqual(['subtype-element'])
    expect(codes('entry.resource.nmae', bundle)).toEqual(['unknown-element'])
    expect(codes('entry.resource.ofType(Patient).name', bundle)).toEqual([])
  })

  it('reports an unknown element for a model that does not list subtypes', () => {
    const { subtypesOf: _subtypesOf, ...model } = r4Model
    expect(codes('entry.resource.name', { model, inputType: 'Bundle' })).toEqual(['unknown-element'])
  })
})

describe('warnings and details', () => {
  it('a collection passed where a singleton argument is expected is a warning', () => {
    const diagnostics = analyzeExpression('Patient.name.first().family.startsWith(Patient.name.given)', options)
    expect(diagnostics.map(d => [d.severity, d.code])).toEqual([['warning', 'argument-singleton']])
  })

  it('quantity arithmetic yields quantities', () => {
    expect(codes("(4.0 'g' / 2.0 'm') = 2 'g/m'")).toEqual([])
    expect(codes("(2 'mg' * 3) = 6 'mg'")).toEqual([])
    expect(codes('(4.0 / 2.0) = 2.0')).toEqual([])
  })

  it('reports the element paths an expression touches', () => {
    const { elementDependencies } = analyzeExpressionDetailed('Patient.name.where(use = %v1).given.first()', {
      model: r4Model,
      inputType: 'Patient',
    })
    expect(elementDependencies).toEqual(['Patient.name', 'HumanName.use', 'HumanName.given'])
  })

  it('System.Quantity components are not model-element dependencies', () => {
    expect(analyzeExpressionDetailed("(1 'kg').value + 1", options).elementDependencies).toEqual([])
  })

  it('detailed analysis carries the diagnostics too', () => {
    const details = analyzeExpressionDetailed('Patient.nope', options)
    expect(details.diagnostics.map(d => d.code)).toEqual(['unknown-element'])
    expect(analyzeExpressionDetailed('1 +').diagnostics.map(d => d.code)).toEqual(['syntax'])
    expect(analyzeExpressionDetailed('1 +').elementDependencies).toEqual([])
  })
})

describe('resolve() reference-target typing', () => {
  it('yields the declared target types, so checks resume past resolve()', () => {
    // Patient.generalPractitioner targets Organization | Practitioner | PractitionerRole.
    expect(codes('Patient.generalPractitioner.resolve().name')).toEqual([])
    expect(codes('Patient.generalPractitioner.resolve().nope')).toEqual(['unknown-element'])
    // Observation.subject is single, so the resolved resource is too.
    expect(
      codes('Observation.subject.resolve().id.length() > 0', { model: r4Model, inputType: 'Observation' })
    ).toEqual([])
  })

  it('targets survive the state algebra: selection, filters, projections, unions, indexing', () => {
    expect(codes('Patient.generalPractitioner.first().resolve().nope')).toEqual(['unknown-element'])
    expect(codes('Patient.generalPractitioner[0].resolve().nope')).toEqual(['unknown-element'])
    expect(codes('Patient.generalPractitioner.where(reference.exists()).resolve().nope')).toEqual(['unknown-element'])
    expect(codes('Patient.generalPractitioner.select($this).resolve().nope')).toEqual(['unknown-element'])
    expect(codes('(Patient.generalPractitioner | Patient.managingOrganization).resolve().nope')).toEqual([
      'unknown-element',
    ])
    expect(codes('Patient.generalPractitioner.union(Patient.managingOrganization).resolve().nope')).toEqual([
      'unknown-element',
    ])
    expect(codes('iif(true, Patient.generalPractitioner, Patient.managingOrganization).resolve().nope')).toEqual([
      'unknown-element',
    ])
    // A union with a non-reference side has no common target set: muted, not wrong.
    expect(codes('(Patient.generalPractitioner | Patient.name).resolve().anything')).toEqual([])
  })

  it('an unconstrained or non-reference input stays an unknown region', () => {
    // Reference.reference is a plain string; resolve() on strings is unconstrained.
    expect(codes('Patient.generalPractitioner.reference.resolve().anything')).toEqual([])
    // Bundle.entry.resource is any resource: no targets, still muted.
    expect(codes('Bundle.entry.resource.resolve().anything', { model: r4Model, inputType: 'Bundle' })).toEqual([])
  })
})

describe('analyzeSite', () => {
  const options = { model: r4Model }

  it('analyzes an ordinary site as written', () => {
    expect(analyzeSite({ expression: 'Patient.namee' }, options).map(d => d.code)).toEqual(['unknown-element'])
    expect(analyzeSite({ expression: 'Patient.name' }, options)).toEqual([])
  })

  it('analyzes an ordinary site against the root it declares', () => {
    // fhirpath("…", 'MedicationRequest'): a relative expression becomes checkable.
    const rooted = { expression: "(statuss in ('draft')).not()", inputType: 'MedicationRequest' }
    expect(analyzeSite(rooted, options).map(d => d.code)).toEqual(['unknown-element'])
    expect(analyzeSite({ ...rooted, expression: "(status in ('draft')).not()" }, options)).toEqual([])
    // Declaring where an expression runs says nothing about the data bound to it,
    // so engine env is left alone.
    expect(
      analyzeSite({ expression: 'code.coding.exists(system = %loinc)', inputType: 'Observation' }, options)
    ).toEqual([])
    // Without the root, the same expression is muted rather than mis-checked.
    expect(analyzeSite({ expression: "(statuss in ('draft')).not()" }, options)).toEqual([])
  })

  it('reports unknown variables when a caller supplied the complete variable context', () => {
    const site = { expression: '%known = %misspelled', inputType: 'Patient' }
    expect(analyzeSite(site, { ...options, variables: { known: {} } }).map(d => d.code)).toEqual(['unknown-variable'])
  })

  it('merges inline site variables with the caller-supplied ones', () => {
    expect(
      analyzeSite(
        { expression: '%inline = %loaded', variables: { inline: {} } },
        { ...options, variables: { loaded: {} } }
      )
    ).toEqual([])
    // Inline site variables are not a complete engine context: with a declared
    // root and no loaded engine variables, an unknown name stays inconclusive.
    expect(
      analyzeSite(
        { expression: '%inline = %possibleEngineDefault', inputType: 'Patient', variables: { inline: {} } },
        options
      )
    ).toEqual([])
  })

  it('preserves engine-default var order when per-call vars replace a declaration', () => {
    const sourceVariables = {
      values: ['a'],
      declarations: { a: { types: ['Patient'], single: true } },
    }
    const sourceOptions = { ...options, [SOURCE_VARIABLE_DEFAULTS]: sourceVariables }
    const site = {
      expression: '%a.status',
      variablePlan: {
        values: ['b', 'a'],
        declarations: { a: { types: ['Observation'], single: true } },
        inheritsDeclarations: false,
        before: 'b',
      },
    }

    // Overriding a default value does not move its insertion position. Runtime
    // therefore evaluates a before b, using the per-call varTypes declaration.
    expect(analyzeSite(site, sourceOptions)).toEqual([])
    const inherited = {
      ...site,
      variablePlan: { ...site.variablePlan, inheritsDeclarations: true, declarations: {} },
    }
    expect(analyzeSite(inherited, sourceOptions).map(diagnostic => diagnostic.code)).toEqual(['unknown-element'])
  })

  it('treats unresolved variables at an open-scope site as unchecked, not unknown', () => {
    const site = { expression: '%known = %maybe', openVariables: true as const }
    // Without reportUnchecked (the ESLint rule) the gap stays quiet.
    expect(analyzeSite(site, { ...options, variables: { known: {} } })).toEqual([])
    const warned = analyzeSite(site, { ...options, variables: { known: {} }, reportUnchecked: true })
    expect(warned.map(d => [d.severity, d.code])).toEqual([['warning', 'unchecked-variable']])
    expect(warned[0]?.message).toContain('%maybe')
  })

  it('can report navigation hidden behind an explicitly untyped variable', () => {
    expect(
      analyzeExpression('%plans.activityz.detail', {
        model: r4Model,
        variables: { plans: {} },
        reportUnchecked: true,
      }).map(diagnostic => diagnostic.code)
    ).toEqual(['unchecked-navigation'])
    // Off by default: consumers that do not opt in keep getting no warnings.
    expect(analyzeExpression('%plans.activityz.detail', { model: r4Model, variables: { plans: {} } })).toEqual([])
  })

  it.each([
    ['%items.first().name', 'name'],
    ['%items[0].name', 'name'],
    ['%items.sort().name', 'name'],
    ['%items.select(name)', 'name'],
    ['%items.where(name.exists())', 'name'],
    ['%items.all($this.name.exists())', 'name'],
    ['(%patients | %items).name', 'name'],
    ['iif(%patients.exists(), %patients, %items).name', 'name'],
    ["defineVariable('one', %items.first()).select(%one.name)", 'name'],
    // The path is empty when the items are of another type.
    ['%items.where(Patient.name.exists())', 'Patient'],
    ['($this | %items).Patient.name', 'Patient'],
  ])('reports navigation from the items of an untyped variable in %s', (expression, name) => {
    const variables = { items: {}, patients: { types: ['Patient'] } }
    const found = analyzeExpression(expression, { model: r4Model, variables, reportUnchecked: true })
    expect(found.map(diagnostic => [diagnostic.code, diagnostic.name])).toEqual([['unchecked-navigation', name]])
    expect(found[0]?.message).toContain('%items')
  })

  it.each(['%items.first().ofType(Patient).name', '%items.where($this is Patient).count()', '%patients.first().name'])(
    'does not report %s, which navigates from no untyped item',
    expression => {
      const variables = { items: {}, patients: { types: ['Patient'] } }
      expect(analyzeExpression(expression, { model: r4Model, variables, reportUnchecked: true })).toEqual([])
    }
  )

  it('can report navigation from an input of unknown type', () => {
    const warned = analyzeExpression('clinicalStatuz.coding.exists() and $this.subject.exists()', {
      model: r4Model,
      reportUnchecked: true,
    })
    expect(warned.map(diagnostic => [diagnostic.severity, diagnostic.code, diagnostic.name])).toEqual([
      ['warning', 'unchecked-navigation', 'clinicalStatuz'],
      ['warning', 'unchecked-navigation', 'subject'],
    ])
    // A type-name root or a declared input type makes the path checkable.
    expect(analyzeExpression('Condition.clinicalStatus', { model: r4Model, reportUnchecked: true })).toEqual([])
    expect(analyzeExpression('where(Condition.code.exists())', { model: r4Model, reportUnchecked: true })).toEqual([])
    expect(
      analyzeExpression('clinicalStatus', { model: r4Model, inputType: 'Condition', reportUnchecked: true })
    ).toEqual([])
    expect(analyzeExpression('clinicalStatuz', { model: r4Model })).toEqual([])
  })

  it.each([
    'first().subject',
    '$this[0].subject',
    'where(subject.exists())',
    'select($this).subject',
    '(%context | %patients).subject',
    "defineVariable('one', first()).select(%one.subject)",
  ])('reports navigation from the items of an untyped input in %s', expression => {
    const options = { model: r4Model, variables: { patients: { types: ['Patient'] } }, reportUnchecked: true }
    const codes = (inputType?: string) =>
      analyzeExpression(expression, { ...options, ...(inputType !== undefined && { inputType }) }).map(diagnostic => [
        diagnostic.code,
        diagnostic.name,
      ])
    expect(codes()).toEqual([['unchecked-navigation', 'subject']])
    expect(codes('Condition')).toEqual([])
  })

  it('says that the type of an untyped input matters wherever it changes the report of a function or an operator', () => {
    const report = (expression: string, inputType?: string): string =>
      analyzeSite(
        { expression, ...(inputType !== undefined && { inputType, inputFromArgument: true as const }) },
        { model: r4Model }
      )
        .map(({ code, span }) => `${code}@${span.start}`)
        .join()
    const calls = Object.entries(FUNCTION_SIGNATURES).flatMap(([name, { args }]) =>
      (args?.[0] === 'type-name' ? ['Observation'] : ['', "'a'", '1']).map(argument => `${name}(${argument})`)
    )
    const operations = Object.keys(OPERATOR_RESULT_RULES).flatMap(operator => [
      `$this ${operator} 1`,
      `1 ${operator} $this`,
    ])
    const changed = [...calls, ...operations].filter(expression => report(expression) !== report(expression, 'Patient'))
    expect(changed).toEqual(expect.arrayContaining(['toString()', 'ofType(Observation)', '$this > 1']))
    expect(changed.filter(expression => !usesUntypedInput(expression, r4Model))).toEqual([])
  })

  it.each([
    'first().toString()',
    'iif(Patient.active, %context & 1)',
    // A host function may declare the input it takes.
    'summary()',
    'Patient.name.near(first() > 1)',
  ])('says that the type of an untyped input may matter to %s', expression => {
    expect(usesUntypedInput(expression, r4Model)).toBe(true)
  })

  it.each([
    'Patient.birthDate <= today()',
    "iif(Patient.active, 'yes', 'no')",
    'exists() and count() = 1',
    'Patient.summary()',
    '%limit > 1',
    'toString(',
  ])('says that the type of an untyped input does not matter to %s', expression => {
    expect(usesUntypedInput(expression, r4Model)).toBe(false)
  })

  it('analyzes a DTO column against its fhirType', () => {
    expect(
      analyzeSite({ expression: 'clinicalStatus.coding.first().code', inputType: 'Condition', dto: true }, options)
    ).toEqual([])
    expect(
      analyzeSite({ expression: 'clinicalStatus.codingg.first()', inputType: 'Condition', dto: true }, options).map(
        d => d.code
      )
    ).toEqual(['unknown-element'])
  })

  it('leaves a DTO column vars and functions unjudged', () => {
    // %badge is declared by the DTO, a base class, or the projecting call, and
    // displayText() by whichever DTO the engine registers — neither is visible here.
    expect(analyzeSite({ expression: '%badge.label', inputType: 'DiagnosticReport', dto: true }, options)).toEqual([])
    expect(analyzeSite({ expression: 'code.displayText()', inputType: 'Condition', dto: true }, options)).toEqual([])
    expect(analyzeSite({ expression: 'name.near(birthDate)', inputType: 'Patient', dto: true }, options)).toEqual([])
    // The same expressions outside a DTO site keep their findings.
    expect(analyzeSite({ expression: '%badge.label' }, options).map(d => d.code)).toEqual(['unknown-variable'])
  })

  it('does not type a DTO column var from the options, because the class may bind the name', () => {
    const variables = { badge: { types: ['System.Integer'], single: true } }
    const codes = (site: { expression: string; dto?: true }) =>
      analyzeSite({ ...site, inputType: 'Patient' }, { ...options, variables, reportUnchecked: true }).map(d => d.code)
    expect(codes({ expression: '%badge.upper()' })).toEqual(['operand-type'])
    expect(codes({ expression: '%badge.upper()', dto: true })).toEqual([])
    // Another engine of the run may bind the name.
    expect(codes({ expression: "defineVariable('badge', 1)", dto: true })).toEqual([])
    // Every row binds these over any other value.
    expect(codes({ expression: '%rowIndex.upper()', dto: true })).toEqual(['operand-type'])
  })

  it('does not judge the context names and constants in a DTO column, which the class may bind', () => {
    // As the CLI does, which also reports a path it cannot check.
    const codes = (inputType: string, expression: string, dto?: true) =>
      analyzeSite({ inputType, expression, ...(dto && { dto }) }, { ...options, reportUnchecked: true }).map(
        d => d.code
      )
    for (const inputType of ['Patient', 'Patient.contact', 'HumanName', 'string']) {
      // `callerEnv` may declare another resource, and `env` any value.
      for (const expression of [
        '%resource.nope',
        '%rootResource.nope',
        '%context.nope',
        '%loinc + 1',
        '%`ext-a`.nope',
      ]) {
        expect(codes(inputType, expression, true)).toEqual([])
      }
    }
    expect(codes('Patient', '%resource.nope')).toEqual(['unknown-element'])
    expect(codes('Patient', '%loinc + 1')).toEqual(['operand-type'])
  })

  it('resolves calls into the columns the site file declares', () => {
    const functions = {
      displayText: { minArity: 0, maxArity: 0, signature: { result: { types: ['string'], single: true } } },
    }
    const site = { inputType: 'Observation', dto: true as const, functions }
    // The call resolves, and its declared result type carries downstream.
    expect(analyzeSite({ ...site, expression: 'code.displayText()' }, options)).toEqual([])
    expect(analyzeSite({ ...site, expression: 'code.displayText().length()' }, options)).toEqual([])
    expect(analyzeSite({ ...site, expression: 'code.displayText() + 1' }, options).map(d => d.code)).toEqual([
      'operand-type',
    ])
    // A near-miss of a declared column is a typo worth reporting…
    expect(analyzeSite({ ...site, expression: 'code.displayTxt()' }, options).map(d => d.message)).toEqual([
      "Unrecognized function 'displayTxt' — did you mean 'displayText'?",
    ])
    // …while an unrelated unresolved name is most likely a DTO in another module.
    expect(analyzeSite({ ...site, expression: 'code.reportBadge()' }, options)).toEqual([])
    // An ordinary site sees the file's columns too, so a valid call is not a finding.
    expect(analyzeSite({ expression: 'Observation.code.displayText()', functions }, options)).toEqual([])
  })

  it('reports only syntax findings for a DTO column with no known root', () => {
    expect(analyzeSite({ expression: 'code.coding.first().display', dto: true }, options)).toEqual([])
    expect(analyzeSite({ expression: 'code.text', dto: true }, options)).toEqual([])
    expect(analyzeSite({ expression: 'code.text(', dto: true }, options).map(d => d.code)).toEqual(['syntax'])
  })

  it('reads a lowercase root name as an element, as the runtime does', () => {
    // `code` and `id` also name FHIR primitive types, but only an uppercase
    // identifier names a type at runtime.
    expect(analyzeSite({ expression: 'code.coding.first().display' }, options)).toEqual([])
    expect(analyzeSite({ expression: 'id.length() > 0' }, options)).toEqual([])
    expect(analyzeSite({ expression: 'Observation.code.codingg' }, options).map(d => d.code)).toEqual([
      'unknown-element',
    ])
  })

  it('reads the rest of a path from a resource root that is not the input', () => {
    // At runtime the path is empty. The rest of it still reads the named
    // resource, as type-level inference does, so its result and typos agree.
    const status = analyzeExpressionDetailed('Encounter.status', { model: r4Model, inputType: 'Patient' })
    expect(status.diagnostics.map(d => [d.code, d.name])).toEqual([['unknown-element', 'Encounter']])
    expect(status.result.types).toEqual(['FHIR.code'])
    expect(
      analyzeExpression('Encounter.statuz', { model: r4Model, inputType: 'Patient' }).map(d => [d.code, d.name])
    ).toEqual([
      ['unknown-element', 'Encounter'],
      ['unknown-element', 'statuz'],
    ])
  })

  it('checks a site typed by its input argument like an unrooted call', () => {
    const site = { expression: 'code.codingg.where(system = %nope)', inputFromArgument: true as const }
    // The call runs the expression, so its variables are still checked.
    expect(analyzeSite({ ...site, inputType: 'Observation' }, options).map(d => d.code)).toEqual([
      'unknown-element',
      'unknown-variable',
    ])
    // A declared root runs elsewhere, so its variables are not judged here.
    expect(analyzeSite({ expression: site.expression, inputType: 'Observation' }, options).map(d => d.code)).toEqual([
      'unknown-element',
    ])
    // A resourceType the model does not know is not a FHIR resource.
    expect(analyzeSite({ ...site, expression: 'payload', inputType: 'MyThing' }, options)).toEqual([])
  })
})

describe('instance selectors', () => {
  it('reports literal values that break the FHIR primitive pattern', () => {
    expect(messages('unsignedInt { value: -1 }')).toEqual([
      "Element 'value' of unsignedInt does not match the unsignedInt pattern [0]|([1-9][0-9]*)",
    ])
    expect(codes("Coding { code: ' final' }")).toEqual(['invalid-value'])
    expect(
      codes("Observation { effective: @2020-01-01T10:00, status: 'final', code: CodeableConcept { text: 'bp' } }")
    ).toEqual(['invalid-value'])
    expect(
      codes("Observation { effective: @2020-01-01T10:00:00Z, status: 'final', code: CodeableConcept { text: 'bp' } }")
    ).toEqual([])
    // A time needs seconds; booleans, signed numbers, and decimals have patterns too.
    expect(codes("Observation { value: @T10:00, status: 'final', code: CodeableConcept { text: 'bp' } }")).toEqual([
      'invalid-value',
    ])
    expect(codes("Observation { value: @T10:00:00, status: 'final', code: CodeableConcept { text: 'bp' } }")).toEqual(
      []
    )
    expect(codes('Patient { active: true }')).toEqual([])
    expect(codes('integer { value: -5 }')).toEqual([])
    expect(codes('decimal { value: -1.50 }')).toEqual([])
    // A navigated value is checked when the runtime writes it.
    expect(codes('Coding { code: gender }')).toEqual([])
  })

  it.each([
    ["Coding { system: 'http://loinc.org', code: '8480-6' }"],
    ['Period {:}'],
    ['Patient.select(Coding { system: %resource.id, code: gender })'],
    ["Identifier { type: CodeableConcept { coding: Coding { code: 'MR' } }, period: Period { start: @2001-05-06 } }"],
    ["CodeableConcept { coding: Coding { code: 'a' } | Coding { code: 'b' } }"],
    ["Observation { value: 5 'mg', status: 'final', code: CodeableConcept { text: 'bp' } }"],
    ["Extension { url: 'u', value: name.first() }"],
    ["Quantity { value: 2, unit: 'mg' }"],
    ["code { value: 'final' }"],
    ['HumanName { given: name.given }'],
  ])('accepts %s', expression => {
    expect(analyzeExpression(expression, options)).toEqual([])
  })

  it('warns for a required element the selector leaves out', () => {
    expect(analyzeExpression("Observation { status: 'final' }", options)).toEqual([
      {
        severity: 'warning',
        code: 'missing-element',
        name: 'code',
        message: "Observation requires element 'code', which the instance selector leaves out",
        span: { start: 0, end: 11, line: 1, column: 1 },
      },
    ])
    expect(codes('Observation {:}')).toEqual(['missing-element', 'missing-element'])
    expect(codes("Extension { value: 'x' }")).toEqual(['missing-element'])
    // A listed element counts even when its value may be empty at runtime.
    expect(codes("Extension { url: name.given.first(), value: 'x' }")).toEqual([])
    // A required choice element is listed by its stem.
    expect(codes("MedicationRequest { status: 'active', intent: 'order', subject: Reference {:} }")).toEqual([
      'missing-element',
    ])
  })

  it('builds backbone elements with BackboneElement { ... }', () => {
    const component = "Observation { status: 'final', code: CodeableConcept {:}, component: BackboneElement { %s } }"
    expect(codes(component.replace('%s', "code: CodeableConcept { text: 'x' }, value: 120 'mm[Hg]'"))).toEqual([])
    expect(
      analyzeExpressionDetailed(
        component.replace('%s', "code: CodeableConcept { text: 'x' }").concat('.component'),
        options
      ).result.types
    ).toEqual(['FHIR.Observation.component'])
    expect(messages(component.replace('%s', "notAField: 'x'"))).toEqual([
      "Element 'notAField' is not defined on FHIR.Observation.component",
      "Observation.component requires element 'code', which the instance selector leaves out",
    ])
    expect(codes(component.replace('%s', "code: 'x'"))).toEqual(['operand-type'])
    // Nested backbone elements, including one typed by a content reference.
    expect(
      codes(
        "Questionnaire { status: 'draft', item: BackboneElement { linkId: 'a', type: 'group', item: FHIR.BackboneElement { linkId: 'b', type: 'display' } } }"
      )
    ).toEqual([])
    expect(
      codes("Questionnaire { status: 'draft', item: BackboneElement { linkId: 'a', type: 'group', text: 1 } }")
    ).toEqual(['operand-type'])
    // Elsewhere BackboneElement is the abstract type.
    expect(codes("BackboneElement { linkId: 'a' }")).toEqual(['unknown-element'])
    expect(
      codes(
        "Observation { status: 'final', code: CodeableConcept {:}, component: (BackboneElement { code: CodeableConcept {:} }).first() }"
      )
    ).toEqual(['unknown-element', 'operand-type'])
  })

  it('types the result as one value of the named type', () => {
    expect(analyzeExpressionDetailed("FHIR.Coding { code: 'a' }", options).result).toEqual({
      types: ['FHIR.Coding'],
      single: true,
      ordered: true,
    })
    expect(analyzeExpressionDetailed("Coding { code: 'a' }.code", options).result.types).toEqual(['FHIR.code'])
    expect(analyzeExpressionDetailed('name.select(HumanName {:})', options).result).toMatchObject({
      types: ['FHIR.HumanName'],
      single: false,
    })
  })

  it.each([
    ['Foo { a: 1 }', 'unknown-type', "Unknown type 'Foo'"],
    [
      "System.String { value: 'x' }",
      'unknown-type',
      "An instance selector builds a model type, but 'System.String' is a System type",
    ],
    ["name.Coding { code: 'a' }", 'unknown-type', "Unknown type 'name.Coding'"],
    ["Coding { cod: 'a' }", 'unknown-element', "Element 'cod' is not defined on FHIR.Coding — did you mean 'code'?"],
    ['Coding { code: 1 }', 'operand-type', "Element 'code' of FHIR.Coding expects code, found System.Integer"],
    [
      'Coding { code: name.given }',
      'singleton-required',
      "Element 'code' of FHIR.Coding takes one item — narrow it to one item with first(), last(), or single()",
    ],
  ])('reports %s', (expression, code, message) => {
    expect(analyzeExpression(expression, options).map(d => [d.code, d.message])).toEqual([[code, message]])
  })

  it('still analyzes the values of an unknown type or element', () => {
    expect(codes('Foo { a: name.givenn }')).toEqual(['unknown-type', 'unknown-element'])
    expect(codes('Coding { cod: name.givenn }')).toEqual(['unknown-element', 'unknown-element'])
  })

  it('without a model, checks only that the type is not a System type', () => {
    expect(analyzeExpression("Coding { anything: 'x' }", {})).toEqual([])
    expect(analyzeExpressionDetailed("Coding { anything: 'x' }", {}).result).toEqual({
      types: undefined,
      single: true,
      ordered: true,
    })
    expect(analyzeExpression('System.Integer { value: 1 }', {}).map(d => d.code)).toEqual(['unknown-type'])
  })
})
