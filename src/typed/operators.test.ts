import { describe, expectTypeOf, it } from 'vitest'

import type { HumanName, Quantity, SystemQuantity } from '../r4/generated/type-maps.ts'
import type { FhirpathResult, FhirpathResultIn } from './infer.ts'

describe('type-level literals', () => {
  it('infers every runtime literal shape', () => {
    expectTypeOf<FhirpathResult<'{}'>>().toEqualTypeOf<never[]>()
    expectTypeOf<FhirpathResult<'true'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'7'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'7L'>>().toEqualTypeOf<bigint[]>()
    expectTypeOf<FhirpathResult<'7.3'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<"'FHIRPath'">>().toEqualTypeOf<'FHIRPath'[]>()
    expectTypeOf<FhirpathResult<'@2019-01-01'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'@2019-01-01T12:30:00Z'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'@T12:30:00'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"2 'mg'">>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'2 days'>>().toEqualTypeOf<SystemQuantity[]>()
  })

  it('handles escaped strings and delimited identifiers without losing token boundaries', () => {
    expectTypeOf<FhirpathResult<"'it\\'s'">>().toEqualTypeOf<"it's"[]>()
    // A new value is a string, not the left operand's text: arithmetic and
    // string functions rebuild the state, and only subset-preserving paths keep it.
    expectTypeOf<FhirpathResult<"'a' + 'b'">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"'a' & 'b'">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResultIn<"'Dr. ' + name.family.first()", 'Patient'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"('a' | 'b').select($this + '!')">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"('a' | 'b').select($this.upper())">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"('a' | 'b').where($this = 'a').first()">>().toEqualTypeOf<('a' | 'b')[]>()
    // An empty operand contributes nothing, whichever union form it meets.
    expectTypeOf<FhirpathResult<"'a' | {}">>().toEqualTypeOf<'a'[]>()
    expectTypeOf<FhirpathResult<"iif(true, 'a')">>().toEqualTypeOf<'a'[]>()
    expectTypeOf<FhirpathResult<"'a'.combine({})">>().toEqualTypeOf<'a'[]>()
    // A unicode escape is a string the type level cannot spell, so no literal survives.
    expectTypeOf<FhirpathResult<"'caf\\u00e9'">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"'caf\\u00e9' | 'tea'">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'Patient.`name`'>>().toEqualTypeOf<HumanName[]>()
    // A backslash that starts no escape is dropped, as the lexer drops it.
    expectTypeOf<FhirpathResult<"'\\p\\3'">>().toEqualTypeOf<'p3'[]>()
    expectTypeOf<FhirpathResult<"'\\\\p'">>().toEqualTypeOf<'\\p'[]>()
    // A short unicode escape and a closing escaped quote stay unknown.
    expectTypeOf<FhirpathResult<"'\\u005'">>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<"'\\'">>().toEqualTypeOf<unknown[]>()
  })

  it('leaves an integer literal that may leave the 32-bit range unknown', () => {
    // The runtime reads 2147483648 as a Long (bigint) and -2147483648 as an Integer.
    expectTypeOf<FhirpathResult<'2147483647'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'2147483648'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'-2147483648'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'999999999'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'-999999999'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'2147483648.5'>>().toEqualTypeOf<number[]>()
  })

  it('degrades invalid or incomplete literal syntax', () => {
    expectTypeOf<FhirpathResult<'2 items'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'@T14:30Z'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<"'unterminated">>().toEqualTypeOf<unknown[]>()
  })
})

