import { type DtoOptions, FhirPathEngine, type FhirTypeName, type ViewBaseClass } from 'fhirpath-ts'
import { r4Model } from 'fhirpath-ts/r4'

import type { StatusTone, VitalStatus } from './types'

// The DTO half of a real-usage module: the resource DTOs a patient-portal app
// registers, the engine they build, and the view rows it projects. Registered
// DTOs live in one `*.dto.ts` file by convention: it builds and exports the final
// engine, and it is how `fhirpath-check` finds and imports them. Views can live
// anywhere as long as they extend that engine's defineView(); these sit here so
// the dogfood stays in one module. The mappers that consume the rows are beside
// this file, in patient-view-mappers.ts.

export const LOINC = 'http://loinc.org'

/** How a lab badge renders. */
type LabBadge = { label: string; tone: StatusTone; flagged: boolean }

type StatusChoice = { code: string; label: string; tone: StatusTone }

/** The engine every DTO below is defined on; `fp`, at the end of the resource DTOs, adds their columns. */
const base = new FhirPathEngine({ model: r4Model, env: { loinc: LOINC } })

// --- resource DTOs ---
// Each one binds recurring chains to a resource or datatype. Registered on the
// engine, every column becomes a function any expression can call, and a DTO's
// own `env` tables travel with its columns rather than joining the engine's env.
// Field types are inferred from the expressions, including calls to columns an
// engine already registers.

export class CodeableConceptDTO extends base.defineDto('CodeableConcept') {
  /** The text | display | code fallback. */
  displayText = this.column('(text | coding.display.first() | coding.first().code).first()')
}

/** Registers displayText() so the medication DTO's columns can call it with a type. */
const withConcepts = base.register(CodeableConceptDTO)

export class MedicationRequestDTO extends withConcepts.defineDto('MedicationRequest') {
  medicationName = this.column(
    '(medication.ofType(CodeableConcept).displayText() | medication.ofType(Reference).display).first()'
  )

  // combine() is outside TypeScript inference, so the column declares its type.
  // prettier-ignore
  doseText = this.column(
    "dosageInstruction.first().doseAndRate.first().dose.ofType(Quantity).select(value.toString().combine((unit | code).first()).join(' '))",
    { type: 'string' }
  )

  routeText = this.column('dosageInstruction.first().route.select(text | coding.display.first()).first()')

  sigText = this.column('dosageInstruction.first().text')

  // Shown to the patient unless entered-in-error or draft. A record with no status (only a
  // malformed one: R4 makes it 1..1) is hidden too, since empty gives false.
  visible = this.criteria("(status in ('entered-in-error' | 'draft')).not()")
}

export class ConditionDTO extends base.defineDto('Condition') {
  clinicalStatusCode = this.column('clinicalStatus.coding.first().code')

  // A retracted problem must never show to the patient.
  retracted = this.criteria("verificationStatus.coding.code contains 'entered-in-error'")
}

/**
 * Health Gorilla puts the report-level interpretation (Normal / Abnormal / High …)
 * in an extension on the DiagnosticReport, using HL7 v2-0078 codes.
 */
const HG_INTERPRETATION = 'https://www.healthgorilla.com/fhir/StructureDefinition/diagnosticreport-interpretation'

/**
 * How each interpretation code shows on the card; `flagged` adds the warning
 * triangle. The codes are the standard HL7 interpretation codes (system v2-0078);
 * see https://hl7.org/fhir/R4/valueset-observation-interpretation.html.
 * The label/tone/flagged values are our own display choices.
 */
const INTERPRETATION_CHOICES: ({ code: string } & LabBadge)[] = [
  { code: 'N', label: 'Normal', tone: 'success', flagged: false },
  { code: 'A', label: 'Abnormal', tone: 'warning', flagged: true },
  { code: 'AA', label: 'Critical', tone: 'danger', flagged: true },
  { code: 'H', label: 'Above Normal', tone: 'warning', flagged: true },
  { code: 'HH', label: 'Critically High', tone: 'danger', flagged: true },
  { code: 'L', label: 'Below Normal', tone: 'warning', flagged: true },
  { code: 'LL', label: 'Critically Low', tone: 'danger', flagged: true },
]

