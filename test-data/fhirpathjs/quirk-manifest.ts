/**
 * Exact corpus cases this engine does not run, grouped by family.
 * `QUIRK_FAMILIES` are intentional divergences: every entry names the
 * fhirpath.js/fhirpath-py behavior we do not inherit and the evidence for our
 * reading. `MODEL_DIFFERENCES` need a FHIR version later than the R4 this
 * package ships. `DEFERRED_FEATURES` need a feature the README lists as
 * deferred. Keys are `${file}||${expression}`,
 * `${file}@${model}||${expression}` to match only cases run with that model
 * (`none` for model-free cases), or `${file}#${desc}||${expression}` to match one
 * of several cases with the same expression. The harness fails when an entry shields no case,
 * when a shielded case starts passing (stale), or when an unlisted case fails
 * (regression).
 */
export interface QuirkFamily {
  name: string
  evidence: string
  keys: string[]
}

export const QUIRK_FAMILIES: QuirkFamily[] = [
  {
    name: 'model-free-field-convention',
    evidence:
      'fhirpath.js pairs value/_value arrays, keeps null array slots as items, and reads _field siblings even without a model or on invented non-FHIR types (Functions, Math). In FHIR R4 JSON (https://hl7.org/fhir/R4/json.html), the _property sibling form is defined only for modeled FHIR primitives; this engine applies it only when the model defines the element as a FHIR primitive, and drops bare JSON null slots otherwise.',
    keys: [
      '5.1_existence.yaml||Functions.collWith2NullAndTrue.subsetOf(Functions.collWithNullAndTrue)',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.allFalse()',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.allTrue()',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.anyFalse()',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.anyTrue()',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.not()',
      '5.1_existence.yaml||Functions.collWithNullAndTrue.supersetOf(Functions.collWith2NullAndTrue)',
      '5.1_existence.yaml||Patient.name.given.distinct().count()',
      "5.1_existence.yaml||Patient.name.given[0].all(id = 'Jacomus1Id')",
      "5.2_filtering_and_projection.yaml||Patient.name.given.where(id = 'Jacomus1Id').count()",
      '5.3_subsetting.yaml||(Functions.collWithNullsAndTrue[0] | Functions.collWithNullsAndTrue[1]).exclude(Functions.collWithNullsAndTrue[1]).id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.first().id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.last().id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.single()',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.skip(2).id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.tail()[1].id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue.take(1).id',
      '5.3_subsetting.yaml||Functions.collWithNullsAndTrue[0].single()',
      '5.4_combining.yaml||(Patient.name.given[0] | Patient.name.given[3]).count()',
      '5.4_combining.yaml||(Patient.name.given[0]).combine(Patient.name.given[3]).count()',
      '5.4_combining.yaml||Patient.name.given[0].union(Patient.name.given[3]).count()',
      '5.5_conversion.yaml||Functions.collWithNullsAndTrue[0].toBoolean()',
      '5.5_conversion.yaml||Functions.collWithNullsAndTrue[0].toDecimal()',
      '5.5_conversion.yaml||Functions.collWithNullsAndTrue[0].toInteger()',
      '5.5_conversion.yaml||Functions.collWithNullsAndTrue[0].toLong()',
      '5.5_conversion.yaml||Functions.collWithNullsAndTrue[0].toQuantity()',
      "5.5_conversion.yaml||Functions.iif(collWithNullsAndTrue[0], 'a', 'b')",
      '5.5_conversion.yaml||Functions.iif(collWithNullsAndTrue[1], collWithNullsAndTrue[0], collWithNullsAndTrue[2]).id',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].abs()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].ceiling()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].exp()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].floor()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].ln()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].log(2)',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].power(2)',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].round(2)',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].sqrt()',
      '5.7_math.yaml||Math.arrWithNullsAndVals[0].truncate()',
      '5.7_math.yaml||Math.d2.round(%context.arrWithNullsAndVals[0])',
      '5.7_math.yaml||Math.n4.power(%context.arrWithNullsAndVals[0])',
      '7_aggregate.yaml||Functions.collWithNull1.avg()',
      '7_aggregate.yaml||Functions.collWithNull1.max()',
      '7_aggregate.yaml||Functions.collWithNull1.min()',
      '7_aggregate.yaml||Functions.collWithNull1.sum()',
      '7_aggregate.yaml||Functions.collWithNull2.avg()',
      '7_aggregate.yaml||Functions.collWithNull2.max()',
      '7_aggregate.yaml||Functions.collWithNull2.min()',
      '7_aggregate.yaml||Functions.collWithNull2.sum()',
      "extensions.yaml||Functions.attrtrue.extension('url1').extension('url2').id = 'someid2'",
      "extensions.yaml||Functions.attrtrue.extension('url1').extension('url2').value = 'someuri'",
      "extensions.yaml||Functions.attrtrue.id = 'someid'",
      "extensions.yaml||Patient.birthDate.extension .where(url = 'http://hl7.org/fhir/StructureDefinition/patient-birthTime') .valueDateTime.toDateTime() = @1974-12-25T14:35:45-05:00",
      "extensions.yaml||Patient.birthDate.extension('http://hl7.org/fhir/StructureDefinition/patient-birthTime') .valueDateTime.toDateTime() = @1974-12-25T14:35:45-05:00",
      "extensions.yaml||Patient.communication.preferred.extension('test').exists()",
      'hasValue.yaml@none||Patient.birthDate.hasValue()',
    ],
  },
  {
    name: 'complex-element-underscore-sibling',
    evidence:
      'fhirpath.js reads _address as a sibling array for Patient.address when no address array is present. FHIR R4 JSON (https://hl7.org/fhir/R4/json.html) defines _property siblings for primitive elements only, not complex elements such as Address.',
    keys: ["extensions.yaml||Patient.address[1].id = 'someId'"],
  },
  {
    name: 'children-undefined-order',
    evidence:
      'FHIRPath 3.0.0 "children()" specifies that the ordering of the returned collection is undefined, so order-sensitive = against a union depends on property iteration order. The fixture also uses _address on the complex element Patient.address.',
    keys: ['5.8_tree_navigation.yaml||Patient.children() = (Patient.birthDate | Patient.address | Patient.name | Patient.communication)'],
  },
  {
    name: 'fhir-primitive-system-twin',
    evidence:
      'fhirpath.js matches FHIR primitives to their System.* twins in ofType(). This engine follows the official R4 and R5 suites (testTypeNames11, 15, 16, 19, 20), where ofType(System.String) on FHIR.string is empty; documented in docs/conformance.md.',
    keys: [
      '5.2_filtering_and_projection.yaml||Patient.name.given.ofType(FHIR.string) = Patient.name.given.ofType(System.String)',
      'simple.yaml||Patient.name.given.ofType(System.String)',
    ],
  },
  {
    name: 'system-typed-id-and-url',
    evidence:
      'fhirpath.js types an element id and Extension.url as System.String, the type code in their R4 definitions. The same definitions name the FHIR type in the structuredefinition-fhir-type extension (string for Element.id and Resource.id, uri for Extension.url), and the FHIR R4 FHIRPath page keeps FHIR.string apart from System.String; documented in docs/conformance.md.',
    keys: [
      '6.3_types.yaml@r4||Patient.id is System.String',
      "6.3_types.yaml||Patient.contact.name.family.extension('http://hl7.org/fhir/StructureDefinition/humanname-own-prefix').url is System.String",
      "extensions.yaml||Patient.communication.preferred.extension('test').value.id is System.String",
    ],
  },
  {
    name: 'primitive-equality-ignores-extensions',
    evidence:
      'fhirpath.js returns false when two valued bare FHIR primitives have the same value but different _field extensions. FHIRPath 3.0.0 compares valued primitives by their value alone (complex-value equality and valueless-primitive equality still compare _field children); documented in docs/conformance.md.',
    keys: ['6.1_equality.yaml||Bundle.entry[1].resource.name.given[0] = Bundle.entry[2].resource.name.given[0]'],
  },
  {
    name: 'exists-non-singleton-criteria',
    evidence:
      'fhirpath.js treats a multi-item collection returned by exists(criteria) as truthy. FHIRPath 3.0.0 "Singleton Evaluation of Collections" requires a single item (or empty) for boolean criteria and raises an execution error when a criteria evaluates to multiple items (Patient.name.given has two items).',
    keys: ['simple.yaml||Patient.name.exists(given)'],
  },
  {
    name: 'js-string-length-property',
    evidence:
      "fhirpath.js resolves .length on a string through JavaScript's String.prototype.length property. In FHIRPath 3.0.0, length() is a function, not a property of String, so .length navigates to an empty collection.",
    keys: ['simple.yaml||Patient.name.given.select($this.length) = Patient.name.given.select(length)'],
  },
  {
    name: 'model-free-unknown-type-ofType',
    evidence:
      'fhirpath.js throws an error for ofType(Object) even without a model. Without a ModelProvider, this engine cannot know which non-System type names exist and returns empty; with a model, unknown type names throw.',
    keys: ['5.2_filtering_and_projection.yaml||heteroattr.ofType(Object)'],
  },
  {
    name: 'fhir-quantity-year-month-mapping',
    evidence:
      'FHIR R4 "Use of FHIR Quantity" (https://hl7.org/fhir/R4/fhirpath.html) maps a FHIR Quantity with UCUM code \'a\' or \'mo\' to the calendar duration keyword year or month. Once mapped to a calendar duration, FHIRPath 3.0.0 makes equality/addition with UCUM \'a\'/\'mo\' and division of or by a calendar duration ("/ (division)") empty (and date arithmetic with an empty duration returns empty rather than throwing). fhirpath.js also retains the original UCUM code on FHIR-origin quantities in those operations.',
    keys: [
      "6.6_math.yaml||Observation.value / 185 'mo'",
      "fhir-quantity.yaml||1 'km'/Observation.value = 1 'km'/1 'a'",
      "fhir-quantity.yaml||@2025 + (Observation.value + 1 'a') = @2027",
      "fhir-quantity.yaml||@2025 + (Observation.value - 0 'a') = @2026",
      "fhir-quantity.yaml||Observation.value + 1 'a' = 2 'a'",
      "fhir-quantity.yaml||Observation.value = 1 'a'",
      "fhir-quantity.yaml||QuestionnaireResponse.item[0].answer.value != 2 'a'",
      "fhir-quantity.yaml||QuestionnaireResponse.item[0].answer.value = 2 'a'",
    ],
  },
  {
    name: 'explicit-year-month-conversion',
    evidence:
      'FHIRPath 3.0.0 "Time-valued unit conversions" converts a duration explicitly between the calendar and UCUM systems, years and months included: "182.5 days.toQuantity(\'a\') // 182.5 days → 0.5 year → 0.5 \'a\'", and "Quantity Equality" gives "1 year.toQuantity(\'a\') = 1 \'a\' // true ; intentionally converting to UCUM units". fhirpath.js returns empty for every such conversion.',
    keys: [
      "5.5_conversion.yaml||'1 \\'mo\\''.toQuantity('month')",
      "fhir-quantity.yaml||(1 'a').toQuantity('year').empty()",
      "fhir-quantity.yaml||(1 year).toQuantity('a').empty()",
      "fhir-quantity.yaml||(1 'a').toQuantity('month').empty()",
      "fhir-quantity.yaml||(1 year).toQuantity('mo').empty()",
    ],
  },
  {
    name: 'ucum-year-month-vs-calendar-time',
    evidence:
      'FHIRPath 3.0.0 "Time-valued unit conversions" states that when converting across UCUM definite duration and calendar units, the UCUM value converts to the UCUM unit matching the calendar unit. Calendar day and second match UCUM \'d\' and \'s\', so definite UCUM \'a\' (365.25 \'d\') and \'mo\' (30.4375 \'d\') remain comparable and convertible with calendar day/second units here (1 \'a\' > 1 day is true, 1 \'mo\' = 30 days is false, 1 \'a\'.comparable(1 seconds) is true, and toQuantity() converts between \'mo\' and days). fhirpath.js treats any crossing of UCUM \'a\'/\'mo\' with calendar day/time units as incomparable or empty.',
    keys: [
      "5.5_conversion.yaml||'1 \\'mo\\''.toQuantity('days')",
      "6.1_equality.yaml||1 'mo' = 30 days",
      "6.2_comparision.yaml||1 'a' > 1 day",
      "6.2_comparision.yaml||1 'a'.comparable(1 seconds)",
      "fhir-quantity.yaml||(30 days).toQuantity('mo').empty()",
    ],
  },
  {
    name: 'calendar-month-day-equality',
    evidence:
      'FHIRPath 3.0.0 "Time-valued Quantities" defines 1 month = 30 days (and 1 year = 365 days), which makes = non-transitive against 1 year = 12 months (360 days != 365 days) and conflicts with transitive deduplication keys (quantityEqualityKey). This engine keeps calendar year/month incomparable with calendar day/time in = (empty) while supporting explicit conversion via toQuantity().',
    keys: ['6.1_equality.yaml||1 month = 30 days'],
  },
  {
    name: 'collection-equality-unknown-pair',
    evidence:
      'fhirpath.js returns false (and true for !=) for multi-item collections when one item pair evaluates to empty (incommensurable/invalid units or mismatched DateTime precision) and the other pairs are equal, following FHIRPath N1. FHIRPath 3.0.0 "= (Equals)" specifies that multi-item equality returns false if any pair is false, true if all pairs are true, and empty ({}) otherwise.',
    keys: [
      "6.1_equality.yaml||(1 'cm' | 2 'g') = (1 's' | 2 'g')",
      "6.1_equality.yaml||(1 'cm' | 2 'g') != (1 's' | 2 'g')",
      "6.1_equality.yaml||(1 'cm' | 2 'g') = (1 'foo' | 2 'g')",
      "6.1_equality.yaml||(1 'cm' | 2 'g' | 3 'g' | 4 'g' | 5 'g' | 6 'g' | 7 'g') = (1 's' | 2 'g' | 3 'g' | 4 'g' | 5 'g' | 6 'g' | 7 'g')",
      "6.1_equality.yaml||(1 'cm' | 2 'g' | 3 'g' | 4 'g' | 5 'g' | 6 'g' | 7 'g') != (1 's' | 2 'g' | 3 'g' | 4 'g' | 5 'g' | 6 'g' | 7 'g')",
      '6.1_equality.yaml||(@2018 | @2019-01) = (@2018-02 | @2019-01)',
      '6.1_equality.yaml||(@2018 | @2019-01) != (@2018-02 | @2019-01)',
    ],
  },
  {
    name: 'decimal-8-place-cap',
    evidence:
      'fhirpath.js caps Decimal equivalence at 8 decimal places and uses IEEE-754 float precision for non-terminating quotients (such as 2/60 Hz and Julian/365-day year ratios), so its expected values are 16-digit float-rounded literals. FHIRPath 3.0.0 "Decimal" sets 10^-8 as the minimum step size and explicitly permits higher precision; this engine uses exact arbitrary-precision Decimals.',
    keys: [
      '6.1_equality.yaml||0.123456789 ~ 0.123456788',
      '6.1_equality.yaml||0.123456789 !~ 0.123456788',
      '6.1_equality.yaml||0.000000001 ~ 0.000000002',
      '6.1_equality.yaml||1.0000000001 ~ 1.0000000002',
      '6.1_equality.yaml#Numbers inside objects are compared at most to 8 decimal places||%a ~ %b',
      "6.1_equality.yaml||0.123456789 'm' ~ 0.123456788 'm'",
      "6.1_equality.yaml||2 '/min' ~ 0.0333333333333334 'Hz'",
      "6.1_equality.yaml||3 'nm' ~ 0.000000001 'm'",
      "6.1_equality.yaml||2 '/min' = 0.03333333333333333 'Hz'",
      "6.6_math.yaml||(1 'a') / (1 year).toQuantity('seconds').toQuantity('s') = 1.0006849315068493",
      "6.6_math.yaml||(1 'mo') / (1 year).toQuantity('seconds').toQuantity('s') = 0.08339041095890411",
      "6.6_math.yaml||(1 year).toQuantity('seconds').toQuantity('s') / (1 'a') = 0.999315537303217",
      "6.6_math.yaml||(1 year).toQuantity('seconds').toQuantity('s') / (1 'mo') = 11.991786447638603",
    ],
  },
  {
    name: 'ucum-non-ratio-and-extended-units',
    evidence:
      'fhirpath.js bundles @lhncbc/ucum-lhc to convert logarithmic UCUM special units (B, dB, B[W], Np, cNp) and extended UCUM units such as [car_Au] (gold karat, 1/24). FHIRPath 3.0.0 "Quantity Equality" / "Quantity Equivalence" states that implementations are not required to fully support operations on units, as long as they respect units; this engine ships a minimal exact-Decimal UCUM table where logarithmic special units and unmodeled extended units compare only with the same unit.',
    keys: [
      "6.1_equality.yaml||0.001 '1' = -690.776 'cNp'",
      "6.1_equality.yaml||-690.776 'cNp' = 0.001 '1'",
      "6.1_equality.yaml||0 'B' = 0.0000001 'cNp'",
      "6.1_equality.yaml||0.0000001 'cNp' = 0 'B'",
      "6.1_equality.yaml||1 'B[W]' = -1 'W'",
      "6.1_equality.yaml||-1 'W' = 1 'B[W]'",
      "6.1_equality.yaml||1 'B[W]' != -1 'W'",
      "6.1_equality.yaml||-1 'W' != 1 'B[W]'",
      "6.1_equality.yaml||2 '[car_Au]' ~ 0.08333333333333333 '1'",
      "6.1_equality.yaml||1.1 'B' ~ 10 'dB'",
      "6.1_equality.yaml||10 'dB' ~ 1.1 'B'",
      "6.1_equality.yaml||1 'Np' ~ 100 'cNp'",
      "6.1_equality.yaml||100 'cNp' ~ 1 'Np'",
      "6.1_equality.yaml||10 '1' ~ 1 'B'",
      "6.1_equality.yaml||1 'B' ~ 10 '1'",
      "6.1_equality.yaml||1 'B[W]' ~ 10 'W'",
      "6.1_equality.yaml||10 'W' ~ 1 'B[W]'",
      "6.2_comparision.yaml||1 'B[W]' < -1 'W'",
      "6.2_comparision.yaml||1 'B[W]' >= -1 'W'",
      "6.2_comparision.yaml||-1 'W' < 1 'B[W]'",
      "6.2_comparision.yaml||-1 'W' >= 1 'B[W]'",
      "6.2_comparision.yaml||0 'B' < 0.0000001 'cNp'",
      "6.2_comparision.yaml||0.0000001 'cNp' > 0 'B'",
      "6.2_comparision.yaml||1 'B[W]'.comparable(1 'W')",
      "6.2_comparision.yaml||1 'B[W]'.comparable(-1 'W')",
      "6.2_comparision.yaml||(-1 'W').comparable(1 'B[W]')",
    ],
  },
  {
    name: 'component-functions-parse-strings',
    evidence:
      "'2014-01-05'.yearOf() parses the string in fhirpath.js; FHIRPath 3.0.0's component functions take Date/DateTime/Time input, so non-temporal input is empty here.",
    keys: [
      "5.9_utility_functions.yaml||'2012-01-01T12:30:00.000+08:45'.timezoneOffsetOf()",
      "5.9_utility_functions.yaml||'2012-01-01T12:30:00.000-07:00'.dateOf()",
      "5.9_utility_functions.yaml||'2012-01-01T12:30:00.000-07:00'.timeOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.000'.dayOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.000'.hourOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.000'.minuteOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.000'.monthOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.000'.yearOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:00.123+10:00'.millisecondOf()",
      "5.9_utility_functions.yaml||'2014-01-05T10:30:40.000'.secondOf()",
    ],
  },
  {
    name: 'long-to-quantity',
    evidence:
      'fhirpath.js returns empty for Long.toQuantity(); FHIRPath 3.0.0 "toQuantity()" converts Integer, Long, and Decimal inputs to unit \'1\'.',
    keys: ["5.5_conversion.yaml||1L.toQuantity() = 1 '1'"],
  },
  {
    name: 'quantity-div-mod',
    evidence:
      'fhirpath.js unwraps dimensionless quantities for div and mod. FHIRPath 3.0.0 "div" / "mod" define these operators only for Integer, Long, and Decimal operands, not Quantity.',
    keys: ["6.6_math.yaml||4 '1' div 2L = 2", "6.6_math.yaml||5 '1' mod 2L = 1"],
  },
  {
    name: 'comparable-edge-behaviors',
    evidence:
      'FHIRPath 3.0.0 comparable(): true "indicates that a result from equality or comparison functions will succeed", so it is true here exactly when = and < give an answer, and 1 year = 1 second is empty. fhirpath.js decides by dimension, errors on some year operands, and returns false for empty input; the spec says empty.',
    keys: [
      '6.2_comparision.yaml||1 year.comparable(1 second)',
      '6.2_comparision.yaml||Observation.value.comparable(1 year)',
      '6.2_comparision.yaml||i.comparable(2 years)',
    ],
  },
  {
    name: 'leap-second-arithmetic',
    evidence:
      'fhirpath.js clamps :60 to :59 while adding; this engine accepts second 60 (FHIR time regex) and adds through it.',
    keys: ['6.6_math.yaml||@T23:59:60 + 1 minute = @T00:00:59'],
  },
  {
    name: 'time-units-on-dates',
    evidence:
      'fhirpath.js converts hours to days when adding them to a Date. The FHIRPath 3.0.0 Date/Time Arithmetic table allows only years, months, weeks, and days for a Date and makes an unsupported unit for the type an error; N1 lists the same Date units.',
    keys: [
      '6.6_math.yaml||@2016-01 + 1 hour',
      '6.6_math.yaml||@2016-01-01 + 24 hours',
      '6.6_math.yaml||@2016-01-01 + 47 hours',
    ],
  },
  {
    name: 'lenient-invalid-json-unescape',
    evidence:
      "unescape('json') on malformed content passes through in fhirpath.js; it is rejected here (no defined result in the spec).",
    keys: ["5.6_string_manipulation.yaml||'\\\\1<2\\\\'.unescape('json')"],
  },
  {
    name: 'round-empty-precision',
    evidence:
      'fhirpath.js treats an empty precision argument to round() as 0 decimal places. FHIRPath 3.0.0 "Propagating empty results" states that when a single-input operator or function is passed an empty collection as an argument, the result is an empty collection, and round() defines no exception.',
    keys: ['5.7_math.yaml||Math.d2.round(n2)'],
  },
  {
    name: 'round-non-integer-precision',
    evidence:
      'fhirpath.js accepts an integer-valued Decimal or unitless Quantity as round() precision because JavaScript numbers do not distinguish Integer from Decimal. FHIRPath 3.0.0 "round([precision : Integer])" requires Integer, and implicit conversions only widen (Integer -> Long -> Decimal -> Quantity), never narrow.',
    keys: ['5.7_math.yaml||1.25.round(2/2)', "5.7_math.yaml||1.25.round(1 '1')"],
  },
  {
    name: 'mixed-type-aggregates',
    evidence:
      'fhirpath.js allows mixed Long and Integer items in sum(). FHIRPath 3.0.0 "Aggregates" states "All items in the input collection SHALL be the same type, otherwise an exception is thrown."',
    keys: [
      'bigint.yaml||(9007199254740993L | 1).sum() = 9007199254740994L',
      'bigint.yaml||(1 | 9007199254740993L).sum() = 9007199254740994L',
    ],
  },
  {
    name: 'xhtml-has-value',
    evidence:
      'fhirpath.js omits xhtml from its primitive set, so Narrative.div.hasValue() is false. FHIR R4 StructureDefinition/xhtml has kind="primitive-type" and Narrative.div inherits ele-1 ("hasValue() or (children().count() > id.count())"), which requires hasValue() to be true on a narrative div.',
    keys: ['hasValue.yaml||Patient.text.`div`.hasValue()'],
  },
  {
    name: 'suffixed-choice-keys',
    evidence:
      'fhirpath.js reads effectiveDateTime directly; official testPolymorphismB pins suffixed choice keys as semantic errors.',
    keys: ['6.2_comparision.yaml||DiagnosticReport.issued < DiagnosticReport.effectiveDateTime'],
  },
  {
    name: 'fhir-quantity-code-any-system',
    evidence:
      'fhirpath.js converts a FHIR Quantity to a System.Quantity only with a UCUM system and code, as the FHIR R4/R5 fhirpath page says ("Use of FHIR Quantity"), so non-UCUM or unit-only Quantities fail to convert. This engine reads unit text or a code from any system as the quantity unit; docs/conformance.md records the rule.',
    keys: [
      'fhir-quantity.yaml||QuestionnaireResponse.item[2].answer.value.toQuantity()',
      "fhir-quantity.yaml||QuestionnaireResponse.item.where(linkId = 'non-ucum').answer.value * 2",
      "fhir-quantity.yaml||2 + QuestionnaireResponse.item.where(linkId = 'no-system').answer.value",
      "fhir-quantity.yaml||QuestionnaireResponse.item.where(linkId = 'no-code').answer.value.avg()",
      "fhir-quantity.yaml||QuestionnaireResponse.item.where(linkId = 'non-ucum').answer.value.sum()",
      "fhir-quantity.yaml||QuestionnaireResponse.item.where(linkId = 'non-ucum').answer.value > 1 'mg'",
      'fhir-quantity.yaml||QuestionnaireResponse.contained.ofType(Condition).onset * 2',
      'fhir-quantity.yaml||QuestionnaireResponse.contained.ofType(MedicationRequest).dispenseRequest.expectedSupplyDuration.abs()',
    ],
  },
  {
    name: 'empty-operand-error',
    evidence:
      'Cases disabled upstream that expect an error for an empty operand. Spec "Math" operators return empty when either operand is empty, and the same file expects [] for n1 + n4.',
    keys: [
      '6.6_math.yaml#** Error adding missing numbers||n1 + n4',
      '6.6_math.yaml||MathTestData.n1 div MathTestData.n4',
      '6.6_math.yaml||MathTestData.n1 mod MathTestData.n4',
    ],
  },
  {
    name: 'too-many-values-singletons',
    evidence:
      'A case disabled upstream that expects a too-many-values error, but a and h are single integers (1 and 2) in the test data, so a <= h is true; the same file expects [true].',
    keys: ['6.2_comparision.yaml#less than equal, with too many values||a <= h'],
  },
]

