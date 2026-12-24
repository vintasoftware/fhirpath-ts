/** Every code an analyzer diagnostic carries: each names the check that reported it. */
export const ANALYZER_CHECK_CODES = [
  'always-empty',
  'argument-singleton',
  'column-type',
  'datatype-root',
  'equality-incompatible',
  'input-type',
  'invalid-argument',
  'invalid-value',
  'missing-element',
  'operand-type',
  'order-dependent',
  'quantity-unit',
  'recursive-call',
  'regex-backtracking',
  'singleton-required',
  'subtype-element',
  'syntax',
  'unchecked-navigation',
  'unchecked-variable',
  'unknown-element',
  'unknown-function',
  'unknown-type',
  'unknown-variable',
  'variable-override',
  'variable-redefined',
  'wrong-arity',
] as const

export type AnalyzerCheckCode = (typeof ANALYZER_CHECK_CODES)[number]

/**
 * Codes of errors that are wrong whatever the data: the part of the expression
 * they mark throws whenever it runs, or is always empty. The expression is not
 * valid FHIRPath, names an element, function, variable, or type that does not
 * exist, calls a function with the wrong number of arguments, defines a
 * variable whose name is taken, calls a function that always calls itself, or
 * builds an instance selector from a literal its type refuses. Every other error depends on the data, such as a
 * collection that may hold one item, an operand that may be empty, or a
 * datatype root that typed input matches.
 *
 * A call to an expression function or a DTO column is marked `unknown-variable`
 * for an unbound name that its body reads, also where the body would skip that
 * read for some data, as in a branch of `iif()`.
 */
export const DATA_INDEPENDENT_ERROR_CODES: ReadonlySet<AnalyzerCheckCode> = new Set([
  'syntax',
  'unknown-element',
  'unknown-function',
  'unknown-variable',
  'unknown-type',
  'wrong-arity',
  'variable-override',
  'variable-redefined',
  'recursive-call',
  'invalid-value',
])