/**
 * Fallback badge per report workflow status when there's no interpretation,
 * plus the two order-only states for orders without a report yet.
 */
const REPORT_STATUS_CHOICES: ({ code: string } & LabBadge)[] = [
  { code: 'registered', label: 'Ordered', tone: 'info', flagged: false },
  { code: 'partial', label: 'Preliminary', tone: 'info', flagged: false },
  { code: 'preliminary', label: 'Preliminary', tone: 'info', flagged: false },
  { code: 'final', label: 'Final', tone: 'neutral', flagged: false },
  { code: 'amended', label: 'Amended', tone: 'neutral', flagged: false },
  { code: 'corrected', label: 'Corrected', tone: 'neutral', flagged: false },
  { code: 'appended', label: 'Amended', tone: 'neutral', flagged: false },
]

const LAB_BADGE_CHOICES: ({ code: string } & LabBadge)[] = [
  ...INTERPRETATION_CHOICES,
  ...REPORT_STATUS_CHOICES,
  { code: 'waiting', label: 'Waiting', tone: 'warning', flagged: false },
  { code: 'cancelled', label: 'Cancelled', tone: 'neutral', flagged: false },
]

export class DiagnosticReportDTO extends base.defineDto('DiagnosticReport', {
  env: {
    hgInterpretation: HG_INTERPRETATION,
    interpretationCodes: INTERPRETATION_CHOICES.map(row => row.code),
  },
}) {
  interpretation = this.column(
    'extension.where(url = %hgInterpretation).first().value.ofType(CodeableConcept).coding.first().code'
  )

  /**
   * The report's badge code: a known Health Gorilla interpretation code (only
   * those can flag), else the workflow status.
   */
  badgeCode = this.column('(interpretation().where($this in %interpretationCodes) | status).first()')
}

// One engine for every mapper, module-level so its parse cache warms once per bundle.
export const fp = withConcepts.register(MedicationRequestDTO, ConditionDTO, DiagnosticReportDTO)

// --- shared view-row bases ---
// A column several view rows share lives on a base class they extend; the two
// generic ones are factories because their rows sit on different resources.
// Each factory forwards its options to defineView, so the columns of a class
// extending it still infer against the vars and env passed in. Its return type
// is written out because exported classes extend it and this project emits
// declarations, which cannot describe a class declared inside a function.

type KeyedRowClass<Root extends FhirTypeName, Options> = ViewBaseClass<typeof fp, Root, Options, { id: string }>

type BadgedRowClass<Root extends FhirTypeName, Options> = ViewBaseClass<
  typeof fp,
  Root,
  Options,
  { id: string; statusLabel: string; tone: StatusTone; flagged: boolean }
>

/**
 * Row key: the resource id, else the row number. The expression always yields a
 * value, so the `default` exists only to type the column `string` instead of
 * `string | undefined`.
 */
function keyedRow<const Root extends FhirTypeName, const Options extends DtoOptions = DtoOptions>(
  fhirType: Root,
  options?: Options
): KeyedRowClass<Root, Options> {
  class KeyedRow extends fp.defineView(fhirType, options) {
    id = this.column('(id | %rowIndex.toString()).first()', { type: 'string', default: '' })
  }
  return KeyedRow
}

/** The badge columns every lab row renders, decoding the per-row %badgeCode binding. */
function badgedRow<const Root extends FhirTypeName, const Options extends DtoOptions = DtoOptions>(
  fhirType: Root,
  options?: Options
): BadgedRowClass<Root, Options> {
  class BadgedRow extends keyedRow(fhirType, options) {
    statusLabel = this.column('%badgeCode', { choices: LAB_BADGE_CHOICES, pick: 'label', default: 'Result' })

    tone = this.column('%badgeCode', { choices: LAB_BADGE_CHOICES, pick: 'tone', default: 'neutral' })

    flagged = this.column('%badgeCode', { choices: LAB_BADGE_CHOICES, pick: 'flagged', default: false })
  }
  return BadgedRow
}

// --- views ---

