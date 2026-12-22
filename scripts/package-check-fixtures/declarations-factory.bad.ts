// An exported function that returns a view class without a `ViewBaseClass` return
// type. Declaration emit must refuse it with TS4094, and not run out of memory.
import type { DtoOptions, FhirTypeName } from 'fhirpath-ts'
import { r4 } from 'fhirpath-ts/r4'

export function badgedRow<const Root extends FhirTypeName, const Options extends DtoOptions>(
  fhirType: Root,
  options: Options
) {
  return class BadgedRow extends r4.defineView(fhirType, options) {
    badge = this.column('id', { default: '' })
  }
}
