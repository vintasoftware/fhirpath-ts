/**
 * The runtime a precompiled build runs DTOs on, in place of the engine: no
 * parser, analyzer, evaluator, or model. The build has already turned every
 * column into JavaScript (see `src/precompile`).
 *
 * It exports the names a DTO module imports from `fhirpath-ts` and
 * `fhirpath-ts/r4`, because the build plugin points those imports here. It
 * implements what DTO modules use: `new FhirPathEngine()`, `r4`, `register()`,
 * `defineDto()`, `defineView()`, the DTO form of `project()`, and a class's
 * `from()`, and `parseFhirJson()`, whose kept number text a compiled column
 * reads (`decimals` in `helpers.ts`). The helpers and the shared functions are
 * what compiled columns call; a bundler drops the ones no column uses.
 */
export { parseFhirJson } from '../api/parse-fhir-json.ts'
export {
  FhirPathAsyncRequiredError,
  FhirPathError,
  FhirPathRuntimeError,
  FhirPathSyntaxError,
  FhirPathTypeError,
  ProjectionRowError,
  safeErrorMessage,
} from '../errors.ts'
export * from '../values/shared-functions.ts'
export * from './helpers.ts'
export { convertsToQuantity, toQuantity } from './quantity.ts'
export {
  type CompiledColumn,
  type CompiledContext,
  type CompiledDto,
  type CompiledLinks,
  defineCompiled,
  DtoBase,
  FhirPathEngine,
  r4,
  r4Model,
} from './runtime.ts'
