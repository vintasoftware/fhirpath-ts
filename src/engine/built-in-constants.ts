/**
 * The environment variables with a fixed value. The precompiled runtime imports
 * this file, so it imports nothing.
 */
export const BUILTIN_CONSTANTS: ReadonlyMap<string, string> = new Map([
  ['ucum', 'http://unitsofmeasure.org'],
  ['sct', 'http://snomed.info/sct'],
  ['loinc', 'http://loinc.org'],
])

/** The value of `%name` where nothing binds it: a constant, or a FHIR %`vs-[name]` or %`ext-[name]` URL. */
export function builtInConstant(name: string): string | undefined {
  if (name.startsWith('vs-')) {
    return `http://hl7.org/fhir/ValueSet/${name.slice(3)}`
  }
  if (name.startsWith('ext-')) {
    return `http://hl7.org/fhir/StructureDefinition/${name.slice(4)}`
  }
  return BUILTIN_CONSTANTS.get(name)
}