/** One decimal place, shared by the weight rows and the trend maths in the mappers. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** The greeting and avatar name, e.g. "Mary Miller": first given name + family, else `text` or family. */
export class PatientNameRow extends fp.defineView('Patient') {
  // prettier-ignore
  displayName = this.column("(name.where(use = 'official') | name).first().select(iif(given.exists(), given.first().combine(family).join(' '), (text | family).first()))", { type: 'string', default: 'there' })
}

/** Every vitals row reads the same observation timestamp. */
export class ObservationRow extends fp.defineView('Observation') {
  at = this.column('(effective.ofType(dateTime) | issued).first()', { as: 'Date' })

  /** The rows whose reading this view measures, oldest first; one with no parseable timestamp sorts first. */
  static measuredInOrder<Row extends ObservationRow & { measured: boolean }>(rows: Row[]): Row[] {
    return rows.filter(row => row.measured).sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0))
  }
}

/** Both lbs and kg on one row, so the weight trend and the BMI series come from one pass. */
export class WeightRow extends ObservationRow {
  // A reading needs a UCUM code: convertsToQuantity() drops a display-only `unit: "lbs"`.
  // prettier-ignore
  measured = this.criteria("code.coding.exists(system = %loinc and code in ('29463-7' | '3141-9')) and value.ofType(Quantity).convertsToQuantity('kg')")

  lbs = this.column("value.ofType(Quantity).toQuantity('[lb_av]').value", { default: 0 })

  kg = this.column("value.ofType(Quantity).toQuantity('kg').value", { default: 0 })

  get roundedLbs(): number {
    return Math.round(this.lbs)
  }

  /** BMI for this reading against a height in metres, to one decimal. */
  bmi(heightMeters: number): number {
    return round1(this.kg / (heightMeters * heightMeters))
  }

  /** Standard adult BMI categories collapsed to the three view statuses (overweight + obese → high). */
  static bmiStatus(bmi: number): VitalStatus {
    if (bmi < 18.5) {
      return 'low'
    }
    return bmi < 25 ? 'normal' : 'high'
  }
}

export class HeightRow extends ObservationRow {
  // prettier-ignore
  measured = this.criteria("code.coding.exists(system = %loinc and code = '8302-2') and value.ofType(Quantity).convertsToQuantity('m')")

  meters = this.column("value.ofType(Quantity).toQuantity('m').value", { default: 0 })
}

/** What both medication views share: the key, the name, and the dosing group. */
export class MedicationRow extends keyedRow('MedicationRequest') {
  name = this.column('medicationName()', { default: 'Medication' })

  // prettier-ignore
  group = this.column(
    "iif(dosageInstruction.first().select(asNeeded.ofType(boolean) = true or asNeeded.ofType(CodeableConcept).exists()), 'asNeeded', 'continuous')",
    { enum: ['asNeeded', 'continuous'], default: 'continuous' }
  )
}

/** The Home-card medication view-model. */
export class MedicationCardRow extends MedicationRow {
  // The sig text, else "dose • route" from the recorded parts (empty when neither exists).
  instructions = this.column("(sigText() | doseText().combine(routeText()).join(' • ')).first()", {
    type: 'string',
    default: '',
  })
}

/**
 * MedicationRequest.status display choices. No rows for draft and entered-in-error:
 * the mapper filters those out before the lookup. The `unknown` row is the real
 * 'unknown' status code, not a fallback — unexpected codes take the columns' defaults.
 */
const MEDICATION_STATUS_CHOICES: StatusChoice[] = [
  { code: 'active', label: 'Active', tone: 'success' },
  { code: 'on-hold', label: 'On Hold', tone: 'warning' },
  { code: 'stopped', label: 'Stopped', tone: 'neutral' },
  { code: 'cancelled', label: 'Cancelled', tone: 'danger' },
  { code: 'completed', label: 'Completed', tone: 'neutral' },
  { code: 'unknown', label: 'Unknown', tone: 'neutral' },
]

/** The Medications page view-model row. */
export class MedicationDetailRow extends MedicationRow {
  dose = this.column('doseText()', { default: '' })

  route = this.column('routeText()', { default: '' })

  instructions = this.column('sigText()', { default: '' })

  // 'unknown' is itself a status code, so the default stays inside the inferred union.
  status = this.column('status', { default: 'unknown' })