describe('type-level operators', () => {
  it('infers unary and arithmetic results', () => {
    expectTypeOf<FhirpathResult<'+7'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'-7L'>>().toEqualTypeOf<bigint[]>()
    expectTypeOf<FhirpathResult<'2 * 4'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'5 / 2'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'5 div 2'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'5 mod 2'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'2 + 3'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'5 - 3'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<"2 'mg' * 3">>().toEqualTypeOf<SystemQuantity[]>()
    // A number meets a Quantity as a Quantity in `+` and `-` too, on either side.
    expectTypeOf<FhirpathResult<"2 'mg' + 3">>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<"3 - 2 'mg'">>().toEqualTypeOf<SystemQuantity[]>()
  })

  it('types an arithmetic result as the System value the evaluator builds', () => {
    // The result is a System value, so `as()` and `ofType()` on it match the System type
    // and not the FHIR type of the operand it came from.
    expectTypeOf<FhirpathResult<'Patient.birthDate + 1 day'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'(Patient.birthDate + 1 day).as(Date)'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'(1 day + Patient.birthDate).as(Date)'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<"(Patient.name.family.first() + 'x').ofType(String)">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'(1 + 1.5).as(Decimal)'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'(1 + 1.5).as(Integer)'>>().toEqualTypeOf<unknown[]>()
    // A FHIR integer element plus an Integer is a System.Integer, which `ofType(Integer)` keeps.
    expectTypeOf<FhirpathResult<'(Patient.multipleBirth.ofType(integer) + 1).ofType(Integer)'>>().toEqualTypeOf<
      number[]
    >()
  })

  it('leaves an element unknown when a contained resource may define it differently', () => {
    expectTypeOf<FhirpathResult<'(Account | Account.contained).subject'>>().toEqualTypeOf<unknown[]>()
    // A `string` in a choice has subtypes too, but none has elements of its own.
    expectTypeOf<FhirpathResult<'Observation.value.unit'>>().toEqualTypeOf<string[]>()
    // Every resource has an `id`, and Patient and Practitioner have no subtypes.
    expectTypeOf<FhirpathResult<'(Account | Account.contained).id'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'(Patient | Practitioner).name.family'>>().toEqualTypeOf<string[]>()
  })

  it('selects a FHIR primitive by exact type in ofType() and as, as the analyzer does', () => {
    // `gender` is a `code`, so nothing is left.
    expectTypeOf<FhirpathResult<'Patient.gender.ofType(string)'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'(Patient.gender).ofType(FHIR.string)'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'Patient.gender as string'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'Appointment.minutesDuration.ofType(integer)'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'Patient.gender.ofType(code)'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'Patient.name.family.ofType(string)'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'Patient.photo.url.ofType(uri)'>>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'Patient.extension.value.ofType(string)'>>().toEqualTypeOf<string[]>()
  })

  it('types each operand pair as the analyzer does: a Quantity profile, a Long, a date, and an empty operand', () => {
    expectTypeOf<FhirpathResult<'Condition.onset.ofType(Age) * 2'>>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'MedicationRequest.dispenseRequest.expectedSupplyDuration / 2'>>().toEqualTypeOf<
      SystemQuantity[]
    >()
    expectTypeOf<FhirpathResult<'5L + 1'>>().toEqualTypeOf<bigint[]>()
    expectTypeOf<FhirpathResult<'5L + 1.5'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<"2 'mg' + Patient.birthDate">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'{} + 1'>>().toEqualTypeOf<never[]>()
    expectTypeOf<FhirpathResult<'{} / 1 day'>>().toEqualTypeOf<never[]>()
  })

  it('reads a Quantity profile as a Quantity in the number-or-Quantity functions, and a unary sign as the analyzer does', () => {
    expectTypeOf<FhirpathResult<'Condition.onset.ofType(Age).round()'>>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'Observation.value.ofType(Quantity).round()'>>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'(1.5).round()'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<"-(2 'mg')">>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'-Patient.multipleBirth.ofType(integer)'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'-Condition.onset.ofType(Age)'>>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'-Observation.value.ofType(Quantity)'>>().toEqualTypeOf<SystemQuantity[]>()
    expectTypeOf<FhirpathResult<'+Observation.value.ofType(Quantity)'>>().toEqualTypeOf<SystemQuantity[]>()
    // A choice element may hold a type that takes no sign.
    expectTypeOf<FhirpathResult<'-Observation.value'>>().toEqualTypeOf<unknown[]>()
    // A sign over a number or a Quantity is decided member by member, as the analyzer's `signedTypes` does.
    expectTypeOf<FhirpathResult<'-Observation.value.round()'>>().toEqualTypeOf<(number | SystemQuantity)[]>()
    expectTypeOf<FhirpathResult<"-iif(true, 1, 2 'mg')">>().toEqualTypeOf<(number | SystemQuantity)[]>()
    expectTypeOf<FhirpathResult<"-(2 'mg' | Observation.value.ofType(Quantity))">>().toEqualTypeOf<SystemQuantity[]>()
    // An empty input has no kind to read, so the analyzer names both a number and a Quantity.
    expectTypeOf<FhirpathResult<'{}.round()'>>().toEqualTypeOf<(number | SystemQuantity)[]>()
    expectTypeOf<FhirpathResult<'({} + 1).round()'>>().toEqualTypeOf<(number | SystemQuantity)[]>()
  })

  it('leaves an arithmetic result unknown when a pair of operand types has no result the analyzer names', () => {
    // A choice element of mixed kinds may hold a Quantity or a date for one item and a boolean for another.
    expectTypeOf<FhirpathResult<'Patient.multipleBirth + 1'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'1 + Patient.multipleBirth'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'1 day + Patient.deceased'>>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<'Observation.value / 2'>>().toEqualTypeOf<unknown[]>()
    // `+` and `-` are the only operators a date and a Quantity share.
    expectTypeOf<FhirpathResult<"Patient.birthDate * 2 'd'">>().toEqualTypeOf<unknown[]>()
    expectTypeOf<FhirpathResult<"2 'd' - Patient.birthDate">>().toEqualTypeOf<unknown[]>()
  })

  it('infers string, collection, comparison, equality, membership, and Boolean results', () => {
    expectTypeOf<FhirpathResult<"'a' & 'b'">>().toEqualTypeOf<string[]>()
    expectTypeOf<FhirpathResult<'1 | true'>>().toEqualTypeOf<(number | boolean)[]>()
    expectTypeOf<FhirpathResult<'1 < 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 > 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 <= 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 >= 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 = 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 != 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 ~ 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 !~ 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 in (1 | 2)'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'(1 | 2) contains 1'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true and false'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true xor false'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true or false'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true implies false'>>().toEqualTypeOf<boolean[]>()
  })

  it('infers type tests and compatible narrowing', () => {
    expectTypeOf<FhirpathResult<'5L is Long'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'Observation.value as Quantity'>>().toEqualTypeOf<Quantity[]>()
    expectTypeOf<FhirpathResult<'Patient as Observation'>>().toEqualTypeOf<unknown[]>()
  })

  it('applies every adjacent precedence boundary', () => {
    expectTypeOf<FhirpathResult<'-Patient.name.count()'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'-Patient.name[0].given.count()'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'-1 * 2'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'1 + 2 * 3'>>().toEqualTypeOf<number[]>()
    expectTypeOf<FhirpathResult<'1 + 2 is Integer'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 | 2 is Integer'>>().toEqualTypeOf<(number | boolean)[]>()
    expectTypeOf<FhirpathResult<'1 < 2 | 3'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true = 1 < 2'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 in {} = false'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'1 in {} and true'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true or false and false'>>().toEqualTypeOf<boolean[]>()
    expectTypeOf<FhirpathResult<'true implies false or true'>>().toEqualTypeOf<boolean[]>()
  })
})