/** Cases that need a FHIR version later than R4, with the evidence that the feature is not in R4. */
export const MODEL_DIFFERENCES: QuirkFamily[] = [
  {
    name: 'factory-api',
    evidence:
      'The %factory type-factory API is not in FHIR R4 (https://hl7.org/fhir/R4/fhirpath.html); FHIR R5 adds it in section 2.1.9.3 "Type Factory" as a draft (maturity 0). This package ships the R4 model.',
    keys: [
      "6.1_equality.yaml||(%factory.date('2024-01-01', %factory.Extension('someExt', 'someString')) =\n %factory.date('2024-01-01', %factory.Extension('someExt', 'someString'))) |\n(%factory.date('2024-01-01', %factory.Extension('someExt', 'someString1')) =\n %factory.date('2024-01-01', %factory.Extension('someExt', 'someString2')))",
      "6.2_comparision.yaml||%factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]') > 0.5 '1'",
      "6.2_comparision.yaml||0.5 '1' < %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]')",
      "6.2_comparision.yaml||0.5 < %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]')",
      "6.2_comparision.yaml||%factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 3, '[hp\\'_X]') > %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_C]', 1, '[hp\\'_C]')",
      "6.2_comparision.yaml||%factory.Quantity('http://unitsofmeasure.org', '[hp\\'_C]', 1, '[hp\\'_C]') < %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 3, '[hp\\'_X]')",
      "6.2_comparision.yaml||%factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]') < -1 '1'",
      "6.2_comparision.yaml||-1 '1' > %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]')",
      "6.2_comparision.yaml||%factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]') < 0 'B'",
      "6.2_comparision.yaml||0 'B' > %factory.Quantity('http://unitsofmeasure.org', '[hp\\'_X]', 1, '[hp\\'_X]')",
      "factory.yaml||%factory.Address('5 Nowhere Road' | 'second line', 'SomeCity', 'EW', '0000', {}, 'home', 'physical').where(line = ('5 Nowhere Road' | 'second line') and city = 'SomeCity' and state = 'EW' and postalCode = '0000' and country.empty() and use = 'home' and type = 'physical') is Address",
      "factory.yaml||%factory.CodeableConcept(%factory.Coding('system1', '1') | %factory .Coding('system2', '2'), 'Example Test').where(coding.code = '1' | '2' and text = 'Example Test') is CodeableConcept",
      "factory.yaml||%factory.Coding('http://loinc.org', '1234-5', 'An example test', '1.02').where(system = 'http://loinc.org' and code = '1234-5' and display = 'An example test' and version = '1.02') is Coding",
      "factory.yaml||%factory.ContactPoint('email', 'coyote@acme.com', 'work').where( system = 'email' and value = 'coyote@acme.com' and use = 'work' ) is ContactPoint",
      "factory.yaml||%factory.Extension('someExt', %factory.code('some code')).where($this is Extension and $this.valueCode is code).value = 'some code'",
      "factory.yaml||%factory.Extension('someExt', 'someString').where($this is Extension and $this.valueString is string).value = 'someString'",
      "factory.yaml||%factory.Extension('someExt', 11).where($this is Extension and $this.valueInteger is integer).value = 11",
      "factory.yaml||%factory.Extension('someExt', 11.1).where($this is Extension and $this.valueDecimal is decimal).value = 11.1",
      "factory.yaml||%factory.HumanName('Smith', 'Julia' | 'A', {}, {}, 'Julia Smith').where( family = 'Smith' and given = ('Julia' | 'A') and prefix.empty() and suffix.empty() and text = 'Julia Smith' and use.empty() ) is HumanName",
      "factory.yaml||%factory.Identifier('someSystem', 'someValue', 'someUse', %factory .create(CodeableConcept)).where($this.system = 'someSystem' and $this.value = 'someValue' and $this.use = 'someUse' and $this.type is CodeableConcept) is Identifier",
      "factory.yaml||%factory.Identifier({}, 'someValue', 'someUse', %factory .create(CodeableConcept)).where($this.system.empty() and $this.value = 'someValue' and $this.use = 'someUse' and $this.type is CodeableConcept) is Identifier",
      "factory.yaml||%factory.Quantity('http://unitsofmeasure.org', 'mg/dL', '5.03', 'mg/dL').where(system = 'http://unitsofmeasure.org' and code = 'mg/dL') = 5.03 'mg/dL'",
      "factory.yaml||%factory.Quantity('http://unitsofmeasure.org', 'mg/dL', 5.03, 'mg/dL') = 5.03 'mg/dL'",
      "factory.yaml||%factory.Quantity({}, 'mg/dL', 5.03, 'mg/dL').where(system.empty()) is Quantity",
      "factory.yaml||%factory.base64Binary('ZHNmZHNm').where($this is base64Binary) .decode('base64')",
      "factory.yaml||%factory.base64Binary('ZHNmZHNm', %factory.Extension('someExt', 'someString')).extension('someExt').value = 'someString'",
      "factory.yaml||%factory.boolean('false', %factory.Extension('someExt', 'someString')).where($this is boolean and $this = false) .extension('someExt').value = 'someString'",
      'factory.yaml||%factory.boolean(true).where($this is boolean)',
      "factory.yaml||%factory.canonical('someUrl').where($this is canonical)",
      "factory.yaml||%factory.canonical('someUrl', %factory.Extension('someExt', 'someString')).where($this is canonical and $this = 'someUrl') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.code('some code').where($this is code)",
      "factory.yaml||%factory.code('some code', %factory.Extension('someExt', 'someString')).where($this is code and $this = 'some code') .extension('someExt').value = 'someString'",
      'factory.yaml||%factory.create(integer) is FHIR.integer',
      "factory.yaml||%factory.date('2024-01-01').where($this is date) = @2024-01-01",
      "factory.yaml||%factory.date('2024-01-01', %factory.Extension('someExt', 'someString')).where($this is date and $this = @2024-01-01) .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.dateTime('2024-01-01T01:01:01').where($this is dateTime) = @2024-01-01T01:01:01",
      "factory.yaml||%factory.dateTime('2024-01-01T01:01:01', %factory.Extension('someExt', 'someString')).where($this is dateTime and $this = @2024-01-01T01:01:01) .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.decimal('-1.50e2') = -150",
      "factory.yaml||%factory.decimal('1.1', %factory.Extension('someExt', 'someString')) .where($this is decimal and $this = 1.1).extension('someExt').value = 'someString'",
      'factory.yaml||%factory.decimal(1.1).where($this is decimal)',
      "factory.yaml||%factory.id('someId-123').where($this is id) = 'someId-123'",
      "factory.yaml||%factory.id('someId-123', %factory.Extension('someExt', 'someString')).where($this is id and $this = 'someId-123') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.instant('2024-01-01T01:01:01+01:00').where($this is instant) = @2024-01-01T01:01:01+01:00",
      "factory.yaml||%factory.instant('2024-01-01T01:01:01+01:00', %factory.Extension('someExt', 'someString')).where($this is instant and $this = @2024-01-01T01:01:01+01:00) .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.integer(-134, %factory.Extension('someExt', 'someString')) .where($this is integer and $this = -134) .extension('someExt').value = 'someString'",
      'factory.yaml||%factory.integer(134).where($this is integer)',
      "factory.yaml||%factory.markdown(' md md ').where($this is markdown)",
      "factory.yaml||%factory.markdown(' md md ', %factory.Extension('someExt', 'someString')) .where($this is markdown and $this = ' md md ') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.oid('urn:oid:1.2.3').where($this is oid)",
      "factory.yaml||%factory.oid('urn:oid:1.2.3', %factory.Extension('someExt', 'someString')) .where($this is oid and $this = 'urn:oid:1.2.3') .extension('someExt').value = 'someString'",
      'factory.yaml||%factory.positiveInt(134).where($this is positiveInt)',
      "factory.yaml||%factory.positiveInt(134, %factory.Extension('someExt', 'someString')) .where($this is positiveInt and $this = 134) .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.string('some string').where($this is string)",
      "factory.yaml||%factory.string('some string', %factory.Extension('someExt', 'someString')) .where($this is string and $this = 'some string') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.time('10:00').where($this is time) =  @T10:00",
      "factory.yaml||%factory.time('10:00', %factory.Extension('someExt', 'someString')) .where($this is time and $this = @T10:00) .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.unsignedInt(0, %factory.Extension('someExt', 'someString')) .where($this is unsignedInt and $this = 0) .extension('someExt').value = 'someString'",
      'factory.yaml||%factory.unsignedInt(134).where($this is unsignedInt)',
      "factory.yaml||%factory.uri('', %factory.Extension('someExt', 'someString')) .where($this is uri and $this = '') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.uri('/something').where($this is uri)",
      "factory.yaml||%factory.url('', %factory.Extension('someExt', 'someString')) .where($this is url and $this = '') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.url('/something').where($this is url)",
      "factory.yaml||%factory.uuid('urn:uuid:c757873d-ec9a-4326-a141-556f43239520') .where($this is uuid)",
      "factory.yaml||%factory.uuid('urn:uuid:c757873d-ec9a-4326-a141-556f43239520', %factory.Extension('someExt', 'someString')).where($this is uuid and $this = 'urn:uuid:c757873d-ec9a-4326-a141-556f43239520') .extension('someExt').value = 'someString'",
      "factory.yaml||%factory.withExtension(%factory.integer(134, %factory.Extension( 'someExt1', 'someString')), 'someExt2', 1).extension.value = 'someString' | 1",
      "factory.yaml||%factory.withExtension(%factory.integer({}), 'someExt', 1).extension( 'someExt').value = 1",
      "factory.yaml||%factory.withProperty(%factory.integer(134, %factory.Extension( 'someExt1', 'someString')), 'id', 'someId').where(extension.value = 'someString').id = 'someId'",
    ],
  },
  {
    name: 'stu3-htmlchecks-alias',
    evidence:
      'fhirpath.js registers a lowercase htmlchecks() alias for the STU3 Narrative.div invariants (txt-1, txt-2). FHIR R4 and R5 spell the function htmlChecks(), FHIRPath function names are case-sensitive, and STU3 is out of scope here.',
    keys: ["htmlChecks.yaml||'<p>hello</p>'.htmlchecks()"],
  },
]

/**
 * Features the README defers, with the corpus cases that need them. Each entry
 * names the feature; the cases run once it ships.
 */
export const DEFERRED_FEATURES: QuirkFamily[] = []

/** FHIR versions the engine does not ship a model for; their cases are skipped with this reason. */
export const SKIPPED_MODELS: Readonly<Record<string, string>> = {
  r5: 'needs the R5 model package (deferred; the R4 model ships first)',
  stu3: 'STU3 model is out of scope',
  dstu2: 'DSTU2 model is out of scope',
}

/**
 * Corpus files that copy official-suite cases. `official.test.ts` runs those
 * suites directly, with their modes, predicates, and skips, so the corpus test
 * leaves these files out; a hygiene test checks that each of their cases is in
 * the vendored official suites.
 */
export const OFFICIAL_SUITE_COPIES: readonly string[] = ['fhir-r4.yaml', 'fhir-r5.yaml']