  statusLabel = this.column('status', { choices: MEDICATION_STATUS_CHOICES, pick: 'label', default: 'Unknown' })

  tone = this.column('status', { choices: MEDICATION_STATUS_CHOICES, pick: 'tone', default: 'neutral' })

  isActive = this.criteria("status = 'active'")

  prescribedOn = this.column('authoredOn', { default: null })

  // When a non-active request ended: the dispense validity end. Deliberately not
  // meta.lastUpdated — that is when the record row was last touched, not a clinical
  // end date, and the patient would see it as a real "ended on" date.
  endedOn = this.column("iif(status = 'active', {}, dispenseRequest.validityPeriod.end)", {
    default: null,
  })

  prescriber = this.column('requester.display', { default: null })
}

/** Problem-list Condition.clinicalStatus display choices. */
const PROBLEM_STATUS_CHOICES: StatusChoice[] = [
  { code: 'active', label: 'Active', tone: 'info' },
  { code: 'recurrence', label: 'Recurrence', tone: 'danger' },
  { code: 'relapse', label: 'Relapse', tone: 'danger' },
  { code: 'remission', label: 'Remission', tone: 'warning' },
  { code: 'resolved', label: 'Resolved', tone: 'neutral' },
  { code: 'inactive', label: 'Inactive', tone: 'neutral' },
  { code: 'unknown', label: 'Unknown', tone: 'neutral' },
]

/** The problem-list view-model row, keyed off clinicalStatus. */
export class ProblemRow extends keyedRow('Condition') {
  name = this.column('code.displayText()', { default: 'Condition' })

  statusCode = this.column('clinicalStatusCode()', { default: '' })

  // The tone's fallback is a constant, so choices + default do it; the label
  // needs a computed one, so it reads the code back off the row.
  tone = this.column('clinicalStatusCode()', {
    choices: PROBLEM_STATUS_CHOICES,
    pick: 'tone',
    default: 'neutral',
  })

  lastUpdated = this.column('meta.lastUpdated', { default: null })

  /** The display label, title-casing a raw code outside the display choices. */
  get statusLabel(): string {
    return PROBLEM_STATUS_CHOICES.find(row => row.code === this.statusCode)?.label ?? this.titleCase(this.statusCode)
  }

  private titleCase(code: string): string {
    return code.charAt(0).toUpperCase() + code.slice(1)
  }
}

/** The Lab History view-model row; the report itself carries the badge. */
export class LabRow extends badgedRow('DiagnosticReport', { vars: { badgeCode: 'badgeCode()' } }) {
  name = this.column('code.displayText()', { default: 'Lab result' })

  date = this.column('(effective.ofType(dateTime) | issued).first().toString()', { default: '' })
}

/**
 * The Lab Results view-model row, one per order. `%reports` is the patient's
 * DiagnosticReports, passed per call and typed so every path through them is
 * checked; `%report` is the first whose `basedOn` names the order, and one report
 * may name several orders. `%badgeCode`
 * comes from the report when one exists, else the order's own state — a
 * revoked order will never produce results, so it is cancelled rather than
 * waiting.
 */
export class LabResultRow extends badgedRow('ServiceRequest', {
  callerEnv: { reports: { type: 'DiagnosticReport', collection: true } },
  vars: {
    report: "%reports.where(basedOn.reference contains 'ServiceRequest/' + %context.id).first()",
    badgeCode: "iif(%report.exists(), %report.badgeCode(), iif(status = 'revoked', 'cancelled', 'waiting'))",
  },
}) {
  // The ordered test names joined with commas; a blank join is dropped so the
  // order's own text can apply.
  name = this.column(
    "(code.coding.select((display | code).first()).distinct().join(', ').where($this != '') | code.text).first()",
    { default: 'Lab order' }
  )

  // An order with no report shows its order date instead of a result date.
  date = this.column(
    '(%report.effective.ofType(dateTime) | %report.issued | authoredOn | occurrence.ofType(dateTime)).first().toString()',
    { default: null }
  )

  orderedBy = this.column('requester.display', { default: null })

  reportId = this.column('%report.where(presentedForm.exists()).id', { default: null })
}
