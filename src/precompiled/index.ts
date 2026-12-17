/**
 * The runtime a precompiled build runs DTOs on, in place of the engine: no
 * parser, analyzer, evaluator, or model. The build has already turned every
 * column into JavaScript (see `src/precompile`).
 *
 * It exports the names a DTO module imports from `fhirpath-ts` and
 * `fhirpath-ts/r4`, because the build plugin points those imports here. It
 * implements what DTO modules use: `new FhirPathEngine()`, `r4`, `register()`,
 * `defineDto()`, `defineView()`, the DTO form of `project()`, and a class's
 * `from()`. The helpers are what compiled columns call; a bundler drops the
 * ones no column uses.
 */
export {
  FhirPathAsyncRequiredError,
  FhirPathError,
  FhirPathRuntimeError,
  FhirPathSyntaxError,
  FhirPathTypeError,
  ProjectionRowError,
  safeErrorMessage,
} from '../errors.ts'
export * from './helpers.ts'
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
